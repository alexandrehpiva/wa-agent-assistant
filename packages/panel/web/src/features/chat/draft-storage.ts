const CHAT_KEY = "wa-panel-chat-draft";
const COMPOSER_PREFIX = "wa-panel-composer-draft:";

/**
 * The text being written survives closing the sheet (the state lives above it), a reload and, above all, the system
 * closing the installed app while the owner is in another one (Android and iOS kill a background web app to save
 * battery): the draft sits in local storage, written on every change, so nothing waits for an event that may never come.
 * The chat draft used session storage before; it is read from there once and moved. Only the message text goes here,
 * never a code or an id. A browser that refuses storage just forgets the draft.
 */
function read(key: string, legacy = false): string {
  try {
    const stored = window.localStorage.getItem(key);
    if (stored !== null) return stored;
    if (legacy) {
      const old = window.sessionStorage.getItem(key);
      if (old !== null) {
        window.sessionStorage.removeItem(key);
        window.localStorage.setItem(key, old);
        return old;
      }
    }
    return "";
  } catch {
    return "";
  }
}

function write(key: string, text: string): void {
  try {
    if (text === "") window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, text);
  } catch {
    // Storage is full or blocked: the draft lives in memory only.
  }
}

export function readDraft(): string {
  return read(CHAT_KEY, true);
}

export function writeDraft(text: string): void {
  write(CHAT_KEY, text);
}

/** The draft of the message box of a subject page (`null` = the home box, not tied to a subject). */
export function readComposerDraft(subjectId: string | null): string {
  return read(`${COMPOSER_PREFIX}${subjectId ?? "home"}`);
}

export function writeComposerDraft(subjectId: string | null, text: string): void {
  write(`${COMPOSER_PREFIX}${subjectId ?? "home"}`, text);
}
