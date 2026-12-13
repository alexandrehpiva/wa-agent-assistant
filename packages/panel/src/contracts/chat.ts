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
  ChatGateSubmitInput,
  ChatGateSubmitOutput,
  ChatHistoryInput,
  ChatHistoryOutput,
  ChatNewConversationOutput,
  ChatSearchInput,
  ChatSearchOutput,
  ChatSendInput,
  ChatSendOutput,
  ChatStateOutput,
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
  /** How many browser streams are open, so the assistant knows whether an approval can wait for the screen. */
  presence(openTabs: number): Promise<void>;
  /**
   * Opens `GET /stream/chat-events` (the journal after `after`, then live). Returns at once; the listener is called as
   * the stream opens, delivers lines and ends. `after` null asks for everything the journal holds.
   */
  openEventStream(after: number | null, listener: ChatStreamListener): ChatStreamHandle;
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
