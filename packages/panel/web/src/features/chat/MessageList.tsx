import { ChatCardKind, type ChatFlag, type ChatMessage, ChatRole, type FileRef } from "@wa-agent/contracts";
import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "../../i18n/pt-BR.js";
import { formatClock } from "../../i18n/time.js";
import { openRequestPage } from "../notifications/open-notification.js";
import { ApprovalRecord, GateRecord } from "./ChatCards.js";
import { type JumpRequest, useChatInternals } from "./chat-internals.js";
import {
  type OutboxItem,
  type QuietLine,
  rotationOf,
  type TimelineItem,
  type TurnView,
} from "./chat-state.js";
import { FileCardView } from "./FileViews.js";
import { FlagList, FlagPicker } from "./flags.js";
import { MessageBody } from "./MessageBody.js";
import { actionsFor, filesOf, MessageAction } from "./message-actions.js";
import { OptionsMenu, OptionsSheet } from "./OptionsMenu.js";
import { authorOf } from "./QuoteBar.js";
import { ToolSteps } from "./ToolSteps.js";
import type { OlderStatus } from "./use-chat-controller.js";
import { useSwipeToReply } from "./use-swipe-reply.js";
import { ViewCard } from "./ViewCard.js";

/** How close to the end (px) the list counts as "at the end": it then follows what arrives. */
const STICK_DISTANCE_PX = 48;

/** How long the message a quote led to stays highlighted. */
const HIGHLIGHT_MS = 1500;

function quietText(line: QuietLine): string {
  return t.chat.notices[line.code] ?? line.text;
}

/** The line that marks where the assistant started over: with the summary it carried, or from nothing. */
const rotatedText = (at: number, summary: boolean): string =>
  summary ? t.chat.rotated.withSummary(formatClock(at)) : t.chat.rotated.fresh(formatClock(at));

function QuietView({ line }: { line: QuietLine }) {
  if (line.kind === "rotated") {
    return (
      <li className="chat-quiet" data-kind="rotated">
        {rotatedText(line.at, line.summaryAt !== null)}
      </li>
    );
  }
  const text = quietText(line);
  if (text === "") return null;
  return (
    <li className="chat-quiet" data-kind={line.kind}>
      {text}
    </li>
  );
}

function PendingRefChips({ refs }: { refs: ReadonlyArray<{ title: string }> }) {
  if (refs.length === 0) return null;
  return (
    <ul className="chat-ref-chips" aria-label={t.chat.pendingRefs}>
      {refs.map((ref, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the same title can be cited twice and the list never reorders
        <li key={`${index}-${ref.title}`} className="chat-ref-chip">
          {ref.title}
        </li>
      ))}
    </ul>
  );
}

/** The request of the daemon a message of the owner is about (he was adjusting it): the chip leads to its detail page. */
function OwnerRequestChip({ request }: { request: { key: string; title: string } | undefined }) {
  const { phone, close } = useChatInternals();
  if (request === undefined) return null;
  return (
    <button
      type="button"
      className="chat-ref-chip chat-request-ref"
      aria-label={t.chat.ownerRequest.open(request.title)}
      onClick={() => openRequestPage(request.key, { modal: phone, close })}
    >
      <span className="chat-request-ref-label">{t.chat.ownerRequest.refLabel}</span>
      {request.title}
    </button>
  );
}

/** What the rows need from the sheet: the actions and the facts about the conversation they draw on. */
export interface RowContext {
  /** A finger is the main pointer: the gesture and the long press are on, the arrow button is off. */
  coarse: boolean;
  transcripts: Readonly<Record<string, string>>;
  /** The loaded messages by id, to name the author of a quoted message. */
  byId: ReadonlyMap<string, ChatMessage>;
  missingOriginals: ReadonlySet<string>;
  onAction(action: MessageAction, message: ChatMessage, plainText: string): void;
  /** Puts a flag on a message (`on`) or takes it off. */
  onToggleFlag(message: ChatMessage, flag: ChatFlag, on: boolean): void;
  onGoTo(messageId: string): void;
}

/** What a bubble quotes: all the quoted messages in order, or the single `replyTo` when the list came empty. */
function quotedOf(message: {
  replyTo: ChatMessage["replyTo"];
  replyTos?: ChatMessage["replyTos"];
}): readonly { id: string; excerpt: string }[] {
  if (message.replyTos !== undefined && message.replyTos.length > 0) return message.replyTos;
  return message.replyTo === null ? [] : [message.replyTo];
}

/** The quoted excerpts at the top of a bubble; several of them are a short list. */
function QuotedList({
  quoted,
  context,
}: {
  quoted: readonly { id: string; excerpt: string }[];
  context: RowContext;
}) {
  if (quoted.length === 0) return null;
  if (quoted.length === 1 && quoted[0]) return <QuotedExcerpt replyTo={quoted[0]} context={context} />;
  return (
    <ul className="chat-quoted-list">
      {quoted.map((replyTo) => (
        <li key={replyTo.id}>
          <QuotedExcerpt replyTo={replyTo} context={context} many />
        </li>
      ))}
    </ul>
  );
}

/** The quoted excerpt at the top of a bubble: a button to the original, or a plain mark when it is gone. */
function QuotedExcerpt({
  replyTo,
  context,
  many = false,
}: {
  replyTo: { id: string; excerpt: string };
  context: RowContext;
  many?: boolean;
}) {
  const original = context.byId.get(replyTo.id);
  const gone = context.missingOriginals.has(replyTo.id);
  const author =
    original === undefined ? null : authorOf(original.role === ChatRole.Owner ? "owner" : "assistant");
  const body = (
    <>
      {author === null ? null : <span className="chat-quoted-author">{author}</span>}
      <span className="chat-quoted-text">{replyTo.excerpt}</span>
    </>
  );
  if (gone) {
    return (
      <div className="chat-quoted" data-unavailable="true">
        {body}
        <span className="chat-quoted-gone">{t.chat.quote.unavailable}</span>
      </div>
    );
  }
  return (
    <button
      type="button"
      className="chat-quoted"
      aria-label={many ? t.chat.quote.goToItem(replyTo.excerpt) : t.chat.quote.goTo}
      onClick={() => context.onGoTo(replyTo.id)}
    >
      {body}
    </button>
  );
}

function FileList({ files, transcript }: { files: readonly FileRef[]; transcript: string | null }) {
  if (files.length === 0) return null;
  return (
    <div className="chat-files">
      {files.map((file) => (
        <FileCardView key={file.id} file={file} transcript={file.kind === "audio" ? transcript : null} />
      ))}
    </div>
  );
}

function CardsOf({ message }: { message: ChatMessage }) {
  return message.cards.map((card) => {
    if (card.kind === ChatCardKind.Approval)
      return <ApprovalRecord key={`approval-${card.approvalId}`} card={card} />;
    if (card.kind === ChatCardKind.Gate) return <GateRecord key={`gate-${card.gateId}`} card={card} />;
    if (card.kind === ChatCardKind.View) return <ViewCard key={`view-${card.viewId}`} card={card} />;
    if (card.kind === ChatCardKind.Notice) {
      return (
        <p key={`notice-${card.code}`} className="chat-quiet-inline">
          {card.text}
        </p>
      );
    }
    // A file card is drawn with the message's files, below.
    return null;
  });
}

type MenuMode = "popover" | "sheet";

function MessageView({
  item,
  context,
  highlighted,
}: {
  item: Extract<TimelineItem, { kind: "message" }>;
  context: RowContext;
  highlighted: boolean;
}) {
  const { message, steps } = item;
  const row = useRef<HTMLLIElement>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const bubble = useRef<HTMLElement>(null);
  const [menu, setMenu] = useState<MenuMode | null>(null);
  const [flagging, setFlagging] = useState(false);
  const mine = message.role === ChatRole.Owner;
  const actions = actionsFor(message);
  const canReply = actions.includes("reply");

  const plainText = () => {
    const body = bubble.current?.querySelector<HTMLElement>(".chat-body");
    // `innerText` keeps the line breaks between paragraphs and list items, which `textContent` drops.
    // biome-ignore lint/performance/useDomNodeTextContent: the copied text must keep those line breaks
    return body?.innerText || body?.textContent || message.text;
  };
  const openMenu = (mode: MenuMode) => {
    if (actions.length > 0) setMenu(mode);
  };
  const swipe = useSwipeToReply(row, {
    enabled: context.coarse && actions.length > 0,
    onReply: () => {
      if (canReply) context.onAction("reply", message, plainText());
    },
    onLongPress: () => openMenu("sheet"),
  });

  if (message.role === ChatRole.System) {
    const rotation = rotationOf(message);
    if (rotation !== null) {
      return (
        <li className="chat-quiet" data-kind="rotated" data-message-id={message.id}>
          {rotatedText(message.at, rotation.summary)}
        </li>
      );
    }
    return message.text === "" ? null : <li className="chat-quiet">{message.text}</li>;
  }
  const files = filesOf(message);
  const hasCards = message.cards.some((card) => card.kind !== ChatCardKind.File);
  if (message.text === "" && !hasCards && files.length === 0 && steps.length === 0) return null;

  function close(returnFocus: boolean) {
    setMenu(null);
    if (returnFocus) bubble.current?.focus();
  }

  function choose(action: MessageAction) {
    // The flags have a window of their own, kept open while the owner toggles them.
    if (action === MessageAction.Flags) {
      close(false);
      setFlagging(true);
      return;
    }
    close(true);
    context.onAction(action, message, plainText());
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    // Only the message itself reacts: its buttons and links keep their own keys.
    if (event.target !== event.currentTarget) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const all = [
        ...(row.current?.closest("ul")?.querySelectorAll<HTMLElement>("[data-message-bubble]") ?? []),
      ];
      const next = all[all.indexOf(event.currentTarget) + (event.key === "ArrowDown" ? 1 : -1)];
      if (next) {
        event.preventDefault();
        next.focus();
      }
    } else if (
      event.key === "Enter" ||
      event.key === "ContextMenu" ||
      (event.key === "F10" && event.shiftKey)
    ) {
      event.preventDefault();
      openMenu(context.coarse ? "sheet" : "popover");
    }
  }

  const transcript = context.transcripts[message.id] ?? null;
  const textShown = message.text;
  return (
    <li
      ref={row}
      className="chat-row"
      data-role={mine ? "owner" : "assistant"}
      data-message-id={message.id}
      data-highlight={highlighted ? "true" : undefined}
      {...swipe}
    >
      {canReply ? (
        <span className="chat-reply-icon" aria-hidden="true">
          ↩
        </span>
      ) : null}
      {steps.length > 0 ? <ToolSteps steps={steps} /> : null}
      {textShown === "" && !hasCards && files.length === 0 ? null : (
        <div ref={anchor} className="chat-bubble-wrap" data-menu={menu === null ? undefined : "open"}>
          <article
            ref={bubble}
            className="chat-bubble"
            data-role={mine ? "owner" : "assistant"}
            data-message-bubble=""
            data-pinned={message.pinnedAt === null ? undefined : "true"}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: every message takes the focus so the keyboard can reach its options
            tabIndex={0}
            onKeyDown={onKeyDown}
          >
            <span className="sr-only">{mine ? t.chat.whoOwner : t.chat.whoAssistant}: </span>
            <QuotedList quoted={quotedOf(message)} context={context} />
            {textShown === "" ? null : <MessageBody text={textShown} markdown={!mine} />}
            <FileList
              files={files}
              transcript={transcript !== null && transcript !== textShown ? transcript : null}
            />
            <CardsOf message={message} />
            <FlagList flags={message.flags} />
            {mine ? <PendingRefChips refs={message.pendingRefs} /> : null}
            {mine ? <OwnerRequestChip request={message.ownerRequest} /> : null}
            <span className="chat-meta">
              {message.pinnedAt === null ? null : (
                <span className="chat-pinned-badge">{t.chat.pins.badge}</span>
              )}
              <time className="chat-time" dateTime={new Date(message.at).toISOString()}>
                {formatClock(message.at)}
              </time>
            </span>
          </article>
          {context.coarse || actions.length === 0 ? null : (
            <button
              type="button"
              className="btn btn-quiet chat-options-button"
              aria-label={t.chat.options.label}
              aria-haspopup="menu"
              aria-expanded={menu === "popover"}
              onClick={() => (menu === "popover" ? close(false) : setMenu("popover"))}
            >
              <span aria-hidden="true">▾</span>
            </button>
          )}
          {menu === "popover" ? (
            <OptionsMenu actions={actions} anchor={anchor} onSelect={choose} onClose={close} />
          ) : null}
        </div>
      )}
      {menu === "sheet" ? (
        <OptionsSheet actions={actions} onSelect={choose} onClose={() => close(true)} />
      ) : null}
      {flagging ? (
        <FlagPicker
          flags={message.flags}
          onToggle={(flag, on) => context.onToggleFlag(message, flag, on)}
          onClose={() => {
            setFlagging(false);
            bubble.current?.focus();
          }}
        />
      ) : null}
    </li>
  );
}

function LiveView({ turn }: { turn: TurnView }) {
  const interrupted = turn.ended === "failed";
  return (
    <li className="chat-row" data-role="assistant">
      <ToolSteps steps={turn.tools.filter((step) => step.label !== "")} />
      <article
        className="chat-bubble"
        data-role="assistant"
        data-live={!interrupted}
        aria-busy={!interrupted}
      >
        <span className="sr-only">{t.chat.whoAssistant}: </span>
        {turn.live === null || turn.live === "" ? (
          <span className="chat-writing">{t.chat.writing}</span>
        ) : (
          <MessageBody text={turn.live} streaming={!interrupted} />
        )}
        {interrupted ? <span className="chat-interrupted">{t.chat.interrupted}</span> : null}
      </article>
    </li>
  );
}

function OutboxView({
  item,
  onResend,
  onDiscard,
}: {
  item: OutboxItem;
  onResend: (clientId: string) => void;
  onDiscard: (clientId: string) => void;
}) {
  const failed = item.status === "failed";
  return (
    <li className="chat-row" data-role="owner">
      <article className="chat-bubble" data-role="owner" data-state={item.status}>
        <span className="sr-only">{t.chat.whoOwner}: </span>
        {item.replyTos.length === 0 ? null : (
          <ul className="chat-quoted-list">
            {item.replyTos.map((replyTo) => (
              <li key={replyTo.id} className="chat-quoted" data-unavailable="false">
                <span className="chat-quoted-text">{replyTo.excerpt}</span>
              </li>
            ))}
          </ul>
        )}
        {item.text === "" ? null : <MessageBody text={item.text} markdown={false} />}
        <FileList files={item.attachments} transcript={null} />
        <PendingRefChips refs={item.pendingRefs} />
        <OwnerRequestChip request={item.ownerRequest} />
        {failed ? (
          <div className="chat-failed" role="alert">
            <span>
              {item.failure === "refused" ? t.chat.sendFailedRefused : t.chat.sendFailedUnreachable}
            </span>
            <div className="chat-failed-actions">
              <button type="button" className="btn chat-small-button" onClick={() => onResend(item.clientId)}>
                {t.chat.resend}
              </button>
              <button
                type="button"
                className="btn btn-quiet chat-small-button"
                onClick={() => onDiscard(item.clientId)}
              >
                {t.chat.discard}
              </button>
            </div>
          </div>
        ) : (
          <span className="chat-sending">{t.chat.sending}</span>
        )}
      </article>
    </li>
  );
}

function TimelineRow({
  item,
  context,
  highlightId,
  onResend,
  onDiscard,
}: {
  item: TimelineItem;
  context: RowContext;
  highlightId: string | null;
  onResend: (clientId: string) => void;
  onDiscard: (clientId: string) => void;
}) {
  if (item.kind === "message") {
    return <MessageView item={item} context={context} highlighted={highlightId === item.message.id} />;
  }
  if (item.kind === "quiet") return <QuietView line={item.line} />;
  if (item.kind === "live") return <LiveView turn={item.turn} />;
  return <OutboxView item={item.item} onResend={onResend} onDiscard={onDiscard} />;
}

/**
 * What counts as one new thing in the conversation for the "N novas" counter: a turn counts once, whatever it writes.
 * A message older than what the owner has already seen (a page fetched to follow a quote) is not new.
 */
function newnessOf(item: TimelineItem): { key: string; seq: number } | null {
  switch (item.kind) {
    case "message":
      if (item.message.role === ChatRole.Owner) return null;
      return {
        key: item.message.turnId === null ? `m:${item.message.id}` : `t:${item.message.turnId}`,
        seq: item.message.seq,
      };
    case "live":
      return { key: `t:${item.turn.id}`, seq: Number.POSITIVE_INFINITY };
    default:
      return null;
  }
}

interface Props {
  items: readonly TimelineItem[];
  empty: boolean;
  context: RowContext;
  jump: JumpRequest | null;
  onResend: (clientId: string) => void;
  onDiscard: (clientId: string) => void;
  /** Older messages exist above the first one shown. */
  hasMoreBefore: boolean;
  /** The list shows a window around an old message; the newest messages are not on screen. */
  hasMoreAfter: boolean;
  olderStatus: OlderStatus;
  onLoadOlder: () => void;
  onToEnd: () => void;
}

/** How near the top (px) the list asks for the page before. */
const NEAR_TOP_PX = 160;

/**
 * The conversation. It follows the end while the owner is there; once the owner scrolls up it leaves them where they
 * are and counts what arrives in a "↓ N novas" button that goes back to the end. A request to jump to a message scrolls
 * to it and highlights it for a moment.
 */
export function MessageList({
  items,
  empty,
  context,
  jump,
  onResend,
  onDiscard,
  hasMoreBefore,
  hasMoreAfter,
  olderStatus,
  onLoadOlder,
  onToEnd,
}: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const seen = useRef(new Set<string>());
  /** The newest message the owner has been at the end for: anything at or below it is not new. */
  const newestSeenSeq = useRef(0);
  const [unseen, setUnseen] = useState(0);
  const [stuck, setStuck] = useState(true);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  /** Where the reader was (height and offset) when the page before was asked for: the reading place is kept. */
  const keep = useRef<{ height: number; top: number } | null>(null);
  const [announced, setAnnounced] = useState("");
  const firstId = items.find((item) => item.kind === "message")?.key ?? null;
  const previousFirst = useRef<string | null>(firstId);

  function askOlder() {
    const element = scroller.current;
    if (!element || olderStatus === "loading" || !hasMoreBefore) return;
    keep.current = { height: element.scrollHeight, top: element.scrollTop };
    onLoadOlder();
  }

  // Older messages joined above: the reader stays on the same message (no jump), and it is said once.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (firstId !== previousFirst.current && keep.current !== null && element) {
      element.scrollTop = keep.current.top + (element.scrollHeight - keep.current.height);
      keep.current = null;
      setAnnounced(t.chat.history.loadedAnnouncement);
    }
    previousFirst.current = firstId;
  }, [firstId]);

  // A page that came back empty or failed leaves nothing to keep.
  useEffect(() => {
    if (olderStatus !== "loading") keep.current = null;
  }, [olderStatus]);

  const outboxCount = items.filter((item) => item.kind === "outbox").length;
  const liveLength = items.reduce(
    (total, item) => total + (item.kind === "live" ? (item.turn.live?.length ?? 0) : 0),
    0,
  );
  const previousOutbox = useRef(0);

  const seenAtEnd = () => {
    const entries = items.flatMap((item) => {
      const entry = newnessOf(item);
      return entry === null ? [] : [entry];
    });
    seen.current = new Set(entries.map((entry) => entry.key));
    newestSeenSeq.current = entries.reduce(
      (max, entry) => (Number.isFinite(entry.seq) ? Math.max(max, entry.seq) : max),
      newestSeenSeq.current,
    );
  };

  // After every change of what is on screen: follow the end, or count what is new. What the owner sends is always
  // followed to the end, wherever they were reading.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the signature below lists what changes the list
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    if (outboxCount > previousOutbox.current) {
      atEnd.current = true;
      setStuck(true);
    }
    previousOutbox.current = outboxCount;
    if (atEnd.current) {
      element.scrollTop = element.scrollHeight;
      seenAtEnd();
      setUnseen(0);
    } else {
      const fresh = new Set(
        items.flatMap((item) => {
          const entry = newnessOf(item);
          return entry !== null && !seen.current.has(entry.key) && entry.seq > newestSeenSeq.current
            ? [entry.key]
            : [];
        }),
      );
      setUnseen(fresh.size);
    }
  }, [items.length, liveLength, outboxCount]);

  // A quote or a pin asked to show a message: scroll to it, move the keyboard there and highlight it for a moment.
  useEffect(() => {
    if (jump === null) return;
    const list = scroller.current;
    const row = [...(list?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [])].find(
      (candidate) => candidate.dataset.messageId === jump.id,
    );
    if (!row) return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    row.scrollIntoView?.({ block: "center", behavior: reduced ? "auto" : "smooth" });
    row.querySelector<HTMLElement>("[data-message-bubble]")?.focus({ preventScroll: true });
    setHighlightId(jump.id);
    const timer = setTimeout(() => setHighlightId(null), HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [jump]);

  function onScroll() {
    const element = scroller.current;
    if (!element) return;
    if (element.scrollTop <= NEAR_TOP_PX) askOlder();
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    const nowAtEnd = distance <= STICK_DISTANCE_PX;
    atEnd.current = nowAtEnd;
    setStuck(nowAtEnd);
    if (nowAtEnd) {
      seenAtEnd();
      setUnseen(0);
    }
  }

  function goToEnd() {
    if (hasMoreAfter) {
      atEnd.current = true;
      setStuck(true);
      onToEnd();
      return;
    }
    const element = scroller.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    onScroll();
  }

  return (
    <div className="chat-list-wrap">
      <div ref={scroller} className="chat-list" onScroll={onScroll} tabIndex={-1}>
        {hasMoreBefore ? (
          <div className="chat-history-edge">
            {olderStatus === "loading" ? (
              <p className="chat-history-note" role="status">
                {t.chat.history.loading}
              </p>
            ) : olderStatus === "error" ? (
              <p className="chat-history-note" role="alert">
                {t.chat.history.error}{" "}
                <button type="button" className="btn btn-quiet chat-small-button" onClick={askOlder}>
                  {t.chat.history.retry}
                </button>
              </p>
            ) : (
              <button type="button" className="btn btn-quiet chat-small-button" onClick={askOlder}>
                {t.chat.history.loadOlder}
              </button>
            )}
          </div>
        ) : items.some((item) => item.kind === "message") ? (
          <p className="chat-history-start">{t.chat.history.start}</p>
        ) : null}
        {empty ? <p className="chat-empty">{t.chat.empty}</p> : null}
        <ul className="chat-items" aria-label={t.chat.listLabel}>
          {items.map((item) => (
            <TimelineRow
              key={item.key}
              item={item}
              context={context}
              highlightId={highlightId}
              onResend={onResend}
              onDiscard={onDiscard}
            />
          ))}
        </ul>
      </div>
      {/* `role="status"` is a polite region already; the sheet's own region for answers is the one with `aria-live`. */}
      <p className="sr-only" role="status">
        {announced}
      </p>
      {hasMoreAfter ? (
        <button
          type="button"
          className="btn btn-primary chat-new-messages"
          aria-label={t.chat.history.toEndLabel}
          onClick={goToEnd}
        >
          {t.chat.history.toEnd}
        </button>
      ) : !stuck && unseen > 0 ? (
        <button
          type="button"
          className="btn btn-primary chat-new-messages"
          aria-label={t.chat.newMessagesLabel(unseen)}
          onClick={goToEnd}
        >
          {t.chat.newMessages(unseen)}
        </button>
      ) : null}
    </div>
  );
}
