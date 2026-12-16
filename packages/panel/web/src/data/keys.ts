import type { EventFilter } from "../api/client.js";

/** Scope of an events query: a subject id, or `none` for events outside any subject. */
export const NO_SUBJECT_SCOPE = "none";

/** Scope of an events query across every subject (no subject filter); it is never a subject id. */
export const ALL_SUBJECTS_SCOPE = "all-subjects";

export const queryKeys = {
  health: "health",
  duty: (weeks: number) => `duty:${weeks}`,
  subjects: (state: "open" | "closed") => `subjects:${state}`,
  subject: (id: string) => `subject:${id}`,
  events: (scope: string, variant: EventFilter | "count") => `events:${scope}:${variant}`,
  groups: (state: "active" | "archived") => `groups:${state}`,
  /** The history of one subject or folder: the scope is `subject:<id>` or `group:<id>`. */
  changes: (scope: string) => `changes:${scope}`,
  undoPreview: (target: string) => `undo-preview:${target}`,
  /** The suggestions of the assistant by state (`pending`, `applied`, `rejected`). */
  proposals: (state: string) => `proposals:${state}`,
  views: (scope: string) => `views:${scope}`,
  view: (id: string) => `view:${id}`,
  message: (eventId: string) => `message:${eventId}`,
  /** What the panel holds about one pending item: detail, origin and history. */
  pendingContext: (eventId: string) => `pending-context:${eventId}`,
  /** The direct notifications of the assistant, newest first. */
  notifications: "notifications",
  /** What the daemon holds about one request that waits for the owner (read on demand, never stored by the panel). */
  ownerRequest: (key: string) => `owner-request:${key}`,
  settings: "settings",
  /** The panel's own values the screen applies at once (read without the assistant). */
  panelSettings: "settings:panel",
  settingsHistory: "settings:history",
} as const;

const SUBJECT_LISTS = "subjects:";
const SUBJECT_DETAILS = "subject:";
const EVENT_QUERIES = "events:";
const VIEW_LISTS = "views:";
const GROUP_LISTS = "groups:";
const CHANGE_QUERIES = "changes:";
const UNDO_PREVIEWS = "undo-preview:";
const PROPOSAL_QUERIES = "proposals:";
const PENDING_CONTEXTS = "pending-context:";
const OWNER_REQUESTS = "owner-request:";

export const isSubjectList = (id: string) => id.startsWith(SUBJECT_LISTS);
export const isSubjectDetail = (id: string) => id.startsWith(SUBJECT_DETAILS);
export const isEventQuery = (id: string) => id.startsWith(EVENT_QUERIES);
export const isViewList = (id: string) => id.startsWith(VIEW_LISTS);
export const isGroupList = (id: string) => id.startsWith(GROUP_LISTS);
export const isChangeQuery = (id: string) => id.startsWith(CHANGE_QUERIES);
export const isUndoPreview = (id: string) => id.startsWith(UNDO_PREVIEWS);
export const isProposalQuery = (id: string) => id.startsWith(PROPOSAL_QUERIES);
export const isPendingContext = (id: string) => id.startsWith(PENDING_CONTEXTS);

/** Everything an organization write can change on screen: lists, counts, history and what undo would do. */
export const isOrganizationQuery = (id: string) =>
  isSubjectList(id) ||
  isSubjectDetail(id) ||
  isEventQuery(id) ||
  isPendingContext(id) ||
  isGroupList(id) ||
  isChangeQuery(id) ||
  isUndoPreview(id);

/** A notice about a notification also changes the request it stands for (it was answered, expired or cancelled). */
export const isNotificationQuery = (id: string) =>
  id === queryKeys.notifications || id.startsWith(OWNER_REQUESTS);
