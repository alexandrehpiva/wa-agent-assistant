/**
 * HTTP API contract between the server and the web UI (and the assistant adapter for `/api/agent/*`).
 * All paths are under the panel origin `http://127.0.0.1:<port>`. JSON bodies; errors are
 * `{ error: { code, message } }` with codes below. Frozen for v1.
 *
 * The schemas and types are defined in `@wa-agent/contracts` (shared with the assistant); this module re-exports them.
 *
 * Auth (ADR 0004): `owner` = cookie `wa_panel_session` (+ same Origin on writes); `agent` = `Authorization: Bearer`.
 *
 * | Method | Path                                | Auth          | Body / query                                   | Response                         |
 * |--------|-------------------------------------|---------------|------------------------------------------------|----------------------------------|
 * | GET    | /api/health                         | none          |                                                | HealthResponse                   |
 * | GET    | /api/health/duty                    | owner         | ?weeks= (1..26, default 4)                     | DutyResponse                     |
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

export type {
  ApiError,
  AskResponse,
  DutyResponse,
  DutyWeek,
  HealthResponse,
  MessageView,
  PanelErrorCode as ApiErrorCode,
  PendingRefInput,
} from "@wa-agent/contracts";
export {
  agentEventBodySchema,
  askBodySchema,
  batchBodySchema,
  changesQuerySchema,
  compareQuerySchema,
  eventFilterSchema,
  eventMoveBodySchema,
  eventsQuerySchema,
  groupCreateBodySchema,
  groupPatchBodySchema,
  groupsQuerySchema,
  organizeStepBodySchemas,
  PANEL_ERROR_CODES as API_ERROR_CODES,
  pendingRefInputSchema,
  proposalApplyBodySchema,
  proposalsQuerySchema,
  proposeInputSchema,
  STREAM_EVENT,
  similarQuerySchema,
  subjectPatchSchema,
  subjectsQuerySchema,
  undoBodySchema,
  viewBodySchema,
  viewUpdateSchema,
} from "@wa-agent/contracts";
