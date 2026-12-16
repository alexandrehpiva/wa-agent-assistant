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
  /**
   * The ids of the owner's messages that started this run, from the daemon's own record (never from the model). With
   * it, a turn that read third-party content (or whose prompt showed unverified notes) can still SAVE a new directive
   * made only of the owner's literal words of this very turn (`ownerQuote`). Without it, that path stays closed.
   */
  currentTurnOwnerIds?: (runId: string) => readonly string[];
}

const MAX_TEXT = 20_000;
/** Bounds of the owner's passage that becomes a directive in a turn that read third-party content. */
const OWNER_QUOTE_MIN_CHARS = 12;
const OWNER_QUOTE_MAX_CHARS = 2000;
const OWNER_QUOTE_TITLE_CHARS = 80;
/** Tag of a directive saved from the owner's literal words in a turn that read third-party content. */
export const OWNER_LITERAL_TAG = "owner-literal";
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
  /**
   * Only for a directive saved in a turn that read third-party content: a passage copied exactly from the owner's
   * message of this turn. The daemon checks it is contained in that message and stores it as the rule (the model's own
   * title and body are not stored on this path).
   */
  ownerQuote: z.string().min(1).max(OWNER_QUOTE_MAX_CHARS).optional(),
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
      "A directive can only be saved, changed or archived in a turn that read no third-party content. To SAVE a new one in this turn, call wa_memory_add again with ownerMessageIds (his message of this turn) and ownerQuote (a passage copied exactly from it). Do not ask him to resend anything.",
    );
  }
  if (!deps.sawUnverifiedContext || deps.sawUnverifiedContext(ctx.runId)) {
    throw new WaError(
      "POLICY_DENIED",
      "A directive cannot be saved, changed or archived in a turn whose context showed unverified notes or subjects (text that may come from other people). To SAVE a new one in this turn, call wa_memory_add again with ownerMessageIds (his message of this turn) and ownerQuote (a passage copied exactly from it). Do not ask him to resend anything.",
    );
  }
  return ownerWordsOf(deps, ids);
}

function ownerWordsOf(deps: MemoryModuleDeps, ids: readonly string[] | undefined): string {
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

/** Whitespace runs count as one space, so a quote survives a line break; nothing else is relaxed (case included). */
const flatten = (text: string): string => text.normalize("NFC").replace(/\s+/g, " ").trim();

/**
 * A NEW directive in a turn that read third-party content (or saw unverified notes): allowed only when everything that
 * is stored is the owner's own text of THIS turn, checked here and not by the model:
 *  - every id is one of the owner's messages that started this run (the daemon's own record);
 *  - each id passes the same authorship check as always (own chat, `fromMe`, not forwarded, not sent by the daemon);
 *  - `ownerQuote` is contained, whitespace aside, in those messages' text.
 * The rule stored is the verified passage itself (title cut from it): no title, body or tag written by the model goes
 * in, so third-party text read in this turn cannot reach a persistent instruction. Edit and archive stay closed.
 */
function literalDirective(
  ctx: ModuleRpcContext,
  deps: MemoryModuleDeps,
  ids: readonly string[] | undefined,
  quote: string,
): { ownerWords: string; rule: string } {
  const runId = ctx.runId;
  if (runId === null || !deps.currentTurnOwnerIds) {
    throw new WaError("POLICY_DENIED", "This turn cannot save a directive from the owner's words.");
  }
  const turn = new Set(deps.currentTurnOwnerIds(runId));
  const outside = (ids ?? []).filter((id) => !turn.has(id.trim()));
  if (outside.length > 0) {
    throw new WaError(
      "POLICY_DENIED",
      "In a turn that read third-party content a directive can only come from the owner's message of THIS turn. Those ids are not from this turn, so nothing was saved. Tell him it was not saved and why; he can ask again in a new turn.",
    );
  }
  const ownerWords = ownerWordsOf(deps, ids);
  const rule = flatten(quote);
  if (rule.length < OWNER_QUOTE_MIN_CHARS) {
    throw new WaError(
      "INVALID_INPUT",
      `ownerQuote is too short (at least ${OWNER_QUOTE_MIN_CHARS} characters): copy the passage of his message that states the rule.`,
    );
  }
  if (!flatten(ownerWords).includes(rule)) {
    throw new WaError(
      "INVALID_INPUT",
      "ownerQuote must be copied exactly from the owner's message of this turn; this passage is not in it. Nothing was saved. Copy the passage again, word for word.",
    );
  }
  return { ownerWords, rule };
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
  /** Writes by a non-human actor: an external MCP client never writes memory (no setting enables it); an agent never writes as the owner. */
  const writer = (ctx: ModuleRpcContext) => {
    const deps = resolve();
    if (ctx.actor === "mcp") {
      throw new WaError(
        "POLICY_DENIED",
        "Memory writes over MCP are not allowed; only you (CLI) or the assistant can write memory.",
      );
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
      const { ownerMessageIds: ids, ownerQuote: quote, ...input } = i;
      if (input.kind === MemoryKind.Directive) {
        if (ctx.actor === "assistant" && quote !== undefined && ids !== undefined) {
          const clean =
            ctx.runId !== null &&
            deps.isRunTainted?.(ctx.runId) === false &&
            deps.sawUnverifiedContext?.(ctx.runId) === false;
          if (!clean) {
            const { ownerWords, rule } = literalDirective(ctx, deps, ids, quote);
            refuseSecret(deps, rule, ownerWords);
            const title = [...rule].slice(0, OWNER_QUOTE_TITLE_CHARS).join("");
            return deps.store.add(
              { kind: MemoryKind.Directive, title, body: rule, tags: [OWNER_LITERAL_TAG], ownerWords },
              { ...by, unverified: false },
            );
          }
        }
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
      "Save a durable note (title, body, tags). Notes written after reading other people's content are marked unverified. kind \"directive\" saves a standing rule about how you work, from the owner's own words (a warning, a complaint, an always/never): give ownerMessageIds of his messages that ask for it; the daemon stores his literal words with it, and never anything that looks like a secret. In a turn that read third-party content (or showed unverified notes) a NEW directive is still saved when you also give ownerQuote, a passage copied exactly from his message of THIS turn (its id in ownerMessageIds): the daemon checks the passage is in his message and stores that passage as the rule, ignoring your own title, body and tags. Editing or archiving a directive still needs a turn that read no third-party content.",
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
