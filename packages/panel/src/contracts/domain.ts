/**
 * Domain contract of the panel: subjects, events (with an optional pending item), views and outgoing messages.
 * Stable for v1; change it deliberately, since every layer depends on it. Every type has a zod schema so the HTTP layer,
 * the classifier output check and the store share one definition.
 */
import { z } from "zod";

export const LIMITS = {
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

export const SubjectState = { Open: "open", Closed: "closed" } as const;
export type SubjectState = (typeof SubjectState)[keyof typeof SubjectState];

/** Who wrote a record. `classifier` = the AI classification of the self chat. */
export const Actor = { Classifier: "classifier", Owner: "owner", Agent: "agent" } as const;
export type Actor = (typeof Actor)[keyof typeof Actor];

/** What an event is about. Chosen by the classifier (or the writer of the event); `other` when nothing fits. */
export const EventKind = {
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
export type EventKind = (typeof EventKind)[keyof typeof EventKind];
export const EVENT_KINDS = Object.values(EventKind) as [EventKind, ...EventKind[]];

export const PendingStatus = { Open: "open", Done: "done" } as const;
export type PendingStatus = (typeof PendingStatus)[keyof typeof PendingStatus];

export const sessionRefSchema = z.strictObject({
  code: z.string().trim().min(1).max(LIMITS.sessionCode),
  name: z.string().trim().max(LIMITS.sessionName).nullable(),
});
export type SessionRef = z.infer<typeof sessionRefSchema>;

export const subjectSchema = z.strictObject({
  id: z.string(),
  title: z.string().min(1).max(LIMITS.subjectTitle),
  /** Current situation in one or two sentences, in the configured language. */
  status: z.string().max(LIMITS.subjectStatus),
  state: z.enum([SubjectState.Open, SubjectState.Closed]),
  sessions: z.array(sessionRefSchema),
  openPendingCount: z.number().int().min(0),
  /** Epoch ms of the most recent event (or creation). Drives the ordering of the list. */
  lastActivityAt: z.number().int(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  createdBy: z.enum([Actor.Classifier, Actor.Owner, Actor.Agent]),
});
export type Subject = z.infer<typeof subjectSchema>;

export const pendingSchema = z.strictObject({
  title: z.string().min(1).max(LIMITS.pendingTitle),
  status: z.enum([PendingStatus.Open, PendingStatus.Done]),
  openedAt: z.number().int(),
  doneAt: z.number().int().nullable(),
  doneBy: z.enum([Actor.Classifier, Actor.Owner, Actor.Agent]).nullable(),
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
  /** `null` = not placed in any subject yet ("Sem assunto"). */
  subjectId: z.string().nullable(),
  kind: z.enum(EVENT_KINDS),
  /** When it happened (message timestamp for WhatsApp events). Drives the ordering inside a subject. */
  at: z.number().int(),
  summary: z.string().min(1).max(LIMITS.eventSummary),
  sessions: z.array(sessionRefSchema),
  pending: pendingSchema.nullable(),
  source: eventSourceSchema,
  /** Id of a view, when kind is `view_published`. */
  viewId: z.string().nullable(),
  createdBy: z.enum([Actor.Classifier, Actor.Owner, Actor.Agent]),
  createdAt: z.number().int(),
});
export type PanelEvent = z.infer<typeof eventSchema>;

export const ViewFormat = { Markdown: "markdown", Html: "html" } as const;
export type ViewFormat = (typeof ViewFormat)[keyof typeof ViewFormat];

export const viewSchema = z.strictObject({
  id: z.string(),
  subjectId: z.string().nullable(),
  title: z.string().min(1).max(LIMITS.viewTitle),
  format: z.enum([ViewFormat.Markdown, ViewFormat.Html]),
  body: z.string().max(LIMITS.viewBody),
  createdBy: z.enum([Actor.Owner, Actor.Agent]),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type View = z.infer<typeof viewSchema>;

export const OutgoingStatus = { Accepted: "accepted", Refused: "refused", Failed: "failed" } as const;
export type OutgoingStatus = (typeof OutgoingStatus)[keyof typeof OutgoingStatus];

/** A message the owner sent to the assistant from the panel. */
export const outgoingSchema = z.strictObject({
  id: z.string(),
  subjectId: z.string().nullable(),
  text: z.string().min(1).max(LIMITS.outgoingText),
  status: z.enum([OutgoingStatus.Accepted, OutgoingStatus.Refused, OutgoingStatus.Failed]),
  /** Reason given by the daemon when refused or failed, in plain words. */
  reason: z.string().nullable(),
  runId: z.string().nullable(),
  createdAt: z.number().int(),
});
export type Outgoing = z.infer<typeof outgoingSchema>;

/** A message of the owner's self chat, as the daemon returns it. `text` is untrusted data. */
export interface SelfChatMessage {
  messageId: string;
  seq: number;
  at: number;
  kind: string;
  text: string | null;
  quotedMessageId: string | null;
  forwarded: boolean;
}
