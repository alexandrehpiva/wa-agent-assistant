/** Fakes of the daemon and classifier ports, for the ingestion tests. Fictional data only. */
import type { SelfChatMessage } from "../../src/contracts/domain.js";
import type {
  AskResult,
  AssistantTopicHint,
  AssistantTurnStat,
  ClassifierInput,
  ClassifierOutput,
  ClassifierPort,
  DaemonPort,
  DaemonStatus,
} from "../../src/contracts/ports.js";
import type { IngestLogger } from "../../src/ingest/types.js";

export const SELF_CHAT = "5511900000000";

export function message(
  seq: number,
  text: string | null,
  at = 1_000_000 + seq * 1000,
  kind = "text",
): SelfChatMessage {
  return { messageId: `msg-${seq}`, seq, at, kind, text, quotedMessageId: null, forwarded: false };
}

export function emptyOutput(): ClassifierOutput {
  return { newSubjects: [], items: [], pendingChanges: [], statusUpdates: [] };
}

export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await pause(5);
  }
}

export class FakeDaemon implements DaemonPort {
  reachable = true;
  selfChat: string | null = SELF_CHAT;
  topics: AssistantTopicHint[] = [];
  waitCalls: { sinceSeq: number; timeoutMs: number; limit: number }[] = [];
  /** When set, the next `waitSelfChat` calls reject with this error. */
  waitFailures = 0;
  private readonly store: SelfChatMessage[] = [];

  add(...messages: SelfChatMessage[]): void {
    this.store.push(...messages);
  }

  private latestSeq(): number {
    return this.store.reduce((max, m) => Math.max(max, m.seq), 0);
  }

  async status(): Promise<DaemonStatus> {
    if (!this.reachable) return { reachable: false, state: null, selfChat: null, latestSeq: null };
    return { reachable: true, state: "connected", selfChat: this.selfChat, latestSeq: this.latestSeq() };
  }

  async waitSelfChat(input: { selfChat: string; sinceSeq: number; timeoutMs: number; limit: number }) {
    this.waitCalls.push({ sinceSeq: input.sinceSeq, timeoutMs: input.timeoutMs, limit: input.limit });
    if (this.waitFailures > 0) {
      this.waitFailures -= 1;
      throw new Error("daemon connection cut");
    }
    const deadline = Date.now() + input.timeoutMs;
    for (;;) {
      const items = this.store
        .filter((m) => m.seq > input.sinceSeq)
        .sort((a, b) => a.seq - b.seq)
        .slice(0, input.limit);
      if (items.length > 0) {
        const exhausted = items.length < input.limit;
        const last = items[items.length - 1];
        return {
          items,
          cursor: exhausted ? Math.max(input.sinceSeq, this.latestSeq()) : (last?.seq ?? input.sinceSeq),
        };
      }
      if (Date.now() >= deadline) return { items: [], cursor: input.sinceSeq };
      await pause(Math.min(5, Math.max(0, deadline - Date.now())));
    }
  }

  async listSelfChat(input: { selfChat: string; before?: number; limit: number }) {
    return this.store
      .filter((m) => input.before === undefined || m.at < input.before)
      .sort((a, b) => b.at - a.at || b.seq - a.seq)
      .slice(0, input.limit);
  }

  async messageContext(): Promise<SelfChatMessage[]> {
    return [];
  }

  async assistantTopics(): Promise<AssistantTopicHint[]> {
    return this.topics;
  }

  /** Scripted turns of the assistant (duty measurement); `statsFail` makes the call reject like a missing route. */
  turnStats: AssistantTurnStat[] = [];
  statsFail = false;
  statsCalls: { since: number; until: number }[] = [];
  async agentTurnStats(input: { since: number; until: number }): Promise<AssistantTurnStat[]> {
    this.statsCalls.push(input);
    if (this.statsFail) throw new Error("the assistant has no such route");
    return this.turnStats.filter((turn) => turn.at >= input.since && turn.at < input.until);
  }

  async askAssistant(): Promise<AskResult> {
    throw new Error("askAssistant is not used by the ingestion tests");
  }

  async assistantConfigGet(): Promise<never> {
    throw new Error("the configuration is not used by the ingestion tests");
  }

  async assistantConfigPropose(): Promise<never> {
    throw new Error("the configuration is not used by the ingestion tests");
  }

  async assistantConfigConfirm(): Promise<never> {
    throw new Error("the configuration is not used by the ingestion tests");
  }

  async assistantConfigCancel(): Promise<never> {
    throw new Error("the configuration is not used by the ingestion tests");
  }

  async accountUsage(): Promise<never> {
    throw new Error("the account usage is not used by the ingestion tests");
  }
}

export class FakeClassifier implements ClassifierPort {
  inputs: ClassifierInput[] = [];
  /** Failures to raise before answering. */
  failures = 0;
  /** When set, every call rejects with this error (after being recorded). */
  failWith: Error | null = null;
  constructor(
    private readonly answer: (input: ClassifierInput) => ClassifierOutput,
    private readonly onCall?: () => Promise<void>,
  ) {}

  async classify(input: ClassifierInput): Promise<ClassifierOutput> {
    this.inputs.push(input);
    await this.onCall?.();
    if (this.failWith !== null) throw this.failWith;
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error("classifier unavailable");
    }
    return this.answer(input);
  }
}

export interface RecordingLogger extends IngestLogger {
  lines: { level: string; message: string; fields: Record<string, unknown> | undefined }[];
}

export function recordingLogger(): RecordingLogger {
  const lines: RecordingLogger["lines"] = [];
  const at = (level: string) => (message: string, fields?: Record<string, unknown>) => {
    lines.push({ level, message, fields });
  };
  return { lines, info: at("info"), warn: at("warn"), error: at("error") };
}

/** Files every message of a batch under the subject "Reforma da cozinha", creating it when it is not open yet. */
export function kitchenAnswer(input: ClassifierInput): ClassifierOutput {
  const known = input.subjects.find((s) => s.title === "Reforma da cozinha");
  return {
    newSubjects: known ? [] : [{ ref: "new:cozinha", title: "Reforma da cozinha", status: "Em andamento" }],
    items: input.messages.map((m) => ({
      seq: m.seq,
      subjectRef: known ? known.id : "new:cozinha",
      kind: "owner_message" as const,
      summary: `Resumo da mensagem ${m.seq}`,
      sessions: [],
      pendingTitle: null,
    })),
    pendingChanges: [],
    statusUpdates: [],
  };
}
