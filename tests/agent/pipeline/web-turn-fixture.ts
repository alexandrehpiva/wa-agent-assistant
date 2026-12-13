/**
 * The setup the chat-turn tests share: a real pipeline, a real approval service and the chat channel's event recorder,
 * with a scripted model and an in-memory SQLite database.
 */
import { createApprovalService, type DefaultApprovalService } from "../../../src/agent/approvals/index.js";
import { InMemoryChannelRegistry, type WebGate, WebTurn } from "../../../src/agent/channels/index.js";
import type { ApprovalDecision } from "../../../src/core/agent-ports.js";
import type { ChatTurnRequest } from "../../../src/core/channel-ports.js";
import { isLoneCode } from "../../../src/secrets/secret-screen.js";
import { FakeLedger, FakeSelfSender } from "../../helpers/fake-self-sender.js";
import { FakeChats, FakeRuns, makeTiers, SELF_JID } from "../approvals/harness.js";
import { createHarness, flush } from "./helpers.js";
import { EventChannel } from "./web-helpers.js";

export const SEND = "mcp__wa__wa_send_text";
export const sendToAlice = { chat: "Alice", text: "see you at 9" };

export type Setup = ReturnType<typeof setup>;

export function setup(options: { config?: unknown; fallbackSec?: number | null } = {}) {
  const channels = new InMemoryChannelRegistry();
  const web = new EventChannel();
  const runs = new FakeRuns();
  const ledger = new FakeLedger([]);
  const sender = new FakeSelfSender(ledger, []);
  sender.jid = SELF_JID;
  // The service needs the pipeline (which run belongs to the chat) and the pipeline needs the service: bound after.
  const holder: { h: ReturnType<typeof createHarness> | null } = { h: null };
  const live = () => {
    if (!holder.h) throw new Error("harness not ready");
    return holder.h;
  };
  const service: DefaultApprovalService = createApprovalService({
    store: {
      get approvals() {
        return live().store.approvals;
      },
    },
    sender,
    clock: {
      now: () => live().clock.now(),
      setTimer: (fn: () => void, ms: number) => live().clock.setTimer(fn, ms),
    },
    runs,
    chats: new FakeChats(),
    tiers: makeTiers(),
    ledger,
    generateCode: () => "A7K2",
    chatOf: (runId: string) => live().pipeline.webTurnOfRun(runId)?.conversationId ?? null,
  });
  const h = createHarness({
    config: {
      webChannel: {
        enabled: true,
        approvalFallbackSec: options.fallbackSec === undefined ? 60 : options.fallbackSec,
      },
      ...(options.config as object),
    },
    deps: {
      channels,
      approvals: service,
      ownerIntents: { match: () => null, isLoneCode },
    },
  });
  holder.h = h;
  return { h, web, service, runs, sender, channels };
}

export function request(text: string, id: string, over: Partial<ChatTurnRequest> = {}): ChatTurnRequest {
  return {
    messageId: id,
    clientId: `client-${id}`,
    text,
    subjectId: null,
    quoted: null,
    attachments: [],
    pendingRefs: [],
    receivedAt: 1_800_000_000_000,
    ...over,
  };
}

export async function settle(s: Setup): Promise<void> {
  await flush();
  await s.h.drain();
}

export async function askDuringTurn(
  s: Setup,
  turn: WebTurn,
): Promise<{ decision: Promise<ApprovalDecision> }> {
  s.h.runner.hold = true;
  turn.submit(request("send it", "m-ask"));
  await settle(s);
  const runId = s.h.runner.requests[0]?.runId as string;
  s.runs.start(runId);
  s.runs.see(runId, "tu-1", SEND, sendToAlice);
  const decision = s.service.request({ runId, toolUseId: "tu-1", toolName: SEND, input: sendToAlice });
  await flush();
  return { decision };
}

export function depsOf(s: Setup, gate: WebGate | null) {
  return {
    pipeline: s.h.pipeline,
    approvals: s.service,
    gate,
    conversations: s.h.store.conversations,
    files: null,
    clock: s.h.clock,
    config: () => s.h.config,
  };
}

export function webTurnOf(s: Setup): WebTurn {
  const turn = new WebTurn(depsOf(s, null));
  turn.registerChannel(s.web);
  return turn;
}
