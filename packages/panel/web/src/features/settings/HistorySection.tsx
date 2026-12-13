import { useCallback, useState } from "react";
import { SETTINGS_REGISTRY } from "../../../../src/contracts/settings.js";
import type { SettingChangeRecord } from "../../api/types.js";
import { useApi } from "../../data/context.js";
import { queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { t } from "../../i18n/pt-BR.js";
import { formatDateTime } from "../../i18n/time.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";
import { formatValue, labelOf } from "./model.js";

const PAGE = 30;

function valueText(row: SettingChangeRecord, value: number | null): string {
  const entry = SETTINGS_REGISTRY.find((candidate) => candidate.key === row.key);
  return entry ? formatValue(entry, value) : value === null ? t.settings.off : String(value);
}

/** Every change with date, from and to, and whether a code confirmed it. */
export function HistorySection() {
  const api = useApi();
  const first = useCallback(() => api.settingsHistory({ limit: PAGE }), [api]);
  const { data, error, loading } = useQuery(queryKeys.settingsHistory, first);
  const [more, setMore] = useState<{ anchor: string; rows: SettingChangeRecord[]; done: boolean } | null>(
    null,
  );
  const [loadingMore, setLoadingMore] = useState(false);

  if (loading && !data) return <LoadingLine label={t.settings.history.loading} />;
  if (error && !data) return <ErrorNotice message={t.settings.history.loadError} />;
  const head = data ?? [];
  // Rows loaded after the first page only count while that page is still the one they followed.
  const extra = more && more.anchor === head[0]?.id ? more : null;
  const rows = [...head, ...(extra?.rows ?? [])];
  if (rows.length === 0) return <p className="empty">{t.settings.history.empty}</p>;
  const exhausted = extra ? extra.done : head.length < PAGE;

  async function loadMore() {
    const last = rows.at(-1);
    if (!last || !head[0]) return;
    setLoadingMore(true);
    try {
      const page = await api.settingsHistory({ before: last.at, limit: PAGE });
      setMore({ anchor: head[0].id, rows: [...(extra?.rows ?? []), ...page], done: page.length < PAGE });
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <>
      <ul className="history-list">
        {rows.map((row) => (
          <li key={row.id} className="history-item">
            <span className="setting-label">{labelOf(row.key)}</span>
            <span>{t.settings.history.change(valueText(row, row.from), valueText(row, row.to))}</span>
            <span className="muted">
              <time dateTime={new Date(row.at).toISOString()}>{formatDateTime(row.at)}</time>
              {" · "}
              {row.scope === "assistant" ? t.settings.history.scopeAssistant : t.settings.history.scopePanel}
            </span>
            <span className="badge" data-with-code={row.confirmedWithCode}>
              {row.confirmedWithCode ? t.settings.history.withCode : t.settings.history.withoutCode}
            </span>
          </li>
        ))}
      </ul>
      {exhausted ? null : (
        <button type="button" className="btn" disabled={loadingMore} onClick={() => void loadMore()}>
          {t.settings.history.loadMore}
        </button>
      )}
    </>
  );
}
