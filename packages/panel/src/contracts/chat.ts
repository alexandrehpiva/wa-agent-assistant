/**
 * The chat as the panel sees the assistant: the port over the daemon (control calls and the event stream), the relay that
 * keeps one subscription for every open browser, and the timers both use. Types only: the implementations live in
 * `daemon/` (the socket), `chat/` (the relay) and `actions/` (the use cases).
 */
import type {
  ChatApprovalDecideInput,
  ChatApprovalDecideOutput,
  ChatCancelOutput,
  ChatCommandsOutput,
  ChatConnectionEvent,
  ChatEvent,
  ChatFileCleanupInput,
  ChatFileCleanupOutput,
  ChatFileLinkOutput,
  ChatFileListInput,
  ChatFileListOutput,
  ChatFilePutOutput,
  ChatFlaggedInput,
  ChatFlaggedOutput,
  ChatFlagInput,
  ChatFlagOutput,
  ChatGateSubmitInput,
  ChatGateSubmitOutput,
  ChatHistoryInput,
  ChatHistoryOutput,
  ChatNewConversationOutput,
  ChatPinOutput,
  ChatSearchInput,
  ChatSearchOutput,
  ChatSendInput,
  ChatSendOutput,
  ChatStateOutput,
  ChatSummaryOutput,
  ChatSummarySetInput,
  OwnerRequestDecideInput,
  OwnerRequestDecideOutput,
  OwnerRequestDetailOutput,
} from "@wa-agent/contracts";

/** What the panel calls on the assistant's web channel (RPC `chat*`, actor `cli`) and the stream of its events. */
export interface ChatDaemonPort {
  send(input: ChatSendInput): Promise<ChatSendOutput>;
  history(input: ChatHistoryInput): Promise<ChatHistoryOutput>;
  search(input: ChatSearchInput): Promise<ChatSearchOutput>;
  state(): Promise<ChatStateOutput>;
  commands(): Promise<ChatCommandsOutput>;
  cancel(): Promise<ChatCancelOutput>;
  decideApproval(input: ChatApprovalDecideInput): Promise<ChatApprovalDecideOutput>;
  /** The code is only in the request body of this one call: nothing here keeps, logs or returns it. */
  submitGateCode(input: ChatGateSubmitInput): Promise<ChatGateSubmitOutput>;
  newConversation(): Promise<ChatNewConversationOutput>;
  pin(messageId: string): Promise<ChatPinOutput>;
  unpin(messageId: string): Promise<ChatPinOutput>;
  /** Puts a flag of the closed list on a message / takes it off; both answer with the flags the message now has. */
  flag(input: ChatFlagInput): Promise<ChatFlagOutput>;
  unflag(input: ChatFlagInput): Promise<ChatFlagOutput>;
  /** The messages that carry a flag, newest first. */
  flagged(input: ChatFlaggedInput): Promise<ChatFlaggedOutput>;
  /** The continuity summary of the conversation: read it, save the owner's correction, delete it. */
  summaryGet(): Promise<ChatSummaryOutput>;
  summarySet(input: ChatSummarySetInput): Promise<ChatSummaryOutput>;
  summaryClear(): Promise<ChatSummaryOutput>;
  fileList(input: ChatFileListInput): Promise<ChatFileListOutput>;
  /** A link token for one file (the assistant signs it: one file, one conversation, five minutes). */
  fileLink(fileId: string): Promise<ChatFileLinkOutput>;
  fileCleanup(input: ChatFileCleanupInput): Promise<ChatFileCleanupOutput>;
  /** Streams `body` to the assistant as the file `name`; the panel keeps no byte of it. */
  putFile(name: string, body: AsyncIterable<Uint8Array>, recorded?: boolean): Promise<ChatFilePutOutput>;
  /** Opens the bytes of a file, all of it or a range; a refusal of the assistant is thrown before any byte flows. */
  getFile(input: ChatFileDownloadRequest): Promise<ChatFileDownload>;
  /** The full context of an owner request the daemon holds (open, or ended a moment ago); `detail` is `null` when it does not know the key. */
  ownerRequestDetail(key: string): Promise<OwnerRequestDetailOutput>;
  /** Approves or denies an open owner request through the gate of its answer on WhatsApp. The code is only in this call's body: nothing keeps, logs or returns it. */
  ownerRequestDecide(input: OwnerRequestDecideInput): Promise<OwnerRequestDecideOutput>;
  /** How many browser streams are open, so the assistant knows whether an approval can wait for the screen. */
  presence(openTabs: number): Promise<void>;
  /**
   * Opens `GET /stream/chat-events` (the journal after `after`, then live). Returns at once; the listener is called as
   * the stream opens, delivers lines and ends. `after` null asks for everything the journal holds.
   */
  openEventStream(after: number | null, listener: ChatStreamListener): ChatStreamHandle;
}

/** What a download asks of the assistant. */
export interface ChatFileDownloadRequest {
  id: string;
  /** The raw `Range` header of the browser. */
  range?: string;
  /** The link token, when the browser has no cookie. */
  token?: string;
  /** Serve audio inline for the player. */
  inline?: boolean;
}

/** The answer of a download: the assistant's status and headers (the ones that matter) and the bytes as a stream. */
export interface ChatFileDownload {
  status: number;
  headers: Readonly<Record<string, string>>;
  /** The bytes; `destroy` stops the read when the browser goes away. */
  body: AsyncIterable<Uint8Array> & { destroy(): unknown };
}

export interface ChatStreamListener {
  /** The assistant accepted the stream. */
  onOpen(): void;
  /** One event line (a ping or a line the panel does not know is not delivered). */
  onEvent(event: ChatEvent): void;
  /** The stream ended: `error` is why, or `null` when the assistant closed it cleanly. Called once. */
  onEnd(error: Error | null): void;
}

export interface ChatStreamHandle {
  /** Stops the stream; `onEnd` is not called afterwards. */
  close(): void;
}

/** A message the relay hands a browser connection: an event of the assistant or the panel's own connection event. */
export type ChatRelayMessage =
  | { kind: "event"; event: ChatEvent }
  | { kind: "connection"; connection: ChatConnectionEvent };

export type ChatRelaySink = (message: ChatRelayMessage) => void;

export interface ChatSubscription {
  /** Releases the browser connection; the relay closes its own subscription when nobody needs it. */
  unsubscribe(): void;
}

/** One subscription to the assistant's chat stream, shared by every open browser. */
export interface ChatRelay {
  /**
   * Attaches a browser connection. It first receives the connection state, then what it missed after `lastEventId`
   * (`null`: nothing), then a snapshot when a turn is running, then everything live, in order, never twice.
   */
  subscribe(lastEventId: number | null, sink: ChatRelaySink): Promise<ChatSubscription>;
  /** Looks at the assistant once at start: opens the stream when approvals are waiting. Never throws. */
  start(): Promise<void>;
  /** Looks again at whether the subscription is wanted (Web Push needs it with no browser open). Never throws. */
  wake(): void;
  /** Closes the subscription and every timer. */
  close(): Promise<void>;
}

/** The clock of the code that waits: real in production, driven by hand in tests. */
export interface Timers {
  setTimeout(callback: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
  setInterval(callback: () => void, ms: number): TimerHandle;
  clearInterval(handle: TimerHandle): void;
}
export type TimerHandle = object | number;
