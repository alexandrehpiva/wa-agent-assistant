import { ChatCardKind, ChatRole } from "@wa-agent/contracts";
import { useLayoutEffect, useRef, useState } from "react";
import { t } from "../../i18n/pt-BR.js";
import { formatClock } from "../../i18n/time.js";
import { ApprovalRecord, GateRecord } from "./ChatCards.js";
import type { OutboxItem, QuietLine, TimelineItem, TurnView } from "./chat-state.js";
import { MessageBody } from "./MessageBody.js";
import { ToolSteps } from "./ToolSteps.js";

/** How close to the end (px) the list counts as "at the end": it then follows what arrives. */
const STICK_DISTANCE_PX = 48;

function quietText(line: QuietLine): string {
  return t.chat.notices[line.code] ?? line.text;
}

function QuietView({ line }: { line: QuietLine }) {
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

function MessageView({ item }: { item: Extract<TimelineItem, { kind: "message" }> }) {
  const { message, steps } = item;
  if (message.role === ChatRole.System) {
    return message.text === "" ? null : <li className="chat-quiet">{message.text}</li>;
  }
  const mine = message.role === ChatRole.Owner;
  const cards = message.cards.flatMap((card) => {
    if (card.kind === ChatCardKind.Approval)
      return [<ApprovalRecord key={`approval-${card.approvalId}`} card={card} />];
    if (card.kind === ChatCardKind.Gate) return [<GateRecord key={`gate-${card.gateId}`} card={card} />];
    if (card.kind === ChatCardKind.Notice)
      return [
        <p key={`notice-${card.code}`} className="chat-quiet-inline">
          {card.text}
        </p>,
      ];
    // View and file cards arrive in the next phase.
    return [];
  });
  if (message.text === "" && cards.length === 0 && steps.length === 0) return null;
  return (
    <li className="chat-row" data-role={mine ? "owner" : "assistant"}>
      {steps.length > 0 ? <ToolSteps steps={steps} /> : null}
      {message.text === "" && cards.length === 0 ? null : (
        <article className="chat-bubble" data-role={mine ? "owner" : "assistant"}>
          <span className="sr-only">{mine ? t.chat.whoOwner : t.chat.whoAssistant}: </span>
          {message.text === "" ? null : <MessageBody text={message.text} markdown={!mine} />}
          {cards}
          {mine ? <PendingRefChips refs={message.pendingRefs} /> : null}
          <time className="chat-time" dateTime={new Date(message.at).toISOString()}>
            {formatClock(message.at)}
          </time>
        </article>
      )}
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
        <MessageBody text={item.text} markdown={false} />
        <PendingRefChips refs={item.pendingRefs} />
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
  onResend,
  onDiscard,
}: {
  item: TimelineItem;
  onResend: (clientId: string) => void;
  onDiscard: (clientId: string) => void;
}) {
  if (item.kind === "message") return <MessageView item={item} />;
  if (item.kind === "quiet") return <QuietView line={item.line} />;
  if (item.kind === "live") return <LiveView turn={item.turn} />;
  return <OutboxView item={item.item} onResend={onResend} onDiscard={onDiscard} />;
}

/** What counts as one new thing in the conversation for the "N novas" counter: a turn counts once, whatever it writes. */
function newnessKey(item: TimelineItem): string | null {
  switch (item.kind) {
    case "message":
      if (item.message.role === ChatRole.Owner) return null;
      return item.message.turnId === null ? `m:${item.message.id}` : `t:${item.message.turnId}`;
    case "live":
      return `t:${item.turn.id}`;
    default:
      return null;
  }
}

interface Props {
  items: readonly TimelineItem[];
  empty: boolean;
  onResend: (clientId: string) => void;
  onDiscard: (clientId: string) => void;
}

/**
 * The conversation. It follows the end while the owner is there; once the owner scrolls up it leaves them where they
 * are and counts what arrives in a "↓ N novas" button that goes back to the end.
 */
export function MessageList({ items, empty, onResend, onDiscard }: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const seen = useRef(new Set<string>());
  const [unseen, setUnseen] = useState(0);
  const [stuck, setStuck] = useState(true);

  const outboxCount = items.filter((item) => item.kind === "outbox").length;
  const liveLength = items.reduce(
    (total, item) => total + (item.kind === "live" ? (item.turn.live?.length ?? 0) : 0),
    0,
  );
  const previousOutbox = useRef(0);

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
    const keys = items.flatMap((item) => {
      const key = newnessKey(item);
      return key === null ? [] : [key];
    });
    if (atEnd.current) {
      element.scrollTop = element.scrollHeight;
      seen.current = new Set(keys);
      setUnseen(0);
    } else {
      setUnseen(new Set(keys.filter((key) => !seen.current.has(key))).size);
    }
  }, [items.length, liveLength, outboxCount]);

  function onScroll() {
    const element = scroller.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    const nowAtEnd = distance <= STICK_DISTANCE_PX;
    atEnd.current = nowAtEnd;
    setStuck(nowAtEnd);
    if (nowAtEnd) {
      seen.current = new Set(
        items.flatMap((item) => {
          const key = newnessKey(item);
          return key === null ? [] : [key];
        }),
      );
      setUnseen(0);
    }
  }

  function goToEnd() {
    const element = scroller.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    onScroll();
  }

  return (
    <div className="chat-list-wrap">
      <div ref={scroller} className="chat-list" onScroll={onScroll} tabIndex={-1}>
        {empty ? <p className="chat-empty">{t.chat.empty}</p> : null}
        <ul className="chat-items" aria-label={t.chat.listLabel}>
          {items.map((item) => (
            <TimelineRow key={item.key} item={item} onResend={onResend} onDiscard={onDiscard} />
          ))}
        </ul>
      </div>
      {!stuck && unseen > 0 ? (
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
