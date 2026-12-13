import { useCallback, useState } from "react";
import type { DutyWeek } from "../../api/types.js";
import { useApi } from "../../data/context.js";
import { queryKeys } from "../../data/keys.js";
import { useQuery } from "../../data/use-query.js";
import { t } from "../../i18n/pt-BR.js";
import { ErrorNotice, LoadingLine } from "../../ui/Notice.js";

const DEFAULT_WEEKS = 4;
const MORE_WEEKS = 12;
/** Initial target of the measurement: corrections in fewer than this share of the turns that changed something. */
const TARGET_RATE = 0.1;
const PERCENT = 100;

/** A week starts on Monday 00:00 UTC, so the day is written in UTC too (a local zone would show the Sunday before). */
const dayFormat = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "short", timeZone: "UTC" });

function RateLine({ week }: { week: DutyWeek }) {
  if (week.correctionRate === null) return <span>{t.duty.rateNone}</span>;
  const within = week.correctionRate < TARGET_RATE;
  return (
    <span data-tone={within ? "ok" : "warn"}>
      {t.duty.rateValue(Math.round(week.correctionRate * PERCENT))} ·{" "}
      {within ? t.duty.onTarget : t.duty.aboveTarget}
    </span>
  );
}

function WeekCard({ week }: { week: DutyWeek }) {
  return (
    <article className="duty-week" aria-label={t.duty.weekOf(dayFormat.format(week.weekStart))}>
      <h3>{t.duty.weekOf(dayFormat.format(week.weekStart))}</h3>
      {week.turns === 0 ? <p className="duty-empty">{t.duty.noTurns}</p> : null}
      <dl className="duty-figures">
        <div>
          <dt>{t.duty.turns}</dt>
          <dd>{week.turns}</dd>
        </div>
        <div>
          <dt>{t.duty.withPanelWrite}</dt>
          <dd>{week.turnsWithPanelWrite}</dd>
        </div>
        <div>
          <dt>{t.duty.withChange}</dt>
          <dd>{week.turnsWithChange}</dd>
        </div>
        <div>
          <dt>{t.duty.corrections}</dt>
          <dd>{week.classifierCorrections}</dd>
        </div>
        <div>
          <dt>{t.duty.rate}</dt>
          <dd>
            <RateLine week={week} />
          </dd>
        </div>
      </dl>
    </article>
  );
}

/** The health screen: how the assistant keeps the panel current, week by week. Indicative, blocks nothing. */
export function DutyHealth() {
  const api = useApi();
  const [weeks, setWeeks] = useState(DEFAULT_WEEKS);
  const fetcher = useCallback(() => api.duty(weeks), [api, weeks]);
  const { data, error, loading } = useQuery(queryKeys.duty(weeks), fetcher);
  return (
    <section className="duty" aria-label={t.duty.regionLabel}>
      <h2>{t.duty.heading}</h2>
      <p>{t.duty.intro}</p>
      <p className="duty-target">{t.duty.target}</p>
      {loading && !data ? <LoadingLine label={t.duty.loading} /> : null}
      {error && !data ? <ErrorNotice message={t.duty.loadError} /> : null}
      {data ? data.weeks.map((week) => <WeekCard key={week.weekStart} week={week} />) : null}
      <button
        type="button"
        className="btn btn-quiet"
        onClick={() => setWeeks(weeks === DEFAULT_WEEKS ? MORE_WEEKS : DEFAULT_WEEKS)}
      >
        {weeks === DEFAULT_WEEKS ? t.duty.showMore(MORE_WEEKS) : t.duty.showLess(DEFAULT_WEEKS)}
      </button>
    </section>
  );
}
