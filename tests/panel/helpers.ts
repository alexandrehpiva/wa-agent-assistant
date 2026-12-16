/**
 * Test double of the subjects panel: a real HTTP server on 127.0.0.1 and an ephemeral port that records every request
 * and answers from a handler, plus a temporary panel home with a connection file. Nothing here touches the real panel
 * folder or the network.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BatchResponse,
  batchResponseSchema,
  changeViewSchema,
  groupViewSchema,
  PANEL_TOOLS,
  type PanelToolEntry,
  subjectSchema,
} from "@wa-agent/contracts";
import type { AssistantModuleDescriptor, ModuleRpcContext } from "../../src/core/agent-ports.js";
import type { ActorKind } from "../../src/core/types.js";
import { t } from "../../src/i18n/index.js";
import { createPanelModule } from "../../src/panel/descriptor.js";

/** The refusal texts in the default language (en-US). */
export const NOT_INSTALLED = t("panel.errors.notInstalled");
export const BAD_FILE = t("panel.errors.badFile");
export const NOT_LOCAL = t("panel.errors.notLocal");
export const UNREACHABLE = t("panel.errors.unreachable");
export const UNEXPECTED = t("panel.errors.unexpected");

export const AGENT_TOKEN = "agent-token-for-tests-0123456789";

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: IncomingMessage["headers"];
  body: unknown;
}

export interface Reply {
  status?: number;
  json?: unknown;
  raw?: string;
  headers?: Record<string, string>;
  /** Never answer (to prove the deadline). */
  hang?: boolean;
}

export type Handler = (request: RecordedRequest) => Reply;

export const OK_HEALTH = {
  ok: true,
  version: "0.0.0",
  contractVersion: "0.4.0",
  daemon: { reachable: true, state: "open" },
};

export class FakePanel {
  readonly requests: RecordedRequest[] = [];
  /** Answer of `GET /api/health`. */
  health: Reply = { json: OK_HEALTH };
  handler: Handler = () => ({ status: 404, json: { error: { code: "not_found", message: "no route" } } });
  private readonly server: Server;
  private readonly sockets = new Set<import("node:net").Socket>();

  private constructor() {
    this.server = createServer((req, res) => void this.handle(req, res));
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
  }

  static async start(): Promise<FakePanel> {
    const panel = new FakePanel();
    await new Promise<void>((resolve) => panel.server.listen(0, "127.0.0.1", resolve));
    return panel;
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Requests other than the health probe. */
  get calls(): RecordedRequest[] {
    return this.requests.filter((request) => request.path !== "/api/health");
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", this.url);
    const recorded: RecordedRequest = {
      method: req.method ?? "",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body: text === "" ? undefined : JSON.parse(text),
    };
    this.requests.push(recorded);
    const reply: Reply =
      recorded.path === "/api/health" && recorded.method === "GET" ? this.health : this.handler(recorded);
    if (reply.hang) return;
    res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
    res.end(reply.raw ?? JSON.stringify(reply.json ?? {}));
  }
}

/** A panel home folder with (or without) the connection file `wa-panel setup` writes. */
export function makePanelHome(connection?: { url: string; token?: string } | string): {
  dir: string;
  env: () => NodeJS.ProcessEnv;
  dispose(): void;
} {
  const dir = mkdtempSync(join(tmpdir(), "wa-panel-"));
  if (connection !== undefined) {
    mkdirSync(dir, { recursive: true });
    const content =
      typeof connection === "string"
        ? connection
        : JSON.stringify({ url: connection.url, token: connection.token ?? AGENT_TOKEN });
    writeFileSync(join(dir, "agent.json"), content, { mode: 0o600 });
  }
  return {
    dir,
    env: () => ({ WA_PANEL_HOME: dir }),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Calls a route like the daemon does: actor check, input parse, then the route. */
export function caller(module: AssistantModuleDescriptor) {
  return async (method: string, input: unknown, actor: ActorKind = "assistant", signal?: AbortSignal) => {
    const route = module.rpcRoutes[method];
    if (!route) throw new Error(`no route ${method}`);
    if (!route.actors.includes(actor)) throw new Error(`actor ${actor} refused`);
    const ctx: ModuleRpcContext = {
      actor,
      runId: actor === "assistant" ? "run_a" : null,
      ...(signal ? { signal } : {}),
    };
    return route.call(route.schema.parse(input), ctx);
  };
}

export function moduleFor(env: () => NodeJS.ProcessEnv, timeoutMs?: number): AssistantModuleDescriptor {
  return createPanelModule({ env, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
}

// ---- sample panel records (fictional) ------------------------------------------

export const ANA_SESSION = { code: "s-ana", name: "Kitchen planning" };

export function subjectRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    groupId: null,
    locked: false,
    description: null,
    mergedInto: null,
    version: 1,
    id: "sub_1",
    title: "Reforma da cozinha",
    status: "Waiting for Ana to pick the tiles.",
    state: "open",
    sessions: [ANA_SESSION],
    openPendingCount: 1,
    lastActivityAt: 1_800_000_000_000,
    createdAt: 1_799_000_000_000,
    updatedAt: 1_800_000_000_000,
    createdBy: "classifier",
    ...over,
  };
}

export function eventRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    movedFrom: null,
    id: "evt_1",
    subjectId: "sub_1",
    kind: "owner_message",
    at: 1_800_000_000_000,
    summary: "Ana asked for a quote for the countertop.",
    sessions: [],
    pending: {
      title: "Send the quote to Ana",
      status: "open",
      openedAt: 1_800_000_000_000,
      doneAt: null,
      doneBy: null,
    },
    source: { type: "whatsapp", messageId: "3EB0ABCDEF", seq: 7 },
    viewId: null,
    createdBy: "classifier",
    createdAt: 1_800_000_000_100,
    ...over,
  };
}

export function viewRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "view_1",
    subjectId: "sub_1",
    title: "Kitchen budget",
    format: "markdown",
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
    ...over,
  };
}

// ---- the organization routes (shapes come from the contract) ----------------------

/**
 * Text that a third party could have put in the panel. Every fixture below carries it in each field that stores text
 * (titles, statuses, descriptions, summaries, reasons, folder titles, session names), so a test that finds it in the
 * answer of a write or control tool has found stored text leaking to the model.
 */
export const MARKER = "ZXQ-third-party-7731";

export const subjectWithText = (over: Record<string, unknown> = {}) =>
  subjectSchema.parse(
    subjectRecord({
      title: `Title ${MARKER}`,
      status: `Status ${MARKER}`,
      description: `Description ${MARKER}`,
      sessions: [{ code: `code-${MARKER}`, name: `Name ${MARKER}` }],
      ...over,
    }),
  );

export const groupRecord = (over: Record<string, unknown> = {}) =>
  groupViewSchema.parse({
    id: "grp_1",
    title: `Folder ${MARKER}`,
    description: `About ${MARKER}`,
    color: "blue",
    order: 100,
    state: "active",
    locked: false,
    createdBy: "assistant",
    createdAt: 1_799_000_000_000,
    updatedAt: 1_800_000_000_000,
    version: 2,
    subjectCount: 3,
    ...over,
  });

export const changeRecord = (over: Record<string, unknown> = {}) =>
  changeViewSchema.parse({
    id: "chg_1",
    op: "subject_rename",
    actor: "assistant",
    reason: `Reason ${MARKER}`,
    target: { kind: "subject", id: "sub_1" },
    fields: ["title"],
    before: { title: `Old ${MARKER}` },
    after: { title: `New ${MARKER}` },
    subjectIds: ["sub_1"],
    groupIds: [],
    affectedEventIds: [],
    affectedEventCount: 0,
    batchId: "batch_1",
    causedBy: null,
    undoOf: null,
    undoneBy: null,
    proposalId: null,
    at: 1_800_000_000_000,
    undone: false,
    ...over,
  });

/** A previewed or applied batch of two steps, with stored text smuggled in fields the contract does not define. */
export function batchAnswer(over: Record<string, unknown> = {}): BatchResponse & Record<string, unknown> {
  return {
    ...batchResponseSchema.parse({
      dryRun: true,
      ok: true,
      batchId: null,
      steps: [
        {
          index: 0,
          tool: "events_move",
          status: "would_apply",
          effect: { movedEventIds: ["evt_1"] },
          error: null,
        },
        {
          index: 1,
          tool: "subject_redirect",
          status: "would_apply",
          effect: { target: { kind: "subject", id: "sub_2" }, repointed: [] },
          error: null,
        },
      ],
      totals: {
        subjects: [
          { id: "sub_1", eventCount: 3, openPendingCount: 1, state: "open", groupId: null, mergedInto: null },
        ],
        groups: [{ id: "grp_1", subjectCount: 1 }],
      },
    }),
    ...over,
  };
}

/** Same batch as it travels on the wire: stored text added at several levels, which the contract schemas drop. */
const batchWire = (over: Record<string, unknown> = {}) => {
  const answer = batchAnswer(over);
  return {
    ...answer,
    title: MARKER,
    steps: answer.steps.map((step) => ({
      ...step,
      effect: step.effect === null ? null : { ...step.effect, title: MARKER, summary: MARKER },
    })),
  };
};

const BODY_OF_STEP: Readonly<Record<string, Record<string, unknown>>> = {
  group_create: { changeId: "chg_1", target: { kind: "group", id: "grp_9", version: 1 } },
  group_edit: { changeId: "chg_1", target: { kind: "group", id: "grp_1", version: 3 } },
  group_archive: { changeId: "chg_1", target: { kind: "group", id: "grp_1", version: 3 } },
  subject_create: { changeId: "chg_1", target: { kind: "subject", id: "sub_9", version: 1 } },
  subject_rename: { changeId: "chg_1", target: { kind: "subject", id: "sub_1", version: 4 } },
  subject_edit: { changeId: "chg_1", target: { kind: "subject", id: "sub_1", version: 4 } },
  subject_move: { changeId: "chg_1", target: { kind: "subject", id: "sub_1", version: 4 } },
  subject_state: { changeId: "chg_1", target: { kind: "subject", id: "sub_1", version: 4 } },
  events_move: {
    changeId: "chg_1",
    target: { kind: "subject", id: "sub_2", version: 6 },
    movedEventIds: ["evt_1", "evt_2"],
    subjects: [
      { id: "sub_1", eventCount: 1, openPendingCount: 0 },
      { id: "sub_2", eventCount: 5, openPendingCount: 2, title: MARKER },
    ],
  },
  pending_rename: { changeId: "chg_1", target: { kind: "event", id: "evt_1", version: null } },
  session_link: { changeId: "chg_1", target: { kind: "subject", id: "sub_1", version: 4 } },
  session_unlink: { changeId: "chg_1", target: { kind: "subject", id: "sub_1", version: 4 } },
  subject_redirect: {
    changeId: "chg_1",
    target: { kind: "subject", id: "sub_2", version: 3 },
    repointed: ["sub_3"],
  },
};

/** Valid input of every tool (the contract schemas accept each one; a test checks it). */
export const SAMPLE_INPUTS: Readonly<Record<string, Record<string, unknown>>> = {
  wa_panel_subjects: { state: "open", groupId: "none", includeRedirects: true, limit: 5 },
  wa_panel_subject_get: { subjectId: "sub_1" },
  wa_panel_events: { subjectId: "sub_1", kinds: ["owner_message", "note"], from: 1, to: 2, limit: 7 },
  wa_panel_groups: { state: "active" },
  wa_panel_compare: { subjectIdA: "sub_1", subjectIdB: "sub_2" },
  wa_panel_find_similar: { subjectId: "sub_1", limit: 3 },
  wa_panel_changes: { actor: "assistant", since: 1, limit: 10, includeUndone: false },
  wa_panel_post: { subjectId: "sub_1", summary: "Quote agreed." },
  wa_panel_resolve: { id: "evt_1" },
  wa_panel_view_publish: { title: "Overview", format: "markdown", body: "# Overview" },
  wa_panel_view_update: { id: "view_1", body: "# New" },
  wa_panel_group_create: { title: "Projeto Atlas", color: "blue", reason: "Three subjects belong together" },
  wa_panel_group_edit: { groupId: "grp_1", field: "title", value: "Projeto Atlas", reason: "Clearer name" },
  wa_panel_group_archive: { groupId: "grp_1", reason: "Empty and unused", expectedVersion: 2 },
  wa_panel_subject_create: { title: "Chamados de produção", groupId: "grp_1", reason: "New topic" },
  wa_panel_subject_rename: {
    subjectId: "sub_1",
    title: "Reforma da cozinha",
    reason: "Fix typo",
    expectedVersion: 3,
  },
  wa_panel_subject_edit: { subjectId: "sub_1", field: "status", value: "Waiting for Ana", reason: "Update" },
  wa_panel_subject_move: { subjectId: "sub_1", groupId: "grp_1", reason: "Same project" },
  wa_panel_subject_state: { subjectId: "sub_1", state: "closed", reason: "Finished" },
  wa_panel_events_move: { eventIds: ["evt_1", "evt_2"], toSubjectId: "sub_2", reason: "Wrong subject" },
  wa_panel_pending_rename: { eventId: "evt_1", title: "Send the quote to Ana", reason: "Clearer" },
  wa_panel_session_link: { subjectId: "sub_1", code: "s-ana", name: "Kitchen planning", reason: "Same work" },
  wa_panel_session_unlink: { subjectId: "sub_1", code: "s-ana", reason: "Other subject now" },
  wa_panel_subject_redirect: { fromSubjectId: "sub_2", toSubjectId: "sub_1", reason: "Same ticket" },
  wa_panel_batch: {
    reason: "Same production ticket, created twice",
    dryRun: true,
    steps: [
      { tool: "group_create", input: { title: "Projeto Atlas" }, as: "g" },
      { tool: "subject_move", input: { subjectId: "sub_1", groupId: { ref: "g" } }, expectedVersion: 7 },
      { tool: "events_move", input: { eventIds: ["evt_1"], toSubjectId: "sub_1" } },
      { tool: "subject_redirect", input: { fromSubjectId: "sub_2", toSubjectId: "sub_1" } },
    ],
  },
  wa_panel_undo: { batchId: "batch_1", reason: "The owner asked" },
  wa_panel_notify: { title: "Deadline", text: "The contract expires today", messageId: "msg_1" },
  wa_panel_propose: {
    title: "Merge two subjects",
    explanation: "They look like the same ticket.",
    steps: [
      { tool: "events_move", input: { eventIds: ["evt_1"], toSubjectId: "sub_1" } },
      { tool: "subject_redirect", input: { fromSubjectId: "sub_2", toSubjectId: "sub_1" } },
    ],
  },
};

/** The concrete path of a route of `PANEL_TOOLS` for a sample input (`:id` takes the id the input names). */
export function pathOf(entry: PanelToolEntry, input: Record<string, unknown>): string {
  const id = String(input.subjectId ?? input.id ?? "");
  return entry.route.path.replace(":id", encodeURIComponent(id));
}

/**
 * Panel that answers every route of `PANEL_TOOLS` with a valid answer full of third-party text: the records hold the
 * marker in every text field and the answers of writes carry extra text fields the contract does not define. A tool
 * that is correct returns nothing of it from a write or a control, and wraps it from a read.
 */
export function organizePanel(request: RecordedRequest): Reply {
  const entry = PANEL_TOOLS.find(
    (tool) =>
      tool.route.method === request.method &&
      new RegExp(`^${tool.route.path.replace(/:id/g, "[^/]+")}$`).test(request.path),
  );
  if (!entry) return { status: 404, json: { error: { code: "not_found", message: "no route" } } };
  if (entry.step !== null) return { json: { ...BODY_OF_STEP[entry.step], title: MARKER, summary: MARKER } };
  switch (entry.mcp) {
    case "wa_panel_subjects":
      return { json: { subjects: [subjectWithText()] } };
    case "wa_panel_subject_get":
      return {
        json: {
          subject: subjectWithText(),
          group: { id: "grp_1", title: `Folder ${MARKER}` },
          sessions: [{ code: `code-${MARKER}`, name: `Name ${MARKER}` }],
          eventCounts: { byKind: { note: 2 }, total: 2, pendingOpen: 1, pendingDone: 0 },
          firstActivityAt: 1_799_000_000_000,
          lastActivityAt: 1_800_000_000_000,
          tombstones: ["sub_7"],
          version: 1,
          locked: false,
        },
      };
    case "wa_panel_events":
      return {
        json: {
          events: [eventRecord({ summary: `Summary ${MARKER}`, movedFrom: "sub_9" })],
          subject: subjectWithText(),
          redirectedFrom: "sub_7",
        },
      };
    case "wa_panel_groups":
      return { json: { groups: [groupRecord()] } };
    case "wa_panel_compare": {
      const side = (id: string) => ({
        id,
        title: `Title ${MARKER}`,
        status: `Status ${MARKER}`,
        groupId: null,
        state: "open",
        locked: false,
        sessions: [`code-${MARKER}`],
        eventCountsByKind: { note: 2 },
        pendingOpen: 1,
        firstActivityAt: 1,
        lastActivityAt: 2,
      });
      return {
        json: {
          a: side("sub_1"),
          b: side("sub_2"),
          shared: {
            sessions: [`code-${MARKER}`],
            sessionsOnlyA: [],
            sessionsOnlyB: [],
            activityOverlapMs: 10,
            gapMs: 0,
            sharedSourceMessageIds: ["3EB0ABCDEF"],
          },
        },
      };
    }
    case "wa_panel_find_similar":
      return {
        json: {
          candidates: [
            {
              subjectId: "sub_2",
              title: `Title ${MARKER}`,
              signals: {
                titleTokenOverlap: 0.5,
                sharedSessions: [`code-${MARKER}`],
                activityOverlapMs: 0,
                gapMs: 5,
              },
            },
          ],
        },
      };
    case "wa_panel_changes":
      return { json: { changes: [changeRecord()] } };
    case "wa_panel_post":
      return { json: { event: eventRecord({ summary: `Summary ${MARKER}` }) } };
    case "wa_panel_resolve":
      return { json: { event: eventRecord({ summary: `Summary ${MARKER}` }) } };
    case "wa_panel_view_publish":
      return {
        json: {
          view: {
            id: "view_1",
            subjectId: "sub_1",
            title: `View ${MARKER}`,
            format: "markdown",
            createdAt: 1,
            updatedAt: 1,
          },
          event: eventRecord({ summary: `Summary ${MARKER}` }),
        },
      };
    case "wa_panel_view_update":
      return {
        json: {
          view: {
            id: "view_1",
            subjectId: "sub_1",
            title: `View ${MARKER}`,
            format: "markdown",
            createdAt: 1,
            updatedAt: 2,
          },
        },
      };
    case "wa_panel_batch":
      return { json: batchWire() };
    case "wa_panel_undo":
      return { json: { undoChangeIds: ["chg_9"], revertedChangeIds: ["chg_1"], summary: MARKER } };
    case "wa_panel_notify":
      return { json: { notification: { id: "ntf_1", at: 1, text: MARKER }, duplicate: false, text: MARKER } };
    case "wa_panel_propose":
      return {
        json: { proposal: { id: "prop_1", title: MARKER, explanation: MARKER, preview: batchWire() } },
      };
    default:
      return { status: 404, json: { error: { code: "not_found", message: "no route" } } };
  }
}
