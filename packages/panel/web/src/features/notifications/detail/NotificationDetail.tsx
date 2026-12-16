import { isStrongAlert, type OwnerRequestKind } from "@wa-agent/contracts";
import { useCallback, useEffect, useState } from "react";
import { ApiRequestError } from "../../../api/errors.js";
import type { OwnerRequestDecision, OwnerRequestDetail, PanelNotification } from "../../../api/types.js";
import { useApi, useCache } from "../../../data/context.js";
import { queryKeys } from "../../../data/keys.js";
import { useQuery } from "../../../data/use-query.js";
import { t } from "../../../i18n/pt-BR.js";
import { formatClock, formatCountdown } from "../../../i18n/time.js";
import { ErrorNotice, LoadingLine } from "../../../ui/Notice.js";
import { TimeStamp } from "../../../ui/TimeStamp.js";
import { useChatSheet } from "../../chat/ChatProvider.js";
import { type AppNotification, type NotificationPlace, REQUEST_ID_PREFIX } from "../notification-model.js";
import { useNotificationList, useNotificationServices } from "../notifications-context.js";
import { openPlace } from "../open-notification.js";
import { candidateOfNotification } from "../sources.js";
import { DecisionPanel } from "./DecisionPanel.js";
import type { DecisionFailure } from "./decision-errors.js";
import { RequestSections, ScrollableText } from "./RequestSections.js";

const text = t.notifications.detail;
const TICK_MS = 1000;
const SHORT_REF_CHARS = 8;
const REF_TAIL_CHARS = 4;

type Ended = "answered" | "expired" | "cancelled" | "generic";

/** A short, readable reference to a request: what it is and the end of its own id, never the whole of it. */
function referenceOf(detail: OwnerRequestDetail): string {
  const own = detail.key.includes(":") ? detail.key.slice(detail.key.indexOf(":") + 1) : detail.key;
  const tail = own.length <= SHORT_REF_CHARS ? own : `…${own.slice(-REF_TAIL_CHARS)}`;
  return `${text.refKinds[detail.kind]} ${tail}`;
}

function PlaceButton({ place, onOpen }: { place: NotificationPlace; onOpen: () => void }) {
  const label =
    place.kind === "pending" ? text.openPending : place.messageId === null ? text.openChat : text.openMessage;
  return (
    <button type="button" className="btn request-button" onClick={onOpen}>
      {label}
    </button>
  );
}

/** What a notification is about: the message it points at, a pending item, or the chat as a whole. */
function placeOf(item: AppNotification | null, stored: PanelNotification | null): NotificationPlace | null {
  if (stored !== null && stored.request === undefined) return { kind: "chat", messageId: stored.messageId };
  if (item?.about !== undefined) return item.about;
  return null;
}

function Countdown({ expiresAt, kind }: { expiresAt: number; kind: OwnerRequestKind | undefined }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((count) => count + 1), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return (
    <p className="detail-deadline">
      {isStrongAlert(kind, expiresAt, Date.now()) ? (
        <span className="detail-urgent">{text.urgentMark}</span>
      ) : null}
      <strong>{text.answerUntil(formatClock(expiresAt))}</strong>
      <span className="detail-remaining" aria-hidden="true">
        {text.remaining(formatCountdown(expiresAt - Date.now()))}
      </span>
    </p>
  );
}

function endedLine(ended: Ended, outcome: OwnerRequestDecision | null): string {
  if (outcome === "approve") return text.ended.approvedHere;
  if (outcome === "deny") return text.ended.deniedHere;
  return text.ended[ended];
}

/**
 * The page a click on any notification leads to (the bell, the banner, the browser's notice, the push). A notification of
 * the assistant shows its text and the context the assistant wrote; a request of the daemon shows everything the daemon
 * knows (read now from the daemon, never kept here) and, while it waits, the buttons that answer it through the same
 * gate its answer on WhatsApp goes through.
 */
export function NotificationDetail({ id }: { id: string }) {
  const api = useApi();
  const cache = useCache();
  const chat = useChatSheet();
  const { store } = useNotificationServices();
  const { items } = useNotificationList();
  const item = items.find((candidate) => candidate.id === id) ?? null;

  const listFetcher = useCallback(() => api.listNotifications(), [api]);
  const list = useQuery(queryKeys.notifications, listFetcher);
  const stored = list.data?.find((notification) => candidateOfNotification(notification).id === id) ?? null;

  const requestKey =
    stored?.request?.key ?? (id.startsWith(REQUEST_ID_PREFIX) ? id.slice(REQUEST_ID_PREFIX.length) : null);
  const detailFetcher = useCallback(() => api.ownerRequestDetail(requestKey ?? ""), [api, requestKey]);
  const detailQuery = useQuery(
    requestKey === null ? null : queryKeys.ownerRequest(requestKey),
    detailFetcher,
  );
  const detail = detailQuery.data ?? null;
  const gone = detailQuery.error instanceof ApiRequestError && detailQuery.error.code === "not_found";

  const [outcome, setOutcome] = useState<OwnerRequestDecision | null>(null);
  const [closedNow, setClosedNow] = useState<DecisionFailure | null>(null);

  // Opening the page reads the notification.
  useEffect(() => {
    store.markRead(id);
  }, [store, id]);

  const reload = useCallback(() => {
    if (requestKey !== null) cache.refetch(queryKeys.ownerRequest(requestKey));
    cache.refetch(queryKeys.notifications);
  }, [cache, requestKey]);

  const request = stored?.request;
  const expiresAt = detail?.expiresAt ?? request?.expiresAt ?? item?.urgent?.expiresAt ?? null;
  const endedBy: Ended | null =
    outcome !== null
      ? "answered"
      : closedNow?.closed === "answered"
        ? "answered"
        : request !== undefined && request.state !== "open"
          ? request.state
          : detail?.state === "ended" || closedNow?.closed === "gone" || gone
            ? "generic"
            : expiresAt !== null && request !== undefined && Date.now() >= expiresAt
              ? "expired"
              : item?.urgent?.settled === true
                ? "generic"
                : null;

  // What ended here is closed in the bell too, on this device.
  useEffect(() => {
    if (endedBy !== null) store.settle(id);
  }, [endedBy, store, id]);

  const isRequest = requestKey !== null;
  const title = detail?.title ?? stored?.title ?? item?.title ?? null;
  const summary = stored?.text ?? item?.body ?? null;
  const place = placeOf(item, stored);

  if (title === null && summary === null && !isRequest) {
    if (list.loading) return <LoadingLine label={text.loading} />;
    return (
      <article className="notification-detail">
        <h2>{text.notFoundTitle}</h2>
        <p>{text.notFoundBody}</p>
        <div className="request-buttons">
          <button type="button" className="btn btn-primary request-button" onClick={() => chat.open()}>
            {text.openChat}
          </button>
        </div>
      </article>
    );
  }

  const open = endedBy === null;
  const onDecided = (decision: OwnerRequestDecision) => {
    setOutcome(decision);
    store.settle(id);
    reload();
  };
  const onClosed = (failure: DecisionFailure) => {
    setClosedNow(failure);
    reload();
  };

  const adjustTitle = detail?.kind === "question" ? text.actions.adjustQuestion : text.actions.adjust;
  const adjustHint = detail?.kind === "question" ? text.actions.adjustHintQuestion : text.actions.adjustHint;

  return (
    <article className="notification-detail" aria-labelledby="notification-detail-title">
      <header className="detail-head">
        {isRequest && open && expiresAt !== null ? (
          <Countdown expiresAt={expiresAt} kind={detail?.kind ?? request?.kind} />
        ) : null}
        <h2 id="notification-detail-title">{title ?? text.notFoundTitle}</h2>
        <p className="detail-meta">
          {stored === null && item === null ? null : (
            <span>
              {text.notifiedAt} <TimeStamp at={stored?.at ?? item?.at ?? 0} />
            </span>
          )}
          {detail === null ? null : (
            <span className="detail-reference" title={text.reference(referenceOf(detail))}>
              {text.reference(referenceOf(detail))}
            </span>
          )}
        </p>
      </header>

      <p className="detail-state" role="status" data-ended={endedBy ?? undefined}>
        {endedBy === null ? "" : endedLine(endedBy, outcome)}
        {outcome !== null ? (
          <span className="detail-state-note">
            {outcome === "approve" ? text.actions.doneApproved : text.actions.doneDenied}
          </span>
        ) : closedNow !== null ? (
          <span className="detail-state-note">{closedNow.message}</span>
        ) : null}
      </p>

      {isRequest && detailQuery.loading && detail === null ? <LoadingLine label={text.loading} /> : null}
      {isRequest && gone && summary !== null ? <p className="detail-gone">{text.requestGone}</p> : null}
      {isRequest && detailQuery.error !== undefined && !gone && detail === null ? (
        <ErrorNotice message={text.readError} onRetry={reload} />
      ) : null}

      {detail === null && summary !== null ? <p className="detail-summary">{summary}</p> : null}
      {detail !== null ? <RequestSections detail={detail} /> : null}

      {!isRequest && stored?.detail !== undefined ? (
        <section className="detail-section">
          <h3>{text.assistantContext}</h3>
          <ScrollableText label={text.assistantContext} className="detail-assistant">
            {stored.detail}
          </ScrollableText>
        </section>
      ) : null}

      {detail !== null && open ? (
        <>
          {detail.actions.approve || detail.actions.deny ? (
            <DecisionPanel detail={detail} onDecided={onDecided} onClosed={onClosed} />
          ) : null}
          {detail.actions.answerOn === "whatsapp" ? (
            <section className="request-actions request-whatsapp">
              <h3>{text.actions.onlyWhatsapp}</h3>
              <p>{text.actions.onlyWhatsappBody}</p>
            </section>
          ) : null}
          {detail.actions.adjust ? (
            <section className="request-actions request-adjust">
              <button
                type="button"
                className="btn request-button"
                disabled={!chat.available}
                onClick={() => chat.open({ ownerRequest: { key: detail.key, title: detail.title } })}
              >
                {adjustTitle}
              </button>
              <p className="request-hint">{adjustHint}</p>
            </section>
          ) : null}
        </>
      ) : null}

      {detail !== null && !open ? <p className="request-hint">{text.ended.noButtons}</p> : null}

      {place === null ? null : (
        <div className="request-buttons detail-place">
          <PlaceButton place={place} onOpen={() => openPlace(place, chat)} />
        </div>
      )}
    </article>
  );
}
