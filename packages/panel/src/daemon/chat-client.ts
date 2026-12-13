/** `ChatDaemonPort` over the assistant daemon's unix socket (HTTP RPC `chat*` and the event stream, actor `cli`). */
import {
  CHAT_RPC,
  type ChatApprovalDecideInput,
  type ChatGateSubmitInput,
  type ChatHistoryInput,
  type ChatRpcMethod,
  type ChatSearchInput,
  type ChatSendInput,
  chatApprovalDecideOutputSchema,
  chatCancelOutputSchema,
  chatCommandsOutputSchema,
  chatGateSubmitOutputSchema,
  chatHistoryOutputSchema,
  chatNewConversationOutputSchema,
  chatPresenceOutputSchema,
  chatSearchOutputSchema,
  chatSendOutputSchema,
  chatStateOutputSchema,
} from "@wa-agent/contracts";
import type { z } from "zod";
import type { ChatDaemonPort, ChatStreamHandle, ChatStreamListener } from "../contracts/chat.js";
import { DEFAULT_STREAM_IDLE_MS, openChatEventStream } from "./chat-stream.js";
import { callRpc } from "./rpc-transport.js";
import { parseWire } from "./wire.js";

export interface SocketChatClientOptions {
  socketPath: string;
  /** Deadline for an ordinary call, in ms. */
  requestTimeoutMs?: number;
  /** How long the event stream may stay silent before it counts as dead, in ms. */
  streamIdleMs?: number;
}

export class SocketChatClient implements ChatDaemonPort {
  private readonly socketPath: string;
  private readonly requestTimeoutMs: number;
  private readonly streamIdleMs: number;

  constructor(options: SocketChatClientOptions) {
    this.socketPath = options.socketPath;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.streamIdleMs = options.streamIdleMs ?? DEFAULT_STREAM_IDLE_MS;
  }

  /** One call, with the answer read against the contract schema of the method. */
  private async call<S extends z.ZodType>(
    method: ChatRpcMethod,
    schema: S,
    input: unknown,
  ): Promise<z.infer<S>> {
    const data = await callRpc({
      socketPath: this.socketPath,
      method,
      input,
      timeoutMs: this.requestTimeoutMs,
    });
    return parseWire(schema, data, method);
  }

  send(input: ChatSendInput) {
    return this.call(CHAT_RPC.send, chatSendOutputSchema, input);
  }

  history(input: ChatHistoryInput) {
    return this.call(CHAT_RPC.history, chatHistoryOutputSchema, input);
  }

  search(input: ChatSearchInput) {
    return this.call(CHAT_RPC.search, chatSearchOutputSchema, input);
  }

  state() {
    return this.call(CHAT_RPC.state, chatStateOutputSchema, {});
  }

  commands() {
    return this.call(CHAT_RPC.commands, chatCommandsOutputSchema, {});
  }

  cancel() {
    return this.call(CHAT_RPC.cancel, chatCancelOutputSchema, {});
  }

  decideApproval(input: ChatApprovalDecideInput) {
    return this.call(CHAT_RPC.approvalDecide, chatApprovalDecideOutputSchema, input);
  }

  /** The code is only in the request body of this one call: nothing here keeps, logs or returns it. */
  submitGateCode(input: ChatGateSubmitInput) {
    return this.call(CHAT_RPC.gateSubmit, chatGateSubmitOutputSchema, input);
  }

  newConversation() {
    return this.call(CHAT_RPC.newConversation, chatNewConversationOutputSchema, {});
  }

  async presence(openTabs: number): Promise<void> {
    await this.call(CHAT_RPC.presence, chatPresenceOutputSchema, { openTabs });
  }

  openEventStream(after: number | null, listener: ChatStreamListener): ChatStreamHandle {
    return openChatEventStream({
      socketPath: this.socketPath,
      after,
      listener,
      idleMs: this.streamIdleMs,
    });
  }
}
