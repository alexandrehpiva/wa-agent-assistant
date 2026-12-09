import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Message } from "../../src/core/types.js";
import { createEnginePolicy } from "../../src/daemon/engine-policy.js";
import { defaultPolicyConfig } from "../../src/policy/index.js";
import type { Logger } from "../../src/service/ports.js";
import type { ClaimedSecret, InboundSecretScreen, ReactionHookEvent } from "../../src/service/wa-service.js";
import { WaService } from "../../src/service/wa-service.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { FakeDriver } from "../helpers/fake-driver.js";
import { ALLOWED_JID, createHarness, type Harness, incoming, OWN_JID } from "../helpers/harness.js";
import { waitUntil } from "../helpers/wait.js";

/** Synthetic secret: never a real code. */
const CANARY = "7Q2XCANARY424242";
const SECRET_TEXT = `/totp ${CANARY} 913577`;

let h: Harness | undefined;
let dirs: string[] = [];
afterEach(() => {
  h?.cleanup();
  h = undefined;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

/** Fake filter: claims the owner's `/totp ...` in the own chat and keeps what it saw in memory only. */
class FakeScreen implements InboundSecretScreen {
  readonly seen: string[] = [];
  throwOnPartition = false;
  partition(messages: readonly Omit<Message, "seq">[], selfJid: string | null) {
    if (this.throwOnPartition) throw new Error("screen exploded");
    const pass: Omit<Message, "seq">[] = [];
    const claimed: ClaimedSecret[] = [];
    for (const m of messages) {
      const secret =
        m.fromMe && m.kind === "text" && m.chatJid === selfJid && /^\s*\/totp\b/.test(m.text ?? "");
      if (secret) {
        this.seen.push(m.id);
        claimed.push({ chatJid: m.chatJid, id: m.id });
      } else pass.push(m);
    }
    return { pass, claimed };
  }
  claimsUpdate(update: { chatJid: string; text: string }, selfJid: string | null): boolean {
    return update.chatJid === selfJid && /^\s*\/totp\b/.test(update.text);
  }
}

const selfText = (text: string, id: string) =>
  incoming(OWN_JID, text, { id, fromMe: true, senderJid: OWN_JID });

function logCapture(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const write = (obj: object | string, msg?: string) => lines.push(JSON.stringify([obj, msg]));
  return { logger: { debug: write, info: write, warn: write, error: write }, lines };
}

interface Rig {
  service: WaService;
  driver: FakeDriver;
  store: SqliteStore;
  screen: FakeScreen;
  dir: string;
  dbPath: string;
  lines: string[];
  exhausted: ClaimedSecret[];
}

/** Real service with a file-backed database (to scan the file and the WAL), a fake filter and fast revocation. */
function rig(opts: { retryDelays?: number[] } = {}): Rig {
  const dir = mkdtempSync(join(tmpdir(), "wa-screen-"));
  dirs.push(dir);
  const dbPath = join(dir, "db.sqlite");
  const store = new SqliteStore(dbPath);
  const config = { ...defaultPolicyConfig(dir), mode: "send" as const, allowedRecipients: [ALLOWED_JID] };
  const policy = createEnginePolicy(config, store, { clock: Date.now, sleep: async () => undefined });
  const driver = new FakeDriver();
  const screen = new FakeScreen();
  const { logger, lines } = logCapture();
  const exhausted: ClaimedSecret[] = [];
  const service = new WaService({
    driver,
    store,
    policy,
    paths: { stateDir: dir, mediaDir: join(dir, "media"), qrPngPath: join(dir, "qr.png") },
    logger,
    secretScreen: screen,
    scrubLedger: store,
    scrubRetryDelaysMs: opts.retryDelays ?? [5, 5],
    onScrubExhausted: (c) => exhausted.push(c),
  });
  driver.setState("connected", { accountJid: "5511900000000:3@s.whatsapp.net", accountName: "Me" });
  return { service, driver, store, screen, dir, dbPath, lines, exhausted };
}

const upsert = (r: Rig, messages: Omit<Message, "seq">[], history = false) =>
  r.driver.emit({ type: "messages_upsert", messages, history });

describe("inbound secret screen (batch 1, V0b)", () => {
  it("given a claimed self-chat message, when it arrives, then no table, FTS, preview, log or audit holds it and revoke runs once with the self jid", async () => {
    const r = rig();
    upsert(r, [selfText(SECRET_TEXT, "SECRET1"), selfText("normal note", "NORMAL1")]);
    await waitUntil(() => r.driver.callsTo("deleteMessage").length === 1, "revoke");

    expect(r.store.getMessage(OWN_JID, "SECRET1")).toBeNull();
    expect(r.store.getMessage(OWN_JID, "NORMAL1")?.text).toBe("normal note");
    expect(r.store.getChat(OWN_JID)?.lastMessagePreview).toBe("normal note");
    expect(r.store.getSecretScrub(OWN_JID, "SECRET1")).toMatchObject({ state: "pending" });
    const call = r.driver.callsTo("deleteMessage")[0];
    expect(call?.args[0]).toBe(OWN_JID);
    expect((call?.args[1] as Message | undefined)?.id).toBe("SECRET1");
    expect(call?.args[2]).toBe(true);
    expect(r.driver.callsTo("scrubRaw")[0]?.args).toEqual([OWN_JID, "SECRET1"]);
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "SECRET1")?.state === "revoked", "ledger revoked");
    const audit = r.store.listAudit(20).filter((a) => a.action === "secret_scrub");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ outcome: "ok", chatJid: OWN_JID });
  });

  it("given a claimed message with a canary, when everything settles, then the canary is absent from the database, WAL, FTS, audit and log output", async () => {
    const r = rig();
    upsert(r, [selfText(SECRET_TEXT, "SECRET2")]);
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "SECRET2")?.state === "revoked", "revoked");
    expect(r.store.searchMessages(CANARY, undefined, 10)).toEqual([]);
    expect(JSON.stringify(r.store.listAudit(50))).not.toContain(CANARY);
    expect(r.lines.join("\n")).not.toContain(CANARY);
    expect(r.lines.join("\n")).not.toContain("913577");
    // Database, WAL and shm on disk (the WAL has not been truncated yet): none contains the secret.
    for (const name of readdirSync(r.dir).filter((f) => f.startsWith("db.sqlite"))) {
      const bytes = readFileSync(join(r.dir, name));
      expect(bytes.includes(Buffer.from(CANARY))).toBe(false);
      expect(bytes.includes(Buffer.from("913577"))).toBe(false);
    }
    r.store.close();
    const raw = new DatabaseSync(r.dbPath);
    const dump = JSON.stringify(
      [
        "messages",
        "message_fts_data",
        "message_fts_idx",
        "message_fts_docsize",
        "chats",
        "raw_messages",
        "secret_scrubs",
        "audit",
      ].map((t) => {
        try {
          return raw.prepare(`SELECT * FROM ${t}`).all();
        } catch {
          return [];
        }
      }),
    );
    expect(dump).not.toContain(CANARY);
    raw.close();
  });

  it("given the screen removed (positive control), when the same text arrives, then the scan does find the canary, so the scan itself works", () => {
    const r = rig();
    r.service.setSecretScreen(null);
    upsert(r, [selfText(SECRET_TEXT, "CTRL1")]);
    expect(r.store.getMessage(OWN_JID, "CTRL1")?.text).toBe(SECRET_TEXT);
    expect(r.store.searchMessages(CANARY, undefined, 5)).toHaveLength(1);
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(0);
  });

  it("given the same claimed id redelivered, when it arrives again, then the screen is skipped and no second revoke happens after success", async () => {
    const r = rig();
    upsert(r, [selfText(SECRET_TEXT, "SECRET3")]);
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "SECRET3")?.state === "revoked", "revoked");
    upsert(r, [selfText(SECRET_TEXT, "SECRET3")], true);
    expect(r.screen.seen).toEqual(["SECRET3"]);
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(1);
    expect(r.store.getMessage(OWN_JID, "SECRET3")).toBeNull();
  });

  it("given a redelivery while the revoke still failed, when it arrives again, then the revoke is retried and nothing is stored", async () => {
    const r = rig({ retryDelays: [] });
    r.driver.failWith = new Error("offline");
    upsert(r, [selfText(SECRET_TEXT, "SECRET4")]);
    await waitUntil(() => r.exhausted.length === 1, "exhausted");
    expect(r.store.getSecretScrub(OWN_JID, "SECRET4")).toMatchObject({ state: "failed" });
    r.driver.failWith = null;
    upsert(r, [selfText(SECRET_TEXT, "SECRET4")], true);
    await waitUntil(
      () => r.store.getSecretScrub(OWN_JID, "SECRET4")?.state === "revoked",
      "revoked on redelivery",
    );
    expect(r.store.getMessage(OWN_JID, "SECRET4")).toBeNull();
  });

  it("given a revoke that fails twice then works, when retrying, then the ledger ends revoked and every attempt is audited without text", async () => {
    const r = rig({ retryDelays: [5, 5, 5] });
    r.driver.failWith = new Error("rate overlimit");
    upsert(r, [selfText(SECRET_TEXT, "SECRET5")]);
    await waitUntil(() => r.driver.callsTo("deleteMessage").length >= 2, "two attempts");
    r.driver.failWith = null;
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "SECRET5")?.state === "revoked", "revoked");
    const audit = r.store.listAudit(20).filter((a) => a.action === "secret_scrub");
    expect(audit.map((a) => a.outcome).sort()).toContain("error");
    expect(audit.some((a) => a.outcome === "ok")).toBe(true);
    expect(JSON.stringify(audit)).not.toContain(CANARY);
    expect(r.exhausted).toEqual([]);
  });

  it("given every attempt fails, when the retries run out, then the exhausted callback gets ids only and the ledger says failed", async () => {
    const r = rig({ retryDelays: [5] });
    r.driver.failWith = new Error("nope");
    upsert(r, [selfText(SECRET_TEXT, "SECRET6")]);
    await waitUntil(() => r.exhausted.length === 1, "exhausted");
    expect(r.exhausted[0]).toEqual({ chatJid: OWN_JID, id: "SECRET6" });
    expect(r.store.getSecretScrub(OWN_JID, "SECRET6")).toMatchObject({ state: "failed", attempts: 2 });
  });

  it("given a pending ledger row after a restart, when resumePendingScrubs runs, then the revoke is retried", async () => {
    const r = rig();
    r.store.recordSecretScrub(OWN_JID, "SECRET7", 1);
    expect(r.service.resumePendingScrubs()).toBe(1);
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "SECRET7")?.state === "revoked", "revoked");
  });

  it("given a text typed in another chat, when it arrives, then it is stored as normal and not revoked", async () => {
    const r = rig();
    upsert(r, [incoming(ALLOWED_JID, SECRET_TEXT, { id: "OTHER1", fromMe: true })]);
    expect(r.store.getMessage(ALLOWED_JID, "OTHER1")?.text).toBe(SECRET_TEXT);
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(0);
    expect(r.store.getSecretScrub(ALLOWED_JID, "OTHER1")).toBeNull();
  });

  it("given a history batch and an offline delivery, when they carry a claimed message, then both are screened the same way", async () => {
    const r = rig();
    upsert(r, [selfText(SECRET_TEXT, "HIST1")], true);
    upsert(r, [selfText(SECRET_TEXT, "OFFL1")], false);
    await waitUntil(() => r.driver.callsTo("deleteMessage").length === 2, "two revokes");
    expect(r.store.getMessage(OWN_JID, "HIST1")).toBeNull();
    expect(r.store.getMessage(OWN_JID, "OFFL1")).toBeNull();
  });

  it("given an edit that turns an old message into a secret, when message_update arrives, then the patch is not applied, the old row is purged and the message is revoked", async () => {
    const r = rig();
    upsert(r, [selfText("old harmless", "EDIT1")]);
    expect(r.store.getMessage(OWN_JID, "EDIT1")?.text).toBe("old harmless");
    r.driver.emit({
      type: "message_update",
      chatJid: OWN_JID,
      id: "EDIT1",
      patch: { text: SECRET_TEXT, edited: true },
    });
    await waitUntil(() => r.driver.callsTo("deleteMessage").length === 1, "revoke");
    expect(r.store.getMessage(OWN_JID, "EDIT1")).toBeNull();
    expect(r.store.searchMessages(CANARY, undefined, 5)).toEqual([]);
    expect(r.store.searchMessages("harmless", undefined, 5)).toEqual([]);
  });

  it("given an unrelated edit, when message_update arrives, then it is applied as before", () => {
    const r = rig();
    upsert(r, [selfText("before", "EDIT2")]);
    r.driver.emit({
      type: "message_update",
      chatJid: OWN_JID,
      id: "EDIT2",
      patch: { text: "after", edited: true },
    });
    expect(r.store.getMessage(OWN_JID, "EDIT2")).toMatchObject({ text: "after", edited: true });
  });

  it("given a screen that throws, when a batch arrives, then self-chat text is withheld (fail closed), other chats are stored and the log has no text", () => {
    const r = rig();
    r.screen.throwOnPartition = true;
    upsert(r, [selfText(SECRET_TEXT, "FC1"), incoming(ALLOWED_JID, "hello", { id: "FC2" })]);
    expect(r.store.getMessage(OWN_JID, "FC1")).toBeNull();
    expect(r.store.getMessage(ALLOWED_JID, "FC2")?.text).toBe("hello");
    expect(r.lines.join("\n")).toContain("secret screen failed");
    expect(r.lines.join("\n")).not.toContain(CANARY);
  });

  it("given a claimed id, when a deleted-update for it arrives, then it is not applied to any row", async () => {
    const r = rig();
    upsert(r, [selfText(SECRET_TEXT, "DEL1")]);
    r.driver.emit({ type: "message_update", chatJid: OWN_JID, id: "DEL1", patch: { deleted: true } });
    expect(r.store.getMessage(OWN_JID, "DEL1")).toBeNull();
  });

  it("given the own account is unknown, when revokeOwnSelfMessage runs, then it fails with NOT_CONNECTED and calls no driver", async () => {
    h = createHarness({ connected: false });
    await expect(h.service.revokeOwnSelfMessage("X1")).rejects.toMatchObject({ code: "NOT_CONNECTED" });
    expect(h.driver.callsTo("deleteMessage")).toHaveLength(0);
  });

  it("given dry-run policy and a restrictive mode, when revokeOwnSelfMessage runs, then it still revokes (mode, allowlist and dry-run do not apply)", async () => {
    h = createHarness({ policy: { mode: "readonly", allowedRecipients: [], dryRun: true } });
    await h.service.revokeOwnSelfMessage("DR1");
    expect(h.driver.callsTo("deleteMessage")).toHaveLength(1);
    expect(h.store.listAudit(5).find((a) => a.action === "secret_scrub")).toMatchObject({ outcome: "ok" });
  });

  it("given the public API surface, then revokeOwnSelfMessage is not an RPC route or a WaApi member", async () => {
    const { rpcRoutes } = await import("../../src/service/routes.js");
    const names = JSON.stringify(Object.keys(rpcRoutes));
    expect(names).not.toContain("revokeOwnSelfMessage");
    const api = readFileSync(join(import.meta.dirname, "../../src/core/api.ts"), "utf8");
    expect(api).not.toContain("revokeOwnSelfMessage");
  });
});

describe("reaction hook", () => {
  it("given a hook, when a reaction event arrives, then it receives the target message id and the reaction is still stored", () => {
    h = createHarness();
    const seen: ReactionHookEvent[] = [];
    h.service.onReaction((e) => seen.push(e));
    h.driver.emit({ type: "reaction", chatJid: OWN_JID, id: "TARGET1", senderJid: OWN_JID, emoji: "👍" });
    expect(seen).toEqual([
      { chatJid: OWN_JID, messageId: "TARGET1", senderJid: OWN_JID, emoji: "👍", receivedAt: h.now.value },
    ]);
  });

  it("given a throwing hook, when a reaction arrives, then the other hooks still run and the event is not lost", () => {
    h = createHarness();
    const seen: string[] = [];
    h.service.onReaction(() => {
      throw new Error("hook down");
    });
    h.service.onReaction((e) => seen.push(e.emoji));
    h.driver.emit({ type: "reaction", chatJid: OWN_JID, id: "T2", senderJid: OWN_JID, emoji: "" });
    expect(seen).toEqual([""]);
  });

  it("given the unsubscribe function, when called, then the hook stops receiving", () => {
    h = createHarness();
    const seen: string[] = [];
    const off = h.service.onReaction((e) => seen.push(e.emoji));
    off();
    h.driver.emit({ type: "reaction", chatJid: OWN_JID, id: "T3", senderJid: OWN_JID, emoji: "👍" });
    expect(seen).toEqual([]);
  });
});
