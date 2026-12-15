/**
 * Every adjustable key of the assistant changes something the assistant does. A key that the Settings screen shows but
 * nothing reads is a change that does nothing (and, for a limit whose raise asks for the authenticator code, a code
 * for nothing). Each probe moves one key through the real `applyLiveSettings` (what the daemon calls after a change)
 * to the two ends of its screen range and observes a real consumer: the run limiter, the reply limiter, the run request
 * of the pipeline, the session rotation, the approval service or the usage alerts. The two observations must differ.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ASSISTANT_SETTING_KEYS, type SettingEntry, settingEntry } from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import { approvalTtlMsOf } from "../../src/agent/approvals/approval-service.js";
import type { AdvisedAccount } from "../../src/agent/backends/account-advisor.js";
import { BackendQueue } from "../../src/agent/backends/index.js";
import { LoopGuard } from "../../src/agent/inbox/loop-guard.js";
import type { AssistantParts } from "../../src/agent/index.js";
import { createAssistantRuntimeFactory, RunLimiter, SqliteAgentStore } from "../../src/agent/index.js";
import { SelfSendRateLimiter } from "../../src/agent/limits.js";
import { judgeSettingsFrom, TaintJudge } from "../../src/agent/taint-judge/judge.js";
import { alertThresholdsOf, UsageAlerts } from "../../src/agent/usage-alerts.js";
import { type AssistantConfig, parseAssistantConfig } from "../../src/policy/index.js";
import { ChatFileStore, fileLimitsOf } from "../../src/web-channel/files.js";
import { askFor, flush, makeHarness } from "../agent/approvals/harness.js";
import { candidate, createHarness } from "../agent/pipeline/helpers.js";
import { askDuringTurn, setup, webTurnOf } from "../agent/pipeline/web-turn-fixture.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { pdfBytes, pngBytes } from "../web-channel/file-fixtures.js";
import { openStore, tempDir } from "../web-channel/helpers.js";

const HOUR = 3_600_000;
const sendToAlice = { chat: "Alice", text: "see you at 9" };

/** Moves a key on a configuration the way the daemon does after a change on the screen. */
function applyLive(config: AssistantConfig, key: string, value: number | null): void {
  createAssistantRuntimeFactory({} as AssistantParts)({ config } as never).applyLiveSettings?.({
    [key]: value,
  });
}

function limiterFixture(config: AssistantConfig) {
  const clock = new FakeClock();
  const store = new SqliteAgentStore({ path: ":memory:", clock });
  const queue = new BackendQueue({ specs: () => config.backends, state: store.backends, clock });
  const limiter = new RunLimiter({
    config: () => config.limits,
    runs: store.runs,
    state: store.state,
    backends: queue,
    clock,
  });
  let count = 0;
  const addRun = (cost: number, at: number) =>
    store.runs.insert({
      runId: `run-${++count}`,
      triggerKind: "phone",
      inboxIds: [],
      startedAt: at,
      endedAt: at,
      status: "ok",
      claudeSessionId: null,
      model: null,
      numTurns: null,
      costUsd: cost,
      failure: null,
      tainted: false,
      delegatedSessionId: null,
    });
  return { clock, limiter, addRun };
}

/** The limits of the first run request of the pipeline once the key moved. */
async function requestLimitsWith(key: string, value: number | null): Promise<unknown> {
  const h = createHarness();
  applyLive(h.config, key, value);
  await h.send(candidate());
  await h.drain();
  return h.runner.requests[0]?.limits;
}

/** Is the third message told "busy" once the key moved: one runs, one waits, and the next one arrives? */
async function overflowIsRefusedWith(key: string, value: number | null): Promise<boolean> {
  const h = createHarness();
  applyLive(h.config, key, value);
  h.runner.hold = true;
  await h.send(candidate({ text: "running" }));
  await h.drain();
  await h.send(candidate({ text: "queued" }));
  await h.send(candidate({ text: "one too many" }));
  return h.reply.texts().join("\n").includes("I'm busy and the queue is full");
}

/** Does the guard of the inbox call a request from one hour ago stale once the key moved? */
function staleAfterAnHourWith(key: string, value: number | null): unknown {
  const config = parseAssistantConfig({});
  const clock = new FakeClock();
  const store = new SqliteAgentStore({ path: ":memory:", clock });
  const guard = new LoopGuard({
    selfJid: () => "5511900000000@s.whatsapp.net",
    ledger: store.ledger,
    replyPrefix: () => config.replyPrefix,
    maxRequestAgeMs: () => config.trigger.maxRequestAgeSec * 1000,
    isKnown: (chat, id) => store.inbox.has(chat, id),
  });
  applyLive(config, key, value);
  const now = clock.now();
  return guard.check(candidate({ chatJid: "5511900000000@s.whatsapp.net", timestamp: now - HOUR }, now), now);
}

/** After `turns` turns and `idleMs` of silence, does the next turn continue the same Claude session? */
async function resumesAfter(
  key: string,
  value: number | null,
  turns: number,
  idleMs: number,
): Promise<boolean> {
  const h = createHarness({ config: { limits: { runsPerHour: 120, repliesPerMinute: 60 } } });
  applyLive(h.config, key, value);
  for (let i = 0; i < turns; i += 1) {
    await h.send(candidate());
    await h.drain();
  }
  h.clock.advance(idleMs);
  await h.send(candidate({}, h.clock.now()));
  await h.drain();
  return h.runner.requests.at(-1)?.resume === true;
}

/**
 * What the pipeline does with a conversation that goes past its limit once the key moved: whether the next turn
 * resumes, how many summarizing turns ran, and the size of what the new session was given. WhatsApp is used (the
 * summary is on there for these probes), the model is the scripted one and answers the summary with `summaryChars`.
 */
async function rotationWith(
  key: string,
  value: number | null,
  scenario: { turns: number; percent?: number; summaryChars?: number },
): Promise<unknown> {
  const h = createHarness({
    config: {
      limits: { runsPerHour: 1000, repliesPerMinute: 1000 },
      ...(scenario.percent === undefined ? { session: { rotateAfterTurns: 40 } } : {}),
    },
  });
  applyLive(
    h.config,
    "assistant.continuity.inWhatsapp",
    key === "assistant.continuity.inWhatsapp" ? value : 1,
  );
  applyLive(h.config, key, value);
  for (let i = 0; i < scenario.turns; i += 1) {
    if (scenario.percent !== undefined) h.runner.enqueue({ contextPercent: scenario.percent });
    await h.send(candidate({ text: `request number ${i}` }, h.clock.now()));
    await h.drain();
  }
  h.runner.enqueue({
    text: "we agreed to pay the invoice on friday. ".repeat(Math.ceil((scenario.summaryChars ?? 200) / 39)),
  });
  await h.send(candidate({ text: "the last request" }, h.clock.now()));
  await h.drain();
  const requests = h.runner.requests;
  const summarizing = requests.findIndex((request) => request.prompt.includes("<conversation_log>"));
  // The turn right after the summarizing one is the one that reaches the new session; with none, the last turn.
  const turn =
    summarizing === -1
      ? requests.filter((request) => request.prompt.includes("the last request")).at(-1)
      : requests[summarizing + 1];
  return {
    resumed: turn?.resume === true,
    summarized: summarizing !== -1,
    promptChars: turn?.prompt.length ?? 0,
  };
}

function refused(limiter: SelfSendRateLimiter): boolean {
  try {
    limiter.check();
    return false;
  } catch {
    return true;
  }
}

function account(over: Partial<AdvisedAccount>): AdvisedAccount {
  return {
    id: "main",
    configDir: null,
    measured: true,
    measuredAt: 1,
    blocked: false,
    blockedUntil: null,
    headroomPercent: null,
    fiveHourPercent: 60,
    fiveHourResetsAt: 1_000,
    weeklyPercent: 10,
    weeklyResetsAt: 9_000,
    ...over,
  };
}

/** Number of notices the usage alerts say after a run, with the thresholds read from the live configuration. */
async function alertsSaid(key: string, value: number | null, runsToday: number): Promise<number> {
  const config = parseAssistantConfig({});
  applyLive(config, key, value);
  const clock = new FakeClock(Date.UTC(2026, 11, 13, 15, 0, 0));
  const said: string[] = [];
  let memory = { plan: {}, turnsDay: null } as { plan: Record<string, string>; turnsDay: string | null };
  const alerts = new UsageAlerts({
    thresholds: () => alertThresholdsOf(config),
    advisor: {
      read: () => ({ fetchedAt: clock.now(), activeAccountId: null, accounts: [account({})] }),
      refresh: async () => undefined,
    },
    runsSince: () => runsToday,
    clock,
    timeZone: () => "America/Sao_Paulo",
    memory: {
      load: () => structuredClone(memory),
      save: (next) => {
        memory = structuredClone(next);
      },
    },
    announce: async (text) => void said.push(text),
  });
  alerts.afterRun();
  await alerts.idle();
  return said.length;
}

/** Whether an approval card nobody answers has reached WhatsApp after 30 seconds, with the chat tab still open. */
async function approvalSentToWhatsAppWith(value: number | null): Promise<unknown> {
  const s = setup();
  applyLive(s.h.config, "assistant.webChannel.approvalFallbackSec", value);
  const turn = webTurnOf(s);
  turn.setPresence(1, s.h.clock.now());
  await askDuringTurn(s, turn);
  for (let i = 0; i < 3; i += 1) {
    s.h.clock.advance(10_000);
    turn.setPresence(1, s.h.clock.now());
  }
  await flush();
  return { sentToWhatsApp: s.sender.sent.length };
}

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/** What the chat's file store does with a write once the key moved: the reason it refused, or the warnings it raised. */
async function fileStoreWith(
  key: string,
  value: number | null,
  bytes: Uint8Array,
  stored: { size: number } | null,
): Promise<unknown> {
  const config = parseAssistantConfig({});
  applyLive(config, key, value);
  const clock = new FakeClock();
  const stores = openStore(clock, tempDir());
  const warnings: number[] = [];
  const files = new ChatFileStore({
    root: join(tempDir(), "files"),
    stores,
    clock,
    settings: () => config.webChannel,
    onQuotaWarning: (usage) => warnings.push(usage.percent),
  });
  // Space the store already uses (a row stands for bytes that were kept earlier).
  if (stored !== null) {
    stores.channelFiles.insert({
      id: "earlier",
      hash: "a".repeat(64),
      name: "earlier.pdf",
      mime: "application/pdf",
      size: stored.size,
      kind: "document",
      origin: "owner",
      available: true,
      conversationId: "web",
      messageId: null,
      createdAt: 1,
      lastUsedAt: 1,
    });
  }
  const outcome = await files
    .write(
      { name: "probe", origin: "owner", conversationId: "web", limits: fileLimitsOf(config.webChannel) },
      (async function* () {
        yield bytes;
      })(),
    )
    .then(
      () => "stored",
      (error: { details?: { reason?: string } }) => error.details?.reason ?? "failed",
    );
  return { outcome, warnings };
}

/** One observation of what the assistant does with the key at `value`. */
type Probe = (value: number | null, entry: SettingEntry) => Promise<unknown>;

const PROBES: Readonly<Record<string, Probe>> = {
  "assistant.limits.runsPerHour": async (value) => {
    const config = parseAssistantConfig({});
    const f = limiterFixture(config);
    for (let i = 0; i < 3; i += 1) f.addRun(0, f.clock.now() - 1000 - i);
    applyLive(config, "assistant.limits.runsPerHour", value);
    return f.limiter.check().ok;
  },
  "assistant.limits.dailyBudgetUsd": async (value) => {
    const config = parseAssistantConfig({});
    const f = limiterFixture(config);
    f.addRun(6, f.clock.now() - 2 * HOUR);
    applyLive(config, "assistant.limits.dailyBudgetUsd", value);
    return f.limiter.check().ok;
  },
  "assistant.limits.circuitBreakerFailures": async (value) => {
    const config = parseAssistantConfig({});
    const f = limiterFixture(config);
    applyLive(config, "assistant.limits.circuitBreakerFailures", value);
    return f.limiter.recordFailure().tripped;
  },
  "assistant.limits.repliesPerMinute": async (value) => {
    const config = parseAssistantConfig({});
    const limiter = new SelfSendRateLimiter(() => config.limits.repliesPerMinute, new FakeClock());
    applyLive(config, "assistant.limits.repliesPerMinute", value);
    limiter.check();
    return refused(limiter);
  },
  "assistant.runner.maxBudgetUsdPerRun": (value) =>
    requestLimitsWith("assistant.runner.maxBudgetUsdPerRun", value),
  "assistant.runner.maxTurns": (value) => requestLimitsWith("assistant.runner.maxTurns", value),
  "assistant.runner.wallClockSec": (value) => requestLimitsWith("assistant.runner.wallClockSec", value),
  "assistant.runner.idleSec": (value) => requestLimitsWith("assistant.runner.idleSec", value),
  // The queue and the guard read the live trigger settings at each request.
  "assistant.trigger.maxQueue": (value) => overflowIsRefusedWith("assistant.trigger.maxQueue", value),
  "assistant.trigger.maxRequestAgeSec": async (value) =>
    staleAfterAnHourWith("assistant.trigger.maxRequestAgeSec", value),
  "assistant.approvals.ttlSec": async (value) => {
    const config = parseAssistantConfig({});
    applyLive(config, "assistant.approvals.ttlSec", value);
    const h = makeHarness({ ttlMs: () => approvalTtlMsOf(config.approvals) });
    void askFor(h, "mcp__wa__wa_send_text", sendToAlice);
    await flush();
    const record = h.service.listPending()[0];
    return record === undefined ? null : record.expiresAt - record.createdAt;
  },
  "assistant.session.rotateAfterTurns": (value) =>
    resumesAfter("assistant.session.rotateAfterTurns", value, 5, 0),
  "assistant.session.rotateAfterIdleHours": async (value, entry) =>
    resumesAfter("assistant.session.rotateAfterIdleHours", value, 1, (entry.min + 0.5) * HOUR),
  // The chat's file store reads the four limits at each write, so a change on the screen applies at once.
  "assistant.webChannel.maxImageMb": (value) =>
    fileStoreWith("assistant.webChannel.maxImageMb", value, pngBytes(Math.floor(1.5 * MIB)), null),
  "assistant.webChannel.maxDocumentMb": (value) =>
    fileStoreWith("assistant.webChannel.maxDocumentMb", value, pdfBytes(2 * MIB), null),
  "assistant.webChannel.fileQuotaGb": (value) =>
    fileStoreWith("assistant.webChannel.fileQuotaGb", value, pdfBytes(1000), { size: GIB }),
  "assistant.webChannel.fileWarnPercent": (value) =>
    fileStoreWith("assistant.webChannel.fileWarnPercent", value, pdfBytes(1000), { size: 3 * GIB }),
  // The chat turn reads the fallback time when a card is raised: with a tab open and reporting, whether the card has
  // gone to WhatsApp after half a minute of nobody answering.
  "assistant.webChannel.approvalFallbackSec": (value) => approvalSentToWhatsAppWith(value),
  "assistant.session.rotateAtContextPercent": (value) =>
    rotationWith("assistant.session.rotateAtContextPercent", value, { turns: 2, percent: 62 }),
  "assistant.continuity.recentMessages": (value) =>
    rotationWith("assistant.continuity.recentMessages", value, { turns: 40 }),
  "assistant.continuity.maxSummaryChars": (value) =>
    rotationWith("assistant.continuity.maxSummaryChars", value, { turns: 40, summaryChars: 9000 }),
  "assistant.continuity.inWhatsapp": (value) =>
    rotationWith("assistant.continuity.inWhatsapp", value, { turns: 40 }),
  // The content judge reads its block of the live configuration at every call.
  "assistant.taintJudge.enabled": (value) => judgeWith("assistant.taintJudge.enabled", value, {}),
  "assistant.taintJudge.timeoutSec": (value) =>
    judgeWith("assistant.taintJudge.timeoutSec", value, { delayMs: 1300 }),
  "assistant.taintJudge.maxConcurrent": (value) =>
    judgeWith("assistant.taintJudge.maxConcurrent", value, { items: 8, delayMs: 30 }),
  "assistant.taintJudge.maxItemsPerTurn": (value) =>
    judgeWith("assistant.taintJudge.maxItemsPerTurn", value, { items: 3 }),
  "assistant.taintJudge.maxChars": (value) =>
    judgeWith("assistant.taintJudge.maxChars", value, { textChars: 1000 }),
  "assistant.taintJudge.cacheMinutes": (value) =>
    judgeWith("assistant.taintJudge.cacheMinutes", value, { repeatAfterMin: 2 }),
  "assistant.taintJudge.cacheEntries": (value) =>
    judgeWith("assistant.taintJudge.cacheEntries", value, { items: 2, repeatFirst: true }),
  "assistant.alerts.planUsagePercent": (value) => alertsSaid("assistant.alerts.planUsagePercent", value, 0),
  "assistant.alerts.dailyTurns": (value) => alertsSaid("assistant.alerts.dailyTurns", value, 30),
};

/**
 * The content judge with one key moved: a fake model answers `safe`; the probe reports what the judge did (the outcome of
 * each text, how many model runs happened, the most at once), so a key that nothing reads gives the same report at both ends.
 */
async function judgeWith(
  key: string,
  value: number | null,
  scenario: {
    items?: number;
    delayMs?: number;
    textChars?: number;
    repeatAfterMin?: number;
    repeatFirst?: boolean;
  },
): Promise<unknown> {
  const config = parseAssistantConfig({});
  applyLive(config, "assistant.taintJudge.enabled", key === "assistant.taintJudge.enabled" ? value : 1);
  applyLive(config, key, value);
  let at = 1_800_000_000_000;
  let runs = 0;
  let live = 0;
  let peak = 0;
  const judge = new TaintJudge({
    runner: {
      async run() {
        runs += 1;
        live += 1;
        peak = Math.max(peak, live);
        await new Promise((resolve) => setTimeout(resolve, scenario.delayMs ?? 5));
        live -= 1;
        return { ok: true, text: '{"verdict":"safe","category":"none","reason":"ordinary"}' };
      },
    },
    rubric: async () => ({ text: "RUBRIC", version: "v1" }),
    settings: () => judgeSettingsFrom(config.taintJudge),
    now: () => at,
  });
  const text = (n: number): string => `item ${n} `.padEnd(scenario.textChars ?? 20, "x");
  const items = Array.from({ length: scenario.items ?? 1 }, (_, n) => ({
    kind: "message" as const,
    text: text(n),
  }));
  const first = await judge.assess(items);
  if (scenario.repeatAfterMin !== undefined) at += scenario.repeatAfterMin * 60_000;
  const again =
    scenario.repeatAfterMin !== undefined || scenario.repeatFirst === true
      ? await judge.assess([items[0] as (typeof items)[number]])
      : [];
  return { outcomes: [...first, ...again].map((a) => a.outcome), runs, peak };
}

function entriesOfTheAssistant(): SettingEntry[] {
  return ASSISTANT_SETTING_KEYS.flatMap((key) => {
    const entry = settingEntry(key);
    return entry === undefined ? [] : [entry];
  });
}

describe("the approval deadline reaches the daemon's two readers", () => {
  const parts = readFileSync(new URL("../../src/daemon/assistant-parts.ts", import.meta.url), "utf8");

  it("Given the daemon's wiring, When the approval service and the permission tool take their deadline, Then both read the live ttlSec", () => {
    expect(parts).toContain("approvalTtlMsOf(ctx.config.approvals)");
    expect(parts).toContain("ttlMs: () => permTtlMs(ctx)");
    expect(parts).not.toContain("approvals.ttlMinutes");
  });
});

describe("every adjustable key of the assistant changes what it does", () => {
  it("Given the registry, When listing the assistant keys, Then each has a probe and no probe is left without a key", () => {
    const keys = entriesOfTheAssistant().map((entry) => entry.key);

    expect(Object.keys(PROBES).sort()).toEqual([...keys].sort());
  });

  it.each(entriesOfTheAssistant().map((entry) => [entry.key, entry] as const))(
    "Given %s, When its value moves from one end of the range to the other, Then the assistant behaves differently",
    async (key, entry) => {
      const probe = PROBES[key] as Probe;

      const atMin = await probe(entry.min, entry);
      const atMax = await probe(entry.max, entry);

      expect(JSON.stringify(atMin), key).not.toEqual(JSON.stringify(atMax));
    },
  );
});
