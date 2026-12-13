import { t } from "../../i18n/pt-BR.js";

const words = t.organization.list;

interface Props {
  count: number;
  onMove: () => void;
  onClear: () => void;
}

/** Appears while subjects are selected: how many, and what to do with them. */
export function SelectionBar({ count, onMove, onClear }: Props) {
  return (
    <section className="selection-bar" aria-label={words.selectionLabel}>
      <span className="selection-count" role="status">
        {words.selectedCount(count)}
      </span>
      <button type="button" className="btn btn-primary" disabled={count === 0} onClick={onMove}>
        {words.moveSelected}
      </button>
      <button type="button" className="btn btn-quiet" disabled={count === 0} onClick={onClear}>
        {words.clearSelection}
      </button>
    </section>
  );
}
