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
import type { OwnerRequestRef } from "../../api/types.js";
import { useApi } from "../../data/context.js";
import { queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { t } from "../../i18n/pt-BR.js";
import { useRoute } from "../../routes.js";
import type { PendingChoice } from "../composer/pending-choices.js";
import { usePendingRefs } from "../composer/use-pending-refs.js";
import { ChatButton } from "./ChatButton.js";
import { ChatSheet } from "./ChatSheet.js";
import {
  type ChatInternals,
  InternalsContext,
  type JumpRequest,
  type VoiceSendResult,
} from "./chat-internals.js";
import { isTurnRunning } from "./chat-state.js";
import { readDraft, writeDraft } from "./draft-storage.js";
import { QUOTES_MAX, type Quote } from "./message-actions.js";
import { uploadErrorKey, useAttachments } from "./use-attachments.js";
import { useChatController } from "./use-chat-controller.js";
import { usePhone } from "./use-media.js";

/** What opens the chat with something already in it. */
export interface ChatOpenOptions {
  /** The subject the conversation is about (the label "Assunto: X"). */
  subject?: { id: string; title: string };
  /** Pending items already attached to the message (up to five). */
  pendingRefs?: readonly PendingChoice[];
  /**
   * The request of the daemon the owner is adjusting with the assistant: it goes as a chip above the box and the
   * message sent carries its key. The keyboard goes to the box.
   */
  ownerRequest?: OwnerRequestRef;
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
  /** Opens the chat and scrolls it to a message, highlighting it (a notification of the bell leads here). */
  openAt(messageId: string | null): void;
  close(): void;
  /** Puts a text in the message box, asking first when a different text is already there. */
  replaceDraft(text: string): void;
  /**
   * Sends a recorded voice note as a message of the chat, tied to a subject when one is given. It goes through the
   * chat (not the "ask the assistant" path, which takes no files), so the answer appears in the chat.
   */
  sendVoiceNote(
    file: File,
    options: { subject: { id: string; title: string } | null; onProgress: (fraction: number) => void },
  ): Promise<VoiceSendResult>;
}

const CLOSED: ChatSheetApi = {
  available: false,
  isOpen: false,
  modal: false,
  docked: false,
  open: () => undefined,
  openAt: () => undefined,
  close: () => undefined,
  replaceDraft: () => undefined,
  sendVoiceNote: () => Promise.resolve({ ok: false, code: "failed" }),
};

const SheetContext = createContext<ChatSheetApi>(CLOSED);

/** Opens and closes the chat. Outside the provider it is a chat that is not there (`available` is false). */
export const useChatSheet = (): ChatSheetApi => useContext(SheetContext);

/** Marks the history entry that the sheet pushed, so the system back button closes the sheet and nothing else. */
const HISTORY_MARK = "waChatSheet";

const HISTORY_ID = "waChatSheetId";

/** How long a short line above the message box stays. */
const TOAST_MS = 3000;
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
  const [ownerRequest, setOwnerRequest] = useState<OwnerRequestRef | null>(null);
  const [explicitSubject, setExplicitSubject] = useState<{ id: string; title: string } | null>(null);
  const [dismissedSubject, setDismissedSubject] = useState<string | null>(null);
  const attachments = useAttachments();
  const [quotes, setQuotes] = useState<readonly Quote[]>([]);
  const [quoteFlash, setQuoteFlash] = useState<JumpRequest | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [jump, setJump] = useState<JumpRequest | null>(null);
  const [missingOriginals, setMissingOriginals] = useState<ReadonlySet<string>>(() => new Set());
  const controllerRef = useRef(controller);
  controllerRef.current = controller;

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

  const notify = useCallback((text: string) => {
    setToast(text);
    if (toastTimer.current !== null) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), TOAST_MS);
  }, []);
  useEffect(
    () => () => {
      if (toastTimer.current !== null) clearTimeout(toastTimer.current);
    },
    [],
  );

  const focusInput = useCallback(() => {
    document.querySelector<HTMLElement>("[data-chat-input]")?.focus();
  }, []);

  const goTo = useCallback(
    async (messageId: string): Promise<boolean> => {
      const found = await controllerRef.current.jumpTo(messageId);
      if (found) setJump((previous) => ({ id: messageId, nonce: (previous?.nonce ?? 0) + 1 }));
      else {
        setMissingOriginals((previous) => new Set(previous).add(messageId));
        notify(t.chat.quote.missing);
      }
      return found;
    },
    [notify],
  );

  const addQuote = useCallback(
    (quote: Quote): "added" | "duplicate" | "full" => {
      if (quotes.some((known) => known.id === quote.id)) {
        setQuoteFlash((previous) => ({ id: quote.id, nonce: (previous?.nonce ?? 0) + 1 }));
        return "duplicate";
      }
      if (quotes.length >= QUOTES_MAX) {
        notify(t.chat.quote.limit(QUOTES_MAX));
        return "full";
      }
      setQuotes([...quotes, quote]);
      return "added";
    },
    [quotes, notify],
  );
  const removeQuote = useCallback((id: string) => setQuotes((all) => all.filter((one) => one.id !== id)), []);
  const clearQuotes = useCallback(() => setQuotes([]), []);

  const sendVoice = useCallback(
    async (
      file: File,
      options: {
        subject: { id: string; title: string } | null;
        onProgress: (fraction: number) => void;
        replyTos: readonly Quote[];
      },
    ): Promise<VoiceSendResult> => {
      try {
        const uploaded = await api.chatUploadFile(file, file.name, {
          onProgress: options.onProgress,
          recorded: true,
        });
        controllerRef.current.send({
          text: "",
          subject: options.subject,
          pendingRefs: [],
          replyTos: options.replyTos.map(({ id, excerpt }) => ({ id, excerpt })),
          attachments: [uploaded],
        });
        return { ok: true };
      } catch (error) {
        return { ok: false, code: uploadErrorKey(error) };
      }
    },
    [api],
  );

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
      if (options.ownerRequest) {
        setOwnerRequest(options.ownerRequest);
        // After the sheet is on screen, so the box it puts the keyboard in is there.
        setTimeout(() => document.querySelector<HTMLElement>("[data-chat-input]")?.focus(), 0);
      }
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

  const openAt = useCallback(
    (messageId: string | null) => {
      open();
      // After the sheet is on screen, so the list it scrolls is there.
      if (messageId !== null) setTimeout(() => void goTo(messageId), 0);
    },
    [open, goTo],
  );

  const removeContext = useCallback(() => {
    setDismissedSubject(explicitSubject?.id ?? routeSubjectId);
    setExplicitSubject(null);
  }, [explicitSubject, routeSubjectId]);

  const sendVoiceNote = useCallback<ChatSheetApi["sendVoiceNote"]>(
    (file, options) => sendVoice(file, { ...options, replyTos: [] }),
    [sendVoice],
  );

  const sheetApi = useMemo<ChatSheetApi>(
    () => ({
      available,
      isOpen,
      modal: isOpen && phone,
      docked: isOpen && !phone,
      open,
      openAt,
      close,
      replaceDraft,
      sendVoiceNote,
    }),
    [available, isOpen, phone, open, openAt, close, replaceDraft, sendVoiceNote],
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
    ownerRequest,
    removeOwnerRequest: () => setOwnerRequest(null),
    close,
    attachments,
    quotes,
    addQuote,
    removeQuote,
    clearQuotes,
    quoteFlash,
    focusInput,
    toast,
    notify,
    jump,
    goTo,
    missingOriginals,
    sendVoice: (file, options) =>
      sendVoice(file, {
        subject: contextSubject,
        onProgress: options.onProgress,
        replyTos: options.replyTos,
      }),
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
