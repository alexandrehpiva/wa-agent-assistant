/** `DaemonPort` over the assistant daemon's unix socket (HTTP RPC, actor `cli`). Reads no file of the assistant. */

import type { AssistantConfigProposeInput } from "@wa-agent/contracts";
import { agentTurnStatsOutputSchema } from "@wa-agent/contracts";
import type { SelfChatMessage } from "../contracts/domain.js";
import type {
  AskResult,
  AssistantConfigSnapshot,
  AssistantTopicHint,
  AssistantTurnStat,
  DaemonPort,
  DaemonStatus,
} from "../contracts/ports.js";
import { describeRefusal } from "./ask-reasons.js";
import { DaemonUnavailableError } from "./errors.js";
import { collectAfter, ROUTED_PAGE_SIZE } from "./routed-self-chat.js";
import { callRpc } from "./rpc-transport.js";
import {
  accountUsageSchema,
  configCancelSchema,
  configConfirmSchema,
  configGetSchema,
  configProposeSchema,
  contextSchema,
  newMessagesSchema,
  pageSchema,
  parseWire,
  simulateSchema,
  statusSchema,
  topicsSchema,
  toSelfChatMessage,
  toTopicHints,
} from "./wire.js";

/** Extra time over a long poll so the answer can arrive. */
const WAIT_MARGIN_MS = 10_000;
/** How long the routed fallback waits before looking again, at most. */
const ROUTED_POLL_MS = 3_000;

export interface SocketDaemonClientOptions {
  socketPath: string;
  /** Deadline for ordinary calls, in ms. */
  requestTimeoutMs?: number;
  /** Deadline for `askAssistant`, which waits only for the assistant to admit the request, in ms. */
  askTimeoutMs?: number;
  /** Language tag of the reasons returned by `askAssistant`. */
  language?: string;
  /** Pause of the routed fallback between two looks, in ms (default 3000). */
  routedPollMs?: number;
}

interface WaitInput {
  selfChat: string;
  sinceSeq: number;
  timeoutMs: number;
  limit: number;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class SocketDaemonClient implements DaemonPort {
  private readonly socketPath: string;
  private readonly requestTimeoutMs: number;
  private readonly askTimeoutMs: number;
  private readonly language: string;
  private readonly routedPollMs: number;

  constructor(options: SocketDaemonClientOptions) {
    this.socketPath = options.socketPath;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.askTimeoutMs = options.askTimeoutMs ?? 300_000;
    this.language = options.language ?? "pt-BR";
    this.routedPollMs = options.routedPollMs ?? ROUTED_POLL_MS;
  }

  private call(method: string, input: unknown, timeoutMs = this.requestTimeoutMs): Promise<unknown> {
    return callRpc({ socketPath: this.socketPath, method, input, timeoutMs });
  }

  async status(): Promise<DaemonStatus> {
    try {
      const status = parseWire(statusSchema, await this.call("status", {}), "status");
      return {
        reachable: true,
        state: status.state,
        selfChat: status.accountPhone,
        latestSeq: status.latestSeq,
      };
    } catch (error) {
      if (error instanceof DaemonUnavailableError) {
        return { reachable: false, state: null, selfChat: null, latestSeq: null };
      }
      throw error;
    }
  }

  async waitSelfChat(input: WaitInput): Promise<{ items: SelfChatMessage[]; cursor: number }> {
    const answer = parseWire(
      newMessagesSchema,
      await this.call(
        "waitForMessages",
        {
          sinceSeq: input.sinceSeq,
          chat: input.selfChat,
          includeFromMe: true,
          limit: input.limit,
          timeoutMs: input.timeoutMs,
        },
        input.timeoutMs + WAIT_MARGIN_MS,
      ),
      "waitForMessages",
    );
    if (answer.notice === undefined) {
      return { items: answer.items.map(toSelfChatMessage), cursor: answer.cursor };
    }
    return this.followRouted(input);
  }

  /** The daemon hides the self chat from the long poll: page `listMessages` instead, paced by the poll timeout. */
  private async followRouted(input: WaitInput): Promise<{ items: SelfChatMessage[]; cursor: number }> {
    const look = () =>
      collectAfter(
        async (cursor) => {
          const page = parseWire(
            pageSchema,
            await this.call("listMessages", {
              chat: input.selfChat,
              limit: ROUTED_PAGE_SIZE,
              ...(cursor === null ? {} : { cursor }),
            }),
            "listMessages",
          );
          return { items: page.items.map(toSelfChatMessage), nextCursor: page.nextCursor };
        },
        input.sinceSeq,
        input.limit,
      );
    const first = await look();
    if (first.items.length > 0) return first;
    await delay(Math.min(input.timeoutMs, this.routedPollMs));
    return look();
  }

  async listSelfChat(input: {
    selfChat: string;
    before?: number;
    limit: number;
  }): Promise<SelfChatMessage[]> {
    const page = parseWire(
      pageSchema,
      await this.call("listMessages", {
        chat: input.selfChat,
        limit: input.limit,
        ...(input.before === undefined ? {} : { before: input.before }),
      }),
      "listMessages",
    );
    return page.items.map(toSelfChatMessage);
  }

  async messageContext(input: {
    selfChat: string;
    messageId: string;
    before: number;
    after: number;
  }): Promise<SelfChatMessage[]> {
    const items = parseWire(
      contextSchema,
      await this.call("getMessageContext", {
        chat: input.selfChat,
        messageId: input.messageId,
        before: input.before,
        after: input.after,
      }),
      "getMessageContext",
    );
    return items.map(toSelfChatMessage);
  }

  async assistantTopics(): Promise<AssistantTopicHint[]> {
    try {
      const raw = parseWire(topicsSchema, await this.call("topicsList", {}), "topicsList");
      return toTopicHints(raw);
    } catch {
      // Topics are only a naming hint: a missing route or a failing call must not stop the ingestion.
      return [];
    }
  }

  async askAssistant(text: string): Promise<AskResult> {
    const answer = parseWire(
      simulateSchema,
      // `wait: false`: the daemon answers once the request is admitted; the reply comes later through the channel.
      await this.call("agentSimulate", { text, wait: false }, this.askTimeoutMs),
      "agentSimulate",
    );
    const accepted = answer.decision.trigger;
    return {
      accepted,
      reason: accepted ? null : describeRefusal(this.language, answer.decision.reason),
      runId: answer.runId,
    };
  }

  async assistantConfigGet(): Promise<AssistantConfigSnapshot> {
    return parseWire(configGetSchema, await this.call("assistantConfigGet", {}), "assistantConfigGet");
  }

  async assistantConfigPropose(input: AssistantConfigProposeInput) {
    return parseWire(
      configProposeSchema,
      await this.call("assistantConfigPropose", input),
      "assistantConfigPropose",
    );
  }

  /** The code is only in the request body of this one call: nothing here keeps, logs or returns it. */
  async assistantConfigConfirm(input: { confirmationId: string; code: string }) {
    return parseWire(
      configConfirmSchema,
      await this.call("assistantConfigConfirm", input),
      "assistantConfigConfirm",
    );
  }

  async assistantConfigCancel(input: { confirmationId: string }) {
    return parseWire(
      configCancelSchema,
      await this.call("assistantConfigCancel", input),
      "assistantConfigCancel",
    );
  }

  async accountUsage() {
    return parseWire(accountUsageSchema, await this.call("accountUsage", {}), "accountUsage");
  }

  async agentTurnStats(input: { since: number; until: number }): Promise<AssistantTurnStat[]> {
    // No text comes back: ids, moments and counts. A missing route (older assistant) rejects and the caller degrades.
    return parseWire(agentTurnStatsOutputSchema, await this.call("agentTurnStats", input), "agentTurnStats")
      .turns;
  }
}
