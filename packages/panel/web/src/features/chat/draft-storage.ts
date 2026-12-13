const DRAFT_KEY = "wa-panel-chat-draft";

/**
 * The text being written in the chat survives closing the sheet (the state lives above it) and a reload of the tab
 * (session storage: it is gone when the tab closes). Only the message text goes here, never a code or an id. A browser
 * that refuses storage just forgets the draft on reload.
 */
export function readDraft(): string {
  try {
    return window.sessionStorage.getItem(DRAFT_KEY) ?? "";
  } catch {
    return "";
  }
}

export function writeDraft(text: string): void {
  try {
    if (text === "") window.sessionStorage.removeItem(DRAFT_KEY);
    else window.sessionStorage.setItem(DRAFT_KEY, text);
  } catch {
    // Storage is full or blocked: the draft lives in memory only.
  }
}
