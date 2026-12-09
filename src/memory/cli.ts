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
import { t } from "../i18n/index.js";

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
  if (!body) throw new UsageError(t("memory.cli.noStdin"));
  return body;
}

function describe(entry: MemoryEntry, timeZone: string | null): string {
  const flags = [
    entry.kind === MemoryKind.Directive ? t("memory.cli.flags.directive") : "",
    entry.pinned ? t("memory.cli.flags.pinned") : "",
    entry.unverified ? t("memory.cli.flags.unverified") : "",
    entry.status === "archived" ? t("memory.cli.flags.archived") : "",
  ]
    .filter(Boolean)
    .join(", ");
  return [
    `${stripControl(entry.title)}  (${entry.id}, v${entry.version}${flags ? `, ${flags}` : ""})`,
    t("memory.cli.metaLine", {
      source: entry.source,
      tags: entry.tags.length ? entry.tags.map(stripControl).join(", ") : "-",
      updated: formatClock(entry.updatedAt, timeZone),
    }),
    "",
    stripControl(entry.body),
    ...(entry.ownerWords ? ["", t("memory.cli.ownerWords", { words: stripControl(entry.ownerWords) })] : []),
  ].join("\n");
}

function table(entries: MemoryEntry[], now: number, timeZone: string | null): string {
  return renderTable(entries, [
    { header: t("memory.cli.columns.id"), value: (e) => e.id },
    { header: t("memory.cli.columns.pin"), value: (e) => (e.pinned ? "*" : "") },
    { header: t("memory.cli.columns.unverified"), value: (e) => (e.unverified ? "yes" : "") },
    { header: t("memory.cli.columns.title"), value: (e) => e.title, max: 50 },
    { header: t("memory.cli.columns.tags"), value: (e) => e.tags.join(","), max: 30 },
    { header: t("memory.cli.columns.updated"), value: (e) => relativeTime(e.updatedAt, now, timeZone) },
  ]);
}

export function registerMemoryCli(program: Command, ctx: CliContext): void {
  const memory = program.command("memory").description(t("memory.cli.memoryDescription"));
  memory.addHelpText(
    "after",
    `
${t("memory.cli.helpText")}

${t("memory.cli.examples")}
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
      .description(t("memory.cli.list.description"))
      .option("--tag <tag>", t("memory.cli.list.tag"))
      .option("--archived", t("memory.cli.list.archived"))
      .option("--directives", t("memory.cli.list.directives"))
      .option("--limit <n>", t("memory.cli.list.limit"), (v) => Number.parseInt(v, 10)),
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
    memory
      .command("show")
      .description(t("memory.cli.show.description"))
      .argument("<id>", t("memory.cli.entryId")),
    async (call) => {
      const entry = await callRoute<MemoryEntry>(ctx, "memoryGet", { id: call.args[0] ?? "" });
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, entry, () => describe(entry, timeZone));
    },
  );

  ctx.action(
    memory
      .command("search")
      .description(t("memory.cli.search.description"))
      .argument("<query>", t("memory.cli.search.words"))
      .option("--limit <n>", t("memory.cli.search.limit"), (v) => Number.parseInt(v, 10)),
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
      .description(t("memory.cli.add.description"))
      .argument("<title>", t("memory.cli.add.title"))
      .argument("<body>", t("memory.cli.add.body"))
      .option("--tag <tag>", t("memory.cli.add.tag"), collect)
      .option("--pin", t("memory.cli.add.pin"))
      .option("--directive", t("memory.cli.add.directive")),
    async (call) => {
      const entry = await callRoute<MemoryEntry>(ctx, "memoryAdd", {
        title: call.args[0] ?? "",
        body: await readBody(ctx, call.args[1] ?? ""),
        ...(call.opts.tag ? { tags: call.opts.tag as string[] } : {}),
        ...(call.opts.pin ? { pinned: true } : {}),
        ...(call.opts.directive ? { kind: MemoryKind.Directive } : {}),
      });
      await ctx.emit(call, entry, () =>
        t("memory.cli.add.saved", { id: entry.id, title: stripControl(entry.title) }),
      );
    },
  );

  ctx.action(
    memory
      .command("edit")
      .description(t("memory.cli.edit.description"))
      .argument("<id>", t("memory.cli.entryId"))
      .option("--title <title>", t("memory.cli.edit.title"))
      .option("--body <body>", t("memory.cli.edit.body"))
      .option("--tag <tag>", t("memory.cli.edit.tag"), collect)
      .option("--pin", t("memory.cli.edit.pin"))
      .option("--unpin", t("memory.cli.edit.unpin"))
      .option("--verify", t("memory.cli.edit.verify")),
    async (call) => {
      if (call.opts.pin && call.opts.unpin) throw new UsageError(t("memory.cli.edit.pinAndUnpin"));
      const input = {
        id: call.args[0] ?? "",
        ...(call.opts.title !== undefined ? { title: String(call.opts.title) } : {}),
        ...(call.opts.body !== undefined ? { body: await readBody(ctx, String(call.opts.body)) } : {}),
        ...(call.opts.tag ? { tags: call.opts.tag as string[] } : {}),
        ...(call.opts.pin ? { pinned: true } : {}),
        ...(call.opts.unpin ? { pinned: false } : {}),
        ...(call.opts.verify ? { verify: true } : {}),
      };
      if (Object.keys(input).length === 1) throw new UsageError(t("memory.cli.edit.nothingToChange"));
      const entry = await callRoute<MemoryEntry>(ctx, "memoryUpdate", input);
      await ctx.emit(call, entry, () =>
        t("memory.cli.edit.updated", { id: entry.id, version: entry.version }),
      );
    },
  );

  ctx.action(
    memory
      .command("rm")
      .description(t("memory.cli.remove.description"))
      .argument("<id>", t("memory.cli.entryId"))
      .option("-y, --yes", t("memory.cli.remove.yes")),
    async (call) => {
      const id = call.args[0] ?? "";
      await ctx.confirmDestructive(call, t("memory.cli.remove.confirm", { id }));
      const result = await callRoute<{ id: string; archived: true }>(ctx, "memoryRemove", { id });
      await ctx.emit(call, result, () => t("memory.cli.remove.archived", { id }));
    },
  );

  ctx.action(
    memory
      .command("history")
      .description(t("memory.cli.history.description"))
      .argument("<id>", t("memory.cli.entryId")),
    async (call) => {
      const rows = await callRoute<{ version: number; body: string; at: number; by: string }[]>(
        ctx,
        "memoryHistory",
        { id: call.args[0] ?? "" },
      );
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, rows, () =>
        renderTable(rows, [
          { header: t("memory.cli.columns.version"), value: (r) => String(r.version), align: "right" },
          { header: t("memory.cli.columns.when"), value: (r) => formatClock(r.at, timeZone) },
          { header: t("memory.cli.columns.by"), value: (r) => r.by },
          { header: t("memory.cli.columns.body"), value: (r) => r.body, max: 60 },
        ]),
      );
    },
  );

  ctx.action(
    memory
      .command("revert")
      .description(t("memory.cli.revert.description"))
      .argument("<id>", t("memory.cli.entryId"))
      .argument("<version>", t("memory.cli.revert.version")),
    async (call) => {
      const version = Number.parseInt(call.args[1] ?? "", 10);
      if (!Number.isInteger(version) || version < 1)
        throw new UsageError(t("memory.cli.revert.invalidVersion"));
      const entry = await callRoute<MemoryEntry>(ctx, "memoryRevert", { id: call.args[0] ?? "", version });
      await ctx.emit(call, entry, () =>
        t("memory.cli.revert.reverted", { id: entry.id, restored: version, version: entry.version }),
      );
    },
  );

  ctx.action(
    memory
      .command("export")
      .description(t("memory.cli.exportAll.description"))
      .option("--out <file>", t("memory.cli.exportAll.out")),
    async (call) => {
      const data = await callRoute<{ entries: unknown[] }>(ctx, "memoryExport", {});
      const json = JSON.stringify(data, null, 2);
      if (call.opts.out) {
        const path = resolve(String(call.opts.out));
        await writeFile(path, `${json}\n`, { mode: 0o600 });
        ctx.print(t("memory.cli.exportAll.exported", { count: data.entries.length, path }));
      } else ctx.print(json);
    },
  );

  ctx.action(
    memory
      .command("import")
      .description(t("memory.cli.importFile.description"))
      .argument("<file>", t("memory.cli.importFile.file"))
      .option("--unverified", t("memory.cli.importFile.unverified")),
    async (call) => {
      const entries = await parseImportFile(String(call.args[0] ?? ""));
      const result = await callRoute<{ imported: number; ids: string[] }>(ctx, "memoryImport", {
        entries,
        ...(call.opts.unverified ? { unverified: true } : {}),
      });
      await ctx.emit(call, result, () => t("memory.cli.importFile.imported", { count: result.imported }));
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
      t("memory.cli.importFile.cannotRead", {
        path,
        reason: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  const list = Array.isArray(parsed) ? parsed : (parsed as { entries?: unknown })?.entries;
  if (!Array.isArray(list)) throw new UsageError(t("memory.cli.importFile.expectedArray"));
  return list.map((raw, index) => {
    const item = raw as Record<string, unknown>;
    if (typeof item?.title !== "string" || typeof item.body !== "string") {
      throw new UsageError(t("memory.cli.importFile.entryNeeds", { index }));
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
