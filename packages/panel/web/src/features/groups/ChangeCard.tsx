import { ChangeOp } from "@wa-agent/contracts";
import { useState } from "react";
import type { ChangeView } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { ErrorNotice } from "../../ui/Notice.js";
import { TimeStamp } from "../../ui/TimeStamp.js";
import { changeDiffs, describeChange } from "./describe-change.js";
import { type ChangeGroup, isUndone, undoTargetOf } from "./history-model.js";
import type { TitleLookup } from "./titles.js";
import { useChangesById, useTitles, useUndoPreview } from "./use-history.js";
import type { Organize } from "./use-organize.js";

const text = t.organization.history;

interface Props {
  group: ChangeGroup;
  /** Every change on the list, to name the one that blocks an undo. */
  all: readonly ChangeView[];
  titles: TitleLookup;
  organize: Organize;
  /** Moves the focus to the card of a change on the list, when it is there. */
  onJump: (changeId: string) => boolean;
  id: string;
}

const actorOf = (change: ChangeView): string => t.organization.actors[change.actor];

function Blockers({
  blockedBy,
  all,
  titles,
  onJump,
}: { blockedBy: readonly { changeId: string }[] } & Pick<Props, "all" | "titles" | "onJump">) {
  // A blocker can sit in another subject's history: it is read by id so the owner still learns what to undo first.
  const missing = blockedBy
    .map((entry) => entry.changeId)
    .filter((id) => !all.some((change) => change.id === id));
  const extra = useChangesById(missing);
  const extraTitles = useTitles(extra.changes);
  const named: TitleLookup = {
    subject: (id) => titles.subject(id) ?? extraTitles.subject(id),
    group: (id) => titles.group(id) ?? extraTitles.group(id),
  };
  return (
    <div className="undo-blocked" role="note">
      <p className="undo-blocked-title">{text.blockedTitle}</p>
      <p>{blockedBy.length === 1 ? text.blockedLead : text.blockedLeadMany}</p>
      <ul className="undo-blockers">
        {blockedBy.map((entry) => {
          const onList = all.find((candidate) => candidate.id === entry.changeId);
          const change = onList ?? extra.changes.find((candidate) => candidate.id === entry.changeId);
          return (
            <li key={entry.changeId}>
              {change ? (
                <>
                  <span>{`${actorOf(change)} ${describeChange(change, named)}`}</span>{" "}
                  <TimeStamp at={change.at} />
                  {onList ? (
                    <>
                      {" "}
                      <button type="button" className="btn btn-quiet" onClick={() => onJump(entry.changeId)}>
                        {text.goTo}
                      </button>
                    </>
                  ) : null}
                </>
              ) : extra.loading ? (
                text.blockedLoading
              ) : (
                text.blockedUnknown
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** One entry of the history: author, what was done, the reason, before and after, and "Desfazer" or why it cannot be. */
export function ChangeCard({ group, all, titles, organize, onJump, id }: Props) {
  const [first] = group.changes;
  const target = undoTargetOf(group);
  const preview = useUndoPreview(target);
  const [error, setError] = useState<string | null>(null);
  if (!first) return null;

  const blocked = preview.data && !preview.data.ok ? preview.data.blockedBy : null;
  const undone = isUndone(group);
  const isUndoRow = group.changes.some((change) => change.op === ChangeOp.Undo);

  async function undo() {
    if (!target) return;
    setError(null);
    const result = await organize.undo(target);
    if (!result.ok) setError(result.message);
  }

  return (
    <li id={id} tabIndex={-1} className="change-card" data-undone={undone}>
      <p className="change-head">
        <strong>{actorOf(first)}</strong> <TimeStamp at={first.at} />
        {undone ? <span className="badge">{text.undoneBadge}</span> : null}
        {isUndoRow ? <span className="badge">{text.undoRow}</span> : null}
      </p>
      <ul className="change-lines">
        {group.changes.map((change) => (
          <li key={change.id}>
            <span className="change-sentence">{describeChange(change, titles)}</span>
            {changeDiffs(change, titles).map((line) => (
              <p key={line.field} className="change-diff">
                <span className="change-diff-label">{line.label}</span>
                <span>
                  {text.before}: {line.before}
                </span>
                <span>
                  {text.after}: {line.after}
                </span>
              </p>
            ))}
          </li>
        ))}
      </ul>
      {first.reason ? <p className="change-reason">{text.reason(first.reason)}</p> : null}
      {group.batchId && target ? <p className="muted">{text.batch(group.changes.length)}</p> : null}
      {!target && first.causedBy ? <p className="muted">{text.consequence}</p> : null}
      {blocked ? <Blockers blockedBy={blocked} all={all} titles={titles} onJump={onJump} /> : null}
      {target && !blocked ? (
        <button type="button" className="btn" disabled={organize.busy} onClick={() => void undo()}>
          {group.batchId ? text.undoBatch : text.undo}
        </button>
      ) : null}
      {error ? <ErrorNotice message={error} /> : null}
    </li>
  );
}
