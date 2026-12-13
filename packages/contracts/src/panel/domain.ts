/**
 * Domain contract of the subjects panel: subjects, events (with an optional pending item), views and outgoing
 * messages, with their limits and enumerations. These are the strict, canonical shapes of what the panel stores and
 * serves; the tolerant shapes the assistant uses to read the panel are in `api.ts`.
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
  outgoingText: 4000,
} as const;

export const PANEL_EVENT_LIMIT = { default: 50, max: 200 } as const;
export const PANEL_SUBJECT_LIMIT = { default: 50, max: 200 } as const;

export const PanelSubjectState = { Open: "open", Closed: "closed" } as const;
export type PanelSubjectState = (typeof PanelSubjectState)[keyof typeof PanelSubjectState];

/** Filter of the event list by pending item. */
export const PanelEventFilter = {
  All: "all",
  PendingOpen: "pending_open",
  PendingDone: "pending_done",
} as const;
export type PanelEventFilter = (typeof PanelEventFilter)[keyof typeof PanelEventFilter];

export const PanelViewFormat = { Markdown: "markdown", Html: "html" } as const;
export type PanelViewFormat = (typeof PanelViewFormat)[keyof typeof PanelViewFormat];

/** Who wrote a record in the panel. Only `owner` is verified; the rest may carry third-party text. `classifier` is the AI classification of the self chat. */
export const PanelActor = { Classifier: "classifier", Owner: "owner", Agent: "agent" } as const;
export type PanelActor = (typeof PanelActor)[keyof typeof PanelActor];

/** What an event is about. Chosen by the classifier (or the writer of the event); `other` when nothing fits. */
export const PanelEventKind = {
  OwnerMessage: "owner_message",
  AssistantReply: "assistant_reply",
  SessionReport: "session_report",
  SessionQuestion: "session_question",
  WatchAlert: "watch_alert",
  ApprovalRequest: "approval_request",
  PanelMessage: "panel_message",
  Note: "note",
  ViewPublished: "view_published",
  Other: "other",
} as const;
export type PanelEventKind = (typeof PanelEventKind)[keyof typeof PanelEventKind];
export const PANEL_EVENT_KINDS = Object.values(PanelEventKind) as [PanelEventKind, ...PanelEventKind[]];

/** Kind of an event that is just a note (the default of `wa_panel_post`). */
export const NOTE_EVENT_KIND = PanelEventKind.Note;

/** Value of the `subjectId` filter that selects events not placed in any subject. */
export const NO_SUBJECT = "none";

export const PanelPendingStatus = { Open: "open", Done: "done" } as const;
export type PanelPendingStatus = (typeof PanelPendingStatus)[keyof typeof PanelPendingStatus];

export const PanelOutgoingStatus = { Accepted: "accepted", Refused: "refused", Failed: "failed" } as const;
export type PanelOutgoingStatus = (typeof PanelOutgoingStatus)[keyof typeof PanelOutgoingStatus];

export const actorSchema = z.enum([PanelActor.Classifier, PanelActor.Owner, PanelActor.Agent]);

export const sessionRefSchema = z.strictObject({
  code: z.string().trim().min(1).max(PANEL_LIMITS.sessionCode),
  name: z.string().trim().max(PANEL_LIMITS.sessionName).nullable(),
});
export type SessionRef = z.infer<typeof sessionRefSchema>;

export const subjectSchema = z.strictObject({
  id: z.string(),
  title: z.string().min(1).max(PANEL_LIMITS.subjectTitle),
  /** Current situation in one or two sentences, in the configured language. */
  status: z.string().max(PANEL_LIMITS.subjectStatus),
  state: z.enum([PanelSubjectState.Open, PanelSubjectState.Closed]),
  sessions: z.array(sessionRefSchema),
  openPendingCount: z.number().int().min(0),
  /** Epoch ms of the most recent event (or creation). Drives the ordering of the list. */
  lastActivityAt: z.number().int(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  createdBy: actorSchema,
});
export type Subject = z.infer<typeof subjectSchema>;

export const pendingSchema = z.strictObject({
  title: z.string().min(1).max(PANEL_LIMITS.pendingTitle),
  status: z.enum([PanelPendingStatus.Open, PanelPendingStatus.Done]),
  openedAt: z.number().int(),
  doneAt: z.number().int().nullable(),
  doneBy: actorSchema.nullable(),
});
export type Pending = z.infer<typeof pendingSchema>;

/** Where an event came from. A WhatsApp event points at the message; its body is fetched on demand, never stored. */
export const eventSourceSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("whatsapp"), messageId: z.string(), seq: z.number().int() }),
  z.strictObject({ type: z.literal("panel"), outgoingId: z.string() }),
  z.strictObject({ type: z.literal("agent") }),
]);
export type EventSource = z.infer<typeof eventSourceSchema>;

export const eventSchema = z.strictObject({
  id: z.string(),
  /** `null` = not placed in any subject yet. */
  subjectId: z.string().nullable(),
  kind: z.enum(PANEL_EVENT_KINDS),
  /** When it happened (message timestamp for WhatsApp events). Drives the ordering inside a subject. */
  at: z.number().int(),
  summary: z.string().min(1).max(PANEL_LIMITS.eventSummary),
  sessions: z.array(sessionRefSchema),
  pending: pendingSchema.nullable(),
  source: eventSourceSchema,
  /** Id of a view, when kind is `view_published`. */
  viewId: z.string().nullable(),
  createdBy: actorSchema,
  createdAt: z.number().int(),
});
export type EventRecord = z.infer<typeof eventSchema>;

export const viewSchema = z.strictObject({
  id: z.string(),
  subjectId: z.string().nullable(),
  title: z.string().min(1).max(PANEL_LIMITS.viewTitle),
  format: z.enum([PanelViewFormat.Markdown, PanelViewFormat.Html]),
  body: z.string().max(PANEL_LIMITS.viewBody),
  createdBy: z.enum([PanelActor.Owner, PanelActor.Agent]),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type View = z.infer<typeof viewSchema>;

/** A message the owner sent to the assistant from the panel. */
export const outgoingSchema = z.strictObject({
  id: z.string(),
  subjectId: z.string().nullable(),
  text: z.string().min(1).max(PANEL_LIMITS.outgoingText),
  status: z.enum([PanelOutgoingStatus.Accepted, PanelOutgoingStatus.Refused, PanelOutgoingStatus.Failed]),
  /** Reason given by the daemon when refused or failed, in plain words. */
  reason: z.string().nullable(),
  runId: z.string().nullable(),
  createdAt: z.number().int(),
});
export type Outgoing = z.infer<typeof outgoingSchema>;
