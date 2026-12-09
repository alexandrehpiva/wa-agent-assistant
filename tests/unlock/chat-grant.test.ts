import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createOwnerVoice,
  hasBannedOwnerWord,
  PROMPT_TEMPLATES,
  PromptSituation,
} from "../../src/agent/approvals/prompts.js";
import { TIER_TABLE } from "../../src/agent/approvals/tiers.js";
import { applyBatch1Schema } from "../../src/agent/store/index.js";
import type { ModuleRpcContext } from "../../src/core/agent-ports.js";
import type { Message } from "../../src/core/types.js";
import { type CodeIntakeEvent, TotpSecretScreen } from "../../src/secrets/secret-screen.js";
import { counterAt, hotp } from "../../src/secrets/totp.js";
import { MemoryTotpStateStore, TotpGate } from "../../src/secrets/totp-gate.js";
import {
  type ChatGrantService,
  createChatGrantService,
  EMPTY_LIST_TEXTS,
  GrantRefusedError,
  type GrantRunContext,
  type GrantVoice,
  type MessageDeletion,
  NOTHING_TO_REVOKE_TEXTS,
  OWN_TEXTS,
  type OwnerTargetCheck,
  type ResolvedSession,
} from "../../src/unlock/chat-grant.js";
import { buildGrantRequestText, REQUEST_PHRASE_COUNT, shortCodeFor } from "../../src/unlock/marker.js";
import {
  createUnlockService,
  type UnlockAuditEvent,
  type UnlockServiceImpl,
} from "../../src/unlock/service.js";
import { SqliteUnlockStore } from "../../src/unlock/store.js";
import { createUnlockDescriptor, UNLOCK_MCP_TOOLS, unlockSchemas } from "../../src/unlock/unlock-tools.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { FakeSeedKeychain } from "../helpers/fake-keychain.js";

const SEED = Buffer.from("synthetic-seed-v13b!", "ascii");
const SELF = "5511900000000@s.whatsapp.net";
const START = 1_800_000_015_000;
const SESSION = "8f3c1d2e-0000-4000-8000-000000000000";
const OTHER_SESSION = "9a4d2e3f-1111-4111-8111-111111111111";
const MAIN_SESSION = "bbbbbbbb-3333-4333-8333-333333333333";
const OWNER_RUN = "run-owner";
const TAINTED_RUN = "run-tainted";
const WAKE_RUN = "run-wake";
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

const BANNED = /totp|token|\bgrants?\b|\botp\b/i;

const CATALOG: Record<string, ResolvedSession> = {
  train: { status: "found", id: SESSION, name: "train" },
  [SESSION]: { status: "found", id: SESSION, name: "train" },
  other: { status: "found", id: OTHER_SESSION, name: "other" },
  principal: { status: "found", id: MAIN_SESSION, name: "principal" },
  duplicada: { status: "ambiguous", names: ["duplicada a", "duplicada b"] },
};

interface Rig {
  db: DatabaseSync;
  clock: FakeClock;
  gate: TotpGate;
  screen: TotpSecretScreen;
  store: SqliteUnlockStore;
  unlocks: UnlockServiceImpl;
  service: ChatGrantService;
  sent: string[];
  audit: UnlockAuditEvent[];
  logs: string[];
  kills: { pid: number; signal: string }[];
  running: Map<string, number[]>;
  runs: Map<string, GrantRunContext>;
  events: CodeIntakeEvent[];
  results: Promise<boolean>[];
  deletion: { value: MessageDeletion };
  sendFails: { value: boolean };
  valid(delta?: number): string;
  wrong(): string;
  say(text: string): Promise<{ claimed: number }>;
}

function voiceAdapter(): GrantVoice {
  const voice = createOwnerVoice();
  return { render: (situation, options) => voice.render(situation as unknown as PromptSituation, options) };
}

function rig(
  options: {
    enrolled?: boolean;
    validityMs?: number;
    ownerTarget?: OwnerTargetCheck;
    resolveName?: (id: string) => string | null;
    /** Expiry ceiling (`assistant.unlock.maxExpiryMinutes`); default in these tests: no ceiling. */
    ceiling?: number | null;
    /** Runs inside the send of the message to the owner (simulates another module acting in that interval). */
    duringSend?: (gate: TotpGate) => void;
  } = {},
): Rig {
  const db = new DatabaseSync(":memory:");
  applyBatch1Schema(db);
  const clock = new FakeClock(START);
  const gate = new TotpGate({
    keychain: new FakeSeedKeychain(SEED),
    store: new MemoryTotpStateStore(),
    clock: () => clock.now(),
  });
  if (options.enrolled !== false) gate.markEnrolled(clock.now(), 0);
  const store = new SqliteUnlockStore(db);
  const sent: string[] = [];
  const audit: UnlockAuditEvent[] = [];
  const logs: string[] = [];
  const kills: { pid: number; signal: string }[] = [];
  const running = new Map<string, number[]>();
  const runs = new Map<string, GrantRunContext>([
    [OWNER_RUN, { tainted: false, trigger: "owner_chat" }],
    [TAINTED_RUN, { tainted: true, trigger: "owner_chat" }],
    [WAKE_RUN, { tainted: false, trigger: "notify_wake" }],
  ]);
  const deletion = { value: "deleted" as MessageDeletion };
  const sendFails = { value: false };
  const log = (obj: object, msg?: string) => logs.push(JSON.stringify({ obj, msg }));
  let n = 0;
  const unlocks = createUnlockService({
    store,
    clock,
    newId: () => `unlock-${++n}`,
    processes: { pidsFor: (t) => running.get(`${t.kind}:${t.id}`) ?? [] },
    killer: { killGroup: (pid, signal) => void kills.push({ pid, signal }) },
    confirmGrant: async () => undefined,
    isMainConversationSession: (id) => id === MAIN_SESSION,
    resolveName: (t) =>
      t.kind !== "session"
        ? null
        : options.resolveName
          ? options.resolveName(t.id)
          : t.id === SESSION
            ? "train"
            : "other",
    audit: (e) => audit.push(e),
    logger: { info: log, warn: log },
  });
  let ids = 0;
  const service = createChatGrantService({
    store,
    unlocks,
    gate,
    clock,
    runs: { get: (id) => runs.get(id) ?? null },
    sessions: { resolve: (ref) => CATALOG[ref] ?? { status: "none" } },
    owner: {
      sendToOwner: async (text) => {
        options.duringSend?.(gate);
        if (sendFails.value) throw new Error("socket closed");
        sent.push(text);
        return { messageId: `OUT${sent.length}` };
      },
    },
    scrub: { outcomeOf: async () => deletion.value },
    voice: voiceAdapter(),
    isMainConversationSession: (id) => id === MAIN_SESSION,
    ...(options.validityMs !== undefined ? { requestValidityMs: options.validityMs } : {}),
    ...(options.ownerTarget ? { ownerTarget: options.ownerTarget } : {}),
    maxExpiryMinutes: () => (options.ceiling === undefined ? null : options.ceiling),
    logger: { info: log, warn: log },
    newId: () => `req-${++ids}`,
  });
  const events: CodeIntakeEvent[] = [];
  const results: Promise<boolean>[] = [];
  const screen = new TotpSecretScreen({
    gate,
    clock: () => clock.now(),
    onResult: (event) => {
      events.push(event);
      results.push(service.onCodeResult(event));
    },
  });
  let msgId = 0;
  const say = async (text: string) => {
    msgId += 1;
    const message = { chatJid: SELF, id: `M${msgId}`, fromMe: true, kind: "text" as const, text };
    const { claimed } = screen.partition(
      [message as Pick<Message, "chatJid" | "id" | "fromMe" | "kind" | "text">],
      SELF,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    await Promise.all(results);
    return { claimed: claimed.length };
  };
  const valid = (delta = 0) => hotp(SEED, counterAt(clock.now()) + delta);
  const wrong = () => {
    for (let i = 0; i < 1000; i++) {
      const candidate = String(100_000 + i * 7).slice(0, 6);
      const inWindow = [-1, 0, 1].some((d) => hotp(SEED, counterAt(clock.now()) + d) === candidate);
      if (!inWindow) return candidate;
    }
    throw new Error("no wrong code");
  };
  return {
    db,
    clock,
    gate,
    screen,
    store,
    unlocks,
    service,
    sent,
    audit,
    logs,
    kills,
    running,
    runs,
    events,
    results,
    deletion,
    sendFails,
    valid,
    wrong,
    say,
  };
}

let ctx: Rig;
beforeEach(() => {
  ctx = rig();
});
afterEach(() => ctx.db.close());

/** There is no default expiry: the requests in these tests state one; 24 hours keeps the checked phrasings. */
const DAY_MIN = 24 * 60;
const askSession = (run = OWNER_RUN, session = "train", expiresInMinutes: number | undefined = DAY_MIN) =>
  ctx.service.request({ scope: "session", session, expiresInMinutes }, run);
const askAll = (run = OWNER_RUN) =>
  ctx.service.request({ scope: "all_sessions", expiresInMinutes: DAY_MIN }, run);
const rowCount = (table: string) =>
  (ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("phone grant: no default expiry, duration chosen per job (24/11)", () => {
  it("Given a request without a duration, when asked, then nothing is asked, nothing is granted and the refusal tells the assistant to size it or ask", async () => {
    const refusal = ctx.service.request({ scope: "session", session: "train" }, OWNER_RUN);
    await expect(refusal).rejects.toMatchObject({
      code: "INVALID_INPUT",
      details: { reason: "expiry_required" },
    });
    await expect(refusal).rejects.toThrow(/ask him in one short sentence for how long/);
    expect(ctx.sent).toHaveLength(0);
    expect(ctx.gate.pendingRequest()).toBeNull();
    expect(ctx.unlocks.list(ctx.clock.now())).toHaveLength(0);
  });

  it("Given a standing request without a duration, when asked, then it is refused the same way", async () => {
    await expect(ctx.service.request({ scope: "all_sessions" }, OWNER_RUN)).rejects.toMatchObject({
      details: { reason: "expiry_required" },
    });
    expect(ctx.sent).toHaveLength(0);
  });

  it("Given a duration the assistant chose for the job, when the code is accepted, then the grant lasts exactly that long and then expires", async () => {
    ctx.db.close();
    ctx = rig({ ceiling: 720 });
    await askSession(OWNER_RUN, "train", 45);
    expect(ctx.sent[0]).toContain("for 45 minutes");
    await ctx.say(ctx.valid());
    expect(ctx.unlocks.list(ctx.clock.now())[0]?.expiresAt).toBe(START + 45 * 60_000);
    expect(ctx.unlocks.resolveLaunchMode({ runKind: "delegated", sessionId: SESSION }).mode).toBe("bypass");
    ctx.clock.advance(45 * 60_000 + 1000);
    expect(ctx.unlocks.resolveLaunchMode({ runKind: "delegated", sessionId: SESSION }).mode).toBe("auto");
  });

  it("Given a duration above the ceiling, when asked, then it is refused (never cut silently) and the refusal names the ceiling", async () => {
    ctx.db.close();
    ctx = rig({ ceiling: 120 });
    const refusal = askSession(OWNER_RUN, "train", 121);
    await expect(refusal).rejects.toMatchObject({
      details: { reason: "expiry_over_ceiling", maxExpiryMinutes: 120 },
    });
    expect(ctx.sent).toHaveLength(0);
    await askSession(OWNER_RUN, "train", 120);
    expect(ctx.sent[0]).toContain("for 2 hours");
  });

  it("Given a ceiling, when the assistant passes noExpiry, then it is refused because no expiry is above any ceiling", async () => {
    ctx.db.close();
    ctx = rig({ ceiling: 720 });
    await expect(
      ctx.service.request({ scope: "session", session: "train", noExpiry: true }, OWNER_RUN),
    ).rejects.toMatchObject({ details: { reason: "expiry_over_ceiling" } });
    expect(ctx.sent).toHaveLength(0);
  });

  it("Given no ceiling configured (null) and the owner said until revoked, then the ask says no expiry and the grant has none", async () => {
    await ctx.service.request({ scope: "session", session: "train", noExpiry: true }, OWNER_RUN);
    expect(ctx.sent[0]).toContain("with no expiry");
    await ctx.say(ctx.valid());
    expect(ctx.unlocks.list(ctx.clock.now())[0]?.expiresAt).toBeNull();
  });
});

describe("phone grant: request replaced by another module's request", () => {
  it("Given a pending unlock request, when the gate hands the slot to another request, then dropping it frees a new request at once", async () => {
    const first = await askSession();
    const taken = ctx.gate.openRequest({ id: "daemon.restart:x", validUntil: ctx.clock.now() + 600_000 });
    expect(taken.superseded).toBe(first.requestId);

    expect(ctx.service.dropSuperseded(first.requestId)).toBe(true);
    expect(ctx.store.getRequest(first.requestId)?.state).toBe("cancelled");
    expect(ctx.service.dropSuperseded(first.requestId)).toBe(false);
    ctx.gate.cancelRequest("daemon.restart:x");

    const second = await askSession();
    expect(second.requestId).not.toBe(first.requestId);
  });
});

describe("phone grant: gate slot reserved before the send", () => {
  it("Given a request whose message is still being sent, when the gate is inspected, then the slot is already taken so no other module opens one", async () => {
    let seen: string | null | undefined;
    ctx.db.close();
    ctx = rig({
      duringSend: (gate) => {
        seen = gate.pendingRequest()?.id;
      },
    });

    const result = await askSession();

    expect(seen).toBe(result.requestId);
  });

  it("Given another module takes the gate slot during the send, when the send ends, then the request is refused, no record stays pending and the old request does not accept a code", async () => {
    let dropped: boolean | null = null;
    ctx.db.close();
    ctx = rig({
      duringSend: (gate) => {
        const { superseded } = gate.openRequest({ id: "gate:other", validUntil: START + 600_000 });
        // Whoever replaced the request clears the modules (like `onCodeRequestSuperseded` in the daemon).
        dropped = superseded === null ? null : ctx.service.dropSuperseded(superseded);
      },
    });

    const pending = askSession();

    await expect(pending).rejects.toMatchObject({ details: { reason: "pending_exists" } });
    expect(dropped).toBe(true);
    expect(ctx.store.pendingRequests(ctx.clock.now())).toHaveLength(0);
    expect(ctx.gate.pendingRequest()?.id).toBe("gate:other");
  });

  it("Given the message to the owner fails to send, when the request is refused, then the reserved gate slot is released", async () => {
    ctx.sendFails.value = true;

    await expect(askSession()).rejects.toMatchObject({ details: { reason: "send_failed" } });

    expect(ctx.gate.pendingRequest()).toBeNull();
  });
});

describe("phone grant: the happy path", () => {
  it("Given an owner run and a session name, when requested and a valid code arrives, then the daemon asks, the code is claimed, the unlock is recorded and confirmed with the marker", async () => {
    const result = await askSession();

    expect(ctx.sent).toHaveLength(1);
    expect(ctx.sent[0]).toContain('"train"');
    expect(ctx.sent[0]).toContain(shortCodeFor(SESSION));
    expect(ctx.sent[0]).toContain("for 24 hours");
    expect(ctx.sent[0]).toMatch(/6-digit code/);
    expect(ctx.gate.pendingRequest()?.id).toBe(result.requestId);
    expect(ctx.unlocks.list(ctx.clock.now())).toHaveLength(0);

    const { claimed } = await ctx.say(`the code is ${ctx.valid()}`);

    expect(claimed).toBe(1);
    const active = ctx.unlocks.list(ctx.clock.now());
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      targetKind: "session",
      targetId: SESSION,
      grantChannel: "chat_totp",
      expiresAt: ctx.clock.now() + 24 * 3_600_000,
    });
    expect(ctx.unlocks.resolveLaunchMode({ runKind: "delegated", sessionId: SESSION }).mode).toBe("bypass");
    expect(ctx.sent).toHaveLength(2);
    expect(ctx.sent[1]?.startsWith("🔒 train · ")).toBe(true);
    expect(ctx.sent[1]).toMatch(/deleted/i);
    expect(ctx.store.getRequest(result.requestId)?.state).toBe("granted");
    expect(ctx.gate.pendingRequest()).toBeNull();
    expect(ctx.audit.map((e) => [e.action, e.channel])).toEqual([["grant", "chat_totp"]]);
  });

  it("Given a standing request with an expiry, when the code arrives, then the standing grant on sessions is recorded with that expiry", async () => {
    await ctx.service.request({ scope: "all_sessions", expiresInMinutes: 120 }, OWNER_RUN);
    expect(ctx.sent[0]).toContain("for 2 hours");

    await ctx.say(ctx.valid());

    const active = ctx.unlocks.list(ctx.clock.now());
    expect(active[0]).toMatchObject({ targetKind: "run_kind", targetId: "sessions" });
    expect(active[0]?.expiresAt).toBe(START + 120 * 60_000);
    expect(ctx.unlocks.resolveLaunchMode({ runKind: "delegated", sessionId: OTHER_SESSION }).mode).toBe(
      "bypass",
    );
    expect(ctx.sent[1]?.startsWith("🔒 all sessions · ")).toBe(true);
  });

  it("Given the grant by code, when the deletion of the code message failed, then the owner is told the digits are still in the chat", async () => {
    ctx.deletion.value = "failed";
    await askSession();

    await ctx.say(ctx.valid());

    expect(ctx.unlocks.list(ctx.clock.now())).toHaveLength(1);
    expect(ctx.sent[1]).toSatisfy((t: string) =>
      matchesTemplate(PromptSituation.CodeAcceptedDeleteFailed, t),
    );
  });

  it("Given a long sentence containing a valid code, when it is sent, then it is claimed and the grant happens", async () => {
    await askSession();

    const { claimed } = await ctx.say(`I think the app shows ${ctx.valid()} right now, ok? thanks`);

    expect(claimed).toBe(1);
    expect(ctx.unlocks.list(ctx.clock.now())).toHaveLength(1);
  });

  it("Given 50 non-pure messages with wrong codes while a request waits, when sent, then the free budget is spent and the gate locks", async () => {
    await askSession();
    for (let i = 0; i < 50; i++) {
      await ctx.say(`my phone ends in ${ctx.wrong()} and I live far from here, you know how it is ${i}`);
    }
    expect(ctx.gate.status().lockedUntil).not.toBeNull();
    expect(ctx.unlocks.list(ctx.clock.now())).toHaveLength(0);
  });

  it("Given 50 ordinary messages without a six-digit group while a request waits, when sent, then nothing is counted", async () => {
    await askSession();
    for (let i = 0; i < 50; i++)
      await ctx.say(`good morning, all well over there? message ${i} about the train`);
    expect(ctx.gate.status().failedCount).toBe(0);
    expect(ctx.gate.status().lockedUntil).toBeNull();
    expect(ctx.gate.pendingRequest()).not.toBeNull();
  });

  it("Given a sentence with six non-valid digits, when sent while a request waits, then it is ordinary chat and the attempt counter is unchanged", async () => {
    await askSession();
    const before = ctx.gate.status().failedCount;

    const { claimed } = await ctx.say(
      `my phone ends in ${ctx.wrong()} and I live far from here, you know how it is`,
    );

    expect(claimed).toBe(0);
    expect(ctx.gate.status().failedCount).toBe(before);
    expect(ctx.unlocks.list(ctx.clock.now())).toHaveLength(0);
  });

  it("Given no pending request, when the owner sends a valid-looking code, then it is ordinary chat and nothing is granted", async () => {
    const { claimed } = await ctx.say(ctx.valid());

    expect(claimed).toBe(0);
    expect(ctx.events).toHaveLength(0);
    expect(ctx.unlocks.list(ctx.clock.now())).toHaveLength(0);
  });
});

describe("phone grant: code outcomes", () => {
  it("Given a granted code, when the same code is sent for a new request, then it is refused as replayed and no second grant exists", async () => {
    await askSession();
    const code = ctx.valid();
    await ctx.say(code);
    await askSession(OWNER_RUN, "other");

    await ctx.say(code);

    expect(ctx.events.at(-1)?.outcome).toBe("replayed");
    expect(ctx.unlocks.list(ctx.clock.now()).map((r) => r.targetId)).toEqual([SESSION]);
    expect(ctx.gate.pendingRequest()).not.toBeNull();
    expect(ctx.sent.at(-1)).toSatisfy((t: string) => matchesTemplate(PromptSituation.CodeReplayed, t));
  });

  it("Given wrong codes, when five arrive, then each is counted, the fifth locks and the request is cancelled", async () => {
    const { requestId } = await askSession();

    for (let i = 0; i < 4; i++) await ctx.say(ctx.wrong());
    expect(ctx.events.map((e) => e.outcome)).toEqual(["wrong", "wrong", "wrong", "wrong"]);
    expect(ctx.events[3]?.attemptsLeft).toBe(1);
    expect(ctx.gate.pendingRequest()?.id).toBe(requestId);

    await ctx.say(ctx.wrong());

    expect(ctx.events[4]).toMatchObject({ outcome: "wrong", justLocked: true });
    expect(ctx.store.getRequest(requestId)?.state).toBe("cancelled");
    expect(ctx.gate.pendingRequest()).toBeNull();
    expect(ctx.gate.isLocked()).toBe(true);
    expect(ctx.sent.at(-1)).toSatisfy((t: string) => matchesTemplate(PromptSituation.CodeLockedOut, t));
    expect(ctx.unlocks.list(ctx.clock.now())).toHaveLength(0);
  });

  it("Given the lock, when a new request is made, then the daemon refuses and tells the owner in plain words", async () => {
    await askSession();
    for (let i = 0; i < 5; i++) await ctx.say(ctx.wrong());
    const before = ctx.sent.length;

    await expect(askSession()).rejects.toMatchObject({ details: { reason: "locked" } });

    expect(ctx.sent).toHaveLength(before + 1);
    expect(ctx.gate.pendingRequest()).toBeNull();
  });

  it("Given a request past its validity, when a valid code arrives, then it is ordinary chat, the request is expired and nothing is granted", async () => {
    const { requestId } = await askSession();
    ctx.clock.advance(10 * 60_000 + 1);

    const { claimed } = await ctx.say(ctx.valid());

    expect(claimed).toBe(0);
    expect(ctx.store.getRequest(requestId)?.state).toBe("expired");
    expect(ctx.gate.pendingRequest()).toBeNull();
    expect(ctx.unlocks.list(ctx.clock.now())).toHaveLength(0);
  });

  it("Given an expired-request event, when the module handles it, then the owner gets the plain request-gone text and nothing is granted", async () => {
    const { requestId } = await askSession();
    ctx.clock.advance(10 * 60_000);

    const handled = await ctx.service.onCodeResult({
      requestId,
      outcome: "expired",
      chatJid: SELF,
      messageId: "MX",
    });

    expect(handled).toBe(true);
    expect(OWN_TEXTS.request_gone).toContain(ctx.sent.at(-1));
    expect(ctx.unlocks.list(ctx.clock.now())).toHaveLength(0);
  });

  it("Given an event of a request that is not this module's, when handled, then it returns false and sends nothing", async () => {
    const handled = await ctx.service.onCodeResult({
      requestId: "someone-else",
      outcome: "accepted",
      chatJid: SELF,
      messageId: "MX",
    });

    expect(handled).toBe(false);
    expect(ctx.sent).toHaveLength(0);
    expect(ctx.unlocks.list(ctx.clock.now())).toHaveLength(0);
  });

  it("Given an accepted event for a request already decided, when handled again, then no second grant is made (single use)", async () => {
    const { requestId } = await askSession();
    await ctx.say(ctx.valid());
    ctx.unlocks.list(ctx.clock.now());
    const grantsBefore = ctx.audit.length;

    await ctx.service.onCodeResult({ requestId, outcome: "accepted", chatJid: SELF, messageId: "MY" });

    expect(ctx.audit).toHaveLength(grantsBefore);
  });

  it("Given a grant that the unlock service rejects at confirmation time, when the code is accepted, then the request is cancelled and the owner is told", async () => {
    const { requestId } = await askSession();
    ctx.db.prepare("UPDATE unlock_requests SET target_id = 'not-a-uuid' WHERE id = ?").run(requestId);

    await ctx.say(ctx.valid());

    expect(ctx.store.getRequest(requestId)?.state).toBe("cancelled");
    expect(OWN_TEXTS.grant_failed).toContain(ctx.sent.at(-1));
    expect(ctx.unlocks.list(ctx.clock.now())).toHaveLength(0);
  });

  it("Given the owner has no authenticator configured, when requesting, then the daemon explains and opens nothing", async () => {
    ctx.db.close();
    ctx = rig({ enrolled: false });

    await expect(askSession()).rejects.toMatchObject({ details: { reason: "not_enrolled" } });

    expect(OWN_TEXTS.not_enrolled).toContain(ctx.sent[0]);
    expect(rowCount("unlock_requests")).toBe(0);
    expect(ctx.gate.pendingRequest()).toBeNull();
  });
});

describe("phone grant: who may request", () => {
  it("Given a tainted run, when it requests an unlock, then it is refused without a message or a row", async () => {
    await expect(askSession(TAINTED_RUN)).rejects.toMatchObject({ details: { reason: "tainted_run" } });

    expect(ctx.sent).toHaveLength(0);
    expect(rowCount("unlock_requests")).toBe(0);
    expect(ctx.gate.pendingRequest()).toBeNull();
  });

  it("Given a notify-woken run, when it requests an unlock, then it is refused", async () => {
    await expect(askAll(WAKE_RUN)).rejects.toMatchObject({ details: { reason: "not_owner_run" } });
    expect(ctx.sent).toHaveLength(0);
  });

  it("Given no run or an unknown run, when requesting, then it is refused", async () => {
    await expect(
      ctx.service.request({ scope: "all_sessions", expiresInMinutes: 60 }, null),
    ).rejects.toMatchObject({
      details: { reason: "no_run" },
    });
    await expect(askAll("ghost")).rejects.toMatchObject({ details: { reason: "run_unknown" } });
  });

  it("Given the main conversation as the target, when requesting, then it is refused before asking", async () => {
    await expect(askSession(OWNER_RUN, "principal")).rejects.toMatchObject({
      details: { reason: "main_conversation" },
    });
    expect(ctx.sent).toHaveLength(0);
  });

  it("Given an unknown name or an ambiguous one, when requesting, then it is refused and nothing is asked", async () => {
    await expect(askSession(OWNER_RUN, "naoexiste")).rejects.toMatchObject({
      details: { reason: "unknown_session" },
    });
    await expect(askSession(OWNER_RUN, "duplicada")).rejects.toMatchObject({
      details: { reason: "ambiguous_session", candidates: ["duplicada a", "duplicada b"] },
    });
    expect(ctx.sent).toHaveLength(0);
  });

  it("Given an out-of-range or fractional expiry, when requesting, then it is refused", async () => {
    await expect(askSession(OWNER_RUN, "train", 0)).rejects.toBeInstanceOf(GrantRefusedError);
    await expect(askSession(OWNER_RUN, "train", 1.5)).rejects.toBeInstanceOf(GrantRefusedError);
    await expect(askSession(OWNER_RUN, "train", 525_601)).rejects.toBeInstanceOf(GrantRefusedError);
  });

  it("Given a request is waiting for its code, when the model asks again, then the refusal tells it the owner was already asked", async () => {
    await askSession();

    await expect(askSession(OWNER_RUN, "other")).rejects.toThrow(
      /owner was already asked.*do not tell him it failed/,
    );
  });

  it("Given a request is waiting for its code, when a second one is made, then it is refused and the first stays", async () => {
    const first = await askSession();

    await expect(askSession(OWNER_RUN, "other")).rejects.toMatchObject({
      details: { reason: "pending_exists" },
    });
    await expect(askAll()).rejects.toMatchObject({ details: { reason: "pending_exists" } });

    expect(ctx.sent).toHaveLength(1);
    expect(ctx.gate.pendingRequest()?.id).toBe(first.requestId);
    expect(ctx.store.pendingRequests(ctx.clock.now())).toHaveLength(1);
  });

  it("Given two simultaneous requests, when both run in the same tick, then only one is accepted", async () => {
    const outcomes = await Promise.allSettled([askSession(), askSession(OWNER_RUN, "other")]);

    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(ctx.sent).toHaveLength(1);
  });

  it("Given the owner message cannot be sent, when requesting, then nothing is left pending", async () => {
    ctx.sendFails.value = true;

    await expect(askSession()).rejects.toMatchObject({ details: { reason: "send_failed" } });

    expect(rowCount("unlock_requests")).toBe(0);
    expect(ctx.gate.pendingRequest()).toBeNull();
    ctx.sendFails.value = false;
    await expect(askSession()).resolves.toBeDefined();
  });

  it("Given a request that stays unanswered, when its validity ends, then the timer expires it and a new request can be made", async () => {
    const { requestId } = await askSession();

    ctx.clock.advance(10 * 60_000);

    expect(ctx.store.getRequest(requestId)?.state).toBe("expired");
    await expect(askSession(OWNER_RUN, "other")).resolves.toBeDefined();
  });

  it("Given a requested validity beyond the maximum, when requesting, then it is capped at 15 minutes", async () => {
    ctx.db.close();
    ctx = rig({ validityMs: 24 * 3_600_000 });

    const result = await askSession();

    expect(result.validUntil - ctx.clock.now()).toBe(15 * 60_000);
  });
});

describe("revoke and list (no code)", () => {
  it("Given a granted session, when revoking it, then no code is needed, the process group is killed and the owner is told with the marker", async () => {
    await askSession();
    await ctx.say(ctx.valid());
    ctx.running.set(`session:${SESSION}`, [4242]);
    const events = ctx.events.length;

    const result = await ctx.service.revoke({ scope: "session", session: "train" }, OWNER_RUN);

    expect(result).toMatchObject({ revoked: 1, ownerNotified: true });
    expect(ctx.events).toHaveLength(events);
    expect(ctx.gate.pendingRequest()).toBeNull();
    expect(ctx.unlocks.list(ctx.clock.now())).toHaveLength(0);
    expect(ctx.kills[0]).toEqual({ pid: 4242, signal: "SIGTERM" });
    expect(ctx.sent.at(-1)?.startsWith("🔒 train · ")).toBe(true);
    expect(ctx.sent.at(-1)).toMatch(/removed/);
  });

  it("Given a standing grant, when revoking one session, then an exclusion is made and the standing grant still covers the others", async () => {
    await askAll();
    await ctx.say(ctx.valid());

    const result = await ctx.service.revoke({ scope: "session", session: "train" }, OWNER_RUN);

    expect(result.revoked).toBeGreaterThan(0);
    expect(ctx.unlocks.resolveLaunchMode({ runKind: "delegated", sessionId: SESSION }).mode).toBe("auto");
    expect(ctx.unlocks.resolveLaunchMode({ runKind: "delegated", sessionId: OTHER_SESSION }).mode).toBe(
      "bypass",
    );
  });

  it("Given a standing grant, when revoking all sessions, then running processes are killed and every session is auto again", async () => {
    await askAll();
    await ctx.say(ctx.valid());
    ctx.running.set(`run_kind:sessions`, [777]);

    const result = await ctx.service.revoke({ scope: "all_sessions" }, OWNER_RUN);

    expect(result.revoked).toBe(1);
    expect(ctx.kills.map((k) => k.pid)).toContain(777);
    expect(ctx.unlocks.resolveLaunchMode({ runKind: "delegated", sessionId: OTHER_SESSION }).mode).toBe(
      "auto",
    );
    expect(ctx.sent.at(-1)?.startsWith("🔒 all sessions · ")).toBe(true);
  });

  it("Given nothing is granted, when revoking, then the owner is told there was nothing to take away", async () => {
    const result = await ctx.service.revoke({ scope: "session", session: "other" }, OWNER_RUN);

    expect(result.revoked).toBe(0);
    expect(NOTHING_TO_REVOKE_TEXTS).toContain(ctx.sent.at(-1));
  });

  it("Given a tainted run, when revoking, then it still works (tightening) but a wake run cannot", async () => {
    await askSession();
    await ctx.say(ctx.valid());

    await expect(ctx.service.revoke({ scope: "session", session: "train" }, WAKE_RUN)).rejects.toBeInstanceOf(
      GrantRefusedError,
    );
    const result = await ctx.service.revoke({ scope: "session", session: "train" }, TAINTED_RUN);

    expect(result.revoked).toBe(1);
  });

  it("Given a standing grant, an exclusion and a session grant, when listing, then each shows its marker and remaining time", async () => {
    await askAll();
    await ctx.say(ctx.valid());
    ctx.clock.advance(31_000);
    await ctx.service.request({ scope: "session", session: "other", expiresInMinutes: 60 }, OWNER_RUN);
    await ctx.say(ctx.valid());
    await ctx.service.revoke({ scope: "session", session: "train" }, OWNER_RUN);

    const listed = ctx.service.list();

    expect(listed.items.map((i) => i.role).sort()).toEqual(["exclusion", "standing", "target"]);
    expect(listed.text).toContain("🔒 all sessions · ");
    expect(listed.text).toContain("no bypass: 🔒 train · ");
    expect(listed.text).toContain("🔒 other · ");
    expect(listed.text).toMatch(/still valid for 1 hour/);
    expect(listed.items.find((i) => i.role === "exclusion")?.sessionId).toBe(SESSION);
  });

  it("Given nothing is granted, when listing, then a plain sentence says so", () => {
    const listed = ctx.service.list();

    expect(listed.items).toEqual([]);
    expect(EMPTY_LIST_TEXTS).toContain(listed.text);
  });
});

// Regression case (synthetic equivalent texts): after a turn that read a session, every following turn was born
// tainted (the history carries the marked reply). The owner asked "unlock session X" three times and the tool
// refused all of them as a tainted run; the assistant told them to type the phrase.
describe("the owner's own unlock request from a tainted run", () => {
  const confirmed: OwnerTargetCheck = { check: async () => ({ ok: true }) };
  const notFromOwner: OwnerTargetCheck = {
    check: async () => ({
      ok: false,
      message: 'unlock_target_unconfirmed: nothing was asked. Ask with options: 1. "train", 2. "other"',
      candidates: ["train", "other"],
    }),
  };

  it("Given a tainted owner run whose target came from the owner's words, when it requests, then the daemon asks for the code at once, naming the session, and the code alone unlocks it", async () => {
    ctx.db.close();
    ctx = rig({ ownerTarget: confirmed });

    const result = await askSession(TAINTED_RUN);

    expect(ctx.sent).toHaveLength(1);
    expect(ctx.sent[0]).toContain('"train"');
    expect(ctx.sent[0]).toContain("6-digit code");
    expect(result.note).toMatch(/EMPTY final answer/);
    await ctx.say(ctx.valid());
    expect(ctx.store.getRequest(result.requestId)?.state).toBe("granted");
    expect(ctx.unlocks.activeFor({ kind: "session", id: SESSION }, ctx.clock.now())).not.toBeNull();
  });

  it("Given a tainted owner run whose target did not come from the owner's words, when it requests, then nothing is asked and the refusal carries the numbered options", async () => {
    ctx.db.close();
    ctx = rig({ ownerTarget: notFromOwner });

    const refusal = askSession(TAINTED_RUN);

    await expect(refusal).rejects.toMatchObject({
      details: { reason: "target_unconfirmed", candidates: ["train", "other"] },
    });
    await expect(refusal).rejects.toThrow(/1\. "train"/);
    expect(ctx.sent).toHaveLength(0);
    expect(rowCount("unlock_requests")).toBe(0);
  });

  it("Given a tainted owner run, when it asks for all sessions at once, then no code is asked: the daemon sends a numbered card and the model is never told to make the owner type a phrase", async () => {
    ctx.db.close();
    ctx = rig({ ownerTarget: confirmed });

    const refusal = askAll(TAINTED_RUN);

    await expect(refusal).rejects.toMatchObject({ details: { reason: "confirm_card_sent" } });
    await expect(refusal).rejects.not.toThrow(/new message|ask again/i);
    expect(ctx.sent).toHaveLength(1);
    expect(ctx.sent[0]).toContain("reply 1");
    expect(ctx.sent[0]).toContain("all sessions");
    expect(ctx.gate.pendingRequest(ctx.clock.now())).toBeNull();
  });

  it("Given the confirmation card, when the owner answers with the digit 1, then the code is asked for all sessions; words are not read here", async () => {
    ctx.db.close();
    ctx = rig({ ownerTarget: confirmed });
    await askAll(TAINTED_RUN).catch(() => undefined);
    expect(ctx.service.matchConfirmDigit("yes")).toBeNull();
    const action = ctx.service.matchConfirmDigit("1");
    expect(action).not.toBeNull();
    expect(await action?.()).toBeNull();
    expect(ctx.sent.at(-1)).toContain("all sessions");
    expect(ctx.service.pendingConfirmCard()).toBeNull();
  });

  it("Given the confirmation card, when the interpreter answers no, a wrong id or after it expired, then no code is asked", async () => {
    ctx.db.close();
    ctx = rig({ ownerTarget: confirmed });
    await askAll(TAINTED_RUN).catch(() => undefined);
    const card = ctx.service.pendingConfirmCard();
    expect(await ctx.service.answerConfirmCard("other", true)).toContain("no longer open");
    expect(await ctx.service.answerConfirmCard(card?.id ?? "", false)).toContain("did not request");
    await askAll(TAINTED_RUN).catch(() => undefined);
    const later = ctx.service.pendingConfirmCard();
    ctx.clock.advance(11 * 60_000);
    expect(await ctx.service.answerConfirmCard(later?.id ?? "", true)).toContain("no longer open");
    expect(ctx.gate.pendingRequest(ctx.clock.now())).toBeNull();
  });

  it("Given a tainted run woken by a notification, when it requests with a confirmed target, then it is still refused", async () => {
    ctx.db.close();
    ctx = rig({ ownerTarget: confirmed });
    ctx.runs.set("run-wake-tainted", { tainted: true, trigger: "notify_wake" });

    await expect(askSession("run-wake-tainted")).rejects.toMatchObject({
      details: { reason: "not_owner_run" },
    });
    expect(ctx.sent).toHaveLength(0);
  });

  it("Given the old refusal text, when a tainted run is refused without the owner check, then it no longer tells the model the owner must ask again", async () => {
    const refusal = askSession(TAINTED_RUN);

    await expect(refusal).rejects.toMatchObject({ details: { reason: "tainted_run" } });
    await expect(refusal).rejects.not.toThrow(/new message|ask again/i);
  });

  it("Given every request phrasing, when rendered, then each asks for the code directly, names the session and never asks whether he wants it", async () => {
    const asks = new Set<string>();
    for (let i = 0; i < 60 && asks.size < REQUEST_PHRASE_COUNT; i++) {
      asks.add(buildGrantRequestText({ kind: "session", id: SESSION, name: "train" }, 86_400, `req-${i}`));
    }

    expect(asks.size).toBe(REQUEST_PHRASE_COUNT);
    for (const ask of asks) {
      expect(ask).toContain('"train"');
      expect(ask).toContain("6-digit code");
      expect(ask).not.toMatch(/\?|do you (really )?want|if yes/i);
    }
  });

  it("Given a request left unanswered for 5 minutes (the real expiry window), when the owner sends the code, then it still unlocks", async () => {
    const { requestId } = await askSession();

    ctx.clock.advance(5 * 60_000 + 30_000);
    await ctx.say(ctx.valid());

    expect(ctx.store.getRequest(requestId)?.state).toBe("granted");
  });

  it("Given a session the catalog cannot name yet (the real 22/11 16:29 confirmation said cc2eeb77), when the code is accepted, then the confirmation uses the name the daemon resolved when asking", async () => {
    ctx.db.close();
    ctx = rig({ resolveName: () => null });

    await askSession();
    await ctx.say(ctx.valid());

    const confirmation = ctx.sent.at(-1) ?? "";
    expect(confirmation).toContain("train");
    expect(confirmation).not.toContain(SESSION.slice(0, 8));
  });
});

describe("tool descriptor", () => {
  const asAssistant: ModuleRpcContext = { actor: "assistant", runId: OWNER_RUN };

  function descriptor() {
    return createUnlockDescriptor({ module: () => ctx.service });
  }

  it("Given the three tools, when read, then each has a tier row, only the assistant profile and the assistant actor", () => {
    const d = descriptor();

    expect(UNLOCK_MCP_TOOLS.map((t) => t.name)).toEqual([
      "wa_unlock_request",
      "wa_unlock_revoke",
      "wa_unlock_list",
    ]);
    for (const tool of UNLOCK_MCP_TOOLS) {
      expect(TIER_TABLE[tool.name]).toBeDefined();
      expect(tool.profiles).toEqual(["assistant"]);
      expect(d.rpcRoutes[tool.rpcMethod]?.actors).toEqual(["assistant"]);
    }
    expect(d.cliCommands).toHaveLength(0);
  });

  it("Given a request through the route, when called with the run id of the context, then the daemon asks the owner and the result carries no code", async () => {
    const out = (await descriptor().rpcRoutes.unlockRequest?.call(
      { scope: "session", session: "train", expiresInMinutes: 60 },
      asAssistant,
    )) as {
      requestId: string;
    };

    expect(out.requestId).toBe("req-1");
    expect(ctx.sent).toHaveLength(1);
    expect(Object.keys(out)).not.toContain("digits");
  });

  it("Given input that smuggles a code or an unknown field, when parsed, then the schema rejects it", () => {
    expect(() => unlockSchemas.request.parse({ scope: "session", session: "x", code: "123456" })).toThrow();
    expect(() => unlockSchemas.request.parse({ scope: "everything" })).toThrow();
    expect(() => unlockSchemas.revoke.parse({ scope: "all_sessions", totp: "123456" })).toThrow();
  });

  it("Given scope session without a session, or all_sessions with one, when called, then it is invalid input", async () => {
    const route = descriptor().rpcRoutes.unlockRequest;

    await expect(route?.call({ scope: "session" }, asAssistant)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    await expect(route?.call({ scope: "all_sessions", session: "train" }, asAssistant)).rejects.toMatchObject(
      {
        code: "INVALID_INPUT",
      },
    );
  });

  it("Given a route call without a run id, when requested, then it is refused", async () => {
    await expect(
      descriptor().rpcRoutes.unlockRequest?.call(
        { scope: "all_sessions" },
        { actor: "assistant", runId: null },
      ),
    ).rejects.toMatchObject({ code: "POLICY_DENIED" });
  });

  it("Given revoke and list through the routes, when called, then they work without any code", async () => {
    await askSession();
    await ctx.say(ctx.valid());
    const d = descriptor();

    const listed = (await d.rpcRoutes.unlockList?.call({}, asAssistant)) as { items: unknown[] };
    const revoked = (await d.rpcRoutes.unlockRevoke?.call(
      { scope: "session", session: "train" },
      asAssistant,
    )) as {
      revoked: number;
    };

    expect(listed.items).toHaveLength(1);
    expect(revoked.revoked).toBe(1);
  });
});

describe("owner-facing texts", () => {
  it("Given every text this module adds, when scanned, then none says TOTP, token, grant, OTP or the other banned words", () => {
    const pools = [...Object.values(OWN_TEXTS).flat(), ...EMPTY_LIST_TEXTS, ...NOTHING_TO_REVOKE_TEXTS];

    for (const text of pools) {
      expect(text).not.toMatch(BANNED);
      expect(hasBannedOwnerWord(text)).toBe(false);
    }
    for (const pool of [...Object.values(OWN_TEXTS), EMPTY_LIST_TEXTS, NOTHING_TO_REVOKE_TEXTS]) {
      expect(pool.length).toBeGreaterThanOrEqual(5);
    }
    expect(REQUEST_PHRASE_COUNT).toBeGreaterThanOrEqual(5);
  });

  it("Given a whole grant, wrong-code, lock, revoke and list session, when every message is scanned, then none contains a banned word", async () => {
    await askSession();
    await ctx.say(ctx.wrong());
    await ctx.say(ctx.valid());
    await askAll().catch(() => undefined);
    await ctx.service.revoke({ scope: "session", session: "train" }, OWNER_RUN);
    ctx.service.list();

    for (const text of [...ctx.sent, ctx.service.list().text]) {
      expect(text).not.toMatch(BANNED);
      expect(hasBannedOwnerWord(text)).toBe(false);
    }
  });

  it("Given the asks of two different requests, when rendered, then the phrasing differs; the same request reads the same", async () => {
    const first = await askSession();
    await ctx.say(ctx.valid());
    await askSession();
    expect(first.requestId).not.toBe("req-2");
    const seen = new Set<string>();
    for (let i = 0; i < 12; i++) {
      ctx.service.cancelPending();
      await askSession();
      seen.add((ctx.sent.at(-1) as string).replace(/"train" \(\w+\)/, ""));
    }

    expect(seen.size).toBeGreaterThan(1);
  });

  it("Given the module is created, when the voice situations it renders are checked, then each is a V14 situation", () => {
    const situations: string[] = Object.values(PromptSituation);

    for (const s of [
      "code_accepted",
      "code_accepted_delete_failed",
      "code_wrong",
      "code_locked_out",
      "code_replayed",
    ]) {
      expect(situations).toContain(s);
    }
    expect(createChatGrantService).toBeTypeOf("function");
  });
});
