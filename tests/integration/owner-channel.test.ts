/**
 * Owner channel end to end in process: real daemon (`startDaemon`), FakeDriver, the `WaService` and the real
 * screen chain, and a fake provider connected to the real socket in a short temporary folder. Synthetic data.
 */
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ClaudeRunner, ClaudeRunResult } from "../../src/core/agent-ports.js";
import type { Message } from "../../src/core/types.js";
import { approvedConfigPath, saveApprovedConfig } from "../../src/daemon/approved-config.js";
import { loadDaemonConfig } from "../../src/daemon/config.js";
import { type DaemonHandle, startDaemon } from "../../src/daemon/main.js";
import { resolveDaemonPaths } from "../../src/daemon/paths.js";
import type { Logger } from "../../src/service/ports.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeDriver } from "../helpers/fake-driver.js";
import { FakeSeedKeychain } from "../helpers/fake-keychain.js";
import { FakeVault } from "../helpers/fake-vault-link.js";
import { FakeProvider } from "../helpers/owner-channel-client.js";
import { waitUntil } from "../helpers/wait.js";

const SELF_JID = "5511900000000@s.whatsapp.net";
/** Never a real code. */
const CODE = "739104";

/** Everything the model received: the owner's code must never be here. */
const modelPrompts: string[] = [];
const quietRunner: ClaudeRunner = {
  run: async (req) => {
    modelPrompts.push(req.prompt);
    return {
      ok: true,
      text: "ok",
      sessionId: req.sessionId,
      numTurns: 1,
      costUsdDelta: 0,
      costUsdTotal: 0,
      permissionDenials: [],
    } as ClaudeRunResult;
  },
};

const OPEN = {
  kind: "approval_code",
  title: "Allow sending on Teams",
  lines: ["Destino: 1:1 chat with Alice Example"],
  authenticatorItem: "teams",
  ttlSeconds: 600,
};

interface Env {
  home: string;
  socketDir: string;
  socketPath: string;
  driver: FakeDriver;
  daemon: DaemonHandle;
  logs: string[];
}

let env: Env | undefined;
const providers: FakeProvider[] = [];
let counter = 0;

afterEach(async () => {
  for (const provider of providers.splice(0)) provider.close();
  await env?.daemon.stop();
  if (env) {
    rmSync(env.home, { recursive: true, force: true });
    rmSync(env.socketDir, { recursive: true, force: true });
  }
  env = undefined;
});

async function boot(options: { withSocket?: boolean; vault?: FakeVault } = {}): Promise<Env> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "wa-oc-")));
  const socketDir = mkdtempSync(join(tmpdir(), "oc-"));
  const socketPath = join(socketDir, "o.sock");
  const paths = resolveDaemonPaths({ homeDir: home });
  const disk = { enabled: true, runner: { command: "/bin/true" }, trigger: { coalesceWindowMs: 0 } };
  writeFileSync(join(home, "config.json"), JSON.stringify({ policy: {}, assistant: disk }));
  await saveApprovedConfig(approvedConfigPath(home), await loadDaemonConfig(paths));
  const driver = new FakeDriver();
  const logs: string[] = [];
  const write = (obj: object | string, msg?: string) => logs.push(JSON.stringify([obj, msg]));
  const logger: Logger = { debug: write, info: write, warn: write, error: write };
  const daemon = await startDaemon({
    homeDir: home,
    userHome: home,
    driver,
    store: new SqliteStore(join(home, "messages.sqlite")),
    logger,
    keychain: new FakeSeedKeychain(Buffer.from("owner-channel-seed-1", "ascii")),
    mcpLaunch: { command: "/bin/true", args: [] },
    macDialog: false,
    assistantParts: (base) => ({ ...base, createRunner: () => quietRunner }),
    ...(options.withSocket === false ? {} : { ownerChannelSocket: socketPath }),
    ...(options.vault ? { vaultConnector: options.vault.connector } : {}),
  });
  driver.setState("connected", { accountJid: SELF_JID, accountName: "Alice" });
  env = { home, socketDir, socketPath, driver, daemon, logs };
  return env;
}

function ownerMessage(text: string): Omit<Message, "seq"> {
  counter += 1;
  return {
    id: `OC${counter}`,
    chatJid: SELF_JID,
    senderJid: SELF_JID,
    senderName: null,
    fromMe: true,
    timestamp: Date.now() + 1_000,
    kind: "text",
    text,
    quotedMessageId: null,
    forwarded: false,
    media: null,
    starred: false,
    edited: false,
    deleted: false,
    reactions: {},
  };
}

const deliver = (e: Env, text: string): Omit<Message, "seq"> => {
  const message = ownerMessage(text);
  e.driver.emit({ type: "messages_upsert", messages: [message], history: false });
  return message;
};
const sent = (e: Env): string[] => e.driver.callsTo("sendText").map((c) => String(c.args[1]));

async function connectProvider(e: Env, id = "teams", label = "Teams"): Promise<FakeProvider> {
  await waitUntil(() => existsSync(e.socketPath), "socket created");
  const provider = await FakeProvider.connect(e.socketPath);
  providers.push(provider);
  const hello = await provider.hello(id, label);
  expect(hello.result).toMatchObject({ channelReady: true });
  return provider;
}

async function open(e: Env, provider: FakeProvider): Promise<{ requestId: string; shortCode: string }> {
  const before = sent(e).length;
  const reply = await provider.call("open_request", OPEN);
  expect(reply.ok).toBe(true);
  await waitUntil(() => sent(e).length > before, "frame sent to the owner");
  return reply.result as { requestId: string; shortCode: string };
}

function filesContaining(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, name.name);
      if (name.isDirectory()) walk(full);
      else if (name.isFile() && readFileSync(full).includes(Buffer.from(needle))) hits.push(full);
    }
  };
  walk(dir);
  return hits;
}

describe("owner channel, real daemon", () => {
  it("Given a running assistant, When a provider opens a request and the owner answers, Then the frame is fixed text, only the provider gets the code, and no file, log or reply holds it", async () => {
    const e = await boot();
    const provider = await connectProvider(e);
    const opened = await open(e, provider);
    const frame = sent(e).at(-1) as string;
    expect(frame).toContain(
      `Request ${opened.shortCode} from a program on your Mac that identifies itself as: Teams (teams)`,
    );
    expect(frame).toContain("Allow sending on Teams");

    deliver(e, CODE);
    const event = await provider.event("code");
    expect(event).toEqual({ type: "code", requestId: opened.requestId, code: CODE });
    await waitUntil(
      () => e.driver.callsTo("deleteMessage").length === 1,
      "the owner's answer deleted from WhatsApp",
    );
    expect((await provider.call("verdict", { requestId: opened.requestId, outcome: "accepted" })).ok).toBe(
      true,
    );
    await waitUntil(() => sent(e).some((t) => /approved/.test(t)), "approval told");

    expect(sent(e).join("\n")).not.toContain(CODE);
    expect(e.logs.join("\n")).not.toContain(CODE);
    expect(modelPrompts.join("\n")).not.toContain(CODE);
    expect(filesContaining(e.home, CODE)).toEqual([]);
  });

  it("Given two providers with open requests, When the owner sends bare digits, Then they are deleted, go to nobody and the owner is asked again; the short code then reaches the right one", async () => {
    const e = await boot();
    const teams = await connectProvider(e);
    const other = await connectProvider(e, "other-tool", "Other");
    const first = await open(e, teams);
    const second = await open(e, other);
    expect(sent(e).at(-1)).toContain("There are 2 open requests");

    deliver(e, CODE);
    await waitUntil(
      () => sent(e).some((t) => /I deleted your reply without using it/.test(t)),
      "ambiguity told",
    );
    expect(teams.events).toEqual([]);
    expect(other.events).toEqual([]);

    deliver(e, `${second.shortCode} ${CODE}`);
    expect(await other.event("code")).toMatchObject({ requestId: second.requestId, code: CODE });
    expect(teams.events).toEqual([]);
    expect(first.shortCode).not.toBe(second.shortCode);
    expect(filesContaining(e.home, CODE)).toEqual([]);
  });

  it("Given an open request, When the owner sends /cancel, Then the provider gets denied", async () => {
    const e = await boot();
    const provider = await connectProvider(e);
    const opened = await open(e, provider);
    deliver(e, "/cancel");
    expect(await provider.event("denied")).toEqual({ type: "denied", requestId: opened.requestId });
  });

  it("Given an open request, When the owner refuses with the deny word, Then the provider gets denied and the owner a fixed text", async () => {
    const e = await boot();
    const provider = await connectProvider(e);
    const opened = await open(e, provider);
    deliver(e, "deny");
    expect(await provider.event("denied")).toEqual({ type: "denied", requestId: opened.requestId });
    await waitUntil(() => sent(e).some((t) => /denied/.test(t)), "denial told");
  });

  it("Given a request that was just refused, When the owner sends the bare digits, Then they never reach the model and the short code gets the closed-request text", async () => {
    const e = await boot();
    const provider = await connectProvider(e);
    const opened = await open(e, provider);
    /** Another fictional code, to tell what the chat keeps apart from what the screen claims. */
    const claimed = "582017";
    deliver(e, "deny");
    await provider.event("denied");
    const sentBefore = sent(e).length;
    deliver(e, CODE);
    await waitUntil(() => sent(e).length > sentBefore, "lone code notice");
    deliver(e, `${opened.shortCode} ${claimed}`);
    await waitUntil(() => sent(e).some((t) => /was already closed/.test(t)), "closed request text");
    expect(provider.events.filter((event) => event.type === "code")).toEqual([]);
    for (const code of [CODE, claimed]) {
      expect(modelPrompts.join("\n")).not.toContain(code);
      expect(e.logs.join("\n")).not.toContain(code);
      expect(sent(e).join("\n")).not.toContain(code);
    }
    // A lone code with no open request stays in the chat (messages table), by design.
    const hits = filesContaining(e.home, CODE).map((file) => file.slice(e.home.length));
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((file) => file.startsWith("/messages.sqlite"))).toBe(true);
    // What came with the short code of the closed request was claimed: it is in no file.
    expect(filesContaining(e.home, claimed)).toEqual([]);
  });

  it("Given connected providers, When the daemon stops, Then they get channel_closed and the socket is gone", async () => {
    const e = await boot();
    const provider = await connectProvider(e);
    await open(e, provider);
    await e.daemon.stop();
    expect(await provider.event("channel_closed")).toEqual({
      type: "channel_closed",
      reason: "assistant_stopped",
    });
    expect(existsSync(e.socketPath)).toBe(false);
  });

  it("Given no socket option (the test default), When the daemon starts, Then nothing listens", async () => {
    const e = await boot({ withSocket: false });
    expect(existsSync(e.socketPath)).toBe(false);
  });
});

describe("owner channel with the vault on, real daemon", () => {
  async function withVaultRequest(): Promise<{ e: Env; vault: FakeVault }> {
    const vault = new FakeVault();
    const e = await boot({ vault });
    await waitUntil(() => vault.callsTo("subscribe").length === 1, "vault subscribed");
    const before = sent(e).length;
    vault.announce(vault.request({ shortCode: "KQE", expiresAt: Date.now() + 600_000 }));
    await waitUntil(() => sent(e).length > before, "vault frame sent");
    return { e, vault };
  }

  it("Given only a vault request open, When the owner sends bare digits, Then they still go to the vault as before", async () => {
    const { e, vault } = await withVaultRequest();
    deliver(e, CODE);
    await waitUntil(() => vault.callsTo("approve").length === 1, "vault approve");
    expect(vault.callsTo("approve")[0]?.params).toMatchObject({ shortCode: "KQE" });
  });

  it("Given a vault request and a channel request open, When the owner sends bare digits, Then they go to nobody and the owner is asked for the short code", async () => {
    const { e, vault } = await withVaultRequest();
    const provider = await connectProvider(e);
    const opened = await open(e, provider);
    expect(sent(e).at(-1)).toContain("There are 2 open requests");
    deliver(e, CODE);
    await waitUntil(
      () => sent(e).some((t) => /I deleted your reply without using it/.test(t)),
      "ambiguity told",
    );
    expect(sent(e).find((t) => /I deleted your reply without using it/.test(t))).toContain("KQE");
    expect(vault.callsTo("approve")).toEqual([]);
    expect(provider.events).toEqual([]);

    deliver(e, `KQE ${CODE}`);
    await waitUntil(() => vault.callsTo("approve").length === 1, "vault approve with its short code");
    expect(provider.events).toEqual([]);

    deliver(e, `${opened.shortCode} ${CODE}`);
    expect(await provider.event("code")).toEqual({ type: "code", requestId: opened.requestId, code: CODE });
    expect(vault.callsTo("approve")).toHaveLength(1);
    expect(e.logs.join("\n")).not.toContain(CODE);
    expect(filesContaining(e.home, CODE)).toEqual([]);
  });
});
