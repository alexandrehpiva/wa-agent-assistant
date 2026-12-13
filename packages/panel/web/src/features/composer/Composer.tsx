import { type FormEvent, type KeyboardEvent, useId, useState } from "react";
import { ApiRequestError } from "../../api/errors.js";
import { useApi, useCache } from "../../data/context.js";
import { isEventQuery, isSubjectDetail, isSubjectList } from "../../data/keys.js";
import { t } from "../../i18n/pt-BR.js";

interface Props {
  /** The subject being viewed, if any. */
  subject: { id: string; title: string } | null;
}

type Outcome =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "accepted" }
  | { kind: "refused"; reason: string | null }
  | { kind: "failed"; reason: string | null }
  | { kind: "unreachable" };

const IDLE: Outcome = { kind: "idle" };

function outcomeText(outcome: Outcome): string | null {
  switch (outcome.kind) {
    case "accepted":
      return t.composer.accepted;
    case "refused":
      return outcome.reason ? t.composer.refused(outcome.reason) : t.composer.refusedNoReason;
    case "failed":
      return outcome.reason ? t.composer.failed(outcome.reason) : t.composer.failedNoReason;
    case "unreachable":
      return t.composer.unreachable;
    default:
      return null;
  }
}

export function Composer({ subject }: Props) {
  const api = useApi();
  const cache = useCache();
  const fieldId = useId();
  const [text, setText] = useState("");
  const [attach, setAttach] = useState(true);
  const [outcome, setOutcome] = useState<Outcome>(IDLE);
  const sending = outcome.kind === "sending";

  async function send() {
    const trimmed = text.trim();
    if (trimmed === "" || sending) return;
    setOutcome({ kind: "sending" });
    try {
      const { outgoing } = await api.ask({ text: trimmed, subjectId: subject && attach ? subject.id : null });
      if (outgoing.status === "accepted") {
        setText("");
        setOutcome({ kind: "accepted" });
      } else {
        setOutcome({ kind: outgoing.status === "refused" ? "refused" : "failed", reason: outgoing.reason });
      }
    } catch (cause) {
      if (cause instanceof ApiRequestError && cause.code === "daemon_unavailable") {
        setOutcome({ kind: "failed", reason: cause.message });
      } else {
        setOutcome({ kind: "unreachable" });
      }
    } finally {
      cache.invalidate((id) => isEventQuery(id) || isSubjectList(id) || isSubjectDetail(id));
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void send();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void send();
    }
  }

  const message = outcomeText(outcome);
  const failure = outcome.kind === "refused" || outcome.kind === "failed" || outcome.kind === "unreachable";
  return (
    <form className="composer" onSubmit={submit}>
      <label className="composer-label" htmlFor={fieldId}>
        {subject ? t.composer.labelSubject(subject.title) : t.composer.labelGeneral}
      </label>
      <div className="composer-row">
        <textarea
          id={fieldId}
          className="input composer-input"
          rows={2}
          value={text}
          placeholder={t.composer.placeholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          disabled={sending}
        />
        <button type="submit" className="btn btn-primary" disabled={sending || text.trim() === ""}>
          {sending ? t.composer.sending : t.composer.send}
        </button>
      </div>
      <div className="composer-foot">
        {subject ? (
          <label className="check">
            <input type="checkbox" checked={attach} onChange={(e) => setAttach(e.target.checked)} />
            <span>{t.composer.attach}</span>
          </label>
        ) : (
          <span className="muted">{t.composer.hint}</span>
        )}
        <p className="composer-outcome" data-failure={failure} role={failure ? "alert" : "status"}>
          {message}
        </p>
      </div>
    </form>
  );
}
