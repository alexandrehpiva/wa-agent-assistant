/**
 * Helpers for the assistant core tests: a pipeline built on the REAL in-memory store, a fake clock, a
 * scripted runner (with a hold mode to prove queueing and cancellation) and a fake reply sender that
 * records the ledger before "sending", like the real `ReplySender`.
 */

import { BackendQueue, BackendRouter } from "../../../src/agent/backends/index.js";
import { ConversationService } from "../../../src/agent/conversation/service.js";
import {
  AgentPipeline,
  CommandRouter,
  DefaultTriggerPolicy,
  LoopGuard,
  type PipelineDeps,
  RunLimiter,
  SqliteAgentStore,
} from "../../../src/agent/index.js";
import type {
  ApprovalMatch,
  ClaudeRunner,
  ClaudeRunRequest,
  ClaudeRunResult,
  InboundCandidate,
  LedgerPurpose,
  ReplySender,
  RunTokenIssuer,
} from "../../../src/core/agent-ports.js";
import type { Message } from "../../../src/core/types.js";
import { type AssistantConfig, parseAssistantConfig } from "../../../src/policy/assistant-config-schema.js";
import { FakeClock } from "../../helpers/fake-clock.js";

export const SELF_JID = "5511900000000@s.whatsapp.net";
export const OTHER_JID = "5511911111111@s.whatsapp.net";

/** Waits for pending promises to settle (several cycles, no real timers). */
export async function flush(times = 8): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

let counter = 0;

/** Owner candidate: a fresh text message from the phone in the own chat. */
export function candidate(over: Partial<InboundCandidate> = {}, now = 1_800_000_000_000): InboundCandidate {
  counter += 1;
  return {
    messageId: `PHONE${counter}`,
    chatJid: SELF_JID,
    seq: counter,
    timestamp: now - 1000,
    receivedAt: now,
    fromMe: true,
    kind: "text",
    text: `request ${counter}`,
    forwarded: false,
    quotedMessageId: null,
    media: null,
    source: "phone",
    conversationId: "whatsapp",
    ...over,
  };
}

export type RunScript = Partial<ClaudeRunResult> & {
  events?: Parameters<NonNullable<ClaudeRunRequest["onEvent"]>>[0][];
  /** Partial text the model "writes" before it ends, handed to `onTextDelta` when the request has one. */
  textDeltas?: string[];
};

/**
 * Scripted runner. In `hold` mode each `run` only ends when the test calls `finish()`; an aborted
 * signal ends the run as `killed` (what the real runner does).
 */
export class TestRunner implements ClaudeRunner {
  readonly requests: ClaudeRunRequest[] = [];
  hold = false;
  private script: RunScript[] = [];
  private waiting: { resolve: (r: ClaudeRunResult) => void; req: ClaudeRunRequest }[] = [];

  enqueue(...scripts: RunScript[]): void {
    this.script.push(...scripts);
  }

  get inFlight(): number {
    return this.waiting.length;
  }

  /** Ends the oldest run in flight. */
  finish(script: RunScript = {}): void {
    const next = this.waiting.shift();
    if (!next) throw new Error("no run in flight");
    next.resolve(this.build(next.req, script));
  }

  run(req: ClaudeRunRequest): Promise<ClaudeRunResult> {
    this.requests.push(req);
    const script = this.script.shift() ?? {};
    for (const e of script.events ?? []) req.onEvent?.(e);
    let blockText = "";
    for (const text of script.textDeltas ?? []) {
      blockText += text;
      req.onTextDelta?.({ messageIndex: 0, blockIndex: 0, text, blockText });
    }
    if (!this.hold) return Promise.resolve(this.build(req, script));
    return new Promise((resolve) => {
      const entry = { resolve, req };
      this.waiting.push(entry);
      req.signal.addEventListener("abort", () => {
        this.waiting = this.waiting.filter((w) => w !== entry);
        resolve(this.build(req, { ok: false, failure: "killed", text: "" }));
      });
    });
  }

  private build(req: ClaudeRunRequest, script: RunScript): ClaudeRunResult {
    const { events: _events, textDeltas: _textDeltas, ...rest } = script;
    return {
      ok: true,
      text: "pong",
      sessionId: req.sessionId,
      numTurns: 1,
      costUsdDelta: 0.01,
      costUsdTotal: 0.01,
      permissionDenials: [],
      ...rest,
    };
  }
}

/**
 * The requests that answered the owner: the runner also receives the short summarizing turn of a rotation (it carries the
 * `<conversation_log>` block), which is not a turn of the conversation and never resumes a session.
 */
export function turnRequests(runner: TestRunner): ClaudeRunRequest[] {
  return runner.requests.filter((request) => !request.prompt.includes("<conversation_log>"));
}

export interface SentReply {
  id: string;
  text: string;
  purpose: LedgerPurpose;
  runId: string | null;
  /** The owner message the reply quoted, when it did. */
  quotedMessageId?: string;
}

/** Fake sender: pre-assigned id, ledger BEFORE the send (like the real one) and an optional echo handed back to the test. */
export class FakeReply implements ReplySender {
  readonly sent: SentReply[] = [];
  failNext = false;
  private n = 0;

  constructor(
    private readonly ledger: {
      register(e: { messageId: string; chatJid: string; purpose: LedgerPurpose; runId: string | null }): void;
    },
    private readonly prefix = "🤖 ",
  ) {}

  async reply(input: {
    runId: string | null;
    text: string;
    purpose: LedgerPurpose;
    quotedMessageId?: string | null;
  }): Promise<{ parts: number; redactions: number }> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("send failed");
    }
    this.n += 1;
    const id = `3EB0REPLY${this.n}`;
    this.ledger.register({ messageId: id, chatJid: SELF_JID, purpose: input.purpose, runId: input.runId });
    this.sent.push({
      id,
      text: `${this.prefix}${input.text}`,
      purpose: input.purpose,
      runId: input.runId,
      ...(input.quotedMessageId ? { quotedMessageId: input.quotedMessageId } : {}),
    });
    return { parts: 1, redactions: 0 };
  }

  /** What WhatsApp would return as the echo of a sent reply: `fromMe`, own chat, same id. */
  echoOf(reply: SentReply): InboundCandidate {
    return candidate({ messageId: reply.id, text: reply.text });
  }

  texts(): string[] {
    return this.sent.map((s) => s.text.replace(this.prefix, ""));
  }
}

export const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export const tokens: RunTokenIssuer = {
  issue: (runId) => `token-for-${runId}`,
  revoke: () => undefined,
  hashOf: (runId) => `hash-of-${runId}`,
};

export interface Harness {
  clock: FakeClock;
  store: SqliteAgentStore;
  config: AssistantConfig;
  runner: TestRunner;
  reply: FakeReply;
  pipeline: AgentPipeline;
  limiter: RunLimiter;
  /** Conversation thread, wired into the pipeline when `withConversation`. */
  conversation: ConversationService;
  selfJid: { value: string | null };
  approvals: { replies: ApprovalMatch[]; calls: string[] };
  /** Messages the fake "WhatsApp" can return (for `/retry` and the restart notice). */
  messages: Map<string, Message>;
  /** New pipeline on the SAME database (simulates the daemon restarting). */
  rebuild(): AgentPipeline;
  /** Delivers the candidate and waits for everything left in the background (queue included). */
  send(c: InboundCandidate): Promise<ReturnType<AgentPipeline["ingest"]>>;
  /** Advances the coalescing window and lets the queue work. */
  drain(): Promise<void>;
}

export function createHarness(
  options: { config?: unknown; deps?: Partial<PipelineDeps>; withConversation?: boolean } = {},
): Harness {
  const clock = new FakeClock();
  const store = new SqliteAgentStore({ path: ":memory:", clock });
  const conversation = new ConversationService({ store: store.conversation, clock });
  // The suite written before the continuity summary describes WhatsApp without it, so it pins `inWhatsapp` off (the
  // setting's off path is exactly the old behavior). The summary tests turn it on explicitly.
  const config = parseAssistantConfig({
    enabled: true,
    continuity: { inWhatsapp: false },
    ...(options.config as object),
  });
  const runner = new TestRunner();
  const reply = new FakeReply(store.ledger, config.replyPrefix);
  const selfJid = { value: SELF_JID as string | null };
  const backends = new BackendQueue({ specs: () => config.backends, state: store.backends, clock });
  const limiter = new RunLimiter({
    config: () => config.limits,
    runs: store.runs,
    state: store.state,
    backends,
    clock,
  });
  // The pipeline runs through the account queue, as in the daemon; every account answers with the same scripted runner.
  const router = new BackendRouter({
    queue: backends,
    state: store.backends,
    clock,
    createBackend: () => runner,
  });
  const guard = new LoopGuard({
    selfJid: () => selfJid.value,
    ledger: store.ledger,
    replyPrefix: () => config.replyPrefix,
    maxRequestAgeMs: () => config.trigger.maxRequestAgeSec * 1000,
    isKnown: (chat, id) => store.inbox.has(chat, id),
  });
  const policy = new DefaultTriggerPolicy({
    guard,
    isEnabled: () => config.enabled,
    isPaused: () => store.state.get().paused,
    acceptKinds: () => config.trigger.acceptKinds,
    audio: {
      enabled: () => config.audio.enabled,
      maxBytes: () => config.audio.maxBytes,
      maxSeconds: () => config.audio.maxSeconds,
    },
  });
  const approvals = { replies: [] as ApprovalMatch[], calls: [] as string[] };
  const messages = new Map<string, Message>();
  const build = () =>
    new AgentPipeline({
      config: () => config,
      store,
      host: {
        selfJid: () => selfJid.value,
        getMessageContext: async ({ messageId }) => {
          const found = messages.get(messageId);
          return found ? [found] : [];
        },
      },
      policy,
      runner: router,
      reply,
      runTokens: tokens,
      limiter,
      clock,
      logger,
      workspaceDir: "/tmp/workspace",
      startupRetryDelayMs: 0,
      commands: new CommandRouter(),
      approvals: {
        matchReply: ({ text }) => {
          approvals.calls.push(text);
          return approvals.replies.shift() ?? { matched: false };
        },
        cancelRun: () => undefined,
        listPending: () => [],
      },
      buildLaunch: () => ({
        profile: { kind: "assistant", argv: [], settings: {}, env: {} },
        mcpConfig: { wa: { command: "wa-mcp", args: [], env: {} } },
      }),
      ...(options.withConversation ? { conversation } : {}),
      ...options.deps,
    });
  const pipeline = build();
  const harness: Harness = {
    clock,
    store,
    config,
    runner,
    reply,
    pipeline,
    limiter,
    conversation,
    selfJid,
    approvals,
    messages,
    rebuild: build,
    async send(c) {
      const result = pipeline.ingest(c);
      await flush();
      return result;
    },
    async drain() {
      clock.advance(config.trigger.coalesceWindowMs + 1);
      await flush();
    },
  };
  return harness;
}
