import type { EventFilter } from "../api/client.js";

/** Scope of an events query: a subject id, or `none` for events outside any subject. */
export const NO_SUBJECT_SCOPE = "none";

export const queryKeys = {
  health: "health",
  subjects: (state: "open" | "closed") => `subjects:${state}`,
  subject: (id: string) => `subject:${id}`,
  events: (scope: string, variant: EventFilter | "count") => `events:${scope}:${variant}`,
  views: (scope: string) => `views:${scope}`,
  view: (id: string) => `view:${id}`,
  message: (eventId: string) => `message:${eventId}`,
  settings: "settings",
  settingsHistory: "settings:history",
} as const;

const SUBJECT_LISTS = "subjects:";
const SUBJECT_DETAILS = "subject:";
const EVENT_QUERIES = "events:";
const VIEW_LISTS = "views:";

export const isSubjectList = (id: string) => id.startsWith(SUBJECT_LISTS);
export const isSubjectDetail = (id: string) => id.startsWith(SUBJECT_DETAILS);
export const isEventQuery = (id: string) => id.startsWith(EVENT_QUERIES);
export const isViewList = (id: string) => id.startsWith(VIEW_LISTS);
