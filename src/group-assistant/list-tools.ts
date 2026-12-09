/**
 * MCP tools of the group's shopping list: names, schemas and dispatch. The set is CLOSED (`GROUP_LIST_TOOL_NAMES`)
 * and each call only sees the group of the run (the JID comes from the daemon's binding, never from the arguments).
 * The model decides what is added, removed or bought; here only the format and caps are checked.
 */
import { z } from "zod";
import { GROUP_LIST_TOOL_NAMES } from "../agent/runner/launch-profile.js";
import { isoLocal } from "../core/text.js";
import { LIST_LIMITS, LIST_STATUSES, renderList, type ShoppingListStore } from "./shopping-list.js";

type ListToolName = (typeof GROUP_LIST_TOOL_NAMES)[number];

/** What the daemon binds to the run: the list is this group's and the clock is the daemon's. */
export interface ListBinding {
  groupJid: string;
  now(): number;
}

export interface ListToolResult {
  text: string;
  isError: boolean;
}

interface ListToolSpec {
  description: string;
  schema: z.ZodType;
  input: Record<string, unknown>;
  run(store: ShoppingListStore, binding: ListBinding, args: never): string;
}

const obj = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const idsSchema = z.array(z.number().int().min(1)).min(1).max(LIST_LIMITS.perCall);
const idsInput = {
  type: "array",
  items: { type: "integer" },
  description: `Item numbers (the # numbers of list_show), at most ${LIST_LIMITS.perCall}`,
};
const who = (what: string): Record<string, unknown> => ({
  type: "string",
  description: `${what}, as the person appears in the group (optional)`,
});

const showSchema = z.strictObject({ status: z.enum([...LIST_STATUSES, "all"]).optional() });

const fmtDate = (at: number): string => isoLocal(at).slice(0, 16).replace("T", " ");

const idList = (ids: readonly number[]): string =>
  ids.length > 0 ? ids.map((i) => `#${i}`).join(", ") : "none";

export const LIST_TOOLS: Readonly<Record<ListToolName, ListToolSpec>> = {
  list_show: {
    description:
      "Show this group's shopping list: every item with its number, status (missing = still to buy, bought), quantity, who asked and when.",
    schema: showSchema,
    input: obj({ status: { type: "string", enum: [...LIST_STATUSES, "all"] } }),
    run: (store, b, a: z.output<typeof showSchema>) => {
      const items = store
        .list(b.groupJid)
        .filter((i) => !a.status || a.status === "all" || i.status === a.status);
      return renderList(items, fmtDate);
    },
  },
  list_add: {
    description:
      "Add items that are missing to this group's shopping list. An item already missing in the list is not duplicated. Use it when someone says something is needed or has run out.",
    schema: z.strictObject({
      items: z
        .array(z.strictObject({ text: z.string().min(1).max(500), quantity: z.string().max(200).optional() }))
        .min(1)
        .max(LIST_LIMITS.perCall),
      requested_by: z.string().max(200).optional(),
    }),
    input: obj(
      {
        items: {
          type: "array",
          items: obj(
            {
              text: {
                type: "string",
                description: `The item, short (at most ${LIST_LIMITS.textChars} characters)`,
              },
              quantity: { type: "string", description: "Quantity or size, only if the person said it" },
            },
            ["text"],
          ),
        },
        requested_by: who("Who asked for the items"),
      },
      ["items"],
    ),
    run: (store, b, a: { items: { text: string; quantity?: string }[]; requested_by?: string }) => {
      const lines: string[] = [];
      for (const item of a.items) {
        const done = store.add(b.groupJid, item, a.requested_by ?? null, b.now());
        if (!done.ok)
          lines.push(done.reason === "list_full" ? "list_full: ask to clear the bought items" : "empty_text");
        else lines.push(`${done.duplicate ? "already_missing" : "added"} #${done.item.id}`);
      }
      return lines.join("\n");
    },
  },
  list_mark_bought: {
    description:
      "Mark items that were bought as bought (they stay in the list until cleared). Use the numbers from list_show.",
    schema: z.strictObject({ ids: idsSchema, by: z.string().max(200).optional() }),
    input: obj({ ids: idsInput, by: who("Who bought them") }, ["ids"]),
    run: (store, b, a: { ids: number[]; by?: string }) => {
      const changed = store.markBought(b.groupJid, a.ids, a.by ?? null, b.now());
      const missed = a.ids.filter((i) => !changed.includes(i));
      return `marked bought: ${idList(changed)}\nnot found or already bought: ${idList(missed)}`;
    },
  },
  list_remove: {
    description:
      "Remove items from this group's list (given up on, added by mistake). Use the numbers from list_show.",
    schema: z.strictObject({ ids: idsSchema }),
    input: obj({ ids: idsInput }, ["ids"]),
    run: (store, b, a: { ids: number[] }) => {
      const removed = store.remove(b.groupJid, a.ids);
      return `removed: ${idList(removed)}\nnot found: ${idList(a.ids.filter((i) => !removed.includes(i)))}`;
    },
  },
  list_clear_bought: {
    description: "Delete every item already marked as bought from this group's list; missing items are kept.",
    schema: z.strictObject({}),
    input: obj({}),
    run: (store, b) => `cleared bought items: ${store.clearBought(b.groupJid)}`,
  },
};

export function listToolList(): {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}[] {
  return GROUP_LIST_TOOL_NAMES.map((name) => ({
    name,
    description: LIST_TOOLS[name].description,
    inputSchema: LIST_TOOLS[name].input,
  }));
}

export function isListTool(name: string): boolean {
  return (GROUP_LIST_TOOL_NAMES as readonly string[]).includes(name);
}

/** Runs a list tool by name; a name outside the set or invalid arguments become an error, never an action. */
export function callListTool(
  store: ShoppingListStore,
  binding: ListBinding,
  name: string,
  rawArgs: unknown,
): ListToolResult {
  if (!isListTool(name)) return { text: `unknown tool: ${name.slice(0, 40)}`, isError: true };
  const spec = LIST_TOOLS[name as ListToolName];
  const parsed = spec.schema.safeParse(rawArgs ?? {});
  if (!parsed.success) return { text: "invalid arguments", isError: true };
  try {
    return { text: spec.run(store, binding, parsed.data as never), isError: false };
  } catch {
    return { text: "the list failed on this action", isError: true };
  }
}

/**
 * Trace event of a list call: only the name, the number of items or ids, and the outcome. Item text, quantities and
 * the names of who asked NEVER go into the trace.
 */
export function listToolTrace(
  name: string,
  rawArgs: unknown,
  out: ListToolResult,
  tookMs: number,
): Record<string, unknown> {
  const args = (rawArgs ?? {}) as { items?: unknown; ids?: unknown; status?: unknown };
  return {
    source: "list",
    name,
    args: {
      items: Array.isArray(args.items) ? args.items.length : undefined,
      ids: Array.isArray(args.ids) ? args.ids.length : undefined,
      status: typeof args.status === "string" ? args.status : undefined,
    },
    ok: !out.isError,
    took_ms: tookMs,
    chars: out.text.length,
  };
}
