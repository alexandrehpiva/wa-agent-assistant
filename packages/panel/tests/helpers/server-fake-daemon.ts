import type { SelfChatMessage } from "../../src/contracts/domain.js";
import type {
  AskResult,
  AssistantTopicHint,
  AssistantTurnStat,
  DaemonPort,
  DaemonStatus,
} from "../../src/contracts/ports.js";

export const SELF_CHAT = "5511900000000";

/** A DaemonPort for tests: scripted answers, with a record of what the panel asked. */
export class FakeDaemon implements DaemonPort {
  reachable = true;
  askResult: AskResult = { accepted: true, reason: null, runId: "run-1" };
  askThrows = false;
  messages: SelfChatMessage[] = [];
  topics: AssistantTopicHint[] = [];
  readonly asked: string[] = [];
  readonly contextCalls: { selfChat: string; messageId: string; before: number; after: number }[] = [];

  async status(): Promise<DaemonStatus> {
    return this.reachable
      ? { reachable: true, state: "connected", selfChat: SELF_CHAT, latestSeq: 10 }
      : { reachable: false, state: null, selfChat: null, latestSeq: null };
  }

  async waitSelfChat(): Promise<{ items: SelfChatMessage[]; cursor: number }> {
    return { items: [], cursor: 0 };
  }

  async listSelfChat(): Promise<SelfChatMessage[]> {
    return [];
  }

  async messageContext(input: {
    selfChat: string;
    messageId: string;
    before: number;
    after: number;
  }): Promise<SelfChatMessage[]> {
    if (!this.reachable) throw new Error("socket closed");
    this.contextCalls.push(input);
    return this.messages;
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

  async askAssistant(text: string): Promise<AskResult> {
    if (this.askThrows) throw new Error("socket closed");
    this.asked.push(text);
    return this.askResult;
  }
}

export function chatMessage(
  patch: Partial<SelfChatMessage> & { messageId: string; at: number },
): SelfChatMessage {
  return { seq: 1, kind: "text", text: "texto ficticio", quotedMessageId: null, forwarded: false, ...patch };
}
