import { CHAT_FLAGS, ChatFlag } from "@wa-agent/contracts";
import { t } from "../../i18n/pt-BR.js";
import { Dialog } from "../../ui/Dialog.js";

/**
 * The shape that goes with each flag, so the flag is never told by colour alone: the shape, the colour and the name
 * (the name is always written next to it).
 */
export const FLAG_GLYPHS: Record<ChatFlag, string> = {
  [ChatFlag.Important]: "★",
  [ChatFlag.FollowUp]: "◷",
  [ChatFlag.Decision]: "◆",
  [ChatFlag.Track]: "◎",
  [ChatFlag.Resolved]: "✔",
};

/** The name of a flag as the screen says it. */
export const flagName = (flag: ChatFlag): string => t.chat.flags.names[flag];

/** One flag: its shape and its name. */
export function FlagMark({ flag }: { flag: ChatFlag }) {
  return (
    <span className="chat-flag" data-flag={flag}>
      <span className="chat-flag-glyph" aria-hidden="true">
        {FLAG_GLYPHS[flag]}
      </span>
      <span className="chat-flag-name">{flagName(flag)}</span>
    </span>
  );
}

/** The flags a message carries, under its text; nothing when it has none. */
export function FlagList({ flags }: { flags: readonly ChatFlag[] }) {
  if (flags.length === 0) return null;
  return (
    <ul className="chat-flags" aria-label={t.chat.flags.label}>
      {flags.map((flag) => (
        <li key={flag}>
          <FlagMark flag={flag} />
        </li>
      ))}
    </ul>
  );
}

/**
 * Puts flags on a message and takes them off: one toggle per flag of the closed list, as many as the owner wants. Each
 * toggle says whether it is on (`aria-pressed`), with a check beside the name besides the colour.
 */
export function FlagPicker({
  flags,
  onToggle,
  onClose,
}: {
  flags: readonly ChatFlag[];
  onToggle: (flag: ChatFlag, on: boolean) => void;
  onClose: () => void;
}) {
  return (
    <Dialog title={t.chat.flags.pickerTitle} variant="bottom" onClose={onClose}>
      <p className="dialog-lead">{t.chat.flags.pickerHint}</p>
      <ul className="chat-flag-picker">
        {CHAT_FLAGS.map((flag) => {
          const on = flags.includes(flag);
          return (
            <li key={flag}>
              <button
                type="button"
                className="btn chat-flag-toggle"
                data-flag={flag}
                aria-pressed={on}
                onClick={() => onToggle(flag, !on)}
              >
                <span className="chat-flag-glyph" aria-hidden="true">
                  {FLAG_GLYPHS[flag]}
                </span>
                <span className="chat-flag-name">{flagName(flag)}</span>
                <span className="chat-flag-check" aria-hidden="true">
                  {on ? "✓" : ""}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <div className="dialog-actions">
        <button type="button" className="btn btn-primary" data-autofocus="" onClick={onClose}>
          {t.chat.flags.pickerClose}
        </button>
      </div>
    </Dialog>
  );
}
