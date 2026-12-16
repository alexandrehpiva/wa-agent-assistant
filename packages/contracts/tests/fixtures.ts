import type { EventRecord, Outgoing, Subject, View, WireMessage } from "../src/index.js";

/** Fictional data only. */
export const subject: Subject = {
  id: "subject-1",
  title: "Kitchen remodel",
  status: "Waiting for the quote",
  state: "open",
  sessions: [{ code: "abc123", name: "Test session" }],
  openPendingCount: 1,
  lastActivityAt: 1_700_000_100_000,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_100_000,
  createdBy: "classifier",
  groupId: null,
  locked: false,
  description: null,
  mergedInto: null,
  version: 1,
};

export const event: EventRecord = {
  id: "event-1",
  subjectId: "subject-1",
  kind: "owner_message",
  at: 1_700_000_050_000,
  summary: "Ana asked for the quote.",
  sessions: [{ code: "abc123", name: null }],
  pending: { title: "Answer Ana", status: "open", openedAt: 1_700_000_050_000, doneAt: null, doneBy: null },
  source: { type: "whatsapp", messageId: "msg-1", seq: 41 },
  viewId: null,
  movedFrom: null,
  createdBy: "classifier",
  createdAt: 1_700_000_060_000,
};

export const view: View = {
  id: "view-1",
  subjectId: null,
  title: "Quote comparison",
  format: "markdown",
  body: "# Quotes\n\n- A\n- B",
  createdBy: "agent",
  createdAt: 1_700_000_070_000,
  updatedAt: 1_700_000_070_000,
};

export const outgoing: Outgoing = {
  id: "out-1",
  subjectId: "subject-1",
  text: "What is left for the kitchen?",
  status: "accepted",
  reason: null,
  runId: "run-1",
  pendingRefs: [{ eventId: "event-1", title: "Answer Ana" }],
  createdAt: 1_700_000_080_000,
};

export const wireMessage: WireMessage = {
  id: "wamid-1",
  seq: 41,
  timestamp: 1_700_000_050,
  kind: "text",
  text: "hello",
  quotedMessageId: null,
  forwarded: false,
};
