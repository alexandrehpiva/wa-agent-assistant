import type { ReadOnlySetting } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { readOnlyItemView } from "./read-only-model.js";

/** What stays in the terminal: listed for checking, with nothing to edit. */
export function ReadOnlySection({ items }: { items: ReadOnlySetting[] }) {
  const views = items.flatMap((item) => readOnlyItemView(item) ?? []);
  if (views.length === 0) return <p className="empty">{t.settings.readOnly.empty}</p>;
  return (
    <ul className="read-only-list">
      {views.map((view) => {
        return (
          <li key={view.id} className="read-only-item" data-read-only={view.id}>
            <span className="setting-label">{view.label}</span>
            {view.value === null ? null : <span className="read-only-value">{view.value}</span>}
            {view.details.length > 0 ? (
              <dl className="read-only-details">
                {view.details.map((detail) => (
                  <div key={detail.key}>
                    <dt>{detail.label}</dt>
                    <dd>{detail.value}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
            <span className="badge">{t.settings.readOnly.terminalOnly}</span>
          </li>
        );
      })}
    </ul>
  );
}
