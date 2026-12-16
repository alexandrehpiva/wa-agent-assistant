import { type FormEvent, useId, useState } from "react";
import { SETTINGS_REGISTRY } from "../../../../src/contracts/settings.js";
import type { Loosening, PendingConfirmation } from "../../api/types.js";
import { useNow } from "../../data/context.js";
import { t } from "../../i18n/pt-BR.js";
import type { CardState } from "./controller.js";
import { formatBare, labelOf } from "./model.js";

const CODE_LENGTH = 6;
const MINUTE_MS = 60_000;

function describe(change: Loosening): string {
  const entry = SETTINGS_REGISTRY.find((candidate) => candidate.key === change.key);
  const label = labelOf(change.key);
  const show = (value: number | null) => (entry ? formatBare(entry, value) : String(value));
  if (change.to === null) return t.settings.card.turnedOff(label, show(change.from));
  if (change.from !== null && change.to > change.from) {
    return t.settings.card.raised(label, show(change.from), show(change.to));
  }
  return t.settings.card.changed(label, show(change.from), show(change.to));
}

function status(card: CardState): string | null {
  switch (card.kind) {
    case "wrong":
      return card.attemptsLeft > 0
        ? t.settings.card.wrong(card.attemptsLeft)
        : t.settings.card.noAttemptsLeft;
    case "paused":
      return card.retryAfterSec > 0
        ? t.settings.card.paused(Math.ceil(card.retryAfterSec / 60))
        : t.settings.card.pausedNoTime;
    case "expired":
      return t.settings.card.expired;
    case "assistant-down":
      return t.settings.card.assistantDown;
    case "failed":
      return t.settings.card.failed;
    default:
      return null;
  }
}

interface Props {
  pending: PendingConfirmation;
  card: CardState;
  busy: boolean;
  onConfirm(code: string): Promise<void>;
  onGiveUp(): void;
  onClose(): void;
}

/**
 * The authenticator card: it asks for the code of a change that loosens a limit. It is its own form, apart from every
 * conversation box. The code lives only in this field: it is cleared as soon as it is sent and never put anywhere else.
 */
export function AuthenticatorCard({ pending, card, busy, onConfirm, onGiveUp, onClose }: Props) {
  const now = useNow();
  const headingId = useId();
  const fieldId = useId();
  const hintId = useId();
  const [code, setCode] = useState("");
  const expired = card.kind === "expired";
  const message = status(card);
  const minutesLeft = Math.max(0, Math.ceil((pending.expiresAt - now) / MINUTE_MS));

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (code.length !== CODE_LENGTH || busy) return;
    const sent = code;
    setCode("");
    await onConfirm(sent);
  }

  return (
    <form
      className="auth-card"
      aria-labelledby={headingId}
      onSubmit={(event) => void submit(event)}
      autoComplete="off"
    >
      <h3 id={headingId}>{t.settings.card.heading}</h3>
      <ul className="auth-changes">
        {pending.loosening.map((change) => (
          <li key={change.key}>{describe(change)}</li>
        ))}
      </ul>
      {expired ? null : (
        <>
          <label className="auth-label" htmlFor={fieldId}>
            {t.settings.card.fieldLabel}
          </label>
          <input
            id={fieldId}
            name="authenticator-code"
            className="input auth-input"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]*"
            maxLength={CODE_LENGTH}
            value={code}
            aria-describedby={hintId}
            spellCheck={false}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, CODE_LENGTH))}
          />
          <p className="muted" id={hintId}>
            {t.settings.card.fieldHint} {t.settings.card.validFor(minutesLeft)}
          </p>
        </>
      )}
      {message ? (
        <p className="setting-problem" role="alert">
          {message}
        </p>
      ) : null}
      <div className="auth-actions">
        {expired ? (
          <button type="button" className="btn btn-primary" onClick={onClose}>
            {t.settings.card.close}
          </button>
        ) : (
          <>
            <button type="submit" className="btn btn-primary" disabled={code.length !== CODE_LENGTH || busy}>
              {busy ? t.settings.card.confirming : t.settings.card.confirm}
            </button>
            <button type="button" className="btn" onClick={onGiveUp}>
              {t.settings.card.giveUp}
            </button>
          </>
        )}
      </div>
    </form>
  );
}
