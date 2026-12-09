/**
 * Safe logging utilities, used by every logger in the project: never log message text, full phone numbers
 * or whole JIDs. Two layers: pino's path-based `redact` (known fields) and `sanitizeLogValue` (walks any
 * object/text and masks JIDs wherever they appear).
 */
import type { LoggerOptions } from "pino";

/** Masks the numeric part of a JID: `5511999999999@s.whatsapp.net` -> `5511****9999@s.whatsapp.net`. */
export function maskJid(jid: string): string {
  const at = jid.indexOf("@");
  const user = (at < 0 ? jid : jid.slice(0, at)).split(":")[0] ?? "";
  const server = at < 0 ? "" : jid.slice(at);
  if (server === "@g.us") return `${user.slice(0, 4)}****${server}`;
  if (user.length < 9) return `****${server}`;
  return `${user.slice(0, 4)}****${user.slice(-4)}${server}`;
}

/** Masks a phone number (digits only): `5511999999999` -> `5511****9999`. */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 9) return "****";
  return `${digits.slice(0, 4)}****${digits.slice(-4)}`;
}

const JID_IN_TEXT =
  /\b[0-9A-Za-z][0-9A-Za-z._-]{2,}(?::\d+)?@(?:s\.whatsapp\.net|c\.us|lid|g\.us|broadcast|newsletter)\b/g;

/** Run of 8 or more digits (a loose phone number, with or without `+`): the minimum length of a phone number. */
const DIGIT_RUN = /\d{8,}/g;

/**
 * Free-text mask for logs: JIDs (any form) and every run of 8+ digits, even without `@`.
 * It is a best-effort heuristic: numbers with inner separators may escape, but never as a continuous run.
 */
export function maskSensitiveText(text: string): string {
  return maskJidsInText(text).replace(DIGIT_RUN, (digits) => maskPhone(digits));
}

/** Masks every JID that appears inside free text (error messages, for example). */
export function maskJidsInText(text: string): string {
  return text.replace(JID_IN_TEXT, (jid) => maskJid(jid));
}

/** Keys whose value is message content, a name or a secret: the whole value becomes `[redacted]`. */
const SENSITIVE_KEYS = new Set([
  "text",
  "caption",
  "conversation",
  "message",
  "pushname",
  "phone",
  "phonenumber",
  "content",
  "body",
  "notify",
  "name",
  "title",
  "sender",
  "number",
  "creds",
  "pairingcode",
  "qr",
]);

const MAX_DEPTH = 8;

/** Copies `value`, masking JIDs in strings and censoring sensitive keys. Depth and cycles are bounded. */
export function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return maskSensitiveText(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (value instanceof Error) {
    return {
      type: value.name,
      message: maskSensitiveText(value.message),
      stack: value.stack ? maskSensitiveText(value.stack) : undefined,
    };
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeLogValue(item, depth + 1));
  if (value instanceof Uint8Array) return `[${value.byteLength} bytes]`;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SENSITIVE_KEYS.has(key.toLowerCase()) ? "[redacted]" : sanitizeLogValue(item, depth + 1);
  }
  return out;
}

const REDACT_KEYS = [
  "text",
  "caption",
  "message",
  "conversation",
  "phone",
  "phoneNumber",
  "pushName",
  "creds",
  "pairingCode",
  "participant",
  "from",
  "jid",
  "remoteJid",
  "key.*",
  "attrs.*",
];

/** Censored pino paths: each key at the root level and below any object (`*.key`). */
export const REDACT_PATHS: string[] = [...REDACT_KEYS.flatMap((key) => [key, `*.${key}`]), "qr"];

/**
 * Pino options for any logger in the project: path-based censoring and a sweep of every logged object and text
 * (JIDs masked). Combine with the caller's options (level, base).
 */
export function safeLoggerOptions(): Pick<LoggerOptions, "redact" | "formatters" | "hooks"> {
  return {
    // `message` is left out of the paths: `err.message` must stay readable (the sweep already masks JIDs in it
    // and censors message objects by key).
    redact: {
      paths: REDACT_PATHS.filter((path) => path !== "message" && path !== "*.message"),
      censor: "[redacted]",
    },
    formatters: {
      log: (object) => sanitizeLogValue(object) as Record<string, unknown>,
    },
    hooks: {
      logMethod(args, method) {
        const sanitized = args.map((arg) => (typeof arg === "string" ? maskSensitiveText(arg) : arg));
        method.apply(this, sanitized as Parameters<typeof method>);
      },
    },
  };
}
