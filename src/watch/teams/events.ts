/**
 * What `teams events --follow --json` prints, validated before entering the daemon: a size-capped line reader,
 * `parseTeamsLine` (event, cursor line, or invalid with an enumerated reason) and extraction of the error code from
 * stderr. Third-party text, topic and author name are dropped at validation: the event that leaves here is the
 * contract's `TeamsInboundEvent`, with none of them. Nothing here interprets natural language.
 */
import { z } from "zod";
import { TEAMS_CHAT_TYPES, type TeamsChatType, type TeamsInboundEvent, teamsChatRef } from "./contract.js";

/** Source contract: the versions this reader knows. */
export const TEAMS_EVENT_SCHEMA = "teams/event@1";
export const TEAMS_CURSOR_SCHEMA = "teams/cursor@1";
const EVENT_SCHEMA_FAMILY = "teams/event@";
const CURSOR_SCHEMA_FAMILY = "teams/cursor@";

/** Cap of one stdout line (the cursor reaches a few KB). Checked before `JSON.parse`. */
export const TEAMS_LINE_MAX_BYTES = 64 * 1024;
/** The Teams CLI never emits events from system chats (`48:notes`); if they arrive, they are dropped. */
const SYSTEM_CHAT_PREFIX = "48:";

export const TEAMS_INVALID_REASONS = [
  "too_long",
  "not_json",
  "unknown_schema",
  /** `event@<other version>` or `cursor@<other version>`: the reader stops and warns the owner. */
  "contract_changed",
  "invalid_shape",
] as const;
export type TeamsInvalidReason = (typeof TEAMS_INVALID_REASONS)[number];

export interface TeamsCursorLine {
  account: string;
  cursor: string;
  gap: boolean;
}

export type TeamsLine =
  | { kind: "event"; event: TeamsInboundEvent }
  | ({ kind: "cursor" } & TeamsCursorLine)
  | { kind: "invalid"; reason: TeamsInvalidReason };

/**
 * `z.looseObject` on purpose: the contract says a new optional field does NOT change the version (`event@1`), so an
 * extra field from the Teams CLI must not bring the reader down. What the reader consumes is required and typed; the
 * rest is ignored. Text, topic and author name are not even declared: they exist only in the raw line and never leave
 * `parseTeamsLine`.
 */
const eventSchema = z.looseObject({
  schema: z.literal(TEAMS_EVENT_SCHEMA),
  id: z.string().min(1).max(2048),
  kind: z.enum(["message.created", "message.edited", "message.deleted"]),
  account: z.string().min(1),
  occurredAt: z.iso.datetime({ offset: true }),
  chat: z.looseObject({ id: z.string().min(1), type: z.string() }),
  message: z.looseObject({ fromSelf: z.boolean(), mentionsSelf: z.boolean() }),
});

const cursorSchema = z.looseObject({
  schema: z.literal(TEAMS_CURSOR_SCHEMA),
  account: z.string().min(1),
  cursor: z.string().min(1),
  gap: z.boolean(),
  at: z.iso.datetime({ offset: true }),
});

const CHAT_TYPE_SET: ReadonlySet<string> = new Set(TEAMS_CHAT_TYPES);

function chatTypeOf(raw: string): TeamsChatType {
  return CHAT_TYPE_SET.has(raw) ? (raw as TeamsChatType) : "unknown";
}

/** A contract version other than the known one: the family (prefix up to `@`) is recognized, the version is not. */
function isOtherContractVersion(schema: string): boolean {
  return (
    (schema.startsWith(EVENT_SCHEMA_FAMILY) && schema !== TEAMS_EVENT_SCHEMA) ||
    (schema.startsWith(CURSOR_SCHEMA_FAMILY) && schema !== TEAMS_CURSOR_SCHEMA)
  );
}

function invalid(reason: TeamsInvalidReason): TeamsLine {
  return { kind: "invalid", reason };
}

/** Validates one stdout line. Never throws; the raw line never leaves here (not even in the reason). */
export function parseTeamsLine(line: string): TeamsLine {
  if (Buffer.byteLength(line, "utf8") > TEAMS_LINE_MAX_BYTES) return invalid("too_long");
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return invalid("not_json");
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return invalid("invalid_shape");
  const schema = (json as { schema?: unknown }).schema;
  if (typeof schema !== "string") return invalid("unknown_schema");
  if (schema === TEAMS_CURSOR_SCHEMA) {
    const parsed = cursorSchema.safeParse(json);
    if (!parsed.success) return invalid("invalid_shape");
    const { account, cursor, gap } = parsed.data;
    return { kind: "cursor", account, cursor, gap };
  }
  if (schema === TEAMS_EVENT_SCHEMA) {
    const parsed = eventSchema.safeParse(json);
    if (!parsed.success) return invalid("invalid_shape");
    const e = parsed.data;
    if (e.chat.id.startsWith(SYSTEM_CHAT_PREFIX)) return invalid("invalid_shape");
    try {
      teamsChatRef(e.account, e.chat.id); // account and chat in the contract's format; the reference itself is not used here
    } catch {
      return invalid("invalid_shape");
    }
    const occurredAt = Date.parse(e.occurredAt);
    if (Number.isNaN(occurredAt)) return invalid("invalid_shape");
    return {
      kind: "event",
      event: {
        id: e.id,
        kind: e.kind,
        account: e.account,
        chatId: e.chat.id,
        chatType: chatTypeOf(e.chat.type),
        occurredAt,
        fromSelf: e.message.fromSelf,
        mentionsSelf: e.message.mentionsSelf,
      },
    };
  }
  return invalid(isOtherContractVersion(schema) ? "contract_changed" : "unknown_schema");
}

export type NdjsonItem = { kind: "line"; text: string } | { kind: "too_long" };

/**
 * Splits stdout into lines without blowing up memory: above `maxBytes` the line is dropped up to the next line break
 * (a single `too_long` item). Works on bytes, so a multibyte character is never cut in the middle of the JSON.
 */
export class NdjsonLineReader {
  private parts: Buffer[] = [];
  private size = 0;
  private discarding = false;

  constructor(private readonly maxBytes: number = TEAMS_LINE_MAX_BYTES) {}

  feed(chunk: Buffer): NdjsonItem[] {
    const items: NdjsonItem[] = [];
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, start);
      const end = nl === -1 ? chunk.length : nl;
      this.append(chunk.subarray(start, end));
      if (nl === -1) return items;
      items.push(this.take());
      start = nl + 1;
    }
  }

  private append(piece: Buffer): void {
    if (this.discarding || piece.length === 0) return;
    if (this.size + piece.length > this.maxBytes) {
      this.discarding = true;
      this.parts = [];
      this.size = 0;
      return;
    }
    this.parts.push(piece);
    this.size += piece.length;
  }

  private take(): NdjsonItem {
    const oversized = this.discarding;
    const text = Buffer.concat(this.parts).toString("utf8");
    this.parts = [];
    this.size = 0;
    this.discarding = false;
    if (oversized) return { kind: "too_long" };
    return { kind: "line", text: text.endsWith("\r") ? text.slice(0, -1) : text };
  }
}

/** How much stderr the reader keeps (only the last lines matter: `error <CODE>:` comes at the end). */
export const TEAMS_STDERR_MAX_BYTES = 16 * 1024;

/** Accumulates stderr keeping only the tail, in bytes. */
export class StderrTail {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly maxBytes: number = TEAMS_STDERR_MAX_BYTES) {}

  feed(chunk: Buffer): void {
    const joined = Buffer.concat([this.buffer, chunk]);
    this.buffer = joined.length > this.maxBytes ? joined.subarray(joined.length - this.maxBytes) : joined;
  }

  text(): string {
    return this.buffer.toString("utf8");
  }
}

const ERROR_PREFIX = "error ";
const ERROR_SEPARATOR = ": ";

function isCodeChar(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || code === 0x5f; // A-Z and _
}

/**
 * Error code of the Teams CLI: the one on the last stderr line in the fixed format `error <CODE>: <message>`
 * (`<CODE>` in uppercase and `_`). A structural check of the format: the message is NEVER read or interpreted.
 * With no line in that format, `null`.
 */
export function extractErrorCode(stderr: string): string | null {
  const lines = stderr.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    if (!line.startsWith(ERROR_PREFIX)) continue;
    const sep = line.indexOf(ERROR_SEPARATOR, ERROR_PREFIX.length);
    if (sep <= ERROR_PREFIX.length) continue;
    const code = line.slice(ERROR_PREFIX.length, sep);
    let valid = true;
    for (let c = 0; c < code.length; c++) {
      if (!isCodeChar(code.charCodeAt(c))) {
        valid = false;
        break;
      }
    }
    if (valid) return code;
  }
  return null;
}

/** Codes of the Teams CLI that the reader handles specially (`error <CODE>:` on stderr, exit 1). */
export const TEAMS_LOGIN_ERROR_CODES: readonly string[] = ["NOT_LOGGED_IN", "AUTH_ERROR"];
export const TEAMS_INVALID_INPUT_CODE = "INVALID_INPUT";
