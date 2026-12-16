import { t } from "../../i18n/pt-BR.js";
import type { PendingChoice } from "./pending-choices.js";

interface Props {
  refs: readonly PendingChoice[];
  onRemove: (eventId: string) => void;
  disabled?: boolean;
}

/** The pending items chosen for the message, each with a button to take it off. Renders nothing when there are none. */
export function PendingChips({ refs, onRemove, disabled = false }: Props) {
  if (refs.length === 0) return null;
  return (
    <ul className="pending-chips" aria-label={t.composer.pendingChipsLabel}>
      {refs.map((ref) => (
        <li key={ref.eventId} className="pending-chip">
          <span className="pending-chip-title" title={ref.title}>
            {ref.title}
          </span>
          <button
            type="button"
            className="pending-chip-remove"
            aria-label={t.composer.pendingRemove(ref.title)}
            disabled={disabled}
            onClick={() => onRemove(ref.eventId)}
          >
            <span aria-hidden="true">×</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
