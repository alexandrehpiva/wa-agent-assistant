/**
 * Suggestion with a card and forwarding to the work session on the SAME Teams watch: `createWatchParts` over a
 * real `agent.sqlite` file, the fake `teams` as a real child process, the model scripted through the pipeline port
 * (suggestion and evaluation, both without tools) and the inbox through the signed writer into a temporary spool,
 * read back by the real hook.
 */
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentPipeline, DetachedRunRequest } from "../../src/agent/pipeline.js";
import { SqliteAgentStore } from "../../src/agent/store/agent-store.js";
import { createWatchForwardDelivery } from "../../src/daemon/watch-forward.js";
import { createWatchParts, type WatchParts } from "../../src/daemon/watch-parts.js";
import { diaryMigration } from "../../src/diary/store.js";
import { ensureKeyFile } from "../../src/inbox/envelope.js";
import { consumeInbox } from "../../src/inbox/hook-cli.js";
import { InboxSpoolWriter } from "../../src/inbox/spool-writer.js";
import { watchMigration, watchTeamsMigration, watchV2Migration } from "../../src/watch/index.js";
import { watchModule } from "../../src/watch/module.js";
import { WORK_REQUEST_RULES } from "../../src/watch/teams/forward-classify.js";
import { watchTeamsReplyMigration } from "../../src/watch/teams/reply-store.js";
import { FakeClock } from "../helpers/fake-clock.js";
import { createFakeTeams, type FakeTeams, RecordingLogger } from "../helpers/fake-teams-cli.js";
import { createHarness, type Harness } from "../helpers/harness.js";
import { waitUntil } from "../helpers/wait.js";

const ACCOUNT = "acme";
const CAROL = "19:carol-1a1@unq.gbl.spaces";
const SESSION = "0a1b2c3d-0000-4000-8000-00000000abcd";
const SESSION_NAME = "Acme Pay and board status";
const ASK = "Oi, manda a versão nova do documento de volumetria? Segredo-do-terceiro-5521";
const DRAFT = "Oi Carol, vou verificar e te retorno ainda hoje.";
const TASK = "Mandar a versão nova do documento de volumetria";
const SUGGESTION = JSON.stringify({
  summary: "Carol pediu a versão nova do documento.",
  draft: DRAFT,
  basis: [{ excerpt: "vou verificar", sources: ["M1"] }],
  gaps: [],
  confidence: "medium",
});

const route = (name: string) =>
  watchModule.rpcRoutes?.[name] as NonNullable<typeof watchModule.rpcRoutes>[string];
const cli = { actor: "cli" as const, runId: null };

let h: Harness;
let dir: string;
let spool: string;
let keyPath: string;
let clock: FakeClock;
let fake: FakeTeams;
let logger: RecordingLogger;
let outputs: { text: string; messageId: string; timestamp: number }[];
let runs: DetachedRunRequest[];
/** Output of the request evaluation; a promise that never resolves = an evaluation that never ends. */
let verdictReply: { status: string; text: string } | Promise<{ status: string; text: string }>;
/** Evaluation timeout passed to the daemon (absent = 60 s). */
let forwardTimeoutMs: number | undefined;
let suggestionReply: { status: string; text: string };
let opened: { agent: SqliteAgentStore; parts: WatchParts }[];

function eventLine(msgId: string, at: number) {
  return {
    schema: "teams/event@1",
    id: `${ACCOUNT}|${CAROL}|${msgId}|v1|message.created`,
    kind: "message.created",
    account: ACCOUNT,
    occurredAt: new Date(at).toISOString(),
    chat: { id: CAROL, type: "oneOnOne", topic: null },
    message: {
      id: msgId,
      version: "v1",
      from: { userId: "u1", displayName: "Carol Example", tenantId: null },
      fromSelf: false,
      text: ASK,
      mentionsSelf: false,
      replyToId: null,
    },
  };
}

async function openParts(): Promise<WatchParts> {
  const agent = new SqliteAgentStore({
    path: join(dir, "agent.sqlite"),
    clock,
    laterMigrations: [
      diaryMigration,
      watchMigration,
      watchV2Migration,
      watchTeamsMigration,
      watchTeamsReplyMigration,
    ],
  });
  const pipeline = {
    // Scripted model: the request evaluation (its own rules in the prompt) and the suggestion each get their own output.
    startDetached: (request: DetachedRunRequest) => {
      runs.push(request);
      const reply = request.prompt.startsWith(WORK_REQUEST_RULES) ? verdictReply : suggestionReply;
      return { runId: `run${runs.length}`, outcome: Promise.resolve(reply), cancel: () => undefined };
    },
    isPaused: () => false,
    runContext: () => null,
    markRunTainted: () => undefined,
  } as unknown as AgentPipeline;
  const record = (text: string, messageId: string) => {
    outputs.push({ text, messageId, timestamp: clock.now() });
    return { id: messageId, timestamp: clock.now(), outcome: "sent" as const };
  };
  const writer = new InboxSpoolWriter({ root: spool, key: ensureKeyFile(keyPath), now: () => clock.now() });
  let partsRef: WatchParts | null = null;
  const delivery = createWatchForwardDelivery({
    writer,
    job: (jobId) => {
      const job = partsRef?.service.store.getJob(jobId) ?? null;
      return job ? { state: job.state, workSession: job.context.workSession ?? null } : null;
    },
    session: async (id) => (id === SESSION ? { id: SESSION, name: SESSION_NAME } : null),
    activity: async () => "busy",
    hookOk: () => true,
    wake: async () => "rang_busy",
  });
  const parts = createWatchParts({
    db: agent.db,
    clock,
    host: h.service,
    pipeline: () => pipeline,
    sendSelf: async (text) => {
      record(text, `NOTICE${outputs.length}`);
    },
    cards: {
      sender: { sendSelfText: async ({ text, messageId }) => record(text, messageId) },
      lastSelfOutputBefore: (owner) =>
        [...outputs].reverse().find((o) => o.timestamp < owner.timestamp)?.messageId ?? null,
    },
    sessions: {
      read: async () => ({ turns: [] }),
      resolve: async (query) =>
        query.toLowerCase() === SESSION
          ? { status: "found", id: SESSION, name: SESSION_NAME }
          : { status: "none" },
      nameOf: () => null,
    },
    transcribe: () => null,
    scope: { roots: [], denyPatterns: [], home: dir },
    audioLanguage: "pt",
    teams: {
      command: fake.command,
      env: fake.envSource,
      runnerOptions: { restartBaseMs: 20, restartMaxMs: 100, killGraceMs: 300, loginRetryMs: 60_000 },
    },
    forwardToSession: () => delivery,
    ...(forwardTimeoutMs !== undefined ? { forwardTimeoutMs } : {}),
    logger,
  });
  partsRef = parts;
  opened.push({ agent, parts });
  await parts.start();
  return parts;
}

async function closeParts(parts: WatchParts): Promise<void> {
  await parts.stop();
  const entry = opened.find((o) => o.parts === parts);
  entry?.agent.close();
  opened = opened.filter((o) => o !== entry);
}

const sends = () => fake.calls().filter((c) => c.command === "send");
const messagesCalls = () => fake.calls().filter((c) => c.command === "messages");
const pending = (): string[] => {
  try {
    return readdirSync(join(spool, SESSION, "pending"));
  } catch {
    return [];
  }
};

/** `suggest_reply` watch with a work session; one event from Carol; the burst expires and the firing finishes. */
async function fireOnce(): Promise<WatchParts> {
  const t0 = clock.now();
  fake.setScenario({
    runs: {
      chats: [{ steps: [{ pageOf: [[{ id: CAROL, chatType: "oneOnOne", topic: null }]] }] }],
      events: [
        {
          steps: [
            { line: eventLine("m1", t0) },
            {
              line: {
                schema: "teams/cursor@1",
                account: ACCOUNT,
                cursor: "c1",
                gap: false,
                at: new Date(t0).toISOString(),
              },
            },
            { hang: true },
          ],
        },
      ],
      messages: [
        {
          steps: [
            {
              stdout: `${JSON.stringify({
                items: [
                  {
                    id: "m1",
                    createdAt: new Date(t0).toISOString(),
                    from: { displayName: "Carol Example" },
                    text: ASK,
                    kind: "message",
                    deleted: false,
                    fromSelf: false,
                  },
                ],
                nextCursor: null,
              })}\n`,
            },
          ],
        },
      ],
      send: [{ steps: [{ stdout: "sent\n" }] }],
    },
  });
  const parts = await openParts();
  await route("watchAdd").call(
    {
      name: "Acme Pay",
      targets: [{ chat: `teams:${ACCOUNT}:${CAROL}`, label: "Carol" }],
      action: "suggest_reply",
      workSession: SESSION,
    },
    cli,
  );
  await waitUntil(() => parts.service.store.loadCursor(ACCOUNT) === "c1" || undefined, "first batch");
  clock.advance(31_000);
  await parts.engine.flush();
  return parts;
}

function ownerNow(id: string) {
  clock.advance(1000);
  return { messageId: id, timestamp: clock.now() };
}

beforeEach(() => {
  h = createHarness();
  dir = realpathSync(mkdtempSync(join(tmpdir(), "wa-watch-teams-reply-forward-")));
  spool = join(dir, "inbox");
  keyPath = join(dir, "inbox.key");
  clock = new FakeClock(new Date(2026, 11, 8, 10, 0).getTime());
  fake = createFakeTeams({ runs: {} });
  logger = new RecordingLogger();
  outputs = [];
  runs = [];
  verdictReply = {
    status: "completed",
    text: JSON.stringify({ asksForWork: true, task: TASK, needsOwnerDecision: false }),
  };
  suggestionReply = { status: "completed", text: SUGGESTION };
  forwardTimeoutMs = undefined;
  opened = [];
});

afterEach(async () => {
  for (const o of [...opened]) await closeParts(o.parts);
  h.cleanup();
  fake.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

describe("Teams watch with suggest_reply and a work session", () => {
  it("given a work request, when the burst fires, then the session gets one signed note, the owner gets the forward line, the notice with the suggestion and the card last, and nothing is sent to Teams", async () => {
    const parts = await fireOnce();
    await waitUntil(() => outputs.length >= 3 || undefined, "forward, notice and card");

    // The card is the last output: a bare "1" without a quote still applies to it.
    expect(outputs).toHaveLength(3);
    expect(outputs[0]?.text).toContain(
      `I forwarded the request that arrived on Teams (Carol) to the session "${SESSION_NAME}"`,
    );
    expect(outputs[1]?.text).toContain("Teams · Carol (conversation)");
    expect(outputs[1]?.text).toContain("Suggested reply");
    expect(outputs[2]?.text).toContain("Reply on Teams? Nothing has been sent yet.");
    expect(sends()).toHaveLength(0);

    // Two tainted runs without tools: the request evaluation and the suggestion.
    expect(runs).toHaveLength(2);
    for (const run of runs) expect(run).toMatchObject({ kind: "watch_fire", tainted: true, noTools: true });

    const notes = consumeInbox(SESSION, { spool, keyPath, ttlMs: 3_600_000, now: clock.now() });
    expect(notes).toHaveLength(1);
    expect(notes[0]?.body).not.toContain("Segredo-do-terceiro-5521");
    expect(notes[0]?.contexts?.find((c) => c.source === "daemon")?.text).toContain(
      "Segredo-do-terceiro-5521",
    );

    // One more tick: nothing repeats.
    clock.advance(5 * 60_000);
    await parts.engine.flush();
    expect(runs).toHaveLength(2);
    expect(pending()).toHaveLength(0);

    // The owner replies 1 without quoting: the draft goes out once in Carol's chat.
    expect(await parts.teamsReplies?.matchDigit("1", 0, ownerNow("OWNER1"))?.()).toBe(
      "Sent on Teams (Carol).",
    );
    expect(sends().map((c) => c.stdin)).toEqual([DRAFT]);
  });

  it("given an evaluation that fails, when the burst fires, then the suggestion and the card still go out and nothing reaches the box", async () => {
    verdictReply = { status: "failed", text: "" };
    const parts = await fireOnce();
    await waitUntil(() => outputs.length >= 3 || undefined, "line, notice and card");
    expect(outputs[0]?.text).toContain("I could not assess whether the Teams message (Carol) asks for work");
    expect(outputs.at(-1)?.text).toContain("Reply on Teams? Nothing has been sent yet.");
    expect(pending()).toHaveLength(0);
    expect(parts.service.store.listFires(null, 5)[0]?.outcome).toBe("suggested");
  });

  it("given an evaluation that does not end, when the time cap passes, then the suggestion and the card still go out with the card last, and nothing reaches the box", async () => {
    verdictReply = new Promise(() => undefined);
    forwardTimeoutMs = 100;
    const parts = await fireOnce();
    await waitUntil(() => outputs.length >= 3 || undefined, "line, notice and card");
    expect(outputs[0]?.text).toContain("I could not assess whether the Teams message (Carol) asks for work");
    expect(outputs.at(-1)?.text).toContain("Reply on Teams? Nothing has been sent yet.");
    expect(pending()).toHaveLength(0);
    expect(parts.service.store.listFires(null, 5)[0]?.outcome).toBe("suggested");
  });

  it("given a suggestion run that fails, when the burst fires, then the work request is still forwarded once", async () => {
    suggestionReply = { status: "failed", text: "" };
    await fireOnce();
    await waitUntil(() => outputs.length >= 2 || undefined, "forward line and fixed notice");
    expect(outputs[0]?.text).toContain(
      "I forwarded the request that arrived on Teams (Carol) to the session",
    );
    expect(pending()).toHaveLength(1);
    expect(sends()).toHaveLength(0);
  });

  it("given a forward, when the round is over, then the chat was read once for the evaluation and once for the suggestion, and the third-party text is in no log and no watch table", async () => {
    await fireOnce();
    await waitUntil(() => outputs.length >= 3 || undefined, "forward, notice and card");
    // One read for the request evaluation and another for the suggestion (each with its own cap).
    expect(messagesCalls()).toHaveLength(2);
    const agent = opened[0]?.agent as SqliteAgentStore;
    const tables = agent.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'watch_%'")
      .all() as { name: string }[];
    const dump = JSON.stringify(tables.map((t) => agent.db.prepare(`SELECT * FROM ${t.name}`).all()));
    expect(dump).not.toContain("Segredo-do-terceiro-5521");
    expect(dump).not.toContain(TASK);
    expect(logger.dump()).not.toContain("Segredo-do-terceiro-5521");
    expect(logger.dump()).not.toContain(TASK);
  });
});
