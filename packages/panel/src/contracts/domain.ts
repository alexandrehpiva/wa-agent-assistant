/**
 * Domain contract of the panel: subjects, events (with an optional pending item), views and outgoing messages.
 * The definitions live in `@wa-agent/contracts`, shared with the assistant; this module keeps the names the panel
 * has always used and holds only what is internal to the panel (the daemon's self chat message).
 */

export type {
  Change as ChangeRecord,
  ChangeTarget,
  ChangeView,
  EventRecord as PanelEvent,
  EventSource,
  Group,
  GroupView,
  MovedEvent,
  Outgoing,
  PanelGroupColor,
  Pending,
  PendingRef,
  SessionRef,
  Subject,
  View,
} from "@wa-agent/contracts";
export {
  AGENT_ACTOR_HEADER,
  AGENT_HEADER_ACTORS,
  ChangeOp,
  ChangeTargetKind,
  DEFAULT_GROUP_COLOR,
  EVENT_DEFAULTS,
  eventSchema,
  eventSourceSchema,
  NO_SUBJECT,
  NO_SUBJECT_TARGET,
  OrganizeActor,
  outgoingSchema,
  PANEL_EVENT_KINDS as EVENT_KINDS,
  PANEL_LIMITS as LIMITS,
  PanelActor as Actor,
  PanelEventKind as EventKind,
  PanelGroupState,
  PanelOutgoingStatus as OutgoingStatus,
  PanelPendingStatus as PendingStatus,
  PanelSubjectState as SubjectState,
  PanelViewFormat as ViewFormat,
  pendingRefSchema,
  pendingSchema,
  RuleCode,
  StepName,
  SUBJECT_DEFAULTS,
  sessionRefSchema,
  subjectSchema,
  viewSchema,
} from "@wa-agent/contracts";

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
