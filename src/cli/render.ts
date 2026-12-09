/** Human-readable output rendering: tables, relative times, terminal QR, messages. */
import { isoLocal } from "../core/text.js";
import type { Chat, GroupInfo, LoginResult, Message } from "../core/types.js";

export interface Column<T> {
  header: string;
  value: (row: T) => string;
  /** Maximum width; the excess is truncated with an ellipsis. */
  max?: number;
  align?: "left" | "right";
}

/**
 * Strips control characters (ESC, BEL, carriage return, etc.), preserving `\n` and `\t`. Third-party text
 * (names, messages) must not move the cursor, clear the screen or inject ANSI sequences into the user's terminal.
 */
export function stripControl(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const isControl = code <= 0x08 || (code >= 0x0b && code <= 0x1f) || (code >= 0x7f && code <= 0x9f);
    if (!isControl) out += char;
  }
  return out;
}

export function truncate(text: string, max: number): string {
  const flat = stripControl(text).replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1))}…`;
}

/** Plain-text table, columns aligned with spaces. */
export function renderTable<T>(rows: T[], columns: Column<T>[]): string {
  if (rows.length === 0) return "(none)";
  const cells = rows.map((row) => columns.map((c) => truncate(c.value(row), c.max ?? 60)));
  const widths = columns.map((c, i) => Math.max(c.header.length, ...cells.map((r) => (r[i] ?? "").length)));
  const pad = (text: string, i: number) =>
    columns[i]?.align === "right" ? text.padStart(widths[i] ?? 0) : text.padEnd(widths[i] ?? 0);
  const header = columns.map((c, i) => pad(c.header.toUpperCase(), i)).join("  ");
  const body = cells.map((r) =>
    r
      .map((text, i) => pad(text, i))
      .join("  ")
      .trimEnd(),
  );
  return [header.trimEnd(), ...body].join("\n");
}

/** "just now", "5m ago", "3h ago", "yesterday", "4d ago", or an ISO date beyond 30 days. */
export function relativeTime(epochMs: number | null, now: number, timeZone?: string | null): string {
  if (epochMs === null) return "-";
  const diff = now - epochMs;
  if (diff < 0) return isoLocal(epochMs, timeZone).slice(0, 16).replace("T", " ");
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "yesterday";
  if (days <= 30) return `${days}d ago`;
  return isoLocal(epochMs, timeZone).slice(0, 10);
}

export function formatClock(epochMs: number, timeZone?: string | null): string {
  return isoLocal(epochMs, timeZone).slice(0, 16).replace("T", " ");
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Chat label: the account owner's alias first, with the name in parentheses when it differs. */
function chatLabel(chat: Chat): string {
  if (!chat.alias) return chat.name ?? "(no name)";
  return chat.name && chat.name !== chat.alias ? `${chat.alias} (${chat.name})` : chat.alias;
}

export function renderChatTable(chats: Chat[], now: number, timeZone?: string | null): string {
  return renderTable(chats, [
    { header: "chat", value: chatLabel, max: 28 },
    { header: "jid", value: (c) => c.jid, max: 36 },
    { header: "unread", value: (c) => (c.unreadCount > 0 ? String(c.unreadCount) : ""), align: "right" },
    { header: "last", value: (c) => relativeTime(c.lastMessageAt, now, timeZone) },
    {
      header: "flags",
      value: (c) =>
        [c.pinned ? "pin" : "", c.archived ? "arch" : "", c.mutedUntil ? "mute" : ""]
          .filter(Boolean)
          .join(","),
    },
    { header: "preview", value: (c) => c.lastMessagePreview ?? "", max: 40 },
  ]);
}

function messageBody(message: Message): string {
  if (message.text) return stripControl(message.text);
  return `[${message.kind}${message.media?.fileName ? `: ${stripControl(message.media.fileName)}` : ""}]`;
}

/** Messages in chronological order (the API returns the newest first). */
export function renderMessages(messages: Message[], timeZone?: string | null): string {
  if (messages.length === 0) return "(no messages)";
  return [...messages]
    .sort((a, b) => a.timestamp - b.timestamp)
    .map((m) => {
      const who = m.fromMe ? "me" : stripControl(m.senderName ?? m.senderJid ?? "?");
      const flags = [m.edited ? "edited" : "", m.deleted ? "deleted" : "", m.starred ? "starred" : ""].filter(
        Boolean,
      );
      return `[${formatClock(m.timestamp, timeZone)}] ${who}${flags.length ? ` (${flags.join(",")})` : ""}: ${messageBody(m)}  #${m.id}`;
    })
    .join("\n");
}

export function renderGroup(group: GroupInfo): string {
  const lines = [
    `${stripControl(group.subject)}  (${group.jid})`,
    group.description ? `Description: ${stripControl(group.description)}` : "",
    `Owner: ${group.ownerJid ?? "-"}   Only admins send: ${group.announce ? "yes" : "no"}   Only admins edit: ${group.restrict ? "yes" : "no"}`,
    `Participants (${group.participants.length}):`,
    ...group.participants.map((p) => `  ${p.jid}${p.role === "member" ? "" : `  [${p.role}]`}`),
  ];
  return lines.filter(Boolean).join("\n");
}

/** Uses the service's ASCII QR; without it, renders the raw QR with the `qrcode` library. */
export async function renderQr(login: LoginResult): Promise<string> {
  if (login.qrAscii) return login.qrAscii;
  if (!login.qr) return "";
  const { default: QRCode } = await import("qrcode");
  return QRCode.toString(login.qr, { type: "terminal", small: true });
}

export function renderKeyValues(pairs: [string, string | number | boolean | null][]): string {
  const width = Math.max(...pairs.map(([k]) => k.length));
  return pairs.map(([k, v]) => `${`${k}:`.padEnd(width + 1)} ${v === null ? "-" : String(v)}`).join("\n");
}
