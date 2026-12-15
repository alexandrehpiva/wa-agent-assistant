/**
 * The `panel` module: `panel*` RPC routes and `wa_panel_*` MCP tools that let the assistant's model (and the owner's
 * MCP clients) work with the optional subjects panel (`wa-agent-assistant-panel`) through its local HTTP API: read
 * subjects, events, folders, comparisons and the change history; post notes and pending items; organize (folders,
 * titles, moves, merges) in small reversible steps, in batches with a preview, with undo and with proposals for the
 * owner. There is one route and one tool for each line of `PANEL_TOOLS` in the contract (27), and the module refuses
 * to start when a line has no handler. The panel is an add-on: every call reads `<panel home>/agent.json` again and
 * fails closed with a plain message when the panel is not installed, not valid or not answering. Nothing here reads
 * or writes the panel's database.
 *
 * Provenance: text that did not come from the owner is returned in `untrusted_*` fields (see `shape.ts`). The read
 * tools are not in the pipeline's list of tools that leave a run clean, so a run that calls one is tainted by name.
 * The write and control tools are in that list: their answers hold only ids, numbers and states.
 */

import {
  NO_SUBJECT,
  NOTE_EVENT_KIND,
  PANEL_CHANGE_LIMIT,
  PANEL_EVENT_KINDS,
  PANEL_EVENT_LIMIT,
  PANEL_LIMITS,
  PANEL_SIMILAR_LIMIT,
  PANEL_SUBJECT_LIMIT,
  PANEL_TOOL_INPUT_SCHEMAS,
  PANEL_TOOLS,
  type PanelToolEntry,
  PanelToolKind,
  PanelViewFormat,
} from "@wa-agent/contracts";
import { z } from "zod";
import type {
  AssistantModuleDescriptor,
  ModuleMcpTool,
  ModuleRpcContext,
  ModuleRpcRoute,
} from "../core/agent-ports.js";
import type { ActorKind } from "../core/types.js";
import { PANEL_TIMEOUT_MS, PanelClient } from "./client.js";
import { loadPanelEndpoint } from "./config.js";
import { flatObjectOf } from "./mcp-input.js";
import {
  receiptOfBatch,
  receiptOfEvent,
  receiptOfProposal,
  receiptOfStep,
  receiptOfUndo,
  receiptOfView,
  shapeChange,
  shapeCompare,
  shapeEvent,
  shapeGroup,
  shapeSimilar,
  shapeSubject,
  shapeSubjectDetail,
} from "./shape.js";
import { TOOL_TEXTS } from "./tool-texts.js";

export interface PanelModuleOptions {
  /** Environment used to find the panel home (default: the process environment). Tests pass their own. */
  env?: () => NodeJS.ProcessEnv;
  /** Deadline of each request to the panel, in ms. */
  timeoutMs?: number;
}

const idField = z.string().min(1).max(128);

const sessionField = z.strictObject({
  code: z.string().trim().min(1).max(PANEL_LIMITS.sessionCode),
  name: z.string().trim().max(PANEL_LIMITS.sessionName).nullable(),
});

/** Inputs of the six tools that existed before panel v2 and are not extended (the contract holds the other 21 and the 2 extended). */
const postInput = z
  .strictObject({
    subjectId: idField.optional(),
    newSubjectTitle: z.string().trim().min(1).max(PANEL_LIMITS.subjectTitle).optional(),
    kind: z.enum(PANEL_EVENT_KINDS).optional(),
    summary: z.string().trim().min(1).max(PANEL_LIMITS.eventSummary),
    pendingTitle: z.string().trim().min(1).max(PANEL_LIMITS.pendingTitle).optional(),
    pendingDetail: z.string().trim().min(1).max(PANEL_LIMITS.pendingDetail).optional(),
    pendingAttention: z.string().trim().min(1).max(PANEL_LIMITS.attentionReason).optional(),
    sessions: z.array(sessionField).max(10).optional(),
    subjectStatus: z.string().trim().min(1).max(PANEL_LIMITS.subjectStatus).optional(),
  })
  .refine((body) => (body.subjectId === undefined) !== (body.newSubjectTitle === undefined), {
    message: "give exactly one of subjectId or newSubjectTitle",
  })
  .refine((body) => body.pendingDetail === undefined || body.pendingTitle !== undefined, {
    message: "pendingDetail needs pendingTitle",
  })
  .refine((body) => body.pendingAttention === undefined || body.pendingTitle !== undefined, {
    message: "pendingAttention needs pendingTitle",
  });

const resolveInput = z.strictObject({ id: idField });

const viewPublishInput = z.strictObject({
  title: z.string().trim().min(1).max(PANEL_LIMITS.viewTitle),
  format: z.enum([PanelViewFormat.Markdown, PanelViewFormat.Html]),
  body: z.string().min(1).max(PANEL_LIMITS.viewBody),
  subjectId: idField.nullable().optional(),
});

const viewUpdateInput = z
  .strictObject({
    id: idField,
    title: z.string().trim().min(1).max(PANEL_LIMITS.viewTitle).optional(),
    body: z.string().min(1).max(PANEL_LIMITS.viewBody).optional(),
  })
  .refine((input) => input.title !== undefined || input.body !== undefined, {
    message: "give a title, a body or both",
  });

const LEGACY_INPUTS: Readonly<Record<string, z.ZodType>> = {
  wa_panel_post: postInput,
  wa_panel_resolve: resolveInput,
  wa_panel_view_publish: viewPublishInput,
  wa_panel_view_update: viewUpdateInput,
};

/**
 * Actors of every panel route. The contract lists four (`cli`, `mcp`, `assistant`, `session`); `session` is left out
 * on purpose. The daemon gives that actor only to the notice channel of a delegation, and it does not check the
 * delegation's token for a module route (the notify module does that itself), so listing it here would open the
 * panel to a caller that only has to claim it. A work session that uses the `wa` MCP server arrives as `mcp`, which
 * the panel client already sends as `X-Panel-Actor: session`: sessions keep working and are recorded as sessions.
 */
export const PANEL_RPC_ACTORS: readonly ActorKind[] = ["cli", "mcp", "assistant"];

const READ_PROFILES = ["full", "readonly", "assistant"] as const;
const WRITE_PROFILES = ["full", "assistant"] as const;

type Handler = (input: never, panel: PanelClient) => Promise<unknown>;
type Typed<S extends z.ZodType> = (input: z.infer<S>, panel: PanelClient) => Promise<unknown>;

/** The handler of a tool, with its input typed by the schema it is registered with. */
const handler = <S extends z.ZodType>(_schema: S, run: Typed<S>): Handler => run as unknown as Handler;

/** Handlers of the tools that are not one of the 13 atomic steps, by RPC name. */
const HANDLERS: Readonly<Record<string, Handler>> = {
  panelSubjects: handler(PANEL_TOOL_INPUT_SCHEMAS.wa_panel_subjects, async (input, panel) => {
    const subjects = await panel.listSubjects({
      ...(input.state ? { state: input.state } : {}),
      ...(input.groupId !== undefined ? { groupId: input.groupId } : {}),
      ...(input.includeRedirects !== undefined ? { includeRedirects: input.includeRedirects } : {}),
      limit: input.limit ?? PANEL_SUBJECT_LIMIT.default,
    });
    return { subjects: subjects.map(shapeSubject) };
  }),
  panelEvents: handler(PANEL_TOOL_INPUT_SCHEMAS.wa_panel_events, async (input, panel) => {
    const listing = await panel.readEvents({
      ...(input.subjectId ? { subjectId: input.subjectId } : {}),
      ...(input.filter ? { filter: input.filter } : {}),
      ...(input.kinds ? { kinds: input.kinds } : {}),
      ...(input.from !== undefined ? { from: input.from } : {}),
      ...(input.to !== undefined ? { to: input.to } : {}),
      ...(input.before !== undefined ? { before: input.before } : {}),
      limit: input.limit ?? PANEL_EVENT_LIMIT.default,
    });
    // With a concrete subject the answer also carries the subject itself (its status and pending count). A panel that
    // does not send it in the listing (an older one) is asked for it.
    const named = input.subjectId !== undefined && input.subjectId !== NO_SUBJECT;
    const subject = listing.subject ?? (named ? await panel.getSubject(input.subjectId ?? "") : undefined);
    return {
      ...(subject ? { subject: shapeSubject(subject) } : {}),
      ...(listing.redirectedFrom !== undefined ? { redirectedFrom: listing.redirectedFrom } : {}),
      events: listing.events.map(shapeEvent),
    };
  }),
  panelPost: handler(postInput, async (input, panel) => {
    const event = await panel.postEvent({
      ...(input.subjectId !== undefined ? { subjectId: input.subjectId } : {}),
      ...(input.newSubjectTitle !== undefined ? { newSubjectTitle: input.newSubjectTitle } : {}),
      kind: input.kind ?? NOTE_EVENT_KIND,
      summary: input.summary,
      ...(input.pendingTitle !== undefined ? { pendingTitle: input.pendingTitle } : {}),
      ...(input.pendingDetail !== undefined ? { pendingDetail: input.pendingDetail } : {}),
      ...(input.pendingAttention !== undefined ? { pendingAttention: input.pendingAttention } : {}),
      sessions: input.sessions ?? [],
      ...(input.subjectStatus !== undefined ? { subjectStatus: input.subjectStatus } : {}),
    });
    return { event: receiptOfEvent(event) };
  }),
  panelResolve: handler(resolveInput, async (input, panel) => ({
    event: receiptOfEvent(await panel.resolveEvent(input.id)),
  })),
  panelViewPublish: handler(viewPublishInput, async (input, panel) => {
    const { view, event } = await panel.publishView({
      title: input.title,
      format: input.format,
      body: input.body,
      ...(input.subjectId !== undefined ? { subjectId: input.subjectId } : {}),
    });
    return { view: receiptOfView(view), event: receiptOfEvent(event) };
  }),
  panelViewUpdate: handler(viewUpdateInput, async (input, panel) => {
    const { id, ...fields } = input;
    return { view: receiptOfView(await panel.updateView(id, fields)) };
  }),
  panelSubjectGet: handler(PANEL_TOOL_INPUT_SCHEMAS.wa_panel_subject_get, async (input, panel) =>
    shapeSubjectDetail(await panel.getSubjectDetail(input.subjectId)),
  ),
  panelGroups: handler(PANEL_TOOL_INPUT_SCHEMAS.wa_panel_groups, async (input, panel) => ({
    groups: (await panel.listGroups({ ...(input.state ? { state: input.state } : {}) })).map(shapeGroup),
  })),
  panelCompare: handler(PANEL_TOOL_INPUT_SCHEMAS.wa_panel_compare, async (input, panel) =>
    shapeCompare(await panel.compare(input.subjectIdA, input.subjectIdB)),
  ),
  panelFindSimilar: handler(PANEL_TOOL_INPUT_SCHEMAS.wa_panel_find_similar, async (input, panel) =>
    shapeSimilar(await panel.findSimilar({ ...input, limit: input.limit ?? PANEL_SIMILAR_LIMIT.default })),
  ),
  panelChanges: handler(PANEL_TOOL_INPUT_SCHEMAS.wa_panel_changes, async (input, panel) => ({
    changes: (await panel.listChanges({ ...input, limit: input.limit ?? PANEL_CHANGE_LIMIT.default })).map(
      shapeChange,
    ),
  })),
  // The body goes to the panel as the model gave it (after the contract validated it): the server evaluates it.
  panelBatch: handler(PANEL_TOOL_INPUT_SCHEMAS.wa_panel_batch, async (input, panel) =>
    receiptOfBatch(await panel.batch(input)),
  ),
  panelUndo: handler(PANEL_TOOL_INPUT_SCHEMAS.wa_panel_undo, async (input, panel) =>
    receiptOfUndo(await panel.undo(input)),
  ),
  panelPropose: handler(PANEL_TOOL_INPUT_SCHEMAS.wa_panel_propose, async (input, panel) =>
    receiptOfProposal(await panel.propose(input)),
  ),
  // The answer holds the id, the time and whether it repeated one: never the text back.
  panelNotify: handler(PANEL_TOOL_INPUT_SCHEMAS.wa_panel_notify, async (input, panel) => panel.notify(input)),
};

function inputSchemaOf(entry: PanelToolEntry): z.ZodType {
  const schema =
    (PANEL_TOOL_INPUT_SCHEMAS as Readonly<Record<string, z.ZodType>>)[entry.mcp] ?? LEGACY_INPUTS[entry.mcp];
  if (!schema) throw new Error(`The panel tool ${entry.mcp} has no input schema.`);
  return schema;
}

function handlerOf(entry: PanelToolEntry): Handler {
  const step = entry.step;
  if (step !== null) {
    return handler(inputSchemaOf(entry), async (input, panel) =>
      receiptOfStep(await panel.organizeStep(step, input as Record<string, unknown>)),
    );
  }
  const found = HANDLERS[entry.rpc];
  if (!found) throw new Error(`The panel tool ${entry.mcp} (${entry.rpc}) has no handler.`);
  return found;
}

function annotationsOf(entry: PanelToolEntry): ModuleMcpTool["annotations"] {
  if (entry.kind === PanelToolKind.Read) return { readOnlyHint: true, openWorldHint: false };
  if (entry.mcp === "wa_panel_resolve")
    return { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  if (entry.mcp === "wa_panel_view_update")
    return { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
  // The organization writes overwrite text, but each one is recorded and can be undone, so none is destructive.
  return { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
}

/** Told when the assistant publishes a view in a run (the panel chat shows it as a card in the turn). */
export type ViewPublishedListener = (runId: string, view: { id: string; title: string }) => void;

let viewPublished: ViewPublishedListener | null = null;

/** Binds (or, with `null`, unbinds) the listener of published views. Called only by the composition root. */
export function bindViewPublished(listener: ViewPublishedListener | null): void {
  viewPublished = listener;
}

/** Hands a published view to the listener; a listener that fails never fails the publication. */
function announceView(runId: string | null, title: string, result: unknown): void {
  const id = (result as { view?: { id?: unknown } } | null)?.view?.id;
  if (runId === null || typeof id !== "string" || viewPublished === null) return;
  try {
    viewPublished(runId, { id, title });
  } catch {
    // The card is a courtesy of the chat: the view exists on the panel either way.
  }
}

export function createPanelModule(options: PanelModuleOptions = {}): AssistantModuleDescriptor {
  const env = options.env;
  const timeoutMs = options.timeoutMs ?? PANEL_TIMEOUT_MS;

  /** One client per call: the connection file is read again each time and the panel is health-checked first. */
  async function withPanel<T>(ctx: ModuleRpcContext, use: (panel: PanelClient) => Promise<T>): Promise<T> {
    const panel = new PanelClient(loadPanelEndpoint(env?.()), timeoutMs, ctx.signal, ctx.actor);
    await panel.health();
    return use(panel);
  }

  const rpcRoutes: Record<string, ModuleRpcRoute> = {};
  const mcpTools: ModuleMcpTool[] = [];
  for (const entry of PANEL_TOOLS) {
    const schema = inputSchemaOf(entry);
    const run = handlerOf(entry);
    const text = TOOL_TEXTS[entry.mcp];
    if (!text) throw new Error(`The panel tool ${entry.mcp} has no description.`);
    rpcRoutes[entry.rpc] = {
      schema,
      actors: PANEL_RPC_ACTORS,
      call: async (input, ctx) => {
        const result = await withPanel(ctx, (panel) =>
          (run as (input: unknown, panel: PanelClient) => Promise<unknown>)(input, panel),
        );
        if (entry.rpc === "panelViewPublish")
          announceView(ctx.runId, (input as { title: string }).title, result);
        return result;
      },
    };
    mcpTools.push({
      name: entry.mcp,
      title: text.title,
      description: text.description,
      inputSchema: flatObjectOf(schema),
      rpcMethod: entry.rpc,
      profiles: entry.kind === PanelToolKind.Read ? READ_PROFILES : WRITE_PROFILES,
      annotations: annotationsOf(entry),
    });
  }

  return { name: "panel", rpcRoutes, mcpTools, cliCommands: [] };
}

/** Default descriptor: reads the process environment on every call. */
export const panelModule: AssistantModuleDescriptor = createPanelModule();
