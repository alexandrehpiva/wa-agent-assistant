import { settingEntry } from "@wa-agent/contracts";

const UNDO_TOAST_KEY = "panel.undoToastSeconds";
const FALLBACK_SECONDS = 10;

/**
 * How long the "Desfazer" notice stays on screen. For now it is the default of the settings registry of the
 * contract; the Settings screen will make it adjustable and read the owner's value here.
 */
export function undoToastSeconds(): number {
  const fallback = settingEntry(UNDO_TOAST_KEY)?.default;
  return typeof fallback === "number" ? fallback : FALLBACK_SECONDS;
}
