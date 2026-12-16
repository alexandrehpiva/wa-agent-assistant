/** `ChatDaemonPort` over the assistant daemon's unix socket (HTTP RPC `chat*` and the event stream, actor `cli`). */
import {
  CHAT_RPC,
  type ChatApprovalDecideInput,
  type ChatFileCleanupInput,
  type ChatFileListInput,
  type ChatFlaggedInput,
  type ChatFlagInput,
  type ChatGateSubmitInput,
  type ChatHistoryInput,
  type ChatRpcMethod,
  type ChatSearchInput,
  type ChatSendInput,
  type ChatSummarySetInput,
  chatApprovalDecideOutputSchema,
  chatCancelOutputSchema,
  chatCommandsOutputSchema,
  chatFileCleanupOutputSchema,
  chatFileLinkOutputSchema,
  chatFileListOutputSchema,
  chatFlaggedOutputSchema,
  chatFlagOutputSchema,
  chatGateSubmitOutputSchema,
  chatHistoryOutputSchema,
  chatNewConversationOutputSchema,
  chatPinOutputSchema,
  chatPresenceOutputSchema,
  chatSearchOutputSchema,
  chatSendOutputSchema,
  chatStateOutputSchema,
  chatSummaryOutputSchema,
  OWNER_REQUEST_RPC,
  type OwnerRequestDecideInput,
  type OwnerRequestRpcMethod,
  ownerRequestDecideOutputSchema,
  ownerRequestDetailOutputSchema,
} from "@wa-agent/contracts";
import type { z } from "zod";
import type {
  ChatDaemonPort,
  ChatFileDownloadRequest,
  ChatStreamHandle,
  ChatStreamListener,
} from "../contracts/chat.js";
import { getChatFile, putChatFile } from "./chat-files-client.js";
import { DEFAULT_STREAM_IDLE_MS, openChatEventStream } from "./chat-stream.js";
import { callRpc } from "./rpc-transport.js";
import { parseWire } from "./wire.js";

export interface SocketChatClientOptions {
  socketPath: string;
  /** Deadline for an ordinary call, in ms. */
  requestTimeoutMs?: number;
  /** Inactivity deadline of a file upload or download, in ms (a large file keeps the socket busy, so it only needs to move). */
  fileTimeoutMs?: number;
  /** How long the event stream may stay silent before it counts as dead, in ms. */
  streamIdleMs?: number;
}

export class SocketChatClient implements ChatDaemonPort {
  private readonly socketPath: string;
  private readonly requestTimeoutMs: number;
  private readonly streamIdleMs: number;
  private readonly fileTimeoutMs: number;

  constructor(options: SocketChatClientOptions) {
    this.socketPath = options.socketPath;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.streamIdleMs = options.streamIdleMs ?? DEFAULT_STREAM_IDLE_MS;
    this.fileTimeoutMs = options.fileTimeoutMs ?? 60_000;
  }

  /** One call, with the answer read against the contract schema of the method. */
  private async call<S extends z.ZodType>(
    method: ChatRpcMethod | OwnerRequestRpcMethod,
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

  pin(messageId: string) {
    return this.call(CHAT_RPC.pin, chatPinOutputSchema, { messageId });
  }

  unpin(messageId: string) {
    return this.call(CHAT_RPC.unpin, chatPinOutputSchema, { messageId });
  }

  flag(input: ChatFlagInput) {
    return this.call(CHAT_RPC.flag, chatFlagOutputSchema, input);
  }

  unflag(input: ChatFlagInput) {
    return this.call(CHAT_RPC.unflag, chatFlagOutputSchema, input);
  }

  flagged(input: ChatFlaggedInput) {
    return this.call(CHAT_RPC.flagged, chatFlaggedOutputSchema, input);
  }

  summaryGet() {
    return this.call(CHAT_RPC.summaryGet, chatSummaryOutputSchema, {});
  }

  summarySet(input: ChatSummarySetInput) {
    return this.call(CHAT_RPC.summarySet, chatSummaryOutputSchema, input);
  }

  summaryClear() {
    return this.call(CHAT_RPC.summaryClear, chatSummaryOutputSchema, {});
  }

  fileList(input: ChatFileListInput) {
    return this.call(CHAT_RPC.fileList, chatFileListOutputSchema, input);
  }

  fileLink(fileId: string) {
    return this.call(CHAT_RPC.fileLink, chatFileLinkOutputSchema, { fileId });
  }

  fileCleanup(input: ChatFileCleanupInput) {
    return this.call(CHAT_RPC.fileCleanup, chatFileCleanupOutputSchema, input);
  }

  putFile(name: string, body: AsyncIterable<Uint8Array>, recorded = false) {
    return putChatFile({ socketPath: this.socketPath, timeoutMs: this.fileTimeoutMs }, name, body, recorded);
  }

  getFile(input: ChatFileDownloadRequest) {
    return getChatFile({ socketPath: this.socketPath, timeoutMs: this.fileTimeoutMs }, input);
  }

  ownerRequestDetail(key: string) {
    return this.call(OWNER_REQUEST_RPC.detail, ownerRequestDetailOutputSchema, { key });
  }

  /** The code is only in the request body of this one call: nothing here keeps, logs or returns it. */
  ownerRequestDecide(input: OwnerRequestDecideInput) {
    return this.call(OWNER_REQUEST_RPC.decide, ownerRequestDecideOutputSchema, input);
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
