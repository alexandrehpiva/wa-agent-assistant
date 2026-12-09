/**
 * Sanitizing of session text that the account owner or the model will read: session text is third-party
 * data. No control or direction characters, and every line of the excerpt is QUOTED (`> `), so that no line
 * starts with an approval verb (`yes A7K2`) or with `/` (a command).
 */
import { t } from "../../i18n/index.js";

/** Control characters (except \n and \t), zero-width characters and bidi direction marks. */
const CONTROL_AND_INVISIBLE = /[\p{Cc}\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2069\uFEFF]/gu;

export function stripUnsafeChars(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(CONTROL_AND_INVISIBLE, (ch) => (ch === "\n" || ch === "\t" ? ch : ""));
}

/** Session name on a single line, without double quotes (the relay wraps it in quotes), up to 80 characters. */
export function safeSessionName(name: string | null | undefined): string {
  const flat = stripUnsafeChars(name ?? "")
    .replace(/\s+/g, " ")
    .replace(/"/g, "'")
    .trim();
  const clipped = [...flat].slice(0, 80).join("").trim();
  return clipped === "" ? t("sessionsNotify.text.unnamedSession") : clipped;
}

/**
 * Cuts at `max` characters without splitting a word (when there is reasonable room) and marks the cut explicitly,
 * with the original size (a bare ellipsis made the assistant answer from the cut part as if it were complete).
 */
export function clipText(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  const head = chars.slice(0, max).join("");
  const lastSpace = head.search(/\s\S*$/u);
  const cut = (lastSpace > max * 0.6 ? head.slice(0, lastSpace) : head).trimEnd();
  return `${cut}... ${clipNotice([...cut].length, chars.length)}`;
}

/** Cut notice for a session excerpt (shown to the owner in the relay and to the model in the questions block). */
export function clipNotice(shown: number, total: number): string {
  return t("sessionsNotify.text.truncated", { shown, total });
}

/**
 * Excerpt for the owner's chat: no control characters, cut at `max`, and EVERY line quoted. This is stronger
 * than recognizing the approval grammar: no line survives as a command.
 */
export function neutralizeExcerpt(text: string, max: number): string {
  const clean = clipText(stripUnsafeChars(text).trim(), max);
  const lines = clean.split("\n").map((line) => line.replace(/\s+$/u, ""));
  // Collapse runs of blank lines and drop the ones at the ends.
  const compact: string[] = [];
  for (const line of lines) {
    if (line === "" && (compact.length === 0 || compact.at(-1) === "")) continue;
    compact.push(line);
  }
  while (compact.at(-1) === "") compact.pop();
  return compact.map((line) => (line === "" ? ">" : `> ${line}`)).join("\n");
}

/** Escapes text to go inside an element of the untrusted envelope. */
export function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
