/**
 * Ports of the channels (ADR 0005). The assistant core (queue, prompt, harness, tools, approvals, limits) talks to the
 * owner through a `ChannelAdapter`: WhatsApp is one, the panel chat is another. This file only declares types, so it
 * imports no module of the assistant; the wire shapes that the panel also reads come from `@wa-agent/contracts`.
 *
 * Two more ports live here. `ChannelRegistry` is how an adapter becomes known to the pipeline, and `ChatTurnPort` is the
 * way the `web-channel` module reaches the pipeline (it must not import `agent`): the daemon binds it, as it binds the
 * panel module.
 */
import type {
  ChannelId,
  ChatApprovalDecision,
  ChatApprovalState,
  ChatApprovalVia,
  ChatCard,
  ChatCommand,
  ChatGateResult,
  ChatMessageRef,
  ChatSendPendingRef,
  ChatStatus,
  ChatSummary,
  ChatTurnFailReason,
  ConversationId,
  FileRef,
  OwnerRequestDetail,
  QuotedText,
} from "@wa-agent/contracts";

export type { ChannelId, ConversationId, FileRef };
/** A message of a conversation, by channel (the quote lookup takes one). */
export type MessageRef = ChatMessageRef;
export type { QuotedText };

// ---- the adapter -------------------------------------------------------------

/** How a channel wants its text and what it can do. The core reads this; it never asks "which channel is it". */
export interface ChannelCapabilities {
  /** `whatsapp`: WhatsApp formatting (asterisks, no tables). `markdown`: Markdown with tables, lists and code blocks. */
  format: "whatsapp" | "markdown";
  /** Largest part of a reply, or `null` when the channel does not split (3000 on WhatsApp, none on the web). */
  maxPartChars: number | null;
  /** The channel shows text while it is written (`delta` turn events). */
  streaming: boolean;
  /** The channel shows approval buttons (otherwise the approval is a code to answer). */
  buttons: boolean;
  /** The channel delivers files as cards. */
  files: boolean;
  /** The channel plays the assistant's voice replies. */
  voiceOut: boolean;
}

/** Where a file to deliver is: on disk (WhatsApp sends from a path) or already stored and registered (the chat). */
export type OutboundFileSource = { type: "path"; path: string } | { type: "stored"; file: FileRef };

/** One thing the core hands a channel to deliver to the owner. */
export type OutboundItem =
  | {
      kind: "text";
      text: string;
      replyTo: MessageRef | null;
      turnId: string | null;
      /** `transcript_echo` is the line that shows the owner what was heard in a voice note; absent means a reply. */
      purpose?: "reply" | "transcript_echo";
      /** The owner message this text answers or echoes (WhatsApp links every part of an echo to the voice note). */
      sourceMessageId?: string | null;
    }
  | { kind: "notice"; code: string; text: string; turnId?: string | null }
  | { kind: "card"; card: ChatCard; turnId: string | null }
  | {
      kind: "file";
      name: string;
      mime: string;
      source: OutboundFileSource;
      caption: string | null;
      /** The turn the file answers, when there is one (the chat puts the card in that turn). */
      turnId?: string | null;
    }
  | { kind: "voice"; path: string; seconds: number; turnId?: string | null };

/** What the channel reports back for a delivery. */
export interface DeliveryReceipt {
  /** The id the channel gave the delivered message, or `null` when it has none to give (a notice). */
  messageId: string | null;
  /** How many parts the item became (WhatsApp splits long text; the chat sends one). */
  parts: number;
  deliveredAt: number;
}

/** Why a turn ended without finishing. */
export type TurnFailReason = ChatTurnFailReason;

/**
 * What the core says about a turn while it runs, in the words of the core. The web adapter turns each kind into the chat
 * events of the contract; WhatsApp ignores the ones it has no use for. Twelve kinds.
 */
export type TurnEvent =
  | { kind: "queued"; turnId: string; position: number }
  | { kind: "started"; turnId: string }
  /** Text appended since the previous delta; `offset` is the character offset where it starts. */
  | { kind: "delta"; turnId: string; offset: number; text: string }
  | {
      kind: "tool";
      turnId: string;
      toolCallId: string;
      tool: string;
      phase: "started" | "finished";
      /** A readable, localized label (never arguments or content). Set on `started`. */
      label: string | null;
      /** Set on `finished`. */
      ok: boolean | null;
      durationMs: number | null;
    }
  | {
      kind: "approval";
      turnId: string;
      approvalId: string;
      phase: "requested" | "resolved";
      summary: string;
      destination: string | null;
      expiresAt: number;
      /** Set on `resolved`: how it ended and where. `via` is `null` when nobody decided (expired). */
      state: ChatApprovalState;
      via: ChatApprovalVia | null;
      /** Set on `requested`: the warnings the WhatsApp card of the same request carries, as data. */
      thirdPartyContext?: boolean;
      delegatedSession?: boolean;
      strictRoute?: boolean;
    }
  | {
      kind: "gate";
      turnId: string;
      gateId: string;
      phase: "requested" | "resolved";
      reason: string;
      attemptsLeft: number;
      expiresAt: number;
      /** `pending` on `requested`; the end state on `resolved`. */
      state: "pending" | "accepted" | "rejected" | "expired";
    }
  | { kind: "file"; turnId: string; messageId: string; file: FileRef }
  | { kind: "notice"; code: string; text: string }
  /** What was heard in an audio the owner sent: the request text, which the channel shows under the audio. */
  | { kind: "transcript"; turnId: string; messageId: string; text: string }
  | { kind: "finished"; turnId: string; durationMs: number }
  | { kind: "failed"; turnId: string; reason: TurnFailReason }
  /** The session was replaced; `summaryAt` is when the new summary was written, or `null` when there is none. */
  | { kind: "rotated"; summaryAt: number | null };

/** The kinds of `TurnEvent`, for code that must handle every one. */
export const TURN_EVENT_KINDS = [
  "queued",
  "started",
  "delta",
  "tool",
  "approval",
  "gate",
  "file",
  "notice",
  "transcript",
  "finished",
  "failed",
  "rotated",
] as const satisfies readonly TurnEvent["kind"][];

/**
 * A way to talk to the owner. Input stays `InboundCandidate` (its `source` and `conversationId` say where it came from);
 * this is the way out and the signals around it.
 */
export interface ChannelAdapter {
  readonly id: ChannelId;
  readonly capabilities: ChannelCapabilities;
  deliver(item: OutboundItem): Promise<DeliveryReceipt>;
  /** Called by the core as a turn of this channel's conversation moves. Must not throw and must not block. */
  onTurnEvent?(event: TurnEvent): void;
  /** `working` while a turn of this channel runs, `idle` otherwise (WhatsApp shows "typing"). */
  setActivity(state: "idle" | "working"): void;
  /** The text of a message the owner quoted, read from the channel's own history; `null` when it is gone. */
  quoteOf?(ref: MessageRef): Promise<QuotedText | null>;
}

/** How an adapter becomes known to the pipeline. One adapter per channel; registering again replaces it. */
export interface ChannelRegistry {
  /** Returns the function that removes it. */
  register(adapter: ChannelAdapter): () => void;
  get(id: ChannelId): ChannelAdapter | null;
}

// ---- the port of the web channel into the pipeline ------------------------------

/**
 * A request of the owner in the web conversation, after the web channel stored the message. The pipeline runs it
 * through the same entry filters, queue, prompt, harness and tools as a WhatsApp request.
 */
export interface ChatTurnRequest {
  /** Id of the stored message (the turn answers it). */
  messageId: string;
  clientId: string;
  text: string;
  /** The subject open on screen, used as the default context of the turn. */
  subjectId: string | null;
  /** The quoted messages, already read from the history, in the order the owner chose (empty when none). */
  quotes: readonly QuotedText[];
  /** Files sent with the message, already validated and stored. */
  attachments: readonly FileRef[];
  /**
   * Pending items the owner pointed at; the pipeline resolves them by `eventId` and does not trust `title`. A reference
   * may carry the dossier the panel read (detail, origin, history): it reaches the prompt as labeled data and is not stored.
   */
  pendingRefs: readonly ChatSendPendingRef[];
  /**
   * The request of the daemon the owner is adjusting with the assistant, as the daemon's hub described it when the message
   * was sent: its key and its full context. The pipeline gives the turn the context and the instruction to handle it.
   */
  ownerRequest?: OwnerRequestTurnRef;
  receivedAt: number;
}

/** A request of the daemon attached to a chat turn. `detail` is the hub's snapshot (`state` tells whether it was still open). */
export interface OwnerRequestTurnRef {
  key: string;
  detail: OwnerRequestDetail;
}

/** The part of the daemon's owner-request hub the web channel reads: the detail of a key it knows, or `null`. */
export interface OwnerRequestLookup {
  detail(key: string): OwnerRequestDetail | null;
}

/** Why the pipeline did not take a request (a machine reason; the web channel words it for the chat). */
export type ChatRefusalReason = "paused" | "disabled" | "rate_limited" | "usage_wait" | "too_large" | "empty";

export type ChatSubmitResult =
  | {
      accepted: true;
      turnId: string;
      /** Turns ahead of this one, counting the one running: 0 starts now, 1 means one ahead (`turn.queued`). */
      queuePosition: number;
    }
  | { accepted: false; reason: ChatRefusalReason };

/** What the pipeline knows that the chat state shows. */
export interface ChatPipelineState {
  status: ChatStatus;
  /** Set while a turn of the web conversation is queued or running. */
  turnId: string | null;
  queuePosition: number | null;
  /** When the usage limit lifts, set while the status is `usage_wait`. */
  resetAt: number | null;
  /** Context use Claude reported at the end of the last web turn, or `null` when not reported. */
  contextPercent: number | null;
  /** Approvals and code requests of the web conversation that still wait for the owner. */
  pendingApprovals: readonly {
    approvalId: string;
    summary: string;
    destination: string | null;
    expiresAt: number;
    messageId: string;
    /** The warnings of the request, as the card of the message carries them (absent reads as false). */
    thirdPartyContext?: boolean;
    delegatedSession?: boolean;
    strictRoute?: boolean;
  }[];
  pendingGate: {
    gateId: string;
    reason: string;
    attemptsLeft: number;
    expiresAt: number;
    messageId: string;
  } | null;
}

/**
 * What the `web-channel` module may ask of the pipeline. Every method acts on the web conversation only. A refusal
 * is a `WaError` whose `details.reason` is one of the chat reasons of the contract (`already_resolved`, `not_found`,
 * `gate_denied`, `gate_locked`); the code of a gate is handed over and forgotten, never logged or stored.
 */
export interface ChatTurnPort {
  /** Puts a request of the owner in the shared queue (one turn at a time across channels). */
  submit(request: ChatTurnRequest): ChatSubmitResult;
  /** Same effect as `/cancel` on the web conversation's turn and the queue. */
  cancel(): { cancelled: boolean };
  state(): ChatPipelineState;
  /** The slash commands the chat suggests, with their descriptions in the language of the owner. */
  commands(): readonly ChatCommand[];
  /** Answers a pending approval by a button; the decision never reaches the model as owner text. */
  decideApproval(input: {
    approvalId: string;
    decision: ChatApprovalDecision;
  }): Promise<{ state: ChatApprovalState }>;
  /** Checks a code against a pending gate with the gate's own attempt limits. */
  submitGateCode(input: {
    gateId: string;
    code: string;
  }): Promise<{ result: ChatGateResult; attemptsLeft: number }>;
  /** Same effect as `/new`: the next web turn starts a fresh session (with a summary when one exists). */
  newConversation(): { rotatedAt: number };
  /** The continuity summary of the web conversation. */
  summary(): ChatSummary | null;
  setSummary(text: string): ChatSummary;
  clearSummary(): void;
  /** Open browser tabs reported by the panel; feeds the WhatsApp fallback of approvals. */
  setPresence(openTabs: number, at: number): void;
  /** The web turn a run answers while it runs (the file tool delivers into that turn), or `null` for any other run. */
  webTurnOfRun(runId: string): { turnId: string } | null;
  /** Marks the run as one that read text it cannot vouch for (the quote tools do it for a message that is not clean). */
  markRunTainted?(runId: string): void;
}
