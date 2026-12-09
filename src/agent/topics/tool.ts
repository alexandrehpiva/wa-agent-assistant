/**
 * The `topics` module: `topics*` RPC routes and `wa_topics_*` MCP tools for the `assistant` profile (read-only in the
 * others). The MODEL decides when to open, update and archive topics; the daemon only checks what is structural: actor,
 * size, secrets in the text (global redactor, no natural-language interpretation) and provenance (a tainted run saves
 * `unverified`; reading an `unverified` topic taints the run, as with memory).
 */
import { z } from "zod";
import type {
  AssistantModuleDescriptor,
  ModuleMcpTool,
  ModuleRpcContext,
  ModuleRpcRoute,
} from "../../core/agent-ports.js";
import { type ActorKind, WaError } from "../../core/types.js";
import { wrapUntrustedMemory } from "../../core/untrusted.js";
import { defaultRedactor } from "../reply/redactor.js";
import {
  TOPIC_DEFAULT_LIST_LIMIT,
  TOPIC_MAX_LIST_LIMIT,
  TOPIC_SESSION_ID_MAX_CHARS,
  TOPIC_SESSION_NAME_MAX_CHARS,
  TOPIC_STATUSES,
  TOPIC_SUMMARY_MAX_CHARS,
  TOPIC_TITLE_MAX_CHARS,
  type Topic,
  type TopicStore,
  type TopicVersion,
} from "./store.js";

export interface TopicsModuleDeps {
  store: TopicStore;
  /** The daemon reports whether the run read third-party content. Without this function, assistant writes are `unverified`. */
  isRunTainted?: (runId: string) => boolean;
  /** Marks the run as tainted (an assistant run read an unverified topic). */
  markRunTainted?: (runId: string) => void;
}

const status = z.enum(TOPIC_STATUSES);
const idField = z.string().min(1).max(64);

const listInput = z.strictObject({
  status: status.optional(),
  query: z.string().min(1).max(500).optional(),
  limit: z.number().int().min(1).max(TOPIC_MAX_LIST_LIMIT).optional(),
});
const getInput = z.strictObject({ id: idField });
const saveFields = {
  id: idField.optional(),
  title: z.string().min(1).max(TOPIC_TITLE_MAX_CHARS).optional(),
  summary: z.string().min(1).max(TOPIC_SUMMARY_MAX_CHARS).optional(),
  status: status.optional(),
  sessionId: z.string().max(TOPIC_SESSION_ID_MAX_CHARS).nullable().optional(),
  sessionName: z.string().max(TOPIC_SESSION_NAME_MAX_CHARS).nullable().optional(),
};
/** `verify` is only accepted from the owner (actor `cli`): they reviewed the topic and remove the unverified label. */
const saveRouteInput = z.strictObject({ ...saveFields, verify: z.boolean().optional() });
const saveToolInput = z.strictObject(saveFields);

const READ_ACTORS: readonly ActorKind[] = ["cli", "mcp", "assistant"];
/** Writes: only the owner (CLI) and the assistant; an external MCP client can only read. */
const WRITE_ACTORS: readonly ActorKind[] = ["cli", "assistant"];

/**
 * Read by a non-human actor: an `unverified` topic may carry third-party text. It goes out with the title, summary and
 * session name in `untrusted_*` fields inside the data envelope, and the assistant run that read it becomes tainted.
 */
function shape(topic: Topic, ctx: ModuleRpcContext, deps: TopicsModuleDeps): unknown {
  if (ctx.actor === "cli" || !topic.unverified) return topic;
  if (ctx.actor === "assistant" && ctx.runId !== null) deps.markRunTainted?.(ctx.runId);
  const { title, summary, sessionName, ...rest } = topic;
  return {
    ...rest,
    untrusted_title: wrapUntrustedMemory(title),
    untrusted_summary: wrapUntrustedMemory(summary),
    untrusted_session_name: sessionName === null ? null : wrapUntrustedMemory(sessionName),
  };
}

function shapeHistory(versions: readonly TopicVersion[], topic: Topic, ctx: ModuleRpcContext): unknown {
  if (ctx.actor === "cli" || !topic.unverified) return versions;
  // Old versions of an unverified topic are third-party content too: same envelope.
  return versions.map(({ title, summary, ...rest }) => ({
    ...rest,
    untrusted_title: wrapUntrustedMemory(title),
    untrusted_summary: wrapUntrustedMemory(summary),
  }));
}

/** Text that looks like a secret is not saved (the assistant's memory goes into the prompt of every turn). */
function refuseSecrets(fields: Record<string, string | null | undefined>): void {
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value === "string" && defaultRedactor.redact(value).redactions > 0) {
      throw new WaError(
        "INVALID_INPUT",
        `The ${name} looks like it contains a secret (key, token or password), so nothing was saved. Describe the subject without the secret.`,
      );
    }
  }
}

export function createTopicsModule(resolve: () => TopicsModuleDeps): AssistantModuleDescriptor {
  const route = <S extends z.ZodType>(
    schema: S,
    actors: readonly ActorKind[],
    call: (input: z.infer<S>, ctx: ModuleRpcContext) => unknown,
  ): ModuleRpcRoute => ({
    schema,
    actors,
    call: async (input, ctx) => call(input as z.infer<S>, ctx),
  });

  /** Write provenance: owner = trusted; assistant = trusted only in a clean run; everything else = untrusted. */
  const unverifiedOf = (ctx: ModuleRpcContext, deps: TopicsModuleDeps): boolean =>
    ctx.actor === "cli"
      ? false
      : ctx.actor === "assistant" && ctx.runId !== null && deps.isRunTainted
        ? deps.isRunTainted(ctx.runId)
        : true;

  const rpcRoutes: Record<string, ModuleRpcRoute> = {
    topicsList: route(listInput, READ_ACTORS, (i, ctx) => {
      const deps = resolve();
      deps.store.applyTimeCeiling();
      return deps.store
        .list({ status: i.status, query: i.query, limit: i.limit ?? TOPIC_DEFAULT_LIST_LIMIT })
        .map((topic) => shape(topic, ctx, deps));
    }),
    topicsGet: route(getInput, READ_ACTORS, (i, ctx) => {
      const deps = resolve();
      deps.store.applyTimeCeiling();
      const topic = deps.store.get(i.id);
      if (!topic) throw new WaError("NOT_FOUND", `Topic "${i.id}" not found.`);
      const shaped = shape(topic, ctx, deps);
      return { topic: shaped, history: shapeHistory(deps.store.history(i.id), topic, ctx) };
    }),
    topicsSave: route(saveRouteInput, WRITE_ACTORS, (i, ctx) => {
      const deps = resolve();
      if (i.verify && ctx.actor !== "cli") {
        throw new WaError("POLICY_DENIED", "Only the owner can mark a topic as verified.");
      }
      refuseSecrets({
        title: i.title,
        summary: i.summary,
        sessionName: i.sessionName,
        sessionId: i.sessionId,
      });
      const origin = { runId: ctx.runId, unverified: unverifiedOf(ctx, deps) };
      const { id, verify, ...fields } = i;
      let topic: Topic;
      if (id === undefined) {
        if (fields.title === undefined || fields.summary === undefined) {
          throw new WaError("INVALID_INPUT", "Creating a topic needs a title and a summary.");
        }
        topic = deps.store.create({ ...fields, title: fields.title, summary: fields.summary }, origin);
      } else if (verify && Object.values(fields).every((value) => value === undefined)) {
        // Owner review only: removes the label without a new version, without reactivating the topic or resetting the ceiling clock.
        topic = deps.store.markVerified(id);
      } else {
        topic = deps.store.update(id, fields, origin);
        if (verify && topic.unverified) topic = deps.store.markVerified(id);
      }
      // Just a receipt: the text the model just wrote is not echoed back (nor is the text of an old unverified topic).
      return {
        id: topic.id,
        status: topic.status,
        version: topic.version,
        unverified: topic.unverified,
        updatedAt: topic.updatedAt,
      };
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

  const READ_PROFILES = ["full", "readonly", "assistant"] as const;
  const mcpTools: ModuleMcpTool[] = [
    tool(
      "wa_topics_list",
      "List working-memory subjects",
      "List the assistant's own working-memory subjects (most recent first). Without status or query it lists active and dormant ones; with a query it searches title and summary (accent-insensitive) in every status, archived included; a status filter narrows either.",
      listInput,
      "topicsList",
      READ_PROFILES,
      { readOnlyHint: true },
    ),
    tool(
      "wa_topics_get",
      "Get a working-memory subject",
      "Read one subject by id with its whole summary and every earlier version.",
      getInput,
      "topicsGet",
      READ_PROFILES,
      { readOnlyHint: true },
    ),
    tool(
      "wa_topics_save",
      "Save a working-memory subject",
      `Open a subject (no id: title and summary required) or update one (with id; fields you leave out keep their value). Title up to ${TOPIC_TITLE_MAX_CHARS} and summary up to ${TOPIC_SUMMARY_MAX_CHARS} characters; write the summary so you could resume the work from it alone. Status is active, dormant or archived; leaving it out on an update puts the subject back to active. sessionId and sessionName link the subject to a session. Subjects saved after reading other people's content are marked unverified. Text that looks like a secret is refused.`,
      saveToolInput,
      "topicsSave",
      ["assistant"],
      { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    ),
  ];

  return { name: "topics", rpcRoutes, mcpTools, cliCommands: [] };
}

// ---- late binding to the store ------------------------------------------------

let bound: TopicsModuleDeps | null = null;

/** Called by the runtime once `agent.sqlite` is open. */
export function bindTopics(deps: TopicsModuleDeps): void {
  bound = deps;
}

/** Called on the runtime's `stop()`: routes refuse again instead of using a closed database. */
export function unbindTopics(): void {
  bound = null;
}

/** Default module descriptor (store bound through `bindTopics`). */
export const topicsModule: AssistantModuleDescriptor = createTopicsModule(() => {
  if (!bound) throw new WaError("INTERNAL", "The assistant topics are not available (assistant disabled?).");
  return bound;
});
