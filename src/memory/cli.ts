/**
 * `wa memory list|show|search|add|edit|rm|history|revert|export|import` commands. They talk to the daemon through
 * the `memory*` routes (`DaemonClient.callModule`); output text strips control characters (memory may
 * have come from third-party content).
 */
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Command } from "commander";
import { type CliContext, UsageError } from "../cli/context.js";
import { formatClock, relativeTime, renderTable, stripControl } from "../cli/render.js";
import { type MemoryEntry, MemoryKind } from "../core/agent-ports.js";
import { WaError } from "../core/types.js";

/** What the real CLI API (`DaemonClient`) offers beyond `WaApi`. */
interface ModuleCaller {
  callModule<T>(method: string, input: unknown): Promise<T>;
}

async function callRoute<T>(ctx: CliContext, method: string, input: unknown): Promise<T> {
  const api = (await ctx.api()) as unknown as Partial<ModuleCaller>;
  if (typeof api.callModule !== "function") {
    throw new WaError("UNSUPPORTED", "This client cannot reach the assistant modules.");
  }
  return api.callModule<T>(method, input);
}

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

async function readBody(ctx: CliContext, raw: string): Promise<string> {
  if (raw !== "-") return raw;
  const body = (await ctx.deps.io.readStdin()).replace(/\n$/, "");
  if (!body) throw new UsageError("No text received on stdin.");
  return body;
}

function describe(entry: MemoryEntry, timeZone: string | null): string {
  const flags = [
    entry.kind === MemoryKind.Directive ? "DIRECTIVE" : "",
    entry.pinned ? "pinned" : "",
    entry.unverified ? "UNVERIFIED" : "",
    entry.status === "archived" ? "archived" : "",
  ]
    .filter(Boolean)
    .join(", ");
  return [
    `${stripControl(entry.title)}  (${entry.id}, v${entry.version}${flags ? `, ${flags}` : ""})`,
    `source: ${entry.source}   tags: ${entry.tags.length ? entry.tags.map(stripControl).join(", ") : "-"}   updated: ${formatClock(entry.updatedAt, timeZone)}`,
    "",
    stripControl(entry.body),
    ...(entry.ownerWords ? ["", `owner's words: ${stripControl(entry.ownerWords)}`] : []),
  ].join("\n");
}

function table(entries: MemoryEntry[], now: number, timeZone: string | null): string {
  return renderTable(entries, [
    { header: "id", value: (e) => e.id },
    { header: "pin", value: (e) => (e.pinned ? "*" : "") },
    { header: "unverified", value: (e) => (e.unverified ? "yes" : "") },
    { header: "title", value: (e) => e.title, max: 50 },
    { header: "tags", value: (e) => e.tags.join(","), max: 30 },
    { header: "updated", value: (e) => relativeTime(e.updatedAt, now, timeZone) },
  ]);
}

export function registerMemoryCli(program: Command, ctx: CliContext): void {
  const memory = program
    .command("memory")
    .description("Review and edit the assistant's saved notes (agent memory)");
  memory.addHelpText(
    "after",
    `
Notes saved by the assistant after it read other people's content are marked UNVERIFIED.
Directives (--directive) are standing rules about how the assistant works; they go into every turn. The assistant
saves one only from your own messages, in a turn that read nothing from other people.
Reverting an entry is human-only and asks for confirmation on the desktop.

Examples:
  $ wa memory list
  $ wa memory add "Coffee order" "Oat latte, no sugar" --tag food --pin
  $ wa memory add "Audio when driving" "Answer by voice when I say I am driving" --directive
  $ wa memory list --directives
  $ wa memory search cafe
  $ wa memory history mem_1a2b3c4d5e
  $ wa memory revert mem_1a2b3c4d5e 1`,
  );

  ctx.action(
    memory
      .command("list")
      .description("List saved notes (pinned first)")
      .option("--tag <tag>", "only entries with this tag")
      .option("--archived", "list archived entries instead of active ones")
      .option("--directives", "only the standing rules (directives)")
      .option("--limit <n>", "maximum number of entries", (v) => Number.parseInt(v, 10)),
    async (call) => {
      const entries = await callRoute<MemoryEntry[]>(ctx, "memoryList", {
        ...(call.opts.tag ? { tag: String(call.opts.tag) } : {}),
        ...(call.opts.directives ? { kind: MemoryKind.Directive } : {}),
        ...(call.opts.archived ? { status: "archived" } : {}),
        ...(Number.isInteger(call.opts.limit) ? { limit: call.opts.limit } : {}),
      });
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, entries, () => table(entries, ctx.now(), timeZone));
    },
  );

  ctx.action(
    memory.command("show").description("Show one note").argument("<id>", "entry id"),
    async (call) => {
      const entry = await callRoute<MemoryEntry>(ctx, "memoryGet", { id: call.args[0] ?? "" });
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, entry, () => describe(entry, timeZone));
    },
  );

  ctx.action(
    memory
      .command("search")
      .description("Full-text search (accent-insensitive)")
      .argument("<query>", "words to look for")
      .option("--limit <n>", "maximum number of results", (v) => Number.parseInt(v, 10)),
    async (call) => {
      const entries = await callRoute<MemoryEntry[]>(ctx, "memorySearch", {
        query: call.args[0] ?? "",
        ...(Number.isInteger(call.opts.limit) ? { limit: call.opts.limit } : {}),
      });
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, entries, () => table(entries, ctx.now(), timeZone));
    },
  );

  ctx.action(
    memory
      .command("add")
      .description("Save a note (use - as <body> to read it from stdin)")
      .argument("<title>", "short title")
      .argument("<body>", "the note text")
      .option("--tag <tag>", "tag (repeatable)", collect)
      .option("--pin", "always include this note in the assistant's context")
      .option("--directive", "a standing rule about how the assistant works (goes into every turn)"),
    async (call) => {
      const entry = await callRoute<MemoryEntry>(ctx, "memoryAdd", {
        title: call.args[0] ?? "",
        body: await readBody(ctx, call.args[1] ?? ""),
        ...(call.opts.tag ? { tags: call.opts.tag as string[] } : {}),
        ...(call.opts.pin ? { pinned: true } : {}),
        ...(call.opts.directive ? { kind: MemoryKind.Directive } : {}),
      });
      await ctx.emit(call, entry, () => `Saved ${entry.id}: ${stripControl(entry.title)}`);
    },
  );

  ctx.action(
    memory
      .command("edit")
      .description("Change a note (earlier versions stay in the history)")
      .argument("<id>", "entry id")
      .option("--title <title>", "new title")
      .option("--body <body>", "new body (- reads stdin)")
      .option("--tag <tag>", "replace the tags (repeatable)", collect)
      .option("--pin", "pin the note")
      .option("--unpin", "unpin the note")
      .option("--verify", "mark the note as reviewed (clears UNVERIFIED)"),
    async (call) => {
      if (call.opts.pin && call.opts.unpin) throw new UsageError("Use either --pin or --unpin, not both.");
      const input = {
        id: call.args[0] ?? "",
        ...(call.opts.title !== undefined ? { title: String(call.opts.title) } : {}),
        ...(call.opts.body !== undefined ? { body: await readBody(ctx, String(call.opts.body)) } : {}),
        ...(call.opts.tag ? { tags: call.opts.tag as string[] } : {}),
        ...(call.opts.pin ? { pinned: true } : {}),
        ...(call.opts.unpin ? { pinned: false } : {}),
        ...(call.opts.verify ? { verify: true } : {}),
      };
      if (Object.keys(input).length === 1)
        throw new UsageError("Nothing to change: pass --title, --body, --tag, --pin, --unpin or --verify.");
      const entry = await callRoute<MemoryEntry>(ctx, "memoryUpdate", input);
      await ctx.emit(call, entry, () => `Updated ${entry.id} (now v${entry.version}).`);
    },
  );

  ctx.action(
    memory
      .command("rm")
      .description("Archive a note (kept 30 days, then purged)")
      .argument("<id>", "entry id")
      .option("-y, --yes", "do not ask for confirmation"),
    async (call) => {
      const id = call.args[0] ?? "";
      await ctx.confirmDestructive(call, `Archive memory entry ${id}?`);
      const result = await callRoute<{ id: string; archived: true }>(ctx, "memoryRemove", { id });
      await ctx.emit(call, result, () => `Archived ${id}.`);
    },
  );

  ctx.action(
    memory.command("history").description("Show the versions of a note").argument("<id>", "entry id"),
    async (call) => {
      const rows = await callRoute<{ version: number; body: string; at: number; by: string }[]>(
        ctx,
        "memoryHistory",
        { id: call.args[0] ?? "" },
      );
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, rows, () =>
        renderTable(rows, [
          { header: "version", value: (r) => String(r.version), align: "right" },
          { header: "when", value: (r) => formatClock(r.at, timeZone) },
          { header: "by", value: (r) => r.by },
          { header: "body", value: (r) => r.body, max: 60 },
        ]),
      );
    },
  );

  ctx.action(
    memory
      .command("revert")
      .description("Restore an earlier version as a new version (human only)")
      .argument("<id>", "entry id")
      .argument("<version>", "version number to restore"),
    async (call) => {
      const version = Number.parseInt(call.args[1] ?? "", 10);
      if (!Number.isInteger(version) || version < 1)
        throw new UsageError("<version> must be a positive integer.");
      const entry = await callRoute<MemoryEntry>(ctx, "memoryRevert", { id: call.args[0] ?? "", version });
      await ctx.emit(
        call,
        entry,
        () => `Reverted ${entry.id} to the text of v${version} (now v${entry.version}).`,
      );
    },
  );

  ctx.action(
    memory
      .command("export")
      .description("Export every note with its history as JSON")
      .option("--out <file>", "write to a file (mode 0600) instead of stdout"),
    async (call) => {
      const data = await callRoute<{ entries: unknown[] }>(ctx, "memoryExport", {});
      const json = JSON.stringify(data, null, 2);
      if (call.opts.out) {
        const path = resolve(String(call.opts.out));
        await writeFile(path, `${json}\n`, { mode: 0o600 });
        ctx.print(`Exported ${data.entries.length} entries to ${path}.`);
      } else ctx.print(json);
    },
  );

  ctx.action(
    memory
      .command("import")
      .description("Import notes from a JSON file (an export, or an array of {title, body, tags?, pinned?})")
      .argument("<file>", "JSON file")
      .option("--unverified", "mark the imported notes as unverified"),
    async (call) => {
      const entries = await parseImportFile(String(call.args[0] ?? ""));
      const result = await callRoute<{ imported: number; ids: string[] }>(ctx, "memoryImport", {
        entries,
        ...(call.opts.unverified ? { unverified: true } : {}),
      });
      await ctx.emit(call, result, () => `Imported ${result.imported} entries.`);
    },
  );
}

async function parseImportFile(
  path: string,
): Promise<{ title: string; body: string; tags?: string[]; pinned?: boolean }[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(resolve(path), "utf8"));
  } catch (error) {
    throw new UsageError(
      `Cannot read ${path} as JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const list = Array.isArray(parsed) ? parsed : (parsed as { entries?: unknown })?.entries;
  if (!Array.isArray(list))
    throw new UsageError("Expected a JSON array or an object with an `entries` array.");
  return list.map((raw, index) => {
    const item = raw as Record<string, unknown>;
    if (typeof item?.title !== "string" || typeof item.body !== "string") {
      throw new UsageError(`Entry ${index} needs string "title" and "body".`);
    }
    const tags = Array.isArray(item.tags)
      ? item.tags.filter((t): t is string => typeof t === "string")
      : undefined;
    // Known fields only: the rest of an export (id, version, provenance) is deliberately ignored.
    return {
      title: item.title,
      body: item.body,
      ...(tags ? { tags } : {}),
      ...(item.pinned === true ? { pinned: true } : {}),
    };
  });
}
