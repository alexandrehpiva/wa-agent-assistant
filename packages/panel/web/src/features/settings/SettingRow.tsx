import { useId } from "react";
import { t } from "../../i18n/pt-BR.js";
import { useSettings } from "./controller.js";
import {
  asksCode,
  type Draft,
  formatRange,
  formatValue,
  isChanged,
  problemOf,
  resolve,
  ruleHint,
  type SettingView,
} from "./model.js";

function problemText(view: SettingView, draft: Draft): string | null {
  switch (problemOf(view, draft)) {
    case "not-a-number":
      return t.settings.field.invalidNumber;
    case "out-of-range":
      return t.settings.field.outOfRange(formatRange(view.entry, view.state));
    case "off-not-allowed":
      return t.settings.field.offNotAllowed;
    default:
      return null;
  }
}

/** What the field holds when there is no draft: the current value. */
function currentText(view: SettingView): string {
  return view.state.value === null ? "" : String(view.state.value);
}

/** One setting: current value, default, range, the "asks for the code" mark and "Voltar ao padrão". */
export function SettingRow({ view, waitingForCode }: { view: SettingView; waitingForCode: boolean }) {
  const { drafts, setDraft } = useSettings();
  const fieldId = useId();
  const hintId = useId();
  const problemId = useId();
  const { entry, state } = view;
  const label = t.settings.keys[entry.key]?.label ?? entry.key;
  const hint = t.settings.keys[entry.key]?.hint;
  const draft = drafts[entry.key];
  const isOff =
    draft === undefined ? state.value === null : resolve(view, draft) === null && draft.kind !== "value";
  const shown =
    draft?.kind === "value" ? draft.text : draft === undefined ? currentText(view) : textOfDraft(view, draft);
  const problem = draft === undefined ? null : problemText(view, draft);
  const changed = isChanged(view, draft);
  const code = asksCode(view, draft);
  const atDefault =
    draft === undefined ? state.value === state.default : resolve(view, draft) === state.default;
  const decimal = entry.unit === "usd" || entry.unit === "gigabytes";
  const isSwitch = entry.unit === "flag";

  function typeValue(text: string) {
    setDraft(entry.key, { kind: "value", text });
  }

  function toggleOff(checked: boolean) {
    if (checked) setDraft(entry.key, { kind: "off" });
    else typeValue(String(state.default ?? state.min));
  }

  return (
    <li className="setting" data-changed={changed} data-invalid={problem !== null}>
      <div className="setting-head">
        <label className="setting-label" htmlFor={fieldId}>
          {label}
        </label>
        <span className="setting-badges">
          {waitingForCode ? <span className="badge badge-code">{t.settings.field.waitingCode}</span> : null}
          <span className="badge" data-asks-code={entry.direction !== "neutral"}>
            {code ? t.settings.asksCodeNow : ruleHint(view)}
          </span>
        </span>
      </div>
      {hint ? (
        <p className="setting-hint" id={hintId}>
          {hint}
        </p>
      ) : null}
      <div className="setting-controls">
        {isSwitch ? (
          <label className="check">
            <input
              id={fieldId}
              type="checkbox"
              checked={shown === "1"}
              aria-describedby={hint ? hintId : undefined}
              onChange={(event) => typeValue(event.target.checked ? "1" : "0")}
            />
            {t.settings.flag.on}
          </label>
        ) : (
          <input
            id={fieldId}
            className="input setting-input"
            type="text"
            inputMode={decimal ? "decimal" : "numeric"}
            autoComplete="off"
            value={isOff ? "" : shown}
            placeholder={isOff ? t.settings.off : undefined}
            disabled={isOff}
            aria-label={t.settings.field.valueLabel(label)}
            aria-describedby={
              [hint ? hintId : null, problem ? problemId : null].filter(Boolean).join(" ") || undefined
            }
            aria-invalid={problem !== null}
            onChange={(event) => typeValue(event.target.value)}
          />
        )}
        {entry.offAllowed ? (
          <label className="check">
            <input
              type="checkbox"
              checked={isOff}
              aria-label={t.settings.field.offLabel(label)}
              onChange={(event) => toggleOff(event.target.checked)}
            />
            {t.settings.off}
          </label>
        ) : null}
        <button
          type="button"
          className="btn btn-quiet"
          disabled={atDefault && draft === undefined}
          aria-label={t.settings.field.resetLabel(label)}
          onClick={() => setDraft(entry.key, { kind: "default" })}
        >
          {t.settings.field.reset}
        </button>
      </div>
      {problem ? (
        <p className="setting-problem" id={problemId} role="alert">
          {problem}
        </p>
      ) : null}
      <p className="setting-facts">
        <span>{t.settings.current(formatValue(entry, state.value))}</span>
        <span>
          {t.settings.standard(
            state.default === null ? t.settings.defaultOff : formatValue(entry, state.default),
          )}
        </span>
        <span>
          {state.offAllowed
            ? t.settings.rangeOrOff(formatRange(entry, state))
            : t.settings.range(formatRange(entry, state))}
        </span>
        <span>{t.settings.applies[state.applies]}</span>
      </p>
    </li>
  );
}

function textOfDraft(view: SettingView, draft: Draft): string {
  const value = resolve(view, draft);
  return value === null || value === undefined ? "" : String(value);
}
