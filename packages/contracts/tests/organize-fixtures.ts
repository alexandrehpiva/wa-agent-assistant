import type { BatchResponse, BatchToolInput, Change, GroupView, Proposal, Subject } from "../src/index.js";

/** Fictional data only. */
export const group: GroupView = {
  id: "g_atlas",
  title: "Atlas project",
  description: null,
  color: "blue",
  order: 100,
  state: "active",
  locked: false,
  createdBy: "assistant",
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_010_000,
  version: 2,
  subjectCount: 3,
};

export const tombstone: Subject = {
  id: "s_dup",
  title: "Production change window",
  status: "",
  state: "merged",
  sessions: [],
  openPendingCount: 0,
  lastActivityAt: 1_700_000_100_000,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_100_000,
  createdBy: "classifier",
  groupId: null,
  locked: false,
  description: null,
  mergedInto: "s_tickets",
  version: 3,
};

export const change: Change = {
  id: "c1",
  op: "events_move",
  actor: "assistant",
  reason: "same production ticket, created twice",
  target: { kind: "subject", id: "s_tickets" },
  fields: ["events"],
  before: { moved: [{ eventId: "e1", subjectId: "s_dup", movedFrom: null }] },
  after: { subjectId: "s_tickets" },
  subjectIds: ["s_dup", "s_tickets"],
  groupIds: [],
  affectedEventIds: ["e1", "e2"],
  affectedEventCount: 2,
  batchId: "b1",
  causedBy: null,
  undoOf: null,
  undoneBy: null,
  proposalId: null,
  at: 1_700_000_200_000,
};

/** The batch of spec section 5.4, as the assistant sends it. */
export const batchExample: BatchToolInput = {
  reason: "same production ticket, created twice",
  dryRun: true,
  steps: [
    { tool: "events_move", input: { eventIds: ["e1", "e2"], toSubjectId: "s_tickets" } },
    {
      tool: "subject_edit",
      input: { subjectId: "s_tickets", field: "status", value: "Window approved; Saturday to confirm" },
      expectedVersion: 7,
    },
    { tool: "subject_redirect", input: { fromSubjectId: "s_dup", toSubjectId: "s_tickets" } },
  ],
};

/** The dry run answer of spec section 5.4. */
export const previewExample: BatchResponse = {
  dryRun: true,
  ok: true,
  batchId: null,
  steps: [
    {
      index: 0,
      tool: "events_move",
      status: "would_apply",
      effect: { movedEventIds: ["e1", "e2"] },
      error: null,
    },
    {
      index: 1,
      tool: "subject_edit",
      status: "would_apply",
      effect: { target: { kind: "subject", id: "s_tickets" }, fields: { status: { changed: true } } },
      error: null,
    },
    {
      index: 2,
      tool: "subject_redirect",
      status: "would_apply",
      effect: { target: { kind: "subject", id: "s_dup" }, repointed: [] },
      error: null,
    },
  ],
  totals: {
    subjects: [
      {
        id: "s_tickets",
        eventCount: 16,
        openPendingCount: 3,
        state: "open",
        groupId: "g_atlas",
        mergedInto: null,
      },
      {
        id: "s_dup",
        eventCount: 0,
        openPendingCount: 0,
        state: "merged",
        groupId: null,
        mergedInto: "s_tickets",
      },
    ],
    groups: [{ id: "g_atlas", subjectCount: 3 }],
  },
};

/** A dry run where the first step is refused (locked) and the rest are evaluated or skipped. */
export const refusedPreview: BatchResponse = {
  dryRun: true,
  ok: false,
  batchId: null,
  steps: [
    {
      index: 0,
      tool: "events_move",
      status: "refused",
      effect: null,
      error: { code: "locked", details: { targetKind: "subject", targetId: "s_tickets" } },
    },
    { index: 1, tool: "subject_redirect", status: "skipped", effect: null, error: null },
  ],
  totals: { subjects: [], groups: [] },
};

/** The same batch applied: real batch id and the change ids of each step. */
export const appliedBatch: BatchResponse = {
  ...previewExample,
  dryRun: false,
  batchId: "b1",
  steps: previewExample.steps.map((step, index) => ({
    ...step,
    status: "applied" as const,
    changeIds: [`c${index + 1}`],
  })),
};

export const proposal: Proposal = {
  id: "p1",
  title: "Merge the duplicate ticket",
  explanation: "Both subjects track the same production ticket.",
  steps: batchExample.steps,
  preview: previewExample,
  state: "pending",
  createdBy: "assistant",
  createdAt: 1_700_000_300_000,
  decidedAt: null,
  appliedBatchId: null,
};
