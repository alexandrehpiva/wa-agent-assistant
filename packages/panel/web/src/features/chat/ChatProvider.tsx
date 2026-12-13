import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useApi } from "../../data/context.js";
import { queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { useRoute } from "../../routes.js";
import type { PendingChoice } from "../composer/pending-choices.js";
import { usePendingRefs } from "../composer/use-pending-refs.js";
import { ChatButton } from "./ChatButton.js";
import { ChatSheet } from "./ChatSheet.js";
import { isTurnRunning } from "./chat-state.js";
import { readDraft, writeDraft } from "./draft-storage.js";
import { type ChatController, useChatController } from "./use-chat-controller.js";
import { usePhone } from "./use-media.js";

/** What opens the chat with something already in it. */
export interface ChatOpenOptions {
  /** The subject the conversation is about (the label "Assunto: X"). */
  subject?: { id: string; title: string };
  /** Pending items already attached to the message (up to five). */
  pendingRefs?: readonly PendingChoice[];
  /** Text for the message box; when it already holds a different text the owner is asked before it is replaced. */
  draft?: string;
}

/** The part of the chat the rest of the panel uses: open it, close it, and see how it sits on the screen. */
export interface ChatSheetApi {
  /** Whether the chat can be opened: the channel is on and the assistant answered. */
  available: boolean;
  isOpen: boolean;
  /** On a phone the open sheet covers the screen: what is behind it is out of reach. */
  modal: boolean;
  /** On a wide screen the open chat is a side panel and the panel makes room for it. */
  docked: boolean;
  open(options?: ChatOpenOptions): void;
  close(): void;
  /** Puts a text in the message box, asking first when a different text is already there. */
  replaceDraft(text: string): void;
}

const CLOSED: ChatSheetApi = {
  available: false,
  isOpen: false,
  modal: false,
  docked: false,
  open: () => undefined,
  close: () => undefined,
  replaceDraft: () => undefined,
};

const SheetContext = createContext<ChatSheetApi>(CLOSED);

/** Opens and closes the chat. Outside the provider it is a chat that is not there (`available` is false). */
export const useChatSheet = (): ChatSheetApi => useContext(SheetContext);

/** Everything the sheet itself needs; not for the rest of the panel. */
export interface ChatInternals {
  controller: ChatController;
  phone: boolean;
  draft: string;
  setDraft(text: string): void;
  /** A text waiting for the owner's answer to "replace what is written?". */
  draftConflict: string | null;
  answerConflict(replace: boolean): void;
  contextSubject: { id: string; title: string } | null;
  removeContext(): void;
  refs: ReturnType<typeof usePendingRefs>;
  close(): void;
}

const InternalsContext = createContext<ChatInternals | null>(null);

export function useChatInternals(): ChatInternals {
  const internals = useContext(InternalsContext);
  if (!internals) throw new Error("ChatProvider is missing");
  return internals;
}

/** Marks the history entry that the sheet pushed, so the system back button closes the sheet and nothing else. */
const HISTORY_MARK = "waChatSheet";

const HISTORY_ID = "waChatSheetId";
let sheetOpenings = 0;

/** True only for the entry pushed by the sheet that is open now (an entry left by an earlier opening is stale). */
const isMarked = (openingId: number): boolean => {
  const state: unknown = window.history.state;
  if (typeof state !== "object" || state === null) return false;
  const record = state as Record<string, unknown>;
  return record[HISTORY_MARK] === true && record[HISTORY_ID] === openingId;
};

/**
 * Holds the chat for the whole panel: the conversation (loaded and kept current), whether the sheet is open, the
 * message being written and the pending items and subject attached to it. It lives above the screens so closing the
 * sheet, or going to another screen, keeps the conversation and the draft.
 */
export function ChatProvider({ children }: { children: ReactNode }) {
  const controller = useChatController();
  const api = useApi();
  const route = useRoute();
  const phone = usePhone();
  const refs = usePendingRefs();
  const [isOpen, setIsOpen] = useState(false);
  const [draft, setDraftState] = useState(readDraft);
  const openingId = useRef(0);
  const [draftConflict, setDraftConflict] = useState<string | null>(null);
  const [explicitSubject, setExplicitSubject] = useState<{ id: string; title: string } | null>(null);
  const [dismissedSubject, setDismissedSubject] = useState<string | null>(null);

  const available = controller.state.phase === "ready" || controller.state.phase === "error";
  const availableRef = useRef(available);
  availableRef.current = available;
  const openRef = useRef(isOpen);
  openRef.current = isOpen;
  const phoneRef = useRef(phone);
  phoneRef.current = phone;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const refsRef = useRef(refs);
  refsRef.current = refs;
  const origin = useRef<HTMLElement | null>(null);

  // The subject on screen is the default context of the conversation.
  const routeSubjectId = route.kind === "subject" ? route.id : null;
  const subjectQuery = useQuery(
    routeSubjectId === null ? null : queryKeys.subject(routeSubjectId),
    useCallback(() => api.getSubject(routeSubjectId ?? ""), [api, routeSubjectId]),
  );
  const fromScreen =
    routeSubjectId !== null && routeSubjectId !== dismissedSubject && subjectQuery.data
      ? { id: routeSubjectId, title: subjectQuery.data.title }
      : null;
  const contextSubject = explicitSubject ?? fromScreen;

  // A message tied to a subject may only cite that subject's pending items.
  const contextId = contextSubject?.id ?? null;
  useEffect(() => {
    if (contextId !== null) refsRef.current.keepOnly(contextId);
  }, [contextId]);

  const setDraft = useCallback((text: string) => {
    setDraftState(text);
    writeDraft(text);
  }, []);

  const replaceDraft = useCallback(
    (text: string) => {
      const current = draftRef.current;
      if (current.trim() === "" || current === text) setDraft(text);
      else setDraftConflict(text);
    },
    [setDraft],
  );

  const answerConflict = useCallback(
    (replace: boolean) => {
      setDraftConflict((pending) => {
        if (pending !== null && replace) setDraft(pending);
        return null;
      });
    },
    [setDraft],
  );

  const finishClose = useCallback(() => {
    if (!openRef.current) return;
    setIsOpen(false);
    const target = origin.current;
    origin.current = null;
    // After the sheet is gone: the button it came from, or the floating button when that one is not there any more.
    setTimeout(() => {
      const fallback = document.querySelector<HTMLElement>("[data-chat-fab]");
      if (target?.isConnected && target.getClientRects().length > 0) target.focus();
      else fallback?.focus();
    }, 0);
  }, []);

  const close = useCallback(() => {
    if (!openRef.current) return;
    if (phoneRef.current && isMarked(openingId.current)) window.history.back();
    else finishClose();
  }, [finishClose]);

  // The system back button (and the browser's) closes the sheet on a phone.
  useEffect(() => {
    const onPop = () => {
      if (openRef.current && phoneRef.current && !isMarked(openingId.current)) finishClose();
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [finishClose]);

  const open = useCallback(
    (options: ChatOpenOptions = {}) => {
      if (!availableRef.current) return;
      if (options.subject) {
        setExplicitSubject(options.subject);
        setDismissedSubject(null);
      }
      if (options.pendingRefs && options.pendingRefs.length > 0) refsRef.current.addAll(options.pendingRefs);
      if (options.draft !== undefined) replaceDraft(options.draft);
      if (openRef.current) return;
      origin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (phoneRef.current) {
        sheetOpenings += 1;
        openingId.current = sheetOpenings;
        window.history.pushState({ [HISTORY_MARK]: true, [HISTORY_ID]: openingId.current }, "");
      }
      setIsOpen(true);
    },
    [replaceDraft],
  );

  const removeContext = useCallback(() => {
    setDismissedSubject(explicitSubject?.id ?? routeSubjectId);
    setExplicitSubject(null);
  }, [explicitSubject, routeSubjectId]);

  const sheetApi = useMemo<ChatSheetApi>(
    () => ({
      available,
      isOpen,
      modal: isOpen && phone,
      docked: isOpen && !phone,
      open,
      close,
      replaceDraft,
    }),
    [available, isOpen, phone, open, close, replaceDraft],
  );

  const internals: ChatInternals = {
    controller,
    phone,
    draft,
    setDraft,
    draftConflict,
    answerConflict,
    contextSubject,
    removeContext,
    refs,
    close,
  };

  // If the chat goes away while it is open (the channel was turned off), the sheet goes with it.
  useEffect(() => {
    if (!available && isOpen) finishClose();
  }, [available, isOpen, finishClose]);

  // The lists leave room at the end for the floating button.
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--chat-fab-room", available && !isOpen ? "84px" : "0px");
    return () => root.style.setProperty("--chat-fab-room", "0px");
  }, [available, isOpen]);

  const waiting = controller.state.approvals.length + (controller.state.gate === null ? 0 : 1);
  return (
    <SheetContext.Provider value={sheetApi}>
      <InternalsContext.Provider value={internals}>
        {children}
        {available && !isOpen ? (
          <ChatButton waiting={waiting} running={isTurnRunning(controller.state)} onOpen={() => open()} />
        ) : null}
        {isOpen ? <ChatSheet /> : null}
      </InternalsContext.Provider>
    </SheetContext.Provider>
  );
}
