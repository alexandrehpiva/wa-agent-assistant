/**
 * HTTP API of the panel (routes under `/api`, JSON bodies, errors as `{ error: { code, message } }`): the request
 * bodies the panel validates and the responses it serves. Two readers use it:
 *
 * - the panel serves the strict records of `domain.ts` and validates request bodies with the schemas below;
 * - the assistant reads the responses with the tolerant schemas below (`panel*Schema`): unknown fields are dropped,
 *   limits are not re-checked and `kind` is any string, so a newer panel can add to a record without breaking an
 *   older assistant. The type checks at the end of this file make a field removed or renamed in the strict
 *   record stop compiling here, instead of failing at run time on the other side.
 */
import { z } from "zod";
import {
  type EventRecord,
  NOTE_EVENT_KIND,
  type Outgoing,
  PANEL_EVENT_KINDS,
  PANEL_LIMITS,
  PanelActor,
  PanelEventFilter,
  PanelSubjectState,
  PanelViewFormat,
  type Subject,
  sessionRefSchema,
  type View,
} from "./domain.js";

/** Error codes of the panel (`{ error: { code, message } }`). */
export const PanelErrorCode = {
  Unauthorized: "unauthorized",
  Forbidden: "forbidden",
  NotFound: "not_found",
  InvalidInput: "invalid_input",
  DaemonUnavailable: "daemon_unavailable",
  Internal: "internal",
} as const;
export type PanelErrorCode = (typeof PanelErrorCode)[keyof typeof PanelErrorCode];
export const PANEL_ERROR_CODES = Object.values(PanelErrorCode) as [PanelErrorCode, ...PanelErrorCode[]];

/** What the panel answers on an error. The message is free text for logs, not for the owner's screen. */
export const apiErrorSchema = z.object({
  error: z.object({ code: z.enum(PANEL_ERROR_CODES), message: z.string() }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;

/** Error shape the assistant reads: the code stays a plain string so an unknown code does not hide the message. */
export const panelErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

export const healthResponseSchema = z.object({
  ok: z.literal(true),
  version: z.string(),
  daemon: z.object({ reachable: z.boolean(), state: z.string().nullable() }),
  ingest: z.object({
    lastSeq: z.number().int().nullable(),
    lastBatchAt: z.number().int().nullable(),
    lastError: z.string().nullable(),
    backfilled: z.boolean(),
  }),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;
/** The assistant only needs to know the panel answers. */
export const panelHealthSchema = healthResponseSchema.pick({ ok: true });

export const eventFilterSchema = z.enum([
  PanelEventFilter.All,
  PanelEventFilter.PendingOpen,
  PanelEventFilter.PendingDone,
]);

/* ---------- request bodies (validated by the panel) ---------- */

export const subjectPatchSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(PANEL_LIMITS.subjectTitle).optional(),
    state: z.enum([PanelSubjectState.Open, PanelSubjectState.Closed]).optional(),
  })
  .refine((p) => p.title !== undefined || p.state !== undefined, "nothing to change");

export const askBodySchema = z.strictObject({
  text: z.string().trim().min(1).max(PANEL_LIMITS.outgoingText),
  subjectId: z.string().nullable().optional(),
});

/** What the assistant (agent token) may post: a note or a pending item, into a subject by id or by new title. */
export const agentEventBodySchema = z
  .strictObject({
    subjectId: z.string().optional(),
    newSubjectTitle: z.string().trim().min(1).max(PANEL_LIMITS.subjectTitle).optional(),
    kind: z.enum(PANEL_EVENT_KINDS).default(NOTE_EVENT_KIND),
    summary: z.string().trim().min(1).max(PANEL_LIMITS.eventSummary),
    pendingTitle: z.string().trim().min(1).max(PANEL_LIMITS.pendingTitle).optional(),
    sessions: z.array(sessionRefSchema).max(10).default([]),
    subjectStatus: z.string().trim().min(1).max(PANEL_LIMITS.subjectStatus).optional(),
  })
  .refine((b) => (b.subjectId === undefined) !== (b.newSubjectTitle === undefined), {
    message: "give exactly one of subjectId or newSubjectTitle",
  });

export const viewBodySchema = z.strictObject({
  subjectId: z.string().nullable().default(null),
  title: z.string().trim().min(1).max(PANEL_LIMITS.viewTitle),
  format: z.enum([PanelViewFormat.Markdown, PanelViewFormat.Html]),
  body: z.string().min(1).max(PANEL_LIMITS.viewBody),
});

export const viewUpdateSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(PANEL_LIMITS.viewTitle).optional(),
    body: z.string().min(1).max(PANEL_LIMITS.viewBody).optional(),
  })
  .refine((p) => p.title !== undefined || p.body !== undefined, "nothing to change");

/* ---------- responses read by the assistant (tolerant) ---------- */

const id = z.string().min(1).max(128);
const actor = z.enum([PanelActor.Classifier, PanelActor.Owner, PanelActor.Agent]);
const sessionRef = z.object({ code: z.string(), name: z.string().nullable() });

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

/* ---------- responses of the owner-only routes (types only: the panel web UI is the reader) ---------- */

/** One message of the self chat as the UI shows it on demand. `text` is untrusted: render as plain text. */
export interface MessageView {
  messageId: string;
  at: number;
  kind: string;
  text: string | null;
  /** True for the message the event points at. */
  focus: boolean;
}

export interface AskResponse {
  outgoing: Outgoing;
  event: EventRecord;
}

/** Name of the SSE event on `/api/stream`; its payload is the panel's change notice. */
export const STREAM_EVENT = "change";

/* ---------- compile-time checks: what the panel serves must be readable by the tolerant schemas ---------- */

type Assert<Served extends Read, Read> = Served;
export type CheckSubject = Assert<Subject, PanelSubject>;
export type CheckEvent = Assert<EventRecord, PanelEvent>;
// The list route leaves the body of a view out.
export type CheckView = Assert<Omit<View, "body">, PanelView>;
