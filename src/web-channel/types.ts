/** Small shared types of the web channel module. It imports only `core` and `policy`, so it declares its own seams. */

export { chatRefusal } from "../core/chat-refusal.js";

/** The slice of a logger the module needs (the daemon's logger satisfies it). Never given message text or codes. */
export interface WebChannelLogger {
  warn(obj: object | string, msg?: string): void;
  error(obj: object | string, msg?: string): void;
}

export const noopWebChannelLogger: WebChannelLogger = { warn: () => undefined, error: () => undefined };

/** What the module reads of the configuration, live (`assistant.webChannel.*`). */
export interface WebChannelConfig {
  enabled: boolean;
  /** Largest photo and largest other file the owner may send, in megabytes. */
  maxImageMb: number;
  maxDocumentMb: number;
  /** Space the files may take, in gigabytes, and the percentage that raises the warning. */
  fileQuotaGb: number;
  fileWarnPercent: number;
}
