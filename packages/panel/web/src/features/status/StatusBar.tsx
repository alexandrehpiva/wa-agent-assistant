import { useCallback, useEffect } from "react";
import type { HealthResponse } from "../../api/types.js";
import { useApi, useCache, useLiveStatus, useNow } from "../../data/context.js";
import { queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { t } from "../../i18n/pt-BR.js";
import { formatRelative } from "../../i18n/time.js";
import { HEALTH_HREF } from "../../routes.js";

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
        <a className="status-link" href={HEALTH_HREF}>
          {t.duty.linkLabel}
        </a>
      </section>
    </header>
  );
}
