import type { AccountUsageEntry } from "../../api/types.js";
import { useNow } from "../../data/context.js";
import { t } from "../../i18n/pt-BR.js";
import { formatRelative } from "../../i18n/time.js";

const percent = (value: number | null) =>
  value === null ? t.settings.usage.notMeasured : `${Math.round(value)}%`;

/** Plan usage of each account, at the top of Settings. Not rendered when the assistant has no account manager. */
export function UsageCard({ accounts }: { accounts: AccountUsageEntry[] }) {
  const now = useNow();
  if (accounts.length === 0) return null;
  return (
    <section className="usage-card" aria-label={t.settings.usage.heading}>
      <h3>{t.settings.usage.heading}</h3>
      <ul>
        {accounts.map((account) => (
          <li key={account.label} data-blocked={account.blocked}>
            <strong>{account.label}</strong>
            <span>
              {t.settings.usage.windows(percent(account.fiveHourPercent), percent(account.weeklyPercent))}
            </span>
            {account.blocked ? <span className="badge badge-code">{t.settings.usage.blocked}</span> : null}
            {account.measuredAt === null ? null : (
              <span className="muted">
                {t.settings.usage.measuredAt(formatRelative(account.measuredAt, now))}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
