/**
 * Shopping list of the group: group assistant memory with the `shopping_list` purpose, stored by the daemon in
 * `agent.sqlite`, one list per group JID. The model understands "we ran out of milk" or "I bought bread" and calls the
 * structured tools (`list-tools.ts`); here the daemon only stores, checks format and caps, and never looks at the
 * language. Item text comes from people in the group: it is DATA and always goes into the prompt inside an
 * `untrusted_*` block.
 */
import type { SqlDatabase } from "../core/sql.js";

/** Status of an item: still to buy, or already bought. */
export const LIST_STATUSES = ["missing", "bought"] as const;
export type ListStatus = (typeof LIST_STATUSES)[number];

/** List caps (anything beyond them is refused with a stable reason). */
export const LIST_LIMITS = {
  /** Items per group (missing + bought); at the cap, the model is told to clear the bought ones. */
  maxItems: 200,
  textChars: 120,
  quantityChars: 40,
  whoChars: 60,
  /** Items per add call, and ids per mark or remove call. */
  perCall: 20,
} as const;

export const LIST_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS group_assistant_list_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_jid TEXT NOT NULL,
  text TEXT NOT NULL,
  quantity TEXT,
  requested_by TEXT,
  added_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'missing',
  bought_by TEXT,
  bought_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_group_assistant_list_items_chat ON group_assistant_list_items (chat_jid, status);
`;

export interface ListItem {
  id: number;
  text: string;
  quantity: string | null;
  requestedBy: string | null;
  addedAt: number;
  status: ListStatus;
  boughtBy: string | null;
  boughtAt: number | null;
}

export interface NewListItem {
  text: string;
  quantity?: string | undefined;
}

export type AddResult =
  | { ok: true; item: ListItem; duplicate: boolean }
  | { ok: false; reason: "empty_text" | "list_full" };

export interface ShoppingListStore {
  /** Items of the group (missing first, then bought; each block in the order it was added). */
  list(chatJid: string): ListItem[];
  add(chatJid: string, item: NewListItem, requestedBy: string | null, at: number): AddResult;
  /** Marks as bought the ids of THIS group that are still missing; returns the ones that changed. */
  markBought(chatJid: string, ids: readonly number[], by: string | null, at: number): number[];
  /** Deletes the ids of THIS group; returns the ones that existed. */
  remove(chatJid: string, ids: readonly number[]): number[];
  /** Deletes every bought item of the group; returns how many. */
  clearBought(chatJid: string): number;
}

/** Short clean text: no control or invisible characters, collapsed whitespace, capped. */
export function cleanListText(value: string | undefined | null, max: number): string {
  return (value ?? "")
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
}

const norm = (text: string): string => text.toLowerCase();

function toItem(row: Record<string, unknown>): ListItem {
  return {
    id: Number(row.id),
    text: String(row.text),
    quantity: row.quantity === null ? null : String(row.quantity),
    requestedBy: row.requested_by === null ? null : String(row.requested_by),
    addedAt: Number(row.added_at),
    status: row.status === "bought" ? "bought" : "missing",
    boughtBy: row.bought_by === null ? null : String(row.bought_by),
    boughtAt: row.bought_at === null ? null : Number(row.bought_at),
  };
}

export class SqliteShoppingListStore implements ShoppingListStore {
  constructor(private readonly db: SqlDatabase) {
    db.exec(LIST_SCHEMA_SQL);
  }

  list(chatJid: string): ListItem[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM group_assistant_list_items WHERE chat_jid = ? " +
          "ORDER BY CASE status WHEN 'missing' THEN 0 ELSE 1 END, id",
      )
      .all(chatJid.toLowerCase());
    return rows.map(toItem);
  }

  add(chatJid: string, item: NewListItem, requestedBy: string | null, at: number): AddResult {
    const jid = chatJid.toLowerCase();
    const text = cleanListText(item.text, LIST_LIMITS.textChars);
    if (text === "") return { ok: false, reason: "empty_text" };
    const current = this.list(jid);
    const existing = current.find((i) => i.status === "missing" && norm(i.text) === norm(text));
    // Same item still missing: do not duplicate it (the same burst may be reprocessed).
    if (existing) return { ok: true, item: existing, duplicate: true };
    if (current.length >= LIST_LIMITS.maxItems) return { ok: false, reason: "list_full" };
    const quantity = cleanListText(item.quantity, LIST_LIMITS.quantityChars) || null;
    const who = cleanListText(requestedBy, LIST_LIMITS.whoChars) || null;
    const result = this.db
      .prepare(
        "INSERT INTO group_assistant_list_items (chat_jid, text, quantity, requested_by, added_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(jid, text, quantity, who, at);
    return {
      ok: true,
      duplicate: false,
      item: {
        id: Number(result.lastInsertRowid),
        text,
        quantity,
        requestedBy: who,
        addedAt: at,
        status: "missing",
        boughtBy: null,
        boughtAt: null,
      },
    };
  }

  markBought(chatJid: string, ids: readonly number[], by: string | null, at: number): number[] {
    const jid = chatJid.toLowerCase();
    const who = cleanListText(by, LIST_LIMITS.whoChars) || null;
    const changed: number[] = [];
    for (const id of ids) {
      const result = this.db
        .prepare(
          "UPDATE group_assistant_list_items SET status = 'bought', bought_by = ?, bought_at = ? " +
            "WHERE chat_jid = ? AND id = ? AND status = 'missing'",
        )
        .run(who, at, jid, id);
      if (Number(result.changes) > 0) changed.push(id);
    }
    return changed;
  }

  remove(chatJid: string, ids: readonly number[]): number[] {
    const jid = chatJid.toLowerCase();
    const removed: number[] = [];
    for (const id of ids) {
      const result = this.db
        .prepare("DELETE FROM group_assistant_list_items WHERE chat_jid = ? AND id = ?")
        .run(jid, id);
      if (Number(result.changes) > 0) removed.push(id);
    }
    return removed;
  }

  clearBought(chatJid: string): number {
    const result = this.db
      .prepare("DELETE FROM group_assistant_list_items WHERE chat_jid = ? AND status = 'bought'")
      .run(chatJid.toLowerCase());
    return Number(result.changes);
  }
}

/** The list as text for the model (prompt and `list_show` reply); `fmtDate` formats the instant in the owner's time zone. */
export function renderList(items: readonly ListItem[], fmtDate: (at: number) => string): string {
  if (items.length === 0) return "(the list is empty)";
  return items
    .map((i) => {
      const qty = i.quantity ? ` (${i.quantity})` : "";
      const asked = `${i.requestedBy ? ` asked by ${i.requestedBy}` : ""} on ${fmtDate(i.addedAt)}`;
      const bought =
        i.status === "bought"
          ? ` | bought${i.boughtBy ? ` by ${i.boughtBy}` : ""}${i.boughtAt === null ? "" : ` on ${fmtDate(i.boughtAt)}`}`
          : "";
      return `#${i.id} [${i.status}] ${i.text}${qty} |${asked}${bought}`;
    })
    .join("\n");
}
