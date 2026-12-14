import { useCallback, useEffect } from "react";
import type { HealthResponse } from "../../api/types.js";
import { useApi, useCache, useLiveStatus, useNow } from "../../data/context.js";
import { queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { t } from "../../i18n/pt-BR.js";
import { formatRelative } from "../../i18n/time.js";
import { HEALTH_HREF, SETTINGS_HREF, useRoute } from "../../routes.js";
import { NotificationBell } from "../notifications/NotificationBell.js";
import { ProposalsLink } from "../proposals/ProposalsLink.js";

const HEALTH_POLL_MS = 30_000;

type Tone = "ok" | "warn" | "error" | "idle";

interface Summary {
  tone: Tone;
  text: string;
  hint?: string;
  detail?: string;
}

const WHATSAPP_RECONNECTING_STATES = ["connecting", "reconnecting"];
const WHATSAPP_CONNECTED_STATE = "connected";

function summarizeWhatsapp(state: string | null): Summary | null {
  if (state === null || state === WHATSAPP_CONNECTED_STATE) return null;
  if (WHATSAPP_RECONNECTING_STATES.includes(state)) {
    return { tone: "warn", text: t.status.whatsappReconnecting };
  }
  return { tone: "error", text: t.status.whatsappDisconnected, hint: t.status.whatsappDisconnectedHint };
}

function summarize(health: HealthResponse | undefined, failed: boolean, now: number): Summary {
  if (!health) {
    return failed
      ? { tone: "error", text: t.status.serverDown }
      : { tone: "idle", text: t.status.connecting };
  }
  if (!health.daemon.reachable) {
    return { tone: "error", text: t.status.assistantDisconnected, hint: t.status.assistantDisconnectedHint };
  }
  const whatsapp = summarizeWhatsapp(health.daemon.state);
  if (whatsapp) return whatsapp;
  if (health.ingest.lastError) {
    return { tone: "error", text: t.status.organizeError, detail: health.ingest.lastError };
  }
  if (!health.ingest.backfilled) return { tone: "warn", text: t.status.organizing };
  if (health.ingest.lastBatchAt === null) return { tone: "ok", text: t.status.waiting };
  return { tone: "ok", text: t.status.updated(formatRelative(health.ingest.lastBatchAt, now)) };
}

const LIVE_TEXT = {
  live: t.status.live,
  connecting: t.status.connecting,
  reconnecting: t.status.reconnecting,
};

export function StatusBar() {
  const api = useApi();
  const cache = useCache();
  const now = useNow();
  const live = useLiveStatus();
  const fetcher = useCallback(() => api.health(), [api]);
  const { data, error } = useQuery(queryKeys.health, fetcher);

  useEffect(() => {
    const timer = setInterval(() => cache.refetch(queryKeys.health), HEALTH_POLL_MS);
    return () => clearInterval(timer);
  }, [cache]);

  const route = useRoute();
  const summary = summarize(data, error !== undefined, now);
  return (
    <header className="topbar">
      <h1 className="brand">{t.appName}</h1>
      <section className="topbar-status" aria-label={t.status.regionLabel}>
        <span className="status-pill" data-tone={summary.tone} title={summary.detail}>
          <span className="status-dot" aria-hidden="true" />
          <span>{summary.text}</span>
        </span>
        {summary.hint ? <span className="status-hint">{summary.hint}</span> : null}
        <span className="live-pill" data-live={live}>
          <span className="status-dot" aria-hidden="true" />
          {LIVE_TEXT[live]}
        </span>
        <NotificationBell />
        <a
          className="gear-link"
          href={SETTINGS_HREF}
          aria-label={t.settings.open}
          title={t.settings.open}
          aria-current={route.kind === "settings" ? "page" : undefined}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
            <path
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Zm7.4-2.2a7.5 7.5 0 0 0 0-2l2-1.6-2-3.4-2.4 1a7.4 7.4 0 0 0-1.7-1L15 3.4h-4L10.7 6a7.4 7.4 0 0 0-1.7 1l-2.4-1-2 3.4 2 1.6a7.5 7.5 0 0 0 0 2l-2 1.6 2 3.4 2.4-1c.5.4 1.1.7 1.7 1l.3 2.6h4l.3-2.6c.6-.3 1.2-.6 1.7-1l2.4 1 2-3.4-2-1.6Z"
            />
          </svg>
          <span className="sr-only">{t.settings.open}</span>
        </a>
        <ProposalsLink />
        <a className="status-link" href={HEALTH_HREF}>
          {t.duty.linkLabel}
        </a>
      </section>
    </header>
  );
}
