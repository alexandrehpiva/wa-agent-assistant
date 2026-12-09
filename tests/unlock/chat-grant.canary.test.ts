/**
 * Canary: a SYNTHETIC code goes through the whole path (FakeDriver -> WaService -> secrets screen -> gate ->
 * grant -> confirmation) and no SQLite file, log, audit, event, tool result or owner text may contain any part
 * of it. It also covers the "code is deleted from the chat" path: the message is claimed before it is stored and
 * nothing of it is kept. The positive control proves that the scan can fail.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createOwnerVoice, PROMPT_TEMPLATES, PromptSituation } from "../../src/agent/approvals/prompts.js";
import { SqliteAgentStore } from "../../src/agent/store/agent-store.js";
import type { Message } from "../../src/core/types.js";
import { createEnginePolicy } from "../../src/daemon/engine-policy.js";
import { defaultPolicyConfig } from "../../src/policy/index.js";
import { type CodeIntakeEvent, TotpSecretScreen } from "../../src/secrets/secret-screen.js";
import { base32Encode, counterAt, hotp } from "../../src/secrets/totp.js";
import { SqliteTotpStateStore, TotpGate } from "../../src/secrets/totp-gate.js";
import type { Logger } from "../../src/service/ports.js";
import { WaService } from "../../src/service/wa-service.js";
import { SqliteStore } from "../../src/store/sqlite-store.js";
import { createChatGrantService, type GrantRunContext } from "../../src/unlock/chat-grant.js";
import { createUnlockService, type UnlockAuditEvent } from "../../src/unlock/service.js";
import { SqliteUnlockStore } from "../../src/unlock/store.js";
import { createUnlockDescriptor } from "../../src/unlock/unlock-tools.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { FakeDriver } from "../helpers/fake-driver.js";
import { FakeSeedKeychain } from "../helpers/fake-keychain.js";
import { ALLOWED_JID, incoming, OWN_JID } from "../helpers/harness.js";
import { waitUntil } from "../helpers/wait.js";

const SYNTHETIC_SEED = Buffer.from("canary-seed-V13B-007", "ascii");
const MARKER = "CANARYPHRASE-V13B";
const SESSION = "8f3c1d2e-0000-4000-8000-000000000000";
const TOTP_START = 1_800_000_015_000;

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

class RefusingDeleteDriver extends FakeDriver {
  override async deleteMessage(): Promise<void> {
    throw new Error("delete refused");
  }
}

function rig(options: { refuseDelete?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wa-v13b-"));
  dirs.push(dir);
  const store = new SqliteStore(join(dir, "db.sqlite"));
  const agentStore = new SqliteAgentStore({ path: join(dir, "agent.sqlite") });
  const config = { ...defaultPolicyConfig(dir), mode: "send" as const, allowedRecipients: [ALLOWED_JID] };
  const policy = createEnginePolicy(config, store, { clock: Date.now, sleep: async () => undefined });
  const driver = options.refuseDelete ? new RefusingDeleteDriver() : new FakeDriver();
  const lines: string[] = [];
  const write = (obj: object | string, msg?: string) => lines.push(JSON.stringify([obj, msg]));
  const logger: Logger = { debug: write, info: write, warn: write, error: write };
  const clock = new FakeClock(TOTP_START);
  const gate = new TotpGate({
    keychain: new FakeSeedKeychain(SYNTHETIC_SEED),
    store: new SqliteTotpStateStore(agentStore.db),
    clock: () => clock.now(),
    logger,
  });
  gate.markEnrolled(clock.now(), 0);
  const audit: UnlockAuditEvent[] = [];
  const toolResults: unknown[] = [];
  const unlockStore = new SqliteUnlockStore(agentStore.db);
  const unlocks = createUnlockService({
    store: unlockStore,
    clock,
    processes: { pidsFor: () => [] },
    killer: { killGroup: () => undefined },
    confirmGrant: async () => undefined,
    resolveName: () => "train",
    audit: (e) => audit.push(e),
    logger: { info: write, warn: write },
  });
  const voice = createOwnerVoice();
  const ownerTexts: string[] = [];
  const runs = new Map<string, GrantRunContext>([["run-1", { tainted: false, trigger: "owner_chat" }]]);
  const chatGrant = createChatGrantService({
    store: unlockStore,
    unlocks,
    gate,
    clock,
    runs: { get: (id) => runs.get(id) ?? null },
    sessions: {
      resolve: (ref) =>
        ref === "train" ? { status: "found", id: SESSION, name: "train" } : { status: "none" },
    },
    owner: {
      sendToOwner: async (text) => {
        ownerTexts.push(text);
        return { messageId: null };
      },
    },
    scrub: {
      outcomeOf: async (chatJid, id) => {
        const row = await waitUntil(() => {
          const r = store.getSecretScrub(chatJid, id);
          return r && r.state !== "pending" ? r : undefined;
        }, "scrub outcome");
        return row.state === "revoked" ? "deleted" : "failed";
      },
    },
    voice: { render: (s, o) => voice.render(s as unknown as PromptSituation, o) },
    logger: { info: write, warn: write },
  });
  const events: CodeIntakeEvent[] = [];
  const screen = new TotpSecretScreen({
    gate,
    clock: () => clock.now(),
    onResult: (event) => {
      events.push(event);
      void chatGrant.onCodeResult(event);
    },
  });
  const service = new WaService({
    driver,
    store,
    policy,
    paths: { stateDir: dir, mediaDir: join(dir, "media"), qrPngPath: join(dir, "qr.png") },
    logger,
    secretScreen: screen,
    scrubLedger: store,
    scrubRetryDelaysMs: [5],
  });
  driver.setState("connected", { accountJid: "5511900000000:3@s.whatsapp.net", accountName: "Me" });
  const valid = () => hotp(SYNTHETIC_SEED, counterAt(clock.now()));
  return {
    dir,
    store,
    agentStore,
    driver,
    lines,
    clock,
    gate,
    events,
    audit,
    ownerTexts,
    toolResults,
    unlocks,
    chatGrant,
    service,
    valid,
    runs,
  };
}

type Rig = ReturnType<typeof rig>;

const selfText = (text: string, id: string): Omit<Message, "seq"> =>
  incoming(OWN_JID, text, { id, fromMe: true, senderJid: OWN_JID });

function scan(r: Rig, needles: string[]): string[] {
  const hits: string[] = [];
  const check = (place: string, haystack: string | Buffer) => {
    const buf = Buffer.isBuffer(haystack) ? haystack : Buffer.from(haystack);
    for (const needle of needles) if (buf.includes(Buffer.from(needle))) hits.push(`${place}:${needle}`);
  };
  for (const name of readdirSync(r.dir).filter(
    (f) => f.startsWith("db.sqlite") || f.startsWith("agent.sqlite"),
  ))
    check(`file ${name}`, readFileSync(join(r.dir, name)));
  check("log", r.lines.join("\n"));
  check("audit", JSON.stringify(r.audit) + JSON.stringify(r.store.listAudit(100)));
  check("events", JSON.stringify(r.events));
  check("owner texts", r.ownerTexts.join("\n"));
  check("tool results", JSON.stringify(r.toolResults));
  check("fts", JSON.stringify(needles.flatMap((n) => r.store.searchMessages(n, undefined, 10))));
  for (const file of ["db.sqlite", "agent.sqlite"]) {
    const db = new DatabaseSync(join(r.dir, file), { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
      name: string;
    }[];
    for (const { name } of tables) {
      if (/^sqlite_/.test(name)) continue;
      try {
        check(`table ${file}/${name}`, JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()));
      } catch {
        // virtual table: the raw file above already covers it
      }
    }
    db.close();
  }
  return hits;
}

/** True when `text` is one of the owner-voice templates of the situation (placeholders match any text). */
function matchesTemplate(situation: PromptSituation, text: string): boolean {
  return PROMPT_TEMPLATES[situation].some((template) => {
    const pattern = template
      .split(/\{\w+\}/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".+");
    return new RegExp(pattern, "s").test(text);
  });
}

describe("phone grant canary (synthetic seed, code and phrase)", () => {
  it("Given a request through the tool and a valid code inside a sentence, when the owner sends it, then it is claimed before storage, deleted from the chat, the unlock is granted and no file, log, audit, FTS, event, result or text holds any part of the secret", async () => {
    const r = rig();
    const route = createUnlockDescriptor({ module: () => r.chatGrant }).rpcRoutes.unlockRequest;
    r.toolResults.push(
      await route?.call(
        { scope: "session", session: "train", expiresInMinutes: 60 },
        { actor: "assistant", runId: "run-1" },
      ),
    );
    const code = r.valid();

    r.driver.emit({
      type: "messages_upsert",
      history: false,
      messages: [selfText(`${MARKER} the code the app shows right now is ${code}, done`, "SENT1")],
    });
    await waitUntil(() => r.store.getSecretScrub(OWN_JID, "SENT1")?.state === "revoked", "revoked");
    await waitUntil(() => r.ownerTexts.length === 2, "confirmation sent");

    expect(r.events.map((e) => e.outcome)).toEqual(["accepted"]);
    expect(r.unlocks.list(r.clock.now()).map((u) => [u.targetKind, u.targetId, u.grantChannel])).toEqual([
      ["session", SESSION, "chat_totp"],
    ]);
    expect(r.ownerTexts[1]?.startsWith("🔒 train · ")).toBe(true);
    expect(r.ownerTexts[1]).toMatch(/deleted/i);
    expect(r.store.getMessage(OWN_JID, "SENT1")).toBeNull();
    expect(r.driver.callsTo("deleteMessage")).toHaveLength(1);
    r.agentStore.close();
    const needles = [code, base32Encode(SYNTHETIC_SEED), SYNTHETIC_SEED.toString("hex"), MARKER];
    expect(scan(r, needles)).toEqual([]);
  });

  it("Given the owner deletes nothing and the revoke fails, when the code is accepted, then the owner is told the digits are still in the chat and nothing was stored by the daemon", async () => {
    const r = rig({ refuseDelete: true });
    await r.chatGrant.request({ scope: "all_sessions", expiresInMinutes: 60 }, "run-1");
    const code = r.valid();

    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(code, "SENT2")] });
    await waitUntil(() => r.ownerTexts.length === 2, "confirmation sent", 8000);

    expect(r.store.getMessage(OWN_JID, "SENT2")).toBeNull();
    expect(r.ownerTexts[1]).toSatisfy((t: string) =>
      matchesTemplate(PromptSituation.CodeAcceptedDeleteFailed, t),
    );
    r.agentStore.close();
    expect(scan(r, [code, base32Encode(SYNTHETIC_SEED)])).toEqual([]);
  });

  it("Given a wrong code while a request waits, when it is scrubbed, then the digits are nowhere and the attempt is counted", async () => {
    const r = rig();
    await r.chatGrant.request({ scope: "all_sessions", expiresInMinutes: 60 }, "run-1");
    const wrong = r.valid() === "246810" ? "246811" : "246810";

    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(wrong, "SENT3")] });
    await waitUntil(() => r.ownerTexts.length === 2, "wrong-code reply");

    expect(r.events[0]).toMatchObject({ outcome: "wrong", attemptsLeft: 4 });
    expect(r.unlocks.list(r.clock.now())).toHaveLength(0);
    r.agentStore.close();
    expect(scan(r, [wrong, base32Encode(SYNTHETIC_SEED)])).toEqual([]);
  });

  it("Given no pending request (positive control), when the same shapes are ordinary chat, then they are stored and the scan DOES find them", async () => {
    const r = rig();
    const code = r.valid();

    r.driver.emit({
      type: "messages_upsert",
      history: false,
      messages: [selfText(`${MARKER} the code is ${code}`, "ORD1")],
    });
    await waitUntil(() => r.store.getMessage(OWN_JID, "ORD1"), "stored as ordinary chat");

    expect(r.driver.callsTo("deleteMessage")).toHaveLength(0);
    expect(r.unlocks.list(r.clock.now())).toHaveLength(0);
    r.agentStore.close();
    const hits = scan(r, [code, MARKER]);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.startsWith("fts:"))).toBe(true);
  });

  it("Given the unlock tables after a grant, when read, then they hold only ids, targets, channels and instants", async () => {
    const r = rig();
    await r.chatGrant.request({ scope: "session", session: "train", expiresInMinutes: 30 }, "run-1");
    r.driver.emit({ type: "messages_upsert", history: false, messages: [selfText(r.valid(), "SENT5")] });
    await waitUntil(() => r.ownerTexts.length === 2, "confirmation");

    const request = r.agentStore.db.prepare("SELECT * FROM unlock_requests").get() as Record<string, unknown>;
    const unlock = r.agentStore.db.prepare("SELECT * FROM unlocks").get() as Record<string, unknown>;

    expect(Object.keys(request).sort()).toEqual(
      [
        "code",
        "decided_at",
        "id",
        "request_message_id",
        "requested_at",
        "requested_by_run_id",
        "requested_expires_sec",
        "state",
        "target_id",
        "target_kind",
        "valid_until",
      ].sort(),
    );
    expect(request.state).toBe("granted");
    expect(unlock.grant_channel).toBe("chat_totp");
    r.agentStore.close();
  });
});
