import {
  CHAT_LIMITS,
  ChatApprovalState,
  ChatEventType,
  type ChatFlag,
  ChatGateState,
  type ChatReplyTo,
  chatSseDataSchema,
  type FileRef,
  type OwnerRequestRef,
} from "@wa-agent/contracts";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { ApiRequestError, NETWORK_ERROR } from "../../api/errors.js";
import { useApi, useChatBus, useLiveStatus } from "../../data/context.js";
import { t } from "../../i18n/pt-BR.js";
import { formatClock } from "../../i18n/time.js";
import {
  type ChatState,
  chatReducer,
  initialChatState,
  isTurnRunning,
  type OutboxItem,
} from "./chat-state.js";

/** The notice codes after which the status line must be read again from the assistant. */
const REFRESH_ON_NOTICE = new Set(["paused", "usage_wait", "disabled"]);
const ANNOUNCE_EXCERPT_CHARS = 140;

export type ApprovalOutcome = "done" | "already_resolved" | "failed";
export type GateOutcome =
  | { kind: "accepted" }
  | { kind: "rejected"; attemptsLeft: number }
  | { kind: "locked"; retryAt: number | null }
  | { kind: "failed" };

export interface SendInput {
  text: string;
  subject: { id: string; title: string } | null;
  pendingRefs: ReadonlyArray<{ eventId: string; title: string }>;
  /** The messages being answered, in order, with the excerpts the bubble shows until the assistant confirms. */
  replyTos?: readonly ChatReplyTo[];
  /** Files already uploaded; the text may be empty when there are some. */
  attachments?: readonly FileRef[];
  /** The request of the daemon the message is about: the assistant gets its full context and the instruction to handle it. */
  ownerRequest?: OwnerRequestRef;
}

/** Reading older messages above the ones shown. */
export type OlderStatus = "idle" | "loading" | "error";

export type PinOutcome = "done" | "too_many_pins" | "failed";
export type FlagOutcome = "done" | "failed";

export interface ChatController {
  state: ChatState;
  /** Whether the panel's own stream is open (the chat shows "sem conexão" otherwise). */
  streamLive: boolean;
  /** Text for the screen reader's polite region: set when an answer ends. */
  announcement: string;
  /** The Stop button was pressed and the assistant has not confirmed yet. */
  stopping: boolean;
  send(input: SendInput): void;
  resend(clientId: string): void;
  discard(clientId: string): void;
  stop(): Promise<boolean>;
  decideApproval(approvalId: string, decision: "approve" | "reject"): Promise<ApprovalOutcome>;
  submitGateCode(gateId: string, code: string): Promise<GateOutcome>;
  newConversation(): Promise<boolean>;
  reload(): void;
  /** Makes sure a message is in the loaded conversation, fetching the page around it when it is not. */
  jumpTo(messageId: string): Promise<boolean>;
  pin(messageId: string): Promise<PinOutcome>;
  unpin(messageId: string): Promise<PinOutcome>;
  /** Puts a flag on a message (`on`) or takes it off; the message shows the flags the assistant answers with. */
  setFlag(messageId: string, flag: ChatFlag, on: boolean): Promise<FlagOutcome>;
  /** The state of the read of older messages (the page of 50 above the first one shown). */
  olderStatus: OlderStatus;
  /** Loads the page before the oldest message shown; resolves when it is in the list (or failed). */
  loadOlder(): Promise<void>;
  /** Goes back to the newest messages after the list showed a window around an old one. */
  toEnd(): Promise<void>;
}

function newClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const isDisabled = (error: unknown): boolean =>
  error instanceof ApiRequestError && error.code === "channel_disabled";

const isUnreachable = (error: unknown): boolean =>
  error instanceof ApiRequestError && (error.code === NETWORK_ERROR || error.code === "daemon_unavailable");

function parseFrame(raw: string) {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = chatSseDataSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function excerptOf(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= ANNOUNCE_EXCERPT_CHARS ? flat : `${flat.slice(0, ANNOUNCE_EXCERPT_CHARS)}…`;
}

/**
 * Loads the chat from the assistant, keeps it current from the `chat` events of the shared live stream and carries out
 * what the owner does (send, stop, decide, give a code, start over). The text of a message is never written anywhere
 * but the state; the authenticator code only passes through `submitGateCode` to the request and is not kept.
 */
export function useChatController(): ChatController {
  const api = useApi();
  const bus = useChatBus();
  const live = useLiveStatus();
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [announcement, setAnnouncement] = useState("");
  const [stopping, setStopping] = useState(false);
  const [olderStatus, setOlderStatus] = useState<OlderStatus>("idle");
  const olderBusy = useRef(false);
  const stateRef = useRef(state);
  stateRef.current = state;
  const loadingRef = useRef(false);
  const lastAnswerRef = useRef("");

  const load = useCallback(
    async (first: boolean, keepOlder = false) => {
      if (loadingRef.current) return;
      loadingRef.current = true;
      if (first) dispatch({ type: "loading" });
      try {
        // The stream was open before this reading, so what happens between the two is on the stream (and buffered).
        const chatState = await api.chatState();
        const page = await api.chatMessages();
        dispatch({ type: "loaded", state: chatState, page, keepOlder });
      } catch (error) {
        if (isDisabled(error)) dispatch({ type: "disabled" });
        else if (isUnreachable(error)) dispatch({ type: "unavailable" });
        else dispatch({ type: "loadFailed" });
      } finally {
        loadingRef.current = false;
      }
    },
    [api],
  );

  const refreshState = useCallback(async () => {
    try {
      dispatch({ type: "stateRefreshed", state: await api.chatState() });
    } catch (error) {
      if (isDisabled(error)) dispatch({ type: "disabled" });
    }
  }, [api]);

  // The first reading waits for the live stream to be open, so nothing falls between the reading and the stream.
  // A new connection after a break asks again: the channel may have been turned on, or approvals may have arrived.
  const phase = state.phase;
  // Only the stream coming up asks again, not every change of the phase.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  useEffect(() => {
    if (live !== "live") return;
    if (phase === "idle" || phase === "unavailable" || phase === "disabled" || phase === "error") {
      void load(phase === "idle");
    } else if (phase === "ready") {
      void refreshState();
    }
  }, [live, load, refreshState]);

  useEffect(() => {
    return bus.subscribe((raw) => {
      const data = parseFrame(raw);
      if (data === null) return;
      dispatch({ type: "frame", data });
      if (data.type === ChatEventType.Notice && REFRESH_ON_NOTICE.has(data.code)) void refreshState();
      if (
        data.type === ChatEventType.AssistantMessage &&
        data.message.role === "assistant" &&
        data.message.text !== ""
      ) {
        lastAnswerRef.current = data.message.text;
      }
      if (data.type === ChatEventType.TurnFinished) {
        setAnnouncement(t.chat.answerReady(excerptOf(lastAnswerRef.current)));
        lastAnswerRef.current = "";
        setStopping(false);
      }
      if (data.type === ChatEventType.TurnFailed) setStopping(false);
      // The rotation moved the context use back down and the summary changed: the facts come from the state.
      if (data.type === ChatEventType.ContextRotated || data.type === ChatEventType.SummaryUpdated) {
        void refreshState();
      }
      // A pin made in another tab: the strip comes from the assistant, which also knows messages not loaded here.
      if (data.type === ChatEventType.MessagePinned || data.type === ChatEventType.MessageUnpinned) {
        void refreshState();
      }
      if (data.type === "chat.connection") {
        const phase = stateRef.current.phase;
        if (!data.connected && data.reason === "channel_disabled") dispatch({ type: "disabled" });
        // The assistant is back (or the channel was turned on): a chat that was out of reach asks again.
        else if (data.connected && (phase === "unavailable" || phase === "disabled" || phase === "error")) {
          void load(true);
        }
      }
    });
  }, [bus, refreshState, load]);

  // The link to the assistant came back after a break: what was missed is read again from the page of messages.
  const wasConnected = useRef(true);
  useEffect(() => {
    if (state.phase === "ready" && state.connected && !wasConnected.current) void load(false, true);
    wasConnected.current = state.connected;
  }, [state.connected, state.phase, load]);

  // The panel's own stream came back (a suspended tab, a dropped connection): the assistant replays only as far as its
  // journal reaches, so the newest page is read again rather than trusting that nothing fell outside it.
  useEffect(
    () =>
      bus.onResumed(() => {
        if (stateRef.current.phase === "ready") void load(false, true);
      }),
    [bus, load],
  );

  // A hole in the live text: the stream is opened again from the last event, and the assistant answers with the text of
  // the running turn, which fills it.
  const gaps = state.gaps;
  useEffect(() => {
    if (gaps > 0) bus.requestReopen();
  }, [gaps, bus]);

  const post = useCallback(
    async (item: OutboxItem) => {
      try {
        const message = await api.chatSend({
          clientId: item.clientId,
          text: item.text,
          ...(item.subjectId === null ? {} : { subjectId: item.subjectId }),
          ...(item.pendingRefs.length === 0 ? {} : { pendingRefs: item.pendingRefs }),
          ...(item.replyTos.length === 0 ? {} : { replyToIds: item.replyTos.map((quote) => quote.id) }),
          ...(item.attachments.length === 0
            ? {}
            : { attachmentIds: item.attachments.map((file) => file.id) }),
          ...(item.ownerRequest === undefined ? {} : { ownerRequestKey: item.ownerRequest.key }),
        });
        dispatch({ type: "sendAccepted", message });
      } catch (error) {
        if (isDisabled(error)) {
          dispatch({ type: "disabled" });
          return;
        }
        dispatch({
          type: "outboxFailed",
          clientId: item.clientId,
          failure: isUnreachable(error) ? "unreachable" : "refused",
        });
      }
    },
    [api],
  );

  const toEnd = useCallback(async () => {
    await load(false);
  }, [load]);

  const send = useCallback(
    (input: SendInput) => {
      // A window around an old message has a hole above the newest ones: the new message goes after the newest.
      if (stateRef.current.hasMoreAfter) void load(false);
      const item: OutboxItem = {
        clientId: newClientId(),
        text: input.text,
        subjectId: input.subject?.id ?? null,
        pendingRefs: input.pendingRefs,
        replyTos: input.replyTos ?? [],
        attachments: input.attachments ?? [],
        ...(input.ownerRequest === undefined ? {} : { ownerRequest: input.ownerRequest }),
        at: Date.now(),
        status: "sending",
        failure: null,
      };
      dispatch({ type: "outboxAdd", item });
      void post(item);
    },
    [post, load],
  );

  const resend = useCallback(
    (clientId: string) => {
      const item = stateRef.current.outbox.find((entry) => entry.clientId === clientId);
      if (!item) return;
      dispatch({ type: "outboxRetry", clientId });
      void post({ ...item, status: "sending", failure: null });
    },
    [post],
  );

  const discard = useCallback((clientId: string) => dispatch({ type: "outboxDiscard", clientId }), []);

  const stop = useCallback(async () => {
    setStopping(true);
    try {
      const { cancelled } = await api.chatCancel();
      if (!cancelled) {
        setStopping(false);
        void refreshState();
      }
      return true;
    } catch {
      setStopping(false);
      return false;
    }
  }, [api, refreshState]);

  const decideApproval = useCallback(
    async (approvalId: string, decision: "approve" | "reject"): Promise<ApprovalOutcome> => {
      try {
        const { state: decided } = await api.chatDecideApproval(approvalId, decision);
        const known = Object.values(ChatApprovalState).find((value) => value === decided);
        dispatch({
          type: "approvalDecided",
          approvalId,
          state: known ?? (decision === "approve" ? ChatApprovalState.Approved : ChatApprovalState.Rejected),
        });
        return "done";
      } catch (error) {
        if (error instanceof ApiRequestError && error.code === "already_resolved") {
          // Decided elsewhere (the other channel or another tab): read the conversation again for who and what.
          void load(false);
          return "already_resolved";
        }
        return "failed";
      }
    },
    [api, load],
  );

  const submitGateCode = useCallback(
    async (gateId: string, code: string): Promise<GateOutcome> => {
      try {
        const answer = await api.chatSubmitGateCode(gateId, code);
        if (answer.result === "accepted") {
          dispatch({ type: "gateClosed", gateId, state: ChatGateState.Accepted });
          return { kind: "accepted" };
        }
        dispatch({ type: "gateAnswered", gateId, attemptsLeft: answer.attemptsLeft });
        return { kind: "rejected", attemptsLeft: answer.attemptsLeft };
      } catch (error) {
        if (error instanceof ApiRequestError && error.code === "gate_denied") {
          const left = Number(error.details.attemptsLeft);
          const attemptsLeft = Number.isFinite(left) ? left : 0;
          dispatch({ type: "gateAnswered", gateId, attemptsLeft });
          return { kind: "rejected", attemptsLeft };
        }
        if (error instanceof ApiRequestError && error.code === "rate_limited") {
          const wait = Number(error.details.retryAfterSec);
          return {
            kind: "locked",
            retryAt: Number.isFinite(wait) && wait > 0 ? Date.now() + wait * 1000 : null,
          };
        }
        if (error instanceof ApiRequestError && error.code === "already_resolved") {
          void load(false);
        }
        return { kind: "failed" };
      }
    },
    [api, load],
  );

  const newConversation = useCallback(async () => {
    try {
      await api.chatNewConversation();
      return true;
    } catch {
      return false;
    }
  }, [api]);

  const reload = useCallback(() => void load(stateRef.current.phase !== "ready"), [load]);

  const jumpTo = useCallback(
    async (messageId: string): Promise<boolean> => {
      if (stateRef.current.messages.some((message) => message.id === messageId)) return true;
      try {
        const page = await api.chatMessages({ around: messageId });
        if (!page.messages.some((message) => message.id === messageId)) return false;
        dispatch({ type: "pageMerged", page });
        return true;
      } catch {
        return false;
      }
    },
    [api],
  );

  const changePin = useCallback(
    async (messageId: string, pinning: boolean): Promise<PinOutcome> => {
      try {
        const pins = await (pinning ? api.chatPin(messageId) : api.chatUnpin(messageId));
        dispatch({ type: "pinsSet", pins });
        return "done";
      } catch (error) {
        if (error instanceof ApiRequestError && error.code === "too_many_pins") return "too_many_pins";
        return "failed";
      }
    },
    [api],
  );
  const setFlag = useCallback(
    async (messageId: string, flag: ChatFlag, on: boolean): Promise<FlagOutcome> => {
      try {
        const flags = await (on ? api.chatFlag(messageId, flag) : api.chatUnflag(messageId, flag));
        dispatch({ type: "flagsSet", messageId, flags });
        return "done";
      } catch {
        return "failed";
      }
    },
    [api],
  );
  const loadOlder = useCallback(async () => {
    const first = stateRef.current.messages[0];
    if (olderBusy.current || first === undefined || !stateRef.current.hasMoreBefore) return;
    olderBusy.current = true;
    setOlderStatus("loading");
    try {
      const page = await api.chatMessages({ before: first.seq, limit: CHAT_LIMITS.historyLimitDefault });
      dispatch({ type: "olderLoaded", page });
      setOlderStatus("idle");
    } catch {
      setOlderStatus("error");
    } finally {
      olderBusy.current = false;
    }
  }, [api]);

  const pin = useCallback((messageId: string) => changePin(messageId, true), [changePin]);
  const unpin = useCallback((messageId: string) => changePin(messageId, false), [changePin]);

  return {
    state,
    streamLive: live === "live",
    announcement,
    stopping: stopping && isTurnRunning(state),
    send,
    resend,
    discard,
    stop,
    decideApproval,
    submitGateCode,
    newConversation,
    reload,
    jumpTo,
    pin,
    unpin,
    setFlag,
    olderStatus,
    loadOlder,
    toEnd,
  };
}

/** Where the usage limit lifts, as "volta às HH:MM", or `null` when the assistant did not say. */
export function usageClock(resetAt: number | null): string | null {
  return resetAt === null ? null : formatClock(resetAt);
}
