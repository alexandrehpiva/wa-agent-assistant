import {
  ChatApprovalState,
  ChatCardKind,
  ChatEventType,
  type ChatFlag,
  type ChatGateState,
  type ChatMessage,
  ChatNoticeCode,
  type ChatPin,
  type ChatReplyTo,
  type ChatSseData,
  type ChatStateOutput,
  ChatStatus,
  type ChatTurnFailReason,
  type FileRef,
} from "@wa-agent/contracts";
import type { ChatHistoryOutput, OwnerRequestRef, PendingApproval, PendingGate } from "../../api/types.js";

/**
 * The state of the chat screen and the one function that changes it. Everything that arrives from the assistant (the
 * page of messages, the state, every event of the stream) goes through `chatReducer`, so the rules of ordering and
 * repetition live in one place: a stored event is applied once by its id, a text delta is placed by its offset, the
 * final message of a turn replaces the deltas, and a message the owner sent shows at once and is matched to the
 * stored one by its `clientId`.
 */

export type ToolPhase = "running" | "ok" | "failed";

export interface ToolStep {
  id: string;
  label: string;
  phase: ToolPhase;
  durationMs: number | null;
}

export type TurnEnd = "finished" | "failed";

/** What the screen knows about one turn: the text written so far, its tools and how it ended. */
export interface TurnView {
  id: string;
  /** The text being written (not yet replaced by the final message), or `null` when none is on screen. */
  live: string | null;
  tools: ToolStep[];
  ended: TurnEnd | null;
  failReason: ChatTurnFailReason | null;
  /**
   * True from the moment a delta showed that text was missed (its offset lies past the end of the text on screen) until
   * a snapshot replaces the text. Deltas are not applied meanwhile: gluing them on would hide the hole.
   */
  gap: boolean;
}

export type SendFailure = "unreachable" | "refused";

/** A message the owner sent that the assistant has not confirmed yet (or that did not go through). */
export interface OutboxItem {
  clientId: string;
  text: string;
  subjectId: string | null;
  pendingRefs: ReadonlyArray<{ eventId: string; title: string }>;
  /** The messages this one replies to, in the order chosen, with the excerpts the bubble shows until the assistant confirms. */
  replyTos: readonly ChatReplyTo[];
  /** The files already uploaded that go with the message. */
  attachments: readonly FileRef[];
  /** The request of the daemon this message is about (the owner is adjusting it with the assistant). */
  ownerRequest?: OwnerRequestRef;
  at: number;
  status: "sending" | "failed";
  failure: SendFailure | null;
}

/** A quiet line of the conversation that is not a stored message (a notice, a restart marker). */
export interface QuietLine {
  id: string;
  kind: "notice" | "rotated";
  code: string;
  text: string;
  /** The `seq` of the last message when it arrived: the line is shown after it. */
  afterSeq: number;
  /** When the event happened. */
  at: number;
  /** For a `rotated` line: when the summary the new session starts from was written, or `null` when it has none. */
  summaryAt: number | null;
}

/**
 * The notice codes of a stored system message that marks a restart of the session: a summary was carried over, or the
 * new session began without one. The words are the screen's own (`t.chat.rotated`).
 */
export const ROTATION_CODES = {
  withSummary: ChatNoticeCode.ContextSummarized,
  fresh: ChatNoticeCode.ContextRotated,
} as const;

/** A stored rotation marker and the event of the same rotation are the same line when they are this close in time. */
const ROTATION_MATCH_MS = 5000;

/** The rotation a stored system message marks, or `null` when the message is anything else. */
export function rotationOf(message: ChatMessage): { summary: boolean } | null {
  if (message.role !== "system") return null;
  for (const card of message.cards) {
    if (card.kind !== ChatCardKind.Notice) continue;
    if (card.code === ROTATION_CODES.withSummary) return { summary: true };
    if (card.code === ROTATION_CODES.fresh) return { summary: false };
  }
  return null;
}

export type ChatPhase =
  /** Not asked yet. */
  | "idle"
  | "loading"
  | "ready"
  /** The assistant's web channel is off: the button is not shown. */
  | "disabled"
  /** The assistant did not answer: the button is not shown until it does. */
  | "unavailable"
  /** The channel is on but the conversation could not be read: the sheet offers to try again. */
  | "error";

export interface ChatState {
  phase: ChatPhase;
  /** The panel's link to the assistant's stream (`chat.connection`). */
  connected: boolean;
  lastEventId: number;
  status: ChatStatus;
  queuePosition: number | null;
  activeTurnId: string | null;
  resetAt: number | null;
  messages: ChatMessage[];
  hasMoreBefore: boolean;
  /** True while the messages shown are a window around an old message and the newest ones are not loaded. */
  hasMoreAfter: boolean;
  /** The summary the conversation has (when it was written and whether the owner edited it), or `null`. */
  summary: { at: number; edited: boolean } | null;
  /** The share of the model's context in use, as the last turn reported it, or `null` when not reported. */
  contextPercent: number | null;
  outbox: OutboxItem[];
  turns: Record<string, TurnView>;
  quiet: QuietLine[];
  approvals: PendingApproval[];
  gate: PendingGate | null;
  /** The pinned messages (at most three), newest pin first, the order the assistant lists them. */
  pins: ChatPin[];
  /** The text of each voice note, by message id, once it is transcribed (`message.updated` carries it). */
  transcripts: Record<string, string>;
  /** Events that arrived before the first load finished; applied right after it. */
  buffered: ChatSseData[];
  /** How many messages were added by the stream since the page was loaded (for the sheet's own bookkeeping). */
  nextQuietId: number;
  /** Counts the times a hole in the live text was found; each one makes the controller open the stream again. */
  gaps: number;
}

export const initialChatState: ChatState = {
  phase: "idle",
  connected: true,
  lastEventId: 0,
  status: ChatStatus.Ready,
  queuePosition: null,
  activeTurnId: null,
  resetAt: null,
  messages: [],
  hasMoreBefore: false,
  hasMoreAfter: false,
  summary: null,
  contextPercent: null,
  outbox: [],
  turns: {},
  quiet: [],
  approvals: [],
  gate: null,
  pins: [],
  transcripts: {},
  buffered: [],
  nextQuietId: 1,
  gaps: 0,
};

export type ChatAction =
  | { type: "loading" }
  | { type: "disabled" }
  | { type: "unavailable" }
  | { type: "loadFailed" }
  /**
   * The newest page and the state, read from the assistant. `keepOlder` is for a re-read after a break: the older pages
   * the owner already scrolled through stay when the new page reaches them, so the list does not jump back.
   */
  | { type: "loaded"; state: ChatStateOutput; page: ChatHistoryOutput; keepOlder?: boolean }
  | { type: "stateRefreshed"; state: ChatStateOutput }
  | { type: "frame"; data: ChatSseData }
  | { type: "outboxAdd"; item: OutboxItem }
  | { type: "outboxFailed"; clientId: string; failure: SendFailure }
  | { type: "outboxRetry"; clientId: string }
  | { type: "outboxDiscard"; clientId: string }
  | { type: "sendAccepted"; message: ChatMessage }
  /** A page fetched around a message that was not loaded (a quote's original): joins the messages already known. */
  | { type: "pageMerged"; page: ChatHistoryOutput }
  /** An older page (`before`): joins above the loaded messages. */
  | { type: "olderLoaded"; page: ChatHistoryOutput }
  | { type: "pinsSet"; pins: ChatPin[] }
  /** The answer of a flag call: the flags the message has now (the event may not have reached this tab yet). */
  | { type: "flagsSet"; messageId: string; flags: ChatFlag[] }
  | { type: "approvalDecided"; approvalId: string; state: ChatApprovalState }
  | { type: "gateAnswered"; gateId: string; attemptsLeft: number }
  | { type: "gateClosed"; gateId: string; state: ChatGateState };

/** Events that take an id of their own in the journal; deltas and snapshots carry the id of the last stored one. */
const isStored = (data: ChatSseData): boolean =>
  data.type !== "chat.connection" &&
  data.type !== ChatEventType.AssistantDelta &&
  data.type !== ChatEventType.AssistantSnapshot;

function upsertMessage(messages: readonly ChatMessage[], message: ChatMessage): ChatMessage[] {
  const index = messages.findIndex((known) => known.id === message.id);
  const next = [...messages];
  if (index >= 0) next[index] = message;
  else next.push(message);
  return next.sort((a, b) => a.seq - b.seq);
}

/** How much of a message the pinned strip shows. */
const PIN_EXCERPT_CHARS = 120;

/** The pin the strip draws for a message: its text flattened to one line, or the name of its first file. */
export function pinOf(message: ChatMessage, pinnedAt: number): ChatPin {
  const flat = message.text.replace(/\s+/g, " ").trim();
  const text = flat === "" ? (message.attachments[0]?.name ?? "") : flat;
  return {
    messageId: message.id,
    seq: message.seq,
    role: message.role,
    excerpt: text.length <= PIN_EXCERPT_CHARS ? text : `${text.slice(0, PIN_EXCERPT_CHARS)}…`,
    pinnedAt,
  };
}

function withPin(pins: readonly ChatPin[], pin: ChatPin): ChatPin[] {
  return [...pins.filter((known) => known.messageId !== pin.messageId), pin].sort(
    (a, b) => b.pinnedAt - a.pinnedAt,
  );
}

/** The loaded message with its flags replaced; a message that is not loaded is read with its flags when it is. */
function withFlags(state: ChatState, messageId: string, flags: readonly ChatFlag[]): ChatState {
  const target = state.messages.find((message) => message.id === messageId);
  if (!target) return state;
  const same = target.flags.length === flags.length && target.flags.every((flag, i) => flag === flags[i]);
  return same
    ? state
    : { ...state, messages: upsertMessage(state.messages, { ...target, flags: [...flags] }) };
}

function lastSeq(messages: readonly ChatMessage[]): number {
  return messages.reduce((max, message) => Math.max(max, message.seq), 0);
}

function turnOf(state: ChatState, id: string): TurnView {
  return state.turns[id] ?? { id, live: null, tools: [], ended: null, failReason: null, gap: false };
}

function withTurn(state: ChatState, turn: TurnView): ChatState {
  return { ...state, turns: { ...state.turns, [turn.id]: turn } };
}

function addQuiet(
  state: ChatState,
  kind: QuietLine["kind"],
  code: string,
  text: string,
  at: number,
  summaryAt: number | null = null,
): ChatState {
  const line: QuietLine = {
    id: `quiet-${state.nextQuietId}`,
    kind,
    code,
    text,
    afterSeq: lastSeq(state.messages),
    at,
    summaryAt,
  };
  return { ...state, quiet: [...state.quiet, line], nextQuietId: state.nextQuietId + 1 };
}

/** Sets the state of the approval card or the gate card a message holds. */
function updateCards(
  messages: readonly ChatMessage[],
  change: (card: ChatMessage["cards"][number]) => ChatMessage["cards"][number],
): ChatMessage[] {
  return messages.map((message) =>
    message.cards.length === 0 ? message : { ...message, cards: message.cards.map(change) },
  );
}

function resolveApprovalCard(
  messages: readonly ChatMessage[],
  approvalId: string,
  decision: ChatApprovalState,
  via: "web" | "whatsapp" | null,
): ChatMessage[] {
  return updateCards(messages, (card) =>
    card.kind === ChatCardKind.Approval && card.approvalId === approvalId
      ? { ...card, state: decision, via }
      : card,
  );
}

function resolveGateCard(
  messages: readonly ChatMessage[],
  gateId: string,
  result: ChatGateState,
): ChatMessage[] {
  return updateCards(messages, (card) =>
    card.kind === ChatCardKind.Gate && card.gateId === gateId ? { ...card, state: result } : card,
  );
}

/** The approvals and the code request still waiting, read from the cards a page of messages holds. */
function pendingFromState(state: ChatStateOutput): Pick<ChatState, "approvals" | "gate"> {
  return { approvals: [...state.pendingApprovals], gate: state.pendingGate };
}

function applyStateFields(base: ChatState, state: ChatStateOutput): ChatState {
  return {
    ...base,
    status: state.status,
    queuePosition: state.queuePosition,
    activeTurnId: state.turnId,
    resetAt: state.resetAt,
    pins: [...state.pins],
    summary: state.summary,
    contextPercent: state.contextPercent,
    ...pendingFromState(state),
  };
}

/** Details of the running turn that an event older than the loaded state may still add (the tools shown so far). */
function isRunningTurnDetail(data: ChatSseData, turnId: string | null): boolean {
  if (turnId === null) return false;
  switch (data.type) {
    case ChatEventType.ToolStarted:
    case ChatEventType.ToolFinished:
    case ChatEventType.AssistantDelta:
    case ChatEventType.AssistantSnapshot:
      return data.turnId === turnId;
    default:
      return false;
  }
}

function applyLoaded(
  prev: ChatState,
  state: ChatStateOutput,
  page: ChatHistoryOutput,
  keepOlder: boolean,
): ChatState {
  const known = new Set(page.messages.map((message) => message.id));
  // Messages the stream added that the page does not have yet stay; the page's own copy wins for the rest.
  const extra = prev.messages.filter(
    (message) => !known.has(message.id) && message.seq > lastSeq(page.messages),
  );
  // After a break the page may be longer than what was missed (then it reaches the older messages already on screen and
  // they stay) or shorter (then there is a hole between them and the page, and the page alone is the truth).
  const pageOldest = page.messages[0]?.seq ?? Number.POSITIVE_INFINITY;
  const reaches =
    keepOlder && prev.phase === "ready" && !prev.hasMoreAfter && lastSeq(prev.messages) >= pageOldest - 1;
  const older = reaches
    ? prev.messages.filter((message) => !known.has(message.id) && message.seq < pageOldest)
    : [];
  const messages = [...older, ...page.messages, ...extra].sort((a, b) => a.seq - b.seq);
  const clientIds = new Set(messages.flatMap((message) => (message.clientId ? [message.clientId] : [])));
  const loaded: ChatState = {
    ...applyStateFields(prev, state),
    phase: "ready",
    connected: true,
    messages,
    hasMoreBefore: older.length > 0 ? prev.hasMoreBefore : page.hasMoreBefore,
    hasMoreAfter: false,
    outbox: prev.outbox.filter((item) => !clientIds.has(item.clientId)),
    lastEventId: Math.max(prev.lastEventId, state.lastEventId),
    buffered: [],
  };
  // Older events are already in the page and the state; the tools and text of the running turn are still wanted.
  const pending = prev.buffered.filter(
    (data) =>
      data.type === "chat.connection" ||
      (isStored(data) ? data.id > state.lastEventId : false) ||
      isRunningTurnDetail(data, state.turnId),
  );
  // The tools and text of the running turn that the state already counts are applied without the "seen" check, which
  // is then set to the newest id known.
  const applied = pending.reduce<ChatState>((acc, data) => applyFrame(acc, data), {
    ...loaded,
    lastEventId: 0,
  });
  return { ...applied, lastEventId: Math.max(applied.lastEventId, loaded.lastEventId) };
}

function applyFrame(prev: ChatState, data: ChatSseData): ChatState {
  if (data.type === "chat.connection") {
    if (!data.connected && data.reason === "channel_disabled") return { ...prev, connected: false };
    return { ...prev, connected: data.connected };
  }
  if (isStored(data)) {
    if (data.id !== 0 && data.id <= prev.lastEventId) return prev;
  }
  const state = isStored(data) && data.id > prev.lastEventId ? { ...prev, lastEventId: data.id } : prev;
  switch (data.type) {
    case ChatEventType.MessageAccepted: {
      return {
        ...state,
        messages: upsertMessage(state.messages, data.message),
        outbox: state.outbox.filter((item) => item.clientId !== data.clientId),
      };
    }
    case ChatEventType.MessageUpdated: {
      const target = state.messages.find((message) => message.id === data.messageId);
      // The transcript is kept by message id, so it is there when the message scrolls into the loaded window. The other
      // fields of a message that is not loaded come from the assistant's own copy when the page that holds it is read.
      const transcripts =
        data.fields.transcript === undefined
          ? state.transcripts
          : { ...state.transcripts, [data.messageId]: data.fields.transcript };
      if (!target) return transcripts === state.transcripts ? state : { ...state, transcripts };
      const next: ChatMessage = {
        ...target,
        ...(data.fields.text === undefined ? {} : { text: data.fields.text }),
        ...(data.fields.cards === undefined ? {} : { cards: data.fields.cards }),
        ...(data.fields.attachments === undefined ? {} : { attachments: data.fields.attachments }),
      };
      const stillWaiting = new Set(
        next.cards.flatMap((card) =>
          card.kind === ChatCardKind.Approval && card.state !== ChatApprovalState.Pending
            ? [card.approvalId]
            : [],
        ),
      );
      return {
        ...state,
        transcripts,
        messages: upsertMessage(state.messages, next),
        approvals: state.approvals.filter((approval) => !stillWaiting.has(approval.approvalId)),
      };
    }
    case ChatEventType.TurnQueued: {
      return {
        ...withTurn(state, turnOf(state, data.turnId)),
        status: ChatStatus.Queued,
        queuePosition: data.position,
        activeTurnId: data.turnId,
      };
    }
    case ChatEventType.TurnStarted: {
      return {
        ...withTurn(state, turnOf(state, data.turnId)),
        status: ChatStatus.Working,
        queuePosition: null,
        activeTurnId: data.turnId,
      };
    }
    case ChatEventType.AssistantDelta: {
      const turn = turnOf(state, data.turnId);
      // A delta that comes after its turn ended (a replay after a reconnection) must not bring the bubble back.
      if (turn.ended !== null || turn.gap) return state;
      const written = turn.live ?? "";
      // Offsets count UTF-16 code units, like the string length the assistant measures. An offset past the end means a
      // delta was missed: the text is not glued on in silence; the stream opens again and its snapshot fills the hole.
      if (data.offset > written.length) {
        return { ...withTurn(state, { ...turn, gap: true }), gaps: state.gaps + 1 };
      }
      // The receiver replaces the tail from the offset (the assistant may restart a message), so a repeat changes nothing.
      return withTurn(state, { ...turn, live: written.slice(0, data.offset) + data.text });
    }
    case ChatEventType.AssistantSnapshot: {
      const turn = turnOf(state, data.turnId);
      if (turn.ended !== null) return state;
      return withTurn(state, { ...turn, live: data.text, gap: false });
    }
    case ChatEventType.AssistantMessage: {
      const turn = turnOf(state, data.turnId);
      return {
        ...withTurn(state, { ...turn, live: null }),
        messages: upsertMessage(state.messages, data.message),
      };
    }
    case ChatEventType.ToolStarted: {
      const turn = turnOf(state, data.turnId);
      if (turn.tools.some((step) => step.id === data.toolCallId)) return state;
      const step: ToolStep = { id: data.toolCallId, label: data.label, phase: "running", durationMs: null };
      return withTurn(state, { ...turn, tools: [...turn.tools, step] });
    }
    case ChatEventType.ToolFinished: {
      const turn = turnOf(state, data.turnId);
      const phase: ToolPhase = data.ok ? "ok" : "failed";
      const exists = turn.tools.some((step) => step.id === data.toolCallId);
      const tools = exists
        ? turn.tools.map((step) =>
            step.id === data.toolCallId ? { ...step, phase, durationMs: data.durationMs } : step,
          )
        : [...turn.tools, { id: data.toolCallId, label: "", phase, durationMs: data.durationMs }];
      return withTurn(state, { ...turn, tools });
    }
    case ChatEventType.ApprovalRequested: {
      if (state.approvals.some((approval) => approval.approvalId === data.approvalId)) return state;
      const approval: PendingApproval = {
        approvalId: data.approvalId,
        summary: data.summary,
        destination: data.destination,
        expiresAt: data.expiresAt,
        messageId: data.messageId,
        ...(data.thirdPartyContext === undefined ? {} : { thirdPartyContext: data.thirdPartyContext }),
        ...(data.delegatedSession === undefined ? {} : { delegatedSession: data.delegatedSession }),
        ...(data.strictRoute === undefined ? {} : { strictRoute: data.strictRoute }),
      };
      return { ...state, approvals: [...state.approvals, approval] };
    }
    case ChatEventType.ApprovalResolved: {
      return {
        ...state,
        approvals: state.approvals.filter((approval) => approval.approvalId !== data.approvalId),
        messages: resolveApprovalCard(state.messages, data.approvalId, data.decision, data.via),
      };
    }
    case ChatEventType.GateRequested: {
      const gate: PendingGate = {
        gateId: data.gateId,
        reason: data.reason,
        attemptsLeft: data.attemptsLeft,
        expiresAt: data.expiresAt,
        messageId: state.gate?.gateId === data.gateId ? state.gate.messageId : "",
      };
      return { ...state, gate };
    }
    case ChatEventType.GateResolved: {
      return {
        ...state,
        gate: state.gate?.gateId === data.gateId ? null : state.gate,
        messages: resolveGateCard(state.messages, data.gateId, data.result),
      };
    }
    case ChatEventType.FileReady: {
      const target = state.messages.find((message) => message.id === data.messageId);
      if (!target || target.attachments.some((file) => file.id === data.file.id)) return state;
      return {
        ...state,
        messages: upsertMessage(state.messages, {
          ...target,
          attachments: [...target.attachments, data.file],
        }),
      };
    }
    case ChatEventType.Notice:
      return addQuiet(state, "notice", data.code, data.text, data.at);
    case ChatEventType.TurnFinished: {
      return endTurn(state, data.turnId, "finished", null, data.at);
    }
    case ChatEventType.TurnFailed: {
      return endTurn(state, data.turnId, "failed", data.reason, data.at);
    }
    case ChatEventType.ContextRotated:
      return addQuiet(
        state,
        "rotated",
        data.summaryAt === null ? ROTATION_CODES.fresh : ROTATION_CODES.withSummary,
        "",
        data.at,
        data.summaryAt,
      );
    case ChatEventType.MessagePinned: {
      const target = state.messages.find((message) => message.id === data.messageId);
      if (!target) return state;
      const pinned = { ...target, pinnedAt: data.at };
      return {
        ...state,
        messages: upsertMessage(state.messages, pinned),
        pins: withPin(state.pins, pinOf(pinned, data.at)),
      };
    }
    case ChatEventType.MessageUnpinned: {
      const target = state.messages.find((message) => message.id === data.messageId);
      return {
        ...state,
        messages: target ? upsertMessage(state.messages, { ...target, pinnedAt: null }) : state.messages,
        pins: state.pins.filter((pin) => pin.messageId !== data.messageId),
      };
    }
    case ChatEventType.MessageFlagged:
      return withFlags(state, data.messageId, data.flags);
    case ChatEventType.SummaryUpdated:
      // What the summary says is read when the menu opens; here only the facts the state keeps.
      return { ...state, summary: { at: data.at, edited: state.summary?.edited ?? false } };
  }
}

function endTurn(
  state: ChatState,
  turnId: string,
  ended: TurnEnd,
  failReason: ChatTurnFailReason | null,
  at: number,
): ChatState {
  const turn = turnOf(state, turnId);
  const wasActive = state.activeTurnId === turnId;
  // A finished turn's text is the stored message by now, so the live bubble goes. A failed one keeps what was written
  // (it is shown as interrupted, with the line that says why).
  const marked = withTurn(state, {
    ...turn,
    ended,
    failReason,
    live: ended === "finished" ? null : turn.live,
  });
  const next = failReason === null ? marked : addQuiet(marked, "notice", `turn_${failReason}`, "", at);
  if (!wasActive) return next;
  return { ...next, status: ChatStatus.Ready, queuePosition: null, activeTurnId: null };
}

/**
 * A page around a message (a quote, a pin, a search hit). When it touches what is loaded it joins it; when it lies away
 * from it the screen shows that window alone (the newest messages are fetched again when the owner goes to the end),
 * so the list never holds a hole.
 */
function mergeWindow(state: ChatState, page: ChatHistoryOutput): ChatState {
  if (page.messages.length === 0) return state;
  const oldest = page.messages[0]?.seq ?? 0;
  const newest = lastSeq(page.messages);
  const loadedOldest = state.messages[0]?.seq ?? Number.POSITIVE_INFINITY;
  const loadedNewest = lastSeq(state.messages);
  const touches = oldest <= loadedNewest + 1 && newest >= loadedOldest - 1;
  if (touches || state.messages.length === 0) {
    const known = new Set(state.messages.map((message) => message.id));
    const added = page.messages.filter((message) => !known.has(message.id));
    return {
      ...state,
      messages: added.reduce(upsertMessage, state.messages),
      hasMoreBefore: oldest < loadedOldest ? page.hasMoreBefore : state.hasMoreBefore,
      hasMoreAfter: newest > loadedNewest ? page.hasMoreAfter : state.hasMoreAfter,
    };
  }
  return {
    ...state,
    messages: [...page.messages].sort((a, b) => a.seq - b.seq),
    hasMoreBefore: page.hasMoreBefore,
    hasMoreAfter: page.hasMoreAfter,
  };
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case "loading":
      // A chat already on screen (or waiting for a retry in the sheet) does not flicker back to "loading".
      return state.phase === "ready" || state.phase === "error" ? state : { ...state, phase: "loading" };
    case "disabled":
      return { ...state, phase: "disabled", buffered: [] };
    case "unavailable":
      return state.phase === "ready"
        ? { ...state, connected: false }
        : { ...state, phase: "unavailable", buffered: [] };
    case "loadFailed":
      return state.phase === "ready" ? state : { ...state, phase: "error" };
    case "loaded":
      return applyLoaded(state, action.state, action.page, action.keepOlder === true);
    case "stateRefreshed":
      return applyStateFields(state, action.state);
    case "frame": {
      if (state.phase !== "ready") {
        // Before the first load the events wait (and a disabled or unavailable chat drops them).
        if (state.phase === "disabled" || state.phase === "unavailable") return state;
        return { ...state, buffered: [...state.buffered, action.data] };
      }
      return applyFrame(state, action.data);
    }
    case "outboxAdd":
      return {
        ...state,
        outbox: [...state.outbox.filter((item) => item.clientId !== action.item.clientId), action.item],
      };
    case "outboxFailed":
      return {
        ...state,
        outbox: state.outbox.map((item) =>
          item.clientId === action.clientId ? { ...item, status: "failed", failure: action.failure } : item,
        ),
      };
    case "outboxRetry":
      return {
        ...state,
        outbox: state.outbox.map((item) =>
          item.clientId === action.clientId ? { ...item, status: "sending", failure: null } : item,
        ),
      };
    case "outboxDiscard":
      return { ...state, outbox: state.outbox.filter((item) => item.clientId !== action.clientId) };
    case "sendAccepted": {
      const clientId = action.message.clientId;
      return {
        ...state,
        messages: upsertMessage(state.messages, action.message),
        outbox: clientId === null ? state.outbox : state.outbox.filter((item) => item.clientId !== clientId),
      };
    }
    case "pageMerged":
      return mergeWindow(state, action.page);
    case "olderLoaded": {
      const known = new Set(state.messages.map((message) => message.id));
      const added = action.page.messages.filter((message) => !known.has(message.id));
      return {
        ...state,
        messages: [...added, ...state.messages].sort((a, b) => a.seq - b.seq),
        hasMoreBefore: action.page.hasMoreBefore,
      };
    }
    case "pinsSet": {
      // The answer of a pin call is the whole list: the loaded messages follow it without waiting for the event.
      const pins = [...action.pins].sort((a, b) => b.pinnedAt - a.pinnedAt);
      const marks = new Map(pins.map((pin) => [pin.messageId, pin.pinnedAt]));
      return {
        ...state,
        pins,
        messages: state.messages.map((message) => {
          const pinnedAt = marks.get(message.id) ?? null;
          return pinnedAt === message.pinnedAt ? message : { ...message, pinnedAt };
        }),
      };
    }
    case "flagsSet":
      return withFlags(state, action.messageId, action.flags);
    case "approvalDecided": {
      return {
        ...state,
        approvals: state.approvals.filter((approval) => approval.approvalId !== action.approvalId),
        messages: resolveApprovalCard(state.messages, action.approvalId, action.state, "web"),
      };
    }
    case "gateAnswered":
      return {
        ...state,
        gate:
          state.gate?.gateId === action.gateId
            ? { ...state.gate, attemptsLeft: action.attemptsLeft }
            : state.gate,
      };
    case "gateClosed":
      return {
        ...state,
        gate: state.gate?.gateId === action.gateId ? null : state.gate,
        messages: resolveGateCard(state.messages, action.gateId, action.state),
      };
  }
}

/* ---------- what the screen draws ---------- */

export type TimelineItem =
  | { kind: "message"; key: string; message: ChatMessage; steps: ToolStep[] }
  | { kind: "quiet"; key: string; line: QuietLine }
  | { kind: "live"; key: string; turn: TurnView }
  | { kind: "outbox"; key: string; item: OutboxItem };

/**
 * The items of the conversation in the order they are drawn: stored messages with the quiet lines after the message
 * they followed, then the text being written, then what the owner sent that is not confirmed yet.
 */
export function timelineOf(state: ChatState): TimelineItem[] {
  const items: TimelineItem[] = [];
  // A rotation the journal also stored as a system message is drawn from the message, not twice.
  const stored = state.messages.flatMap((message) => (rotationOf(message) === null ? [] : [message.at]));
  const covered = (line: QuietLine): boolean =>
    line.kind === "rotated" && stored.some((at) => Math.abs(at - line.at) <= ROTATION_MATCH_MS);
  const quiet = state.quiet.filter((line) => !covered(line));
  const quietAfter = (seq: number) => quiet.filter((line) => line.afterSeq === seq);
  for (const line of quietAfter(0)) items.push({ kind: "quiet", key: line.id, line });
  // The tools of a turn are shown above the first message that turn wrote.
  const stepsShown = new Set<string>();
  for (const message of state.messages) {
    let steps: ToolStep[] = [];
    if (message.turnId !== null && !stepsShown.has(message.turnId)) {
      stepsShown.add(message.turnId);
      steps = state.turns[message.turnId]?.tools.filter((step) => step.label !== "") ?? [];
    }
    items.push({ kind: "message", key: message.id, message, steps });
    for (const line of quietAfter(message.seq)) items.push({ kind: "quiet", key: line.id, line });
  }
  // A line that followed a message the page does not hold any more still shows, at the end of the stored messages.
  const placed = new Set(items.flatMap((item) => (item.kind === "quiet" ? [item.key] : [])));
  for (const line of quiet) if (!placed.has(line.id)) items.push({ kind: "quiet", key: line.id, line });
  for (const turn of Object.values(state.turns)) {
    // The text being written, or a turn that is working and has not written anything yet (its tools show).
    const working =
      state.activeTurnId === turn.id && turn.ended === null && state.status === ChatStatus.Working;
    if (turn.live !== null || working) items.push({ kind: "live", key: `live-${turn.id}`, turn });
  }
  for (const item of state.outbox) items.push({ kind: "outbox", key: `outbox-${item.clientId}`, item });
  return items;
}

/** What the status line says. */
export type StatusLine =
  | { kind: "offline" }
  | { kind: "ready" }
  | { kind: "working" }
  | { kind: "queued"; ahead: number }
  | { kind: "paused" }
  | { kind: "usage_wait"; resetAt: number | null };

export function statusLineOf(state: ChatState, streamLive: boolean): StatusLine {
  if (!state.connected || !streamLive) return { kind: "offline" };
  switch (state.status) {
    case ChatStatus.Working:
      return { kind: "working" };
    case ChatStatus.Queued:
      return { kind: "queued", ahead: state.queuePosition ?? 1 };
    case ChatStatus.Paused:
      return { kind: "paused" };
    case ChatStatus.UsageWait:
      return { kind: "usage_wait", resetAt: state.resetAt };
    default:
      return { kind: "ready" };
  }
}

/** Whether a turn is running or waiting (the Send button becomes Stop). */
export const isTurnRunning = (state: ChatState): boolean =>
  state.status === ChatStatus.Working || state.status === ChatStatus.Queued;
