import type { ReadOnlySetting } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";

type Scalar = string | number | boolean | null;

function show(value: Scalar): string {
  if (value === true) return t.settings.readOnly.on;
  if (value === false) return t.settings.readOnly.off;
  return value === null ? t.settings.off : String(value);
}

/** What stays in the terminal: listed for checking, with nothing to edit. */
export function ReadOnlySection({ items }: { items: ReadOnlySetting[] }) {
  if (items.length === 0) return <p className="empty">{t.settings.readOnly.empty}</p>;
  return (
    <ul className="read-only-list">
      {items.map((item) => (
        <li key={item.id} className="read-only-item" data-read-only={item.id}>
          <span className="setting-label">{t.settings.readOnly.labels[item.id]}</span>
          <span className="read-only-value">{show(item.value)}</span>
          {item.details ? (
            <dl className="read-only-details">
              {Object.entries(item.details).map(([name, value]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{show(value)}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          <span className="badge">{t.settings.readOnly.terminalOnly}</span>
        </li>
      ))}
    </ul>
  );
}
