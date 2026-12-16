import { DEFAULT_GROUP_COLOR, PANEL_LIMITS } from "@wa-agent/contracts";
import { type FormEvent, useId, useState } from "react";
import type { GroupView } from "../../api/types.js";
import { t } from "../../i18n/pt-BR.js";
import { Dialog } from "../../ui/Dialog.js";
import { InfoNotice } from "../../ui/InfoNotice.js";
import { ErrorNotice } from "../../ui/Notice.js";
import { colorName, GROUP_COLORS } from "./group-colors.js";
import { useOrganize } from "./use-organize.js";

const text = t.organization.folderForm;

/** Creates a folder, or edits the name, description and color of one. Only what changed is written. */
export function FolderFormDialog({ group, onClose }: { group: GroupView | null; onClose: () => void }) {
  const organize = useOrganize();
  const colorLabel = useId();
  const [title, setTitle] = useState(group?.title ?? "");
  const [description, setDescription] = useState(group?.description ?? "");
  const [color, setColor] = useState(group?.color ?? DEFAULT_GROUP_COLOR);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const input = { title: title.trim(), description: description.trim(), color };
    const result = group ? await organize.editFolder(group, input) : await organize.createFolder(input);
    if (result.ok) onClose();
    else setError(result.message);
  }

  return (
    <Dialog title={group ? text.editTitle : text.createTitle} onClose={onClose}>
      {group?.locked ? <InfoNotice>{t.organization.lockedNotice.folder}</InfoNotice> : null}
      <form className="dialog-form" onSubmit={(event) => void submit(event)}>
        <label className="field">
          <span className="field-label">{text.name}</span>
          <input
            className="input"
            value={title}
            maxLength={PANEL_LIMITS.groupTitle}
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>
        <label className="field">
          <span className="field-label">{text.description}</span>
          <textarea
            className="input"
            rows={3}
            value={description}
            maxLength={PANEL_LIMITS.groupDescription}
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
        <div className="field" role="radiogroup" aria-labelledby={colorLabel}>
          <span className="field-label" id={colorLabel}>
            {text.color}
          </span>
          <div className="swatches">
            {GROUP_COLORS.map((name) => (
              <label key={name} className="swatch" data-color={name}>
                <input
                  type="radio"
                  name="folder-color"
                  className="sr-only"
                  value={name}
                  checked={color === name}
                  onChange={() => setColor(name)}
                />
                <span className="swatch-chip" aria-hidden="true" />
                <span className="swatch-name">{colorName(name)}</span>
              </label>
            ))}
          </div>
        </div>
        {error ? <ErrorNotice message={error} /> : null}
        <div className="dialog-actions">
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            {text.cancel}
          </button>
          <button type="submit" className="btn btn-primary" disabled={organize.busy || title.trim() === ""}>
            {group ? text.save : text.create}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
