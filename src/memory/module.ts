/**
 * Memory module descriptor (`memoryModule`): `memory*` RPC routes, `wa_memory_*` MCP tools and
 * `wa memory ...` commands. Routes resolve the store through a function, because `agent.sqlite` only exists
 * once the runtime is up (the runtime calls `bindMemory`). Explicit actor rules on every route.
 */
import { z } from "zod";
import type { CliRegistrar } from "../cli/program.js";
import {
  type AssistantModuleDescriptor,
  type HumanGate,
  MEMORY_KINDS,
  type MemoryEntry,
  MemoryKind,
  type MemorySource,
  type ModuleMcpTool,
  type ModuleRpcContext,
  type ModuleRpcRoute,
} from "../core/agent-ports.js";
import { type ActorKind, WaError } from "../core/types.js";
import { wrapUntrustedMemory } from "../core/untrusted.js";
import { registerMemoryCli } from "./cli.js";
import type { SqliteMemoryStore } from "./memory-store.js";

export interface MemoryModuleDeps {
  store: SqliteMemoryStore;
  /** The daemon's human gate; `revert` requires it when present (action `memory.revert`). */
  gate?: HumanGate;
  /** The daemon reports whether the run read third-party content. Without this function, agent writes are `unverified`. */
  isRunTainted?: (runId: string) => boolean;
  /** Marks the run as tainted (an assistant run read an unverified note). */
  markRunTainted?: (runId: string) => void;
  /** `assistant.memory.mcpWrite`: writes from external MCP clients (default: off). */
  mcpWrite?: boolean;
  /**
   * The owner's literal words in the given messages (structural facts known to the daemon: own chat, spoken by the
   * owner, not forwarded, not sent by the assistant; voice via its transcription). Without this function, the
   * assistant cannot save a directive.
   */
  ownerWords?: (ids: readonly string[]) => { ok: true; text: string } | { ok: false; reason: string };
  /**
   * The run's prompt showed an `unverified` note or subject (text that may have come from third parties). Such a run
   * cannot save a directive. Without this function, the assistant cannot save a directive.
   */
  sawUnverifiedContext?: (runId: string) => boolean;
  /** The text looks like a secret (token, key, password; the redactor's patterns). Such a directive is refused. */
  looksSecret?: (text: string) => boolean;
}

const MAX_TEXT = 20_000;
const text = z.string().max(MAX_TEXT);
const tags = z.array(z.string().max(100)).max(50);

const idInput = z.strictObject({ id: z.string().min(1).max(64) });
const listInput = z.strictObject({
  tag: z.string().max(100).optional(),
  kind: z.enum(MEMORY_KINDS).optional(),
  status: z.enum(["active", "archived"]).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
});
const searchInput = z.strictObject({
  query: z.string().min(1).max(500),
  limit: z.number().int().min(1).max(100).optional(),
});
const addInput = z.strictObject({
  title: text.min(1),
  body: text.min(1),
  tags: tags.optional(),
  pinned: z.boolean().optional(),
});
/** Ids of the owner's messages that originate the directive (his words are stored with it, read by the daemon). */
const ownerMessageIds = z.array(z.string().min(1).max(128)).min(1).max(5);
const kindInput = z.enum(MEMORY_KINDS);
const addWriteInput = addInput.extend({
  kind: kindInput.optional(),
  ownerMessageIds: ownerMessageIds.optional(),
});
const removeInput = z.strictObject({
  id: z.string().min(1).max(64),
  ownerMessageIds: ownerMessageIds.optional(),
});
const updateFields = {
  id: z.string().min(1).max(64),
  title: text.min(1).optional(),
  body: text.min(1).optional(),
  tags: tags.optional(),
  pinned: z.boolean().optional(),
  /** Required for the assistant to change a directive. */
  ownerMessageIds: ownerMessageIds.optional(),
};
/** `verify` is only accepted from the owner (actor `cli`): he reviewed the note and removes the unverified label. */
const updateRouteInput = z.strictObject({ ...updateFields, verify: z.boolean().optional() });
const updateToolInput = z.strictObject(updateFields);
const revertInput = z.strictObject({ id: z.string().min(1).max(64), version: z.number().int().min(1) });
const emptyInput = z.strictObject({});
const importInput = z.strictObject({
  entries: z.array(addInput).min(1).max(500),
  unverified: z.boolean().optional(),
});

/**
 * Note reads by a non-human actor: an `unverified` note may carry third-party text (it was written by a
 * tainted run). It is returned with title, body and tags in `untrusted_*` fields inside the data envelope, and the
 * run that read it becomes tainted. The owner (`cli`) sees everything normally.
 */
function shapeForReader(entry: MemoryEntry, ctx: ModuleRpcContext, deps: MemoryModuleDeps): unknown {
  if (ctx.actor === "cli" || !entry.unverified) return entry;
  if (ctx.actor === "assistant" && ctx.runId !== null) deps.markRunTainted?.(ctx.runId);
  const { title, body, tags, ...rest } = entry;
  return {
    ...rest,
    untrusted_title: wrapUntrustedMemory(title),
    untrusted_body: wrapUntrustedMemory(body),
    untrusted_tags: tags.map(wrapUntrustedMemory),
  };
}

const ALL_ACTORS: readonly ActorKind[] = ["cli", "mcp", "assistant"];
const HUMAN_ONLY: readonly ActorKind[] = ["cli"];

function sourceOf(actor: ActorKind): MemorySource {
  return actor === "cli" ? "owner_cli" : "assistant";
}

/**
 * Who may create, change or archive a directive (a durable rule that enters every turn as an instruction from the
 * owner). The owner through the CLI, always. The assistant only in a run that did NOT read third-party content and
 * that cites the owner's messages asking for the rule; the daemon reads his literal words from its own record and
 * stores them with it. An external MCP client, never. This keeps third-party text from becoming a persistent
 * instruction (a prompt injection that outlives the turn). Returns the owner's words (or `null` for the CLI).
 */
function directiveAuthority(
  ctx: ModuleRpcContext,
  deps: MemoryModuleDeps,
  ids: readonly string[] | undefined,
): string | null {
  if (ctx.actor === "cli") return null;
  if (ctx.actor !== "assistant") {
    throw new WaError("POLICY_DENIED", "Only the owner or his assistant can change a directive.");
  }
  if (ctx.runId === null || !deps.isRunTainted || deps.isRunTainted(ctx.runId)) {
    throw new WaError(
      "POLICY_DENIED",
      "A directive can only be saved, changed or archived in a turn that read no third-party content. Tell the owner it was not saved and why; it can be saved in a new turn with his message.",
    );
  }
  if (!deps.sawUnverifiedContext || deps.sawUnverifiedContext(ctx.runId)) {
    throw new WaError(
      "POLICY_DENIED",
      "A directive cannot be saved, changed or archived in a turn whose context showed unverified notes or subjects (text that may come from other people). Tell the owner it was not saved and why: he can review them (a note: wa memory edit <id> --verify, or archive it; a subject: wa agent topics verify <id>, or archive it) and then ask again in a new conversation (/new).",
    );
  }
  if (!ids || ids.length === 0) {
    throw new WaError(
      "INVALID_INPUT",
      "ownerMessageIds is required for a directive: the ids of the owner's messages (from <owner_messages> or the current request) that ask for this rule.",
    );
  }
  if (!deps.ownerWords) throw new WaError("INTERNAL", "Owner message lookup is not available.");
  const words = deps.ownerWords(ids);
  if (!words.ok) {
    throw new WaError("INVALID_INPUT", `ownerMessageIds must be the owner's own messages: ${words.reason}`);
  }
  return words.text;
}

/** A directive never stores a secret (neither in the model's text nor in the owner's words stored with it). */
function refuseSecret(deps: MemoryModuleDeps, ...texts: (string | null | undefined)[]): void {
  if (!deps.looksSecret) return;
  if (texts.some((t) => t && deps.looksSecret?.(t))) {
    throw new WaError(
      "INVALID_INPUT",
      "This looks like a secret (password, token or key). Directives never store secrets; nothing was saved.",
    );
  }
}

export function createMemoryModule(resolve: () => MemoryModuleDeps): AssistantModuleDescriptor<CliRegistrar> {
  /** Writes by a non-human actor: an external MCP client needs `mcpWrite`; an agent never writes as the owner. */
  const writer = (ctx: ModuleRpcContext) => {
    const deps = resolve();
    if (ctx.actor === "mcp" && !deps.mcpWrite) {
      throw new WaError("POLICY_DENIED", "Memory writes over MCP are disabled (assistant.memory.mcpWrite).");
    }
    const unverified =
      ctx.actor === "cli"
        ? false
        : ctx.actor === "assistant" && ctx.runId !== null && deps.isRunTainted
          ? deps.isRunTainted(ctx.runId)
          : true;
    return { deps, by: { source: sourceOf(ctx.actor), runId: ctx.runId ?? undefined }, unverified };
  };
  const route = <S extends z.ZodType>(
    schema: S,
    actors: readonly ActorKind[],
    call: (input: z.infer<S>, ctx: ModuleRpcContext) => Promise<unknown> | unknown,
  ): ModuleRpcRoute => ({
    schema,
    actors,
    call: async (input, ctx) => call(input as z.infer<S>, ctx),
  });

  const rpcRoutes: Record<string, ModuleRpcRoute> = {
    memoryList: route(listInput, ALL_ACTORS, (i, ctx) => {
      const deps = resolve();
      return deps.store.list(i).map((entry) => shapeForReader(entry, ctx, deps));
    }),
    memorySearch: route(searchInput, ALL_ACTORS, (i, ctx) => {
      const deps = resolve();
      return deps.store.search(i.query, i.limit ?? 10).map((entry) => shapeForReader(entry, ctx, deps));
    }),
    memoryGet: route(idInput, ALL_ACTORS, (i, ctx) => {
      const deps = resolve();
      const entry = deps.store.get(i.id);
      if (!entry) throw new WaError("NOT_FOUND", `Memory entry "${i.id}" not found.`);
      return shapeForReader(entry, ctx, deps);
    }),
    memoryHistory: route(idInput, ALL_ACTORS, (i, ctx) => {
      const deps = resolve();
      const current = deps.store.get(i.id);
      if (!current) throw new WaError("NOT_FOUND", `Memory entry "${i.id}" not found.`);
      // Old versions of an unverified note are also third-party content: same envelope.
      if (ctx.actor === "cli" || !current.unverified) return deps.store.history(i.id);
      if (ctx.actor === "assistant" && ctx.runId !== null) deps.markRunTainted?.(ctx.runId);
      return deps.store.history(i.id).map(({ body, ...rest }) => ({
        ...rest,
        untrusted_body: wrapUntrustedMemory(body),
      }));
    }),
    memoryAdd: route(addWriteInput, ALL_ACTORS, (i, ctx) => {
      const { deps, by, unverified } = writer(ctx);
      const { ownerMessageIds: ids, ...input } = i;
      if (input.kind === MemoryKind.Directive) {
        const ownerWords = directiveAuthority(ctx, deps, ids);
        refuseSecret(deps, input.title, input.body, ownerWords);
        return deps.store.add({ ...input, ownerWords }, { ...by, unverified: false });
      }
      return deps.store.add(input, { ...by, unverified });
    }),
    memoryUpdate: route(updateRouteInput, ALL_ACTORS, (i, ctx) => {
      const { deps, by, unverified } = writer(ctx);
      if (i.verify && ctx.actor !== "cli") {
        throw new WaError("POLICY_DENIED", "Only the owner can mark a memory entry as verified.");
      }
      const { id, verify, ownerMessageIds: ids, ...patch } = i;
      if (deps.store.get(id)?.kind === MemoryKind.Directive) {
        const ownerWords = directiveAuthority(ctx, deps, ids);
        refuseSecret(deps, patch.title, patch.body, ownerWords);
        return deps.store.update(id, ctx.actor === "cli" ? patch : { ...patch, ownerWords }, by);
      }
      let entry = deps.store.update(id, patch, by);
      // An edit by a run that read third-party content taints the entry, even if it was the owner's.
      if (unverified && !entry.unverified) entry = deps.store.setUnverified(id, true);
      if (verify && entry.unverified) entry = deps.store.setUnverified(id, false);
      return entry;
    }),
    memoryRemove: route(removeInput, ALL_ACTORS, (i, ctx) => {
      const { deps, by } = writer(ctx);
      if (deps.store.get(i.id)?.kind === MemoryKind.Directive)
        directiveAuthority(ctx, deps, i.ownerMessageIds);
      deps.store.archive(i.id, { source: by.source });
      return { id: i.id, archived: true };
    }),
    /** Human only; the daemon's gate (dialog) is required when available. */
    memoryRevert: route(revertInput, HUMAN_ONLY, async (i, ctx) => {
      const deps = resolve();
      await deps.gate?.require("memory.revert", { id: i.id, version: i.version }, ctx.actor);
      return deps.store.revert(i.id, i.version, { source: "owner_cli" });
    }),
    memoryExport: route(emptyInput, HUMAN_ONLY, () => ({ entries: resolve().store.exportAll() })),
    memoryImport: route(importInput, HUMAN_ONLY, (i) => {
      const imported = resolve().store.importMany(i.entries, {
        source: "import",
        unverified: i.unverified ?? false,
      });
      return { imported: imported.length, ids: imported.map((e) => e.id) };
    }),
  };

  const tool = (
    name: string,
    title: string,
    description: string,
    inputSchema: z.ZodObject,
    rpcMethod: string,
    profiles: ModuleMcpTool["profiles"],
    annotations: ModuleMcpTool["annotations"],
  ): ModuleMcpTool => ({ name, title, description, inputSchema, rpcMethod, profiles, annotations });

  const READ = ["full", "readonly", "assistant"] as const;
  const mcpTools: ModuleMcpTool[] = [
    tool(
      "wa_memory_list",
      "List memory entries",
      "List the assistant's saved notes (pinned first). Optional tag, status and kind (note or directive) filters.",
      listInput,
      "memoryList",
      READ,
      { readOnlyHint: true },
    ),
    tool(
      "wa_memory_search",
      "Search memory",
      "Full-text search over saved notes (accent-insensitive).",
      searchInput,
      "memorySearch",
      READ,
      { readOnlyHint: true },
    ),
    tool("wa_memory_get", "Get a memory entry", "Read one saved note by id.", idInput, "memoryGet", READ, {
      readOnlyHint: true,
    }),
    tool(
      "wa_memory_add",
      "Save a memory note",
      "Save a durable note (title, body, tags). Notes written after reading other people's content are marked unverified. kind \"directive\" saves a standing rule about how you work, from the owner's own words (a warning, a complaint, an always/never): give ownerMessageIds of his messages that ask for it; the daemon stores his literal words with it, only in a turn that read no third-party content, and never anything that looks like a secret.",
      addWriteInput,
      "memoryAdd",
      ["assistant"],
      { readOnlyHint: false },
    ),
    tool(
      "wa_memory_update",
      "Update a memory note",
      "Change the title, body, tags or pin of a note. Earlier versions stay in the history. Changing a directive needs ownerMessageIds of the owner's messages that ask for the change, in a turn that read no third-party content.",
      updateToolInput,
      "memoryUpdate",
      ["assistant"],
      { readOnlyHint: false },
    ),
    tool(
      "wa_memory_remove",
      "Archive a memory note",
      "Archive a note (kept for 30 days, then purged). Idempotent. Archiving a directive needs ownerMessageIds of the owner's messages that ask for it, in a turn that read no third-party content.",
      removeInput,
      "memoryRemove",
      ["assistant"],
      { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    ),
  ];

  return { name: "memory", rpcRoutes, mcpTools, cliCommands: [registerMemoryCli] };
}

// ---- late binding to the store --------------------------------------------------

let bound: MemoryModuleDeps | null = null;

/** Called by the runtime once `agent.sqlite` is open. */
export function bindMemory(deps: MemoryModuleDeps): void {
  bound = deps;
}

/** Called on the runtime's `stop()`: routes refuse again instead of using a closed database. */
export function unbindMemory(): void {
  bound = null;
}

/** Default module descriptor (store bound by `bindMemory`). */
export const memoryModule: AssistantModuleDescriptor<CliRegistrar> = createMemoryModule(() => {
  if (!bound) throw new WaError("INTERNAL", "The assistant memory is not available (assistant disabled?).");
  return bound;
});
