/**
 * Temporary secret link, end to end and in process (no network): FakeDriver (WhatsApp) + the real daemon
 * (route, service, WaService, ledger, reaper) + the real `wa notify` route called as the local CLI does.
 * A restart is simulated by stopping the daemon and starting a new one over the same database file.
 */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonClient } from "../../src/client/daemon-client.js";
import type { ClaudeRunner } from "../../src/core/agent-ports.js";
import { DbPurpose } from "../../src/core/db-key.js";
import { approvedConfigPath, saveApprovedConfig } from "../../src/daemon/approved-config.js";
import { loadDaemonConfig } from "../../src/daemon/config.js";
import { type DaemonHandle, startDaemon } from "../../src/daemon/main.js";
import { resolveDaemonPaths } from "../../src/daemon/paths.js";
import type { Logger } from "../../src/service/ports.js";
import { SqliteNotifyStore } from "../../src/sessions/notify/sqlite-store.js";
import { openDatabase } from "../../src/store/db-driver.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { dumpDatabase } from "../helpers/db-dump.js";
import { FakeDriver } from "../helpers/fake-driver.js";
import { buildEntries, encodeDirName } from "../helpers/fake-sessions-dir.js";
import { approvingPresence } from "../helpers/presence.js";
import { waitUntil } from "../helpers/wait.js";

const SELF_JID = "5511900000000@s.whatsapp.net";
const SESSION_ID = "8f3c1d2e-0000-4000-8000-0000000000aa";
/** Synthetic one-time token. */
const ONCE = "CANARYonce0Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz3SYNTHETIC";
const LINK = `https://synthetic-host.tail0000.ts.net:10000/auth?once=${ONCE}`;

interface Boot {
  daemon: DaemonHandle;
  driver: FakeDriver;
  store: SqliteStore;
  owner: DaemonClient;
  logs: string[];
}

let home: string;
const running: Boot[] = [];

afterEach(async () => {
  for (const b of running.splice(0)) {
    await b.daemon.stop().catch(() => undefined);
    b.store.close();
  }
  if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function addSession(): void {
  const projectDir = join(home, "proj");
  mkdirSync(projectDir, { recursive: true });
  const dir = join(home, ".claude", "projects", encodeDirName(projectDir));
  mkdirSync(dir, { recursive: true });
  const entries = buildEntries(
    { cwd: projectDir, customTitle: "Painel", turns: [{ role: "user", text: "synthetic first prompt" }] },
    SESSION_ID,
  );
  const file = join(dir, `${SESSION_ID}.jsonl`);
  writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(file, old, old);
}

async function boot(assistant: Record<string, unknown> = {}): Promise<Boot> {
  const logs: string[] = [];
  const logger: Logger = {
    debug: (o, m) => void logs.push(JSON.stringify([o, m])),
    info: (o, m) => void logs.push(JSON.stringify([o, m])),
    warn: (o, m) => void logs.push(JSON.stringify([o, m])),
    error: (o, m) => void logs.push(JSON.stringify([o, m])),
  };
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      policy: { humanGate: "dialog" },
      assistant: { enabled: true, runner: { command: "/bin/true" }, notify: { wake: "relay" }, ...assistant },
    }),
  );
  const seedPaths = resolveDaemonPaths({ homeDir: home });
  await saveApprovedConfig(approvedConfigPath(home), await loadDaemonConfig(seedPaths));
  const driver = new FakeDriver();
  const store = new SqliteStore(join(home, "wa.sqlite"));
  const noRun: ClaudeRunner = {
    run: async () => {
      throw new Error("no model run is expected in these tests");
    },
  };
  const daemon = await startDaemon({
    homeDir: home,
    userHome: home,
    driver,
    store,
    logger,
    humanPresence: approvingPresence(),
    macDialog: true,
    mcpLaunch: { command: "/bin/true", args: [] },
    assistantParts: (base) => ({ ...base, createRunner: () => noRun }),
  });
  driver.setState("connected", { accountJid: SELF_JID, accountName: "Alice" });
  const b: Boot = { daemon, driver, store, owner: new DaemonClient({ homeDir: home, actor: "cli" }), logs };
  running.push(b);
  return b;
}

async function stop(b: Boot): Promise<void> {
  await b.daemon.stop();
  b.store.close();
  running.splice(running.indexOf(b), 1);
}

type Reply = { accepted: boolean; reason?: string; detail?: string; ttlSec?: number };
const sendLink = (b: Boot, text: string, ttlSec?: number) =>
  b.owner.callModule<Reply>("agentNotifySecretLink", {
    session: SESSION_ID,
    text,
    ...(ttlSec !== undefined ? { ttlSec } : {}),
  });

const sentTexts = (b: Boot) =>
  b.driver.callsTo("sendText").map((c) => ({
    jid: String(c.args[0]),
    text: String(c.args[1]),
    opts: c.args[2] as Record<string, unknown>,
  }));
const deletions = (b: Boot) => b.driver.callsTo("deleteMessage");

/** Every regular file under `dir` (sockets and the session transcript fixtures aside), recursively. */
function homeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === ".claude" || name === "proj") continue;
    const path = join(dir, name);
    const info = statSync(path);
    if (info.isDirectory()) out.push(...homeFiles(path));
    else if (info.isFile()) out.push(path);
  }
  return out;
}

const fileHolds = (path: string, needle: string): boolean => readFileSync(path).includes(Buffer.from(needle));

describe("temporary secret link (in process, fakes only)", () => {
  it("Given a link on a tailnet host, when the session sends it, then the owner chat gets it unredacted, with no preview, and it is deleted for everyone after the ttl", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "wa-secret-link-")));
    addSession();
    const b = await boot();

    const reply = await sendLink(b, `Painel pronto: ${LINK}`, 1);

    expect(reply).toMatchObject({ accepted: true, ttlSec: 1 });
    const [sent] = sentTexts(b);
    expect(sent?.jid).toBe(SELF_JID);
    expect(sent?.text).toBe(`Painel pronto: ${LINK}`);
    expect(sent?.opts).toMatchObject({ noLinkPreview: true });
    expect(deletions(b)).toHaveLength(0);

    await waitUntil(() => deletions(b)[0], "the deletion for everyone", 6000);
    const call = deletions(b)[0];
    expect(call?.args[0]).toBe(SELF_JID);
    expect((call?.args[1] as { id: string } | undefined)?.id).toBe(sent?.opts.messageId);
    expect(call?.args[2]).toBe(true);
    const row = b.store.getEphemeralSecret(SELF_JID, String(sent?.opts.messageId));
    expect(row?.state).toBe("deleted");
  });

  it("Given a link, when everything the daemon wrote is scanned (databases, logs, spool files, audit, reply), then the token is nowhere", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "wa-secret-link-")));
    addSession();
    const b = await boot();

    const reply = await sendLink(b, `Painel pronto: ${LINK}`, 1);
    const [sent] = sentTexts(b);
    // The echo of the message comes back from WhatsApp.
    b.driver.emit({
      type: "messages_upsert",
      messages: [
        {
          id: String(sent?.opts.messageId),
          chatJid: SELF_JID,
          senderJid: SELF_JID,
          senderName: null,
          fromMe: true,
          timestamp: Date.now(),
          kind: "text",
          text: sent?.text ?? null,
          quotedMessageId: null,
          forwarded: false,
          media: null,
          starred: false,
          edited: false,
          deleted: false,
          reactions: {},
        },
      ],
      history: false,
    });
    await waitUntil(() => deletions(b)[0], "the deletion for everyone", 6000);

    expect(b.store.getMessage(SELF_JID, String(sent?.opts.messageId))).toBeNull();
    const main = dumpDatabase((b.store as unknown as { db: Parameters<typeof dumpDatabase>[0] }).db);
    expect(main).not.toContain(ONCE);
    const agentDb = openDatabase(join(b.daemon.paths.stateDir, "agent.sqlite"), { purpose: DbPurpose.Agent });
    try {
      expect(dumpDatabase(agentDb)).not.toContain(ONCE);
      // What feeds "what this session sent the owner" holds only the placeholder.
      const notice = new SqliteNotifyStore(agentDb).latestForSession(SESSION_ID, 0);
      expect(notice?.text).toBe("[temporary message with a link, deleted]");
    } finally {
      agentDb.close();
    }
    expect(JSON.stringify(b.store.listAudit(200))).not.toContain(ONCE);
    const audits = b.store.listAudit(200).filter((a) => a.action.startsWith("secret_link"));
    expect(audits.map((a) => a.action)).toEqual(
      expect.arrayContaining(["secret_link_sent", "secret_link_deleted"]),
    );
    const sentAudit = audits.find((a) => a.action === "secret_link_sent");
    expect(sentAudit?.detail).toContain("hosts=synthetic-host.tail0000.ts.net");
    expect(sentAudit?.detail).toContain("ttl=1");
    expect(b.logs.join("\n")).not.toContain(ONCE);
    expect(JSON.stringify(reply)).not.toContain(ONCE);
    // Every file the daemon wrote (databases with their WAL, logs, spools), read as bytes.
    const files = homeFiles(home);
    expect(files.some((path) => path.endsWith("wa.sqlite"))).toBe(true);
    for (const path of files) expect(fileHolds(path, ONCE), path).toBe(false);
  });

  it("Given the file scan, when a text goes through the ordinary path, then the same scan DOES find it (the scan is not blind)", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "wa-secret-link-")));
    addSession();
    const b = await boot();

    await b.daemon.service.sendSelfText({ text: `Painel pronto: ${LINK}`, messageId: "3EB0CONTROL0001" });

    expect(homeFiles(home).some((path) => fileHolds(path, ONCE))).toBe(true);
  });

  it("Given a host outside the list, when the session sends it, then nothing leaves and the reply says why", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "wa-secret-link-")));
    addSession();
    const b = await boot();

    const reply = await sendLink(b, `https://evil.example/auth?once=${ONCE}`);

    expect(reply).toMatchObject({ accepted: false, reason: "secret_link_host_not_allowed" });
    expect(sentTexts(b)).toHaveLength(0);
    const denied = b.store.listAudit(100).find((a) => a.action === "secret_link_denied");
    expect(denied?.outcome).toBe("denied");
    expect(JSON.stringify(b.store.listAudit(100))).not.toContain(ONCE);
  });

  it("Given a host the owner added to assistant.notify.secretLink.allowedHosts, when sent, then it goes out", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "wa-secret-link-")));
    addSession();
    const b = await boot({ notify: { wake: "relay", secretLink: { allowedHosts: ["panel.example.test"] } } });

    expect(await sendLink(b, "https://panel.example.test/auth?once=abc")).toMatchObject({ accepted: true });
    expect(await sendLink(b, `${LINK}`)).toMatchObject({
      accepted: false,
      reason: "secret_link_host_not_allowed",
    });
  });

  it("Given the feature turned off in the configuration, when sent, then it is refused", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "wa-secret-link-")));
    addSession();
    const b = await boot({ notify: { wake: "relay", secretLink: { enabled: false } } });
    expect(await sendLink(b, LINK)).toMatchObject({ accepted: false, reason: "secret_link_disabled" });
    expect(sentTexts(b)).toHaveLength(0);
  });

  it("Given a session id the daemon does not know, when sent, then nothing leaves", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "wa-secret-link-")));
    addSession();
    const b = await boot();
    await expect(
      b.owner.callModule("agentNotifySecretLink", {
        session: "00000000-0000-4000-8000-000000000000",
        text: LINK,
      }),
    ).rejects.toThrow();
    expect(sentTexts(b)).toHaveLength(0);
  });

  it("Given a restart before the ttl, when the new daemon starts over the same database, then it still deletes the message at the right time", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "wa-secret-link-")));
    addSession();
    const first = await boot();
    await sendLink(first, `Painel pronto: ${LINK}`, 3);
    const messageId = String(sentTexts(first)[0]?.opts.messageId);
    expect(first.store.getEphemeralSecret(SELF_JID, messageId)?.state).toBe("pending");

    await stop(first);
    expect(deletions(first)).toHaveLength(0);
    const second = await boot();

    expect(deletions(second)).toHaveLength(0);
    await waitUntil(() => deletions(second)[0], "the deletion after the restart", 8000);
    expect((deletions(second)[0]?.args[1] as { id: string } | undefined)?.id).toBe(messageId);
    expect(second.store.getEphemeralSecret(SELF_JID, messageId)?.state).toBe("deleted");
  });

  it("Given a restart after the ttl has passed, when the new daemon connects, then the overdue message is deleted right away", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "wa-secret-link-")));
    addSession();
    const first = await boot();
    await sendLink(first, `Painel pronto: ${LINK}`, 1);
    const messageId = String(sentTexts(first)[0]?.opts.messageId);
    await stop(first);
    // Still pending in the ledger: the first daemon went away before it could delete it.
    const probe = new SqliteStore(join(home, "wa.sqlite"));
    const pending = probe.getEphemeralSecret(SELF_JID, messageId)?.state;
    probe.close();
    expect(pending).toBe("pending");
    await new Promise((resolve) => setTimeout(resolve, 1200));

    const second = await boot();

    await waitUntil(() => deletions(second)[0], "the overdue deletion", 6000);
    expect(second.store.getEphemeralSecret(SELF_JID, messageId)?.state).toBe("deleted");
  });

  it("Given the deletion failing, when the first attempt fails, then the ledger keeps it pending with an error audit and no link in it", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "wa-secret-link-")));
    addSession();
    const b = await boot();
    const failing = b.driver as FakeDriver & { deleteMessage: FakeDriver["deleteMessage"] };
    failing.deleteMessage = async () => {
      throw new Error("whatsapp refused");
    };

    await sendLink(b, `Painel pronto: ${LINK}`, 1);
    const messageId = String(sentTexts(b)[0]?.opts.messageId);

    // The first attempt fails at once; the retry delays are real, so only the first failure is awaited here.
    await waitUntil(
      () => b.store.getEphemeralSecret(SELF_JID, messageId)?.attempts,
      "the first failed attempt",
      6000,
    );
    expect(b.store.getEphemeralSecret(SELF_JID, messageId)).toMatchObject({ state: "pending", attempts: 1 });
    const failed = b.store.listAudit(100).find((a) => a.action === "secret_link_delete_failed");
    expect(failed).toMatchObject({ outcome: "error" });
    expect(JSON.stringify(b.store.listAudit(100))).not.toContain(ONCE);
  });
});

describe("temporary secret link: the ordinary text path is untouched", () => {
  it("Given the same link sent as an ordinary final report, when relayed, then it is STILL redacted (the exception is only for the new kind)", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "wa-secret-link-")));
    addSession();
    const b = await boot();

    const reply = await b.owner.callModule<{ accepted: boolean }>("agentNotifyLocal", {
      kind: "final_report",
      text: `Painel pronto: ${LINK}`,
      session: SESSION_ID,
    });
    expect(reply.accepted).toBe(true);
    const relayed = await waitUntil(() => sentTexts(b).find((m) => m.text.includes("Painel")), "the relay");
    expect(relayed.text).toContain("[redacted:");
    expect(relayed.text).not.toContain(ONCE);
  });
});
