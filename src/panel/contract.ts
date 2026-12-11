/**
 * The part of the subjects panel HTTP API (`wa-agent-assistant-panel`, routes under `/api`) that this adapter uses.
 * The panel lives in its own repository, so the shapes and limits are restated here, not imported. Response schemas
 * are loose on purpose (unknown fields are dropped): a newer panel may add fields without breaking the adapter.
 */
import { z } from "zod";

/** Size limits of the panel contract (the panel refuses anything larger). */
export const PANEL_LIMITS = {
  subjectTitle: 120,
  subjectStatus: 600,
  eventSummary: 600,
  pendingTitle: 200,
  sessionCode: 40,
  sessionName: 200,
  viewTitle: 200,
  viewBody: 500_000,
} as const;

export const PANEL_EVENT_LIMIT = { default: 50, max: 200 } as const;
export const PANEL_SUBJECT_LIMIT = { default: 50, max: 200 } as const;

export const PanelSubjectState = { Open: "open", Closed: "closed" } as const;
export type PanelSubjectState = (typeof PanelSubjectState)[keyof typeof PanelSubjectState];

export const PanelEventFilter = {
  All: "all",
  PendingOpen: "pending_open",
  PendingDone: "pending_done",
} as const;
export type PanelEventFilter = (typeof PanelEventFilter)[keyof typeof PanelEventFilter];

export const PanelViewFormat = { Markdown: "markdown", Html: "html" } as const;
export type PanelViewFormat = (typeof PanelViewFormat)[keyof typeof PanelViewFormat];

/** Who wrote a record in the panel. Only `owner` is verified; the rest may carry third-party text. */
export const PanelActor = { Classifier: "classifier", Owner: "owner", Agent: "agent" } as const;
export type PanelActor = (typeof PanelActor)[keyof typeof PanelActor];

/** Kind of an event that is just a note (the default of `wa_panel_post`). */
export const NOTE_EVENT_KIND = "note";

export const PANEL_EVENT_KINDS = [
  "owner_message",
  "assistant_reply",
  "session_report",
  "session_question",
  "watch_alert",
  "approval_request",
  "panel_message",
  "note",
  "view_published",
  "other",
] as const;

/** Value of the `subjectId` filter that selects events not placed in any subject. */
export const NO_SUBJECT = "none";

/** Error codes of the panel (`{ error: { code, message } }`). */
export const PanelErrorCode = {
  Unauthorized: "unauthorized",
  Forbidden: "forbidden",
  NotFound: "not_found",
  InvalidInput: "invalid_input",
  DaemonUnavailable: "daemon_unavailable",
  Internal: "internal",
} as const;

export const panelErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

const id = z.string().min(1).max(128);
const actor = z.enum([PanelActor.Classifier, PanelActor.Owner, PanelActor.Agent]);
const sessionRef = z.object({ code: z.string(), name: z.string().nullable() });

export const panelHealthSchema = z.object({ ok: z.literal(true) });

export const panelSubjectSchema = z.object({
  id,
  title: z.string(),
  status: z.string(),
  state: z.enum([PanelSubjectState.Open, PanelSubjectState.Closed]),
  sessions: z.array(sessionRef),
  openPendingCount: z.number().int(),
  lastActivityAt: z.number().int(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  createdBy: actor,
});
export type PanelSubject = z.infer<typeof panelSubjectSchema>;

const panelPendingSchema = z.object({
  title: z.string(),
  status: z.enum(["open", "done"]),
  openedAt: z.number().int(),
  doneAt: z.number().int().nullable(),
  doneBy: actor.nullable(),
});

const panelEventSourceSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("whatsapp"), messageId: z.string(), seq: z.number().int() }),
  z.object({ type: z.literal("panel"), outgoingId: z.string() }),
  z.object({ type: z.literal("agent") }),
]);

export const panelEventSchema = z.object({
  id,
  subjectId: id.nullable(),
  kind: z.string(),
  at: z.number().int(),
  summary: z.string(),
  sessions: z.array(sessionRef),
  pending: panelPendingSchema.nullable(),
  source: panelEventSourceSchema,
  viewId: id.nullable(),
  createdBy: actor,
  createdAt: z.number().int(),
});
export type PanelEvent = z.infer<typeof panelEventSchema>;

export const panelViewSchema = z.object({
  id,
  subjectId: id.nullable(),
  title: z.string(),
  format: z.enum([PanelViewFormat.Markdown, PanelViewFormat.Html]),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type PanelView = z.infer<typeof panelViewSchema>;

export const subjectsResponseSchema = z.object({ subjects: z.array(panelSubjectSchema) });
export const subjectResponseSchema = z.object({ subject: panelSubjectSchema });
export const eventsResponseSchema = z.object({ events: z.array(panelEventSchema) });
export const eventResponseSchema = z.object({ event: panelEventSchema });
export const viewPublishResponseSchema = z.object({ view: panelViewSchema, event: panelEventSchema });
export const viewResponseSchema = z.object({ view: panelViewSchema });
