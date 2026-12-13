/**
 * HTTP API contract between the server and the web UI (and the assistant adapter for `/api/agent/*`).
 * All paths are under the panel origin `http://127.0.0.1:<port>`. JSON bodies; errors are
 * `{ error: { code, message } }` with codes below. Frozen for v1.
 *
 * Auth (ADR 0004): `owner` = cookie `wa_panel_session` (+ same Origin on writes); `agent` = `Authorization: Bearer`.
 *
 * | Method | Path                                | Auth          | Body / query                                   | Response                         |
 * |--------|-------------------------------------|---------------|------------------------------------------------|----------------------------------|
 * | GET    | /api/health                         | none          |                                                | HealthResponse                   |
 * | GET    | /auth?token=                        | none          | owner token                                    | sets cookie, 303 to /            |
 * | GET    | /api/subjects                       | owner, agent  | ?state=open|closed&limit=                      | { subjects: Subject[] }          |
 * | GET    | /api/subjects/:id                   | owner, agent  |                                                | { subject: Subject }             |
 * | PATCH  | /api/subjects/:id                   | owner         | SubjectPatch                                   | { subject: Subject }             |
 * | GET    | /api/events                         | owner, agent  | ?[subjectId=]&filter=&limit=&before=&beforeId= | { events: PanelEvent[] }         |
 * | POST   | /api/events/:id/resolve             | owner, agent  |                                                | { event: PanelEvent }            |
 * | POST   | /api/events/:id/reopen              | owner         |                                                | { event: PanelEvent }            |
 * | PATCH  | /api/events/:id                     | owner         | { subjectId: string | null }                   | { event: PanelEvent }            |
 * | GET    | /api/events/:id/message             | owner         | ?before=&after= (0..10)                        | { messages: MessageView[] }      |
 * | POST   | /api/assistant/messages             | owner         | AskBody                                        | { outgoing: Outgoing, event }    |
 * | POST   | /api/agent/events                   | agent         | AgentEventBody                                 | { event: PanelEvent }            |
 * | GET    | /api/views                          | owner, agent  | ?subjectId=<id>|none&limit=                    | { views: View[] } (body omitted) |
 * | GET    | /api/views/:id                      | owner, agent  |                                                | { view: View }                   |
 * | POST   | /api/views                          | owner, agent  | ViewBody                                       | { view: View, event }            |
 * | PUT    | /api/views/:id                      | owner, agent  | { title?, body? }                              | { view: View }                   |
 * | GET    | /views/:id/frame                    | owner         |                                                | text/html with sandbox CSP       |
 * | GET    | /api/stream                         | owner         |                                                | text/event-stream, event "change"|
 */
import { z } from "zod";
import {
  EVENT_KINDS,
  LIMITS,
  type Outgoing,
  type PanelEvent,
  SubjectState,
  sessionRefSchema,
  ViewFormat,
} from "./domain.js";

export const API_ERROR_CODES = [
  "unauthorized",
  "forbidden",
  "not_found",
  "invalid_input",
  "daemon_unavailable",
  "internal",
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export interface ApiError {
  error: { code: ApiErrorCode; message: string };
}

export interface HealthResponse {
  ok: true;
  version: string;
  daemon: { reachable: boolean; state: string | null };
  ingest: {
    lastSeq: number | null;
    lastBatchAt: number | null;
    lastError: string | null;
    backfilled: boolean;
  };
}

export const subjectPatchSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(LIMITS.subjectTitle).optional(),
    state: z.enum([SubjectState.Open, SubjectState.Closed]).optional(),
  })
  .refine((p) => p.title !== undefined || p.state !== undefined, "nothing to change");

export const eventFilterSchema = z.enum(["all", "pending_open", "pending_done"]);

export const askBodySchema = z.strictObject({
  text: z.string().trim().min(1).max(LIMITS.outgoingText),
  subjectId: z.string().nullable().optional(),
});

/** What the assistant (agent token) may post: a note or a pending item, into a subject by id or by new title. */
export const agentEventBodySchema = z
  .strictObject({
    subjectId: z.string().optional(),
    newSubjectTitle: z.string().trim().min(1).max(LIMITS.subjectTitle).optional(),
    kind: z.enum(EVENT_KINDS).default("note"),
    summary: z.string().trim().min(1).max(LIMITS.eventSummary),
    pendingTitle: z.string().trim().min(1).max(LIMITS.pendingTitle).optional(),
    sessions: z.array(sessionRefSchema).max(10).default([]),
    subjectStatus: z.string().trim().min(1).max(LIMITS.subjectStatus).optional(),
  })
  .refine((b) => (b.subjectId === undefined) !== (b.newSubjectTitle === undefined), {
    message: "give exactly one of subjectId or newSubjectTitle",
  });

export const viewBodySchema = z.strictObject({
  subjectId: z.string().nullable().default(null),
  title: z.string().trim().min(1).max(LIMITS.viewTitle),
  format: z.enum([ViewFormat.Markdown, ViewFormat.Html]),
  body: z.string().min(1).max(LIMITS.viewBody),
});

export const viewUpdateSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(LIMITS.viewTitle).optional(),
    body: z.string().min(1).max(LIMITS.viewBody).optional(),
  })
  .refine((p) => p.title !== undefined || p.body !== undefined, "nothing to change");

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
  event: PanelEvent;
}

/** SSE payload of the `change` event on `/api/stream` (same shape as the bus `Change`). */
export const STREAM_EVENT = "change";
