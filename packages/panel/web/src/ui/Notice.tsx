import { t } from "../i18n/pt-BR.js";

interface Props {
  message: string;
  onRetry?: () => void;
}

/** An error the owner can act on. Announced to screen readers when it appears. */
export function ErrorNotice({ message, onRetry }: Props) {
  return (
    <div className="notice notice-error" role="alert">
      <span>{message}</span>
      {onRetry ? (
        <button type="button" className="btn btn-quiet" onClick={onRetry}>
          {t.workspace.retry}
        </button>
      ) : null}
    </div>
  );
}

export function LoadingLine({ label }: { label: string }) {
  return (
    <p className="loading" role="status">
      {label}
    </p>
  );
}
