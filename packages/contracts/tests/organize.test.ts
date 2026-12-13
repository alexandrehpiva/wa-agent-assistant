import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  apiErrorSchema,
  batchBodySchema,
  batchResponseSchema,
  batchToolInputSchema,
  changeSchema,
  changesQuerySchema,
  changesResponseSchema,
  changesToolInputSchema,
  changeViewSchema,
  compareResponseSchema,
  compareToolInputSchema,
  EVENT_DEFAULTS,
  eventMoveBodySchema,
  eventSchema,
  eventsMoveResponseSchema,
  eventsQuerySchema,
  eventsResponseSchema,
  eventsToolInputSchema,
  findSimilarToolInputSchema,
  groupCreateBodySchema,
  groupPatchBodySchema,
  groupSchema,
  groupsResponseSchema,
  groupsToolInputSchema,
  groupViewSchema,
  groupWriteResponseSchema,
  healthResponseSchema,
  organizeStepBodySchemas,
  organizeToolInputSchemas,
  organizeWriteResponseSchema,
  panelChangeSchema,
  panelChangesResponseSchema,
  panelEventSchema,
  panelGroupsResponseSchema,
  panelSubjectSchema,
  proposalApplyBodySchema,
  proposalSchema,
  proposalsResponseSchema,
  proposeInputSchema,
  proposeToolResponseSchema,
  SUBJECT_DEFAULTS,
  similarResponseSchema,
  subjectDetailSchema,
  subjectGetToolInputSchema,
  subjectPatchResponseSchema,
  subjectPatchSchema,
  subjectRedirectResponseSchema,
  subjectSchema,
  subjectsQuerySchema,
  subjectsResponseSchema,
  subjectsToolInputSchema,
  typedApiErrorSchema,
  undoBodySchema,
  undoResponseSchema,
  undoToolInputSchema,
} from "../src/index.js";
import { event, subject } from "./fixtures.js";
import {
  appliedBatch,
  batchExample,
  change,
  group,
  previewExample,
  proposal,
  refusedPreview,
  tombstone,
} from "./organize-fixtures.js";
import { roundTrip } from "./round-trip.js";

const changeView = { ...change, undone: false };

type Case = [name: string, schema: z.ZodType, input: unknown, expected?: unknown];

const cases: Case[] = [
  // Records.
  ["groupSchema", groupSchema, (({ subjectCount: _c, ...rest }) => rest)(group)],
  ["groupViewSchema", groupViewSchema, group],
  ["subjectSchema (tombstone)", subjectSchema, tombstone],
  ["changeSchema", changeSchema, change],
  ["changeViewSchema", changeViewSchema, changeView],
  ["proposalSchema", proposalSchema, proposal],
  // Batch, preview and answers (spec 5.4).
  ["batchToolInputSchema (spec example)", batchToolInputSchema, batchExample],
  ["batchBodySchema (owner, no reason)", batchBodySchema, { steps: batchExample.steps }],
  ["batchResponseSchema (dry run, spec example)", batchResponseSchema, previewExample],
  ["batchResponseSchema (refused and skipped)", batchResponseSchema, refusedPreview],
  ["batchResponseSchema (applied)", batchResponseSchema, appliedBatch],
  [
    "batch with refs",
    batchToolInputSchema,
    {
      reason: "group the two neighbors",
      steps: [
        { tool: "group_create", input: { title: "Atlas project" }, as: "g" },
        { tool: "subject_move", input: { subjectId: "s1", groupId: { ref: "g" } } },
        { tool: "subject_move", input: { subjectId: "s2", groupId: { ref: "g" } } },
        { tool: "events_move", input: { eventIds: ["e1"], toSubjectId: "s1" } },
      ],
    },
  ],
  ["undoToolInputSchema (change)", undoToolInputSchema, { changeId: "c1", reason: "wrong subject" }],
  ["undoToolInputSchema (batch)", undoToolInputSchema, { batchId: "b1" }],
  ["undoBodySchema (dry run)", undoBodySchema, { batchId: "b1", dryRun: true }],
  ["undoResponseSchema (done)", undoResponseSchema, { undoChangeIds: ["u1"], revertedChangeIds: ["c1"] }],
  [
    "undoResponseSchema (blocked preview)",
    undoResponseSchema,
    {
      ok: false,
      blockedBy: [{ changeId: "c2", op: "subject_rename", targetKind: "subject", targetId: "s1" }],
    },
  ],
  [
    "proposeInputSchema",
    proposeInputSchema,
    { title: "Merge", explanation: "Same ticket", steps: batchExample.steps },
  ],
  ["proposeToolResponseSchema", proposeToolResponseSchema, { proposalId: "p1", preview: previewExample }],
  ["proposalApplyBodySchema", proposalApplyBodySchema, { skipSteps: [1] }],
  [
    "organizeWriteResponseSchema",
    organizeWriteResponseSchema,
    { changeId: "c1", target: { kind: "group", id: "g1", version: 1 } },
  ],
  [
    "eventsMoveResponseSchema",
    eventsMoveResponseSchema,
    {
      changeId: "c1",
      target: { kind: "subject", id: "none", version: null },
      movedEventIds: ["e1"],
      subjects: [{ id: "s1", eventCount: 3, openPendingCount: 1 }],
    },
  ],
  [
    "subjectRedirectResponseSchema",
    subjectRedirectResponseSchema,
    { changeId: "c3", target: { kind: "subject", id: "s_dup", version: 4 }, repointed: ["s_old"] },
  ],
  // Tool inputs.
  [
    "subjectsToolInputSchema",
    subjectsToolInputSchema,
    { state: "merged", groupId: "none", includeRedirects: true, limit: 10 },
  ],
  [
    "eventsToolInputSchema",
    eventsToolInputSchema,
    { subjectId: "s1", kinds: ["note", "session_report"], from: 1, to: 2, limit: 5 },
  ],
  ["subjectGetToolInputSchema", subjectGetToolInputSchema, { subjectId: "s1" }],
  ["groupsToolInputSchema", groupsToolInputSchema, { state: "archived" }],
  ["compareToolInputSchema", compareToolInputSchema, { subjectIdA: "a", subjectIdB: "b" }],
  ["findSimilarToolInputSchema (subject)", findSimilarToolInputSchema, { subjectId: "s1", limit: 3 }],
  ["findSimilarToolInputSchema (text)", findSimilarToolInputSchema, { text: "Production tickets" }],
  ["changesToolInputSchema", changesToolInputSchema, { actor: "assistant", since: 1, includeUndone: false }],
  // Routes.
  ["groupCreateBodySchema", groupCreateBodySchema, { title: "Atlas", color: "teal" }],
  ["groupPatchBodySchema (locked)", groupPatchBodySchema, { field: "locked", value: true }],
  [
    "groupPatchBodySchema (state)",
    groupPatchBodySchema,
    { field: "state", value: "active", expectedVersion: 2 },
  ],
  ["groupWriteResponseSchema", groupWriteResponseSchema, { group, change: changeView }],
  ["groupsResponseSchema", groupsResponseSchema, { groups: [group] }],
  [
    "panelGroupsResponseSchema",
    panelGroupsResponseSchema,
    { groups: [group] },
    // The assistant reads what it needs; when the folder was created or changed is dropped, who created it is kept.
    { groups: [(({ createdAt: _a, updatedAt: _u, ...rest }) => rest)(group)] },
  ],
  [
    "subjectPatchSchema (organization fields)",
    subjectPatchSchema,
    {
      title: "T",
      status: "S",
      description: null,
      groupId: null,
      locked: true,
      expectedVersion: 4,
      reason: "r",
    },
  ],
  ["subjectPatchResponseSchema", subjectPatchResponseSchema, { subject, changes: [changeView] }],
  ["eventMoveBodySchema", eventMoveBodySchema, { subjectId: null }],
  [
    "subjectDetailSchema",
    subjectDetailSchema,
    {
      subject,
      group: { id: "g_atlas", title: "Atlas project" },
      sessions: [{ code: "abc123", name: null }],
      eventCounts: { byKind: { note: 2 }, total: 2, pendingOpen: 1, pendingDone: 0 },
      firstActivityAt: 1_700_000_000_000,
      lastActivityAt: 1_700_000_100_000,
      tombstones: ["s_dup"],
      version: 1,
      locked: false,
    },
  ],
  [
    "compareResponseSchema",
    compareResponseSchema,
    (() => {
      const side = {
        id: "s1",
        title: "T",
        status: "S",
        groupId: null,
        state: "open",
        locked: false,
        sessions: ["abc"],
        eventCountsByKind: { note: 1 },
        pendingOpen: 0,
        firstActivityAt: null,
        lastActivityAt: 1,
      };
      return {
        a: side,
        b: { ...side, id: "s2" },
        shared: {
          sessions: ["abc"],
          sessionsOnlyA: [],
          sessionsOnlyB: [],
          activityOverlapMs: 0,
          gapMs: 5,
          sharedSourceMessageIds: ["m1"],
        },
      };
    })(),
  ],
  [
    "similarResponseSchema",
    similarResponseSchema,
    {
      candidates: [
        {
          subjectId: "s1",
          title: "T",
          signals: { titleTokenOverlap: 0.5, sharedSessions: ["abc"], activityOverlapMs: 0, gapMs: 3 },
        },
        { subjectId: "s2", title: "T2", signals: { titleTokenOverlap: 0.3 } },
      ],
    },
  ],
  ["changesResponseSchema", changesResponseSchema, { changes: [changeView] }],
  ["panelChangesResponseSchema", panelChangesResponseSchema, { changes: [changeView] }],
  ["proposalsResponseSchema", proposalsResponseSchema, { proposals: [proposal] }],
  ["subjectsResponseSchema (organized subject)", subjectsResponseSchema, { subjects: [tombstone] }],
  [
    "eventsResponseSchema (followed tombstone)",
    eventsResponseSchema,
    { events: [event], subject, redirectedFrom: "s_dup" },
  ],
  [
    "healthResponseSchema (with contractVersion)",
    healthResponseSchema,
    {
      ok: true,
      version: "0.4.0",
      contractVersion: "0.4.0",
      daemon: { reachable: true, state: "ready" },
      ingest: { lastSeq: 41, lastBatchAt: 1, lastError: null, backfilled: true },
    },
  ],
  // Queries (strings on the wire).
  [
    "subjectsQuerySchema",
    subjectsQuerySchema,
    { state: "merged", groupId: "none", includeRedirects: "true", limit: "20" },
    { state: "merged", groupId: "none", includeRedirects: "true", limit: 20 },
  ],
  [
    "eventsQuerySchema",
    eventsQuerySchema,
    { subjectId: "s1", kinds: "note,other", from: "1", to: "2" },
    { subjectId: "s1", kinds: "note,other", from: 1, to: 2 },
  ],
  [
    "changesQuerySchema",
    changesQuerySchema,
    { actor: "owner", includeUndone: "false", limit: "10" },
    { actor: "owner", includeUndone: "false", limit: 10 },
  ],
  // Bus.
  ["panelChangeSchema (group)", panelChangeSchema, { type: "group", groupId: "g1" }],
  ["panelChangeSchema (organize batch)", panelChangeSchema, { type: "organize", batchId: "b1" }],
  ["panelChangeSchema (organize change)", panelChangeSchema, { type: "organize", changeId: "c1" }],
  ["panelChangeSchema (proposal)", panelChangeSchema, { type: "proposal", proposalId: "p1" }],
  ["panelChangeSchema (event)", panelChangeSchema, { type: "event", eventId: "e1", subjectId: null }],
  ["panelChangeSchema (ingest)", panelChangeSchema, { type: "ingest" }],
];

describe("organization contract: round trip", () => {
  it.each(cases)(
    "Given a valid %s value, When it crosses JSON, Then it parses to the expected value",
    (_n, schema, value, expected) => {
      expect(roundTrip(schema, value)).toEqual(expected ?? value);
    },
  );

  it("Given a query with numbers as strings, When parsed, Then the numbers are read as numbers", () => {
    expect(subjectsQuerySchema.parse({ limit: "20" }).limit).toBe(20);
    expect(eventsQuerySchema.parse({ from: "5" }).from).toBe(5);
    expect(changesQuerySchema.parse({ limit: "9" }).limit).toBe(9);
  });

  it("Given a spec batch example, When parsed as a body, Then the same steps are kept", () => {
    expect(batchBodySchema.parse({ steps: batchExample.steps, dryRun: true }).steps).toEqual(
      batchExample.steps,
    );
  });
});

describe("organization contract: legacy documents and tolerant readers", () => {
  it("Given a subject stored before panel v2, When the defaults are applied, Then it is a valid subject", () => {
    const { groupId: _g, locked: _l, description: _d, mergedInto: _m, version: _v, ...old } = subject;
    expect(subjectSchema.safeParse(old).success).toBe(false);
    expect(subjectSchema.safeParse({ ...old, ...SUBJECT_DEFAULTS }).success).toBe(true);
  });

  it("Given an event stored before panel v2, When the defaults are applied, Then it is a valid event", () => {
    const { movedFrom: _m, ...old } = event;
    expect(eventSchema.safeParse(old).success).toBe(false);
    expect(eventSchema.safeParse({ ...old, ...EVENT_DEFAULTS }).success).toBe(true);
  });

  it("Given a subject from an older panel, When the assistant reads it, Then the new fields take their defaults", () => {
    const { groupId: _g, locked: _l, description: _d, mergedInto: _m, version: _v, ...old } = subject;
    expect(panelSubjectSchema.parse(old)).toEqual({ ...old, ...SUBJECT_DEFAULTS });
    const { movedFrom: _f, ...oldEvent } = event;
    expect(panelEventSchema.parse(oldEvent).movedFrom).toBeNull();
  });

  it("Given a subject from a newer panel, When the assistant reads it, Then an unknown state and field do not break it", () => {
    expect(
      panelChangesResponseSchema.parse({
        changes: [{ ...changeView, op: "future_op", actor: "future", extra: 1 }],
      }).changes[0]?.op,
    ).toBe("future_op");
    expect(
      panelGroupsResponseSchema.parse({ groups: [{ ...group, color: "pink", extra: 1 }] }).groups[0]?.color,
    ).toBe("pink");
  });
});

describe("organization contract: what is refused", () => {
  const steps = (n: number) =>
    Array.from({ length: n }, (_v, i) => ({
      tool: "subject_rename",
      input: { subjectId: `s${i}`, title: "T" },
    }));

  it("Given a batch of 51 steps, When parsed, Then it is refused; 50 and 1 are accepted, 0 is refused", () => {
    expect(batchToolInputSchema.safeParse({ reason: "r", steps: steps(51) }).success).toBe(false);
    expect(batchToolInputSchema.safeParse({ reason: "r", steps: steps(50) }).success).toBe(true);
    expect(batchToolInputSchema.safeParse({ reason: "r", steps: steps(1) }).success).toBe(true);
    expect(batchToolInputSchema.safeParse({ reason: "r", steps: [] }).success).toBe(false);
    expect(proposeInputSchema.safeParse({ title: "t", explanation: "e", steps: steps(51) }).success).toBe(
      false,
    );
  });

  it("Given a reason outside 1 to 200, When parsed as a tool input, Then it is refused", () => {
    const input = { subjectId: "s1", title: "T" };
    const schema = organizeToolInputSchemas.subject_rename;
    expect(schema.safeParse({ ...input, reason: "x".repeat(200) }).success).toBe(true);
    expect(schema.safeParse({ ...input, reason: "x".repeat(201) }).success).toBe(false);
    expect(schema.safeParse({ ...input, reason: "" }).success).toBe(false);
    expect(schema.safeParse({ ...input, reason: "   " }).success).toBe(false);
    expect(schema.safeParse(input).success).toBe(false);
    expect(batchToolInputSchema.safeParse({ steps: steps(1) }).success).toBe(false);
    expect(batchToolInputSchema.safeParse({ steps: steps(1), reason: "x".repeat(201) }).success).toBe(false);
  });

  it("Given an owner body, When it has no reason, Then it is accepted (the server requires it for the agent token)", () => {
    expect(organizeStepBodySchemas.subject_rename.safeParse({ subjectId: "s1", title: "T" }).success).toBe(
      true,
    );
    expect(batchBodySchema.safeParse({ steps: steps(1) }).success).toBe(true);
    expect(
      organizeStepBodySchemas.subject_rename.safeParse({
        subjectId: "s1",
        title: "T",
        reason: "x".repeat(201),
      }).success,
    ).toBe(false);
  });

  it("Given a ref or an alias with a bad format, When parsed, Then it is refused", () => {
    const withRef = (ref: unknown) => ({
      reason: "r",
      steps: [{ tool: "subject_move", input: { subjectId: "s1", groupId: { ref } } }],
    });
    expect(batchToolInputSchema.safeParse(withRef("g")).success).toBe(true);
    expect(batchToolInputSchema.safeParse(withRef("")).success).toBe(false);
    expect(batchToolInputSchema.safeParse(withRef("x".repeat(41))).success).toBe(false);
    expect(batchToolInputSchema.safeParse(withRef(3)).success).toBe(false);
    expect(
      batchToolInputSchema.safeParse({
        reason: "r",
        steps: [{ tool: "subject_move", input: { subjectId: "s1", groupId: { ref: "g", extra: 1 } } }],
      }).success,
    ).toBe(false);
    const withAlias = (as: string) => ({
      reason: "r",
      steps: [{ tool: "group_create", input: { title: "G" }, as }],
    });
    expect(batchToolInputSchema.safeParse(withAlias("x".repeat(40))).success).toBe(true);
    expect(batchToolInputSchema.safeParse(withAlias("x".repeat(41))).success).toBe(false);
    expect(batchToolInputSchema.safeParse(withAlias("")).success).toBe(false);
  });

  it("Given a ref where an event id is expected, When parsed, Then it is refused (only folder and subject ids can be refs)", () => {
    const stepWith = (tool: string, input: unknown) => ({ reason: "r", steps: [{ tool, input }] });
    expect(
      batchToolInputSchema.safeParse(stepWith("pending_rename", { eventId: { ref: "e" }, title: "T" }))
        .success,
    ).toBe(false);
    expect(
      batchToolInputSchema.safeParse(stepWith("events_move", { eventIds: [{ ref: "e" }], toSubjectId: "s1" }))
        .success,
    ).toBe(false);
    expect(
      batchToolInputSchema.safeParse(stepWith("events_move", { eventIds: ["e1"], toSubjectId: { ref: "s" } }))
        .success,
    ).toBe(true);
    // A tool call outside a batch takes plain ids only.
    expect(
      organizeToolInputSchemas.subject_move.safeParse({ subjectId: "s1", groupId: { ref: "g" }, reason: "r" })
        .success,
    ).toBe(false);
  });

  it("Given a step of a tool that is not a step, When parsed, Then it is refused", () => {
    for (const tool of ["undo", "batch", "pending_resolve", "subject_delete", "repoint"]) {
      expect(batchToolInputSchema.safeParse({ reason: "r", steps: [{ tool, input: {} }] }).success).toBe(
        false,
      );
    }
  });

  it("Given a step with reason or expectedVersion inside its input, When parsed, Then it is refused", () => {
    const bad = {
      reason: "r",
      steps: [{ tool: "subject_rename", input: { subjectId: "s", title: "T", reason: "again" } }],
    };
    expect(batchToolInputSchema.safeParse(bad).success).toBe(false);
    const bad2 = {
      reason: "r",
      steps: [{ tool: "subject_rename", input: { subjectId: "s", title: "T", expectedVersion: 1 } }],
    };
    expect(batchToolInputSchema.safeParse(bad2).success).toBe(false);
  });

  it("Given expectedVersion 0 or a decimal, When parsed, Then it is refused", () => {
    const base = { subjectId: "s1", title: "T", reason: "r" };
    expect(organizeToolInputSchemas.subject_rename.safeParse({ ...base, expectedVersion: 1 }).success).toBe(
      true,
    );
    expect(organizeToolInputSchemas.subject_rename.safeParse({ ...base, expectedVersion: 0 }).success).toBe(
      false,
    );
    expect(organizeToolInputSchemas.subject_rename.safeParse({ ...base, expectedVersion: 1.5 }).success).toBe(
      false,
    );
  });

  it("Given events_move with 51 ids, none, or duplicates, When parsed, Then it is refused", () => {
    const move = (eventIds: string[]) =>
      organizeToolInputSchemas.events_move.safeParse({ eventIds, toSubjectId: null, reason: "r" }).success;
    expect(move(Array.from({ length: 50 }, (_v, i) => `e${i}`))).toBe(true);
    expect(move(Array.from({ length: 51 }, (_v, i) => `e${i}`))).toBe(false);
    expect(move([])).toBe(false);
    expect(move(["e1", "e1"])).toBe(false);
  });

  it("Given a field and a value that do not match, When parsed, Then it is refused", () => {
    const edit = (input: unknown) =>
      organizeToolInputSchemas.group_edit.safeParse({ groupId: "g", reason: "r", ...(input as object) })
        .success;
    expect(edit({ field: "title", value: "T" })).toBe(true);
    expect(edit({ field: "title", value: null })).toBe(false);
    expect(edit({ field: "description", value: null })).toBe(true);
    expect(edit({ field: "color", value: "pink" })).toBe(false);
    expect(edit({ field: "order", value: "3" })).toBe(false);
    expect(edit({ field: "order", value: 1_000_001 })).toBe(false);
    expect(edit({ field: "order", value: 1_000_000 })).toBe(true);
    expect(edit({ field: "locked", value: true })).toBe(false);
    const subjectEdit = (input: unknown) =>
      organizeToolInputSchemas.subject_edit.safeParse({ subjectId: "s", reason: "r", ...(input as object) })
        .success;
    expect(subjectEdit({ field: "status", value: "x".repeat(600) })).toBe(true);
    expect(subjectEdit({ field: "status", value: "x".repeat(601) })).toBe(false);
    expect(subjectEdit({ field: "status", value: null })).toBe(false);
    expect(subjectEdit({ field: "description", value: null })).toBe(true);
  });

  it("Given a state that is not settable by hand, When parsed, Then it is refused", () => {
    const state = (value: string) =>
      organizeToolInputSchemas.subject_state.safeParse({ subjectId: "s", state: value, reason: "r" }).success;
    expect(state("closed")).toBe(true);
    expect(state("open")).toBe(true);
    expect(state("merged")).toBe(false);
    expect(state("archived")).toBe(false);
  });

  it("Given a title over its limit, When parsed, Then it is refused", () => {
    expect(
      organizeToolInputSchemas.group_create.safeParse({ title: "x".repeat(81), reason: "r" }).success,
    ).toBe(false);
    expect(
      organizeToolInputSchemas.group_create.safeParse({ title: "x".repeat(80), reason: "r" }).success,
    ).toBe(true);
    expect(
      organizeToolInputSchemas.subject_rename.safeParse({
        subjectId: "s",
        title: "x".repeat(121),
        reason: "r",
      }).success,
    ).toBe(false);
    expect(
      organizeToolInputSchemas.pending_rename.safeParse({ eventId: "e", title: "x".repeat(201), reason: "r" })
        .success,
    ).toBe(false);
    expect(
      organizeToolInputSchemas.session_link.safeParse({ subjectId: "s", code: "x".repeat(41), reason: "r" })
        .success,
    ).toBe(false);
  });

  it("Given undo or find_similar with both or none of the exclusive inputs, When parsed, Then it is refused", () => {
    expect(undoToolInputSchema.safeParse({ changeId: "c", batchId: "b" }).success).toBe(false);
    expect(undoToolInputSchema.safeParse({}).success).toBe(false);
    expect(undoToolInputSchema.safeParse({ changeId: "c", dryRun: true }).success).toBe(false);
    expect(undoBodySchema.safeParse({ changeId: "c", dryRun: true }).success).toBe(true);
    expect(findSimilarToolInputSchema.safeParse({ subjectId: "s", text: "t" }).success).toBe(false);
    expect(findSimilarToolInputSchema.safeParse({}).success).toBe(false);
    expect(findSimilarToolInputSchema.safeParse({ subjectId: "s", limit: 11 }).success).toBe(false);
  });

  it("Given an empty subject patch or one with only expectedVersion, When parsed, Then it is refused", () => {
    expect(subjectPatchSchema.safeParse({}).success).toBe(false);
    expect(subjectPatchSchema.safeParse({ expectedVersion: 2, reason: "r" }).success).toBe(false);
    expect(subjectPatchSchema.safeParse({ state: "merged" }).success).toBe(false);
    expect(subjectPatchSchema.safeParse({ locked: false }).success).toBe(true);
  });

  it("Given a merged subject without mergedInto, or mergedInto on an open one, When parsed, Then it is refused", () => {
    expect(subjectSchema.safeParse({ ...tombstone, mergedInto: null }).success).toBe(false);
    expect(subjectSchema.safeParse({ ...subject, mergedInto: "s2" }).success).toBe(false);
    expect(subjectSchema.safeParse({ ...subject, state: "archived" }).success).toBe(true);
    expect(subjectSchema.safeParse({ ...subject, version: 0 }).success).toBe(false);
  });

  it("Given a bus notice for organize with both or neither id, When parsed, Then it is refused", () => {
    expect(panelChangeSchema.safeParse({ type: "organize", batchId: "b", changeId: "c" }).success).toBe(
      false,
    );
    expect(panelChangeSchema.safeParse({ type: "organize" }).success).toBe(false);
  });

  it("Given a folder with a bad color, order or a classifier author, When parsed, Then it is refused", () => {
    const base = (({ subjectCount: _c, ...rest }) => rest)(group);
    expect(groupSchema.safeParse({ ...base, color: "pink" }).success).toBe(false);
    expect(groupSchema.safeParse({ ...base, order: -1 }).success).toBe(false);
    expect(groupSchema.safeParse({ ...base, createdBy: "classifier" }).success).toBe(false);
    expect(groupSchema.safeParse({ ...base, title: "" }).success).toBe(false);
    expect(groupSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
  });

  it("Given a change with more than 500 affected event ids, When parsed, Then it is refused", () => {
    const ids = Array.from({ length: 501 }, (_v, i) => `e${i}`);
    expect(
      changeSchema.safeParse({ ...change, affectedEventIds: ids, affectedEventCount: 501 }).success,
    ).toBe(false);
  });

  it("Given proposal apply with a skip index past the batch, When parsed, Then it is refused", () => {
    expect(proposalApplyBodySchema.safeParse({ skipSteps: [50] }).success).toBe(false);
    expect(proposalApplyBodySchema.safeParse({ skipSteps: [-1] }).success).toBe(false);
    expect(proposalApplyBodySchema.safeParse({}).success).toBe(true);
  });

  it("Given a group patch for a field the folder does not have, When parsed, Then it is refused", () => {
    expect(groupPatchBodySchema.safeParse({ field: "createdBy", value: "owner" }).success).toBe(false);
    expect(groupPatchBodySchema.safeParse({ field: "locked", value: "yes" }).success).toBe(false);
    expect(groupPatchBodySchema.safeParse({ field: "state", value: "deleted" }).success).toBe(false);
  });
});

describe("error envelope with typed details", () => {
  const ok = (error: unknown) => typedApiErrorSchema.safeParse({ error }).success;

  it.each([
    ["locked", { code: "locked", message: "m", details: { targetKind: "subject", targetId: "s1" } }],
    [
      "version_conflict",
      {
        code: "version_conflict",
        message: "m",
        details: { targetKind: "subject", targetId: "s1", expectedVersion: 4, currentVersion: 5 },
      },
    ],
    [
      "version_conflict (settings)",
      {
        code: "version_conflict",
        message: "m",
        details: {
          targetKind: "settings",
          targetId: "assistant",
          expectedVersion: "a1",
          currentVersion: "a2",
        },
      },
    ],
    [
      "rule_violation",
      {
        code: "rule_violation",
        message: "m",
        details: { rule: "group_not_empty", targetKind: "group", targetId: "g1" },
      },
    ],
    [
      "rule_violation (in a batch)",
      {
        code: "rule_violation",
        message: "m",
        details: { rule: "unknown_reference", stepIndex: 2, tool: "subject_move" },
      },
    ],
    [
      "undo_blocked",
      {
        code: "undo_blocked",
        message: "m",
        details: {
          blockedBy: [{ changeId: "c2", op: "subject_rename", targetKind: "subject", targetId: "s1" }],
        },
      },
    ],
    [
      "rate_limited",
      { code: "rate_limited", message: "m", details: { limit: 60, windowSec: 3600, retryAfterSec: 120 } },
    ],
    ["gate_denied", { code: "gate_denied", message: "m", details: { attemptsLeft: 2 } }],
    ["proposal_stale", { code: "proposal_stale", message: "m", details: { preview: refusedPreview } }],
    [
      "invalid_input (failed batch)",
      { code: "invalid_input", message: "m", details: { stepIndex: 2, tool: "events_move" } },
    ],
    ["not_found", { code: "not_found", message: "m" }],
    ["confirmation_expired", { code: "confirmation_expired", message: "m" }],
  ] as const)("Given a %s error, When parsed, Then it is accepted with its details", (_n, error) => {
    const parsed = roundTrip(typedApiErrorSchema, { error });
    expect(parsed.error).toEqual(error);
    expect(apiErrorSchema.safeParse({ error }).success).toBe(true);
  });

  it("Given codes whose details are missing or of another code, When parsed, Then they are refused", () => {
    expect(ok({ code: "locked", message: "m" })).toBe(false);
    expect(
      ok({ code: "rate_limited", message: "m", details: { targetKind: "subject", targetId: "s" } }),
    ).toBe(false);
    expect(ok({ code: "rule_violation", message: "m", details: { rule: "made_up" } })).toBe(false);
    expect(ok({ code: "undo_blocked", message: "m", details: { blockedBy: [{ changeId: "c" }] } })).toBe(
      false,
    );
    expect(ok({ code: "made_up", message: "m" })).toBe(false);
  });

  it("Given the nine rules of the spec, When listed, Then each is a rule code", () => {
    for (const rule of [
      "tombstone_not_empty",
      "destination_invalid",
      "group_not_empty",
      "group_archived",
      "subject_not_live",
      "no_change",
      "unknown_reference",
      "duplicate_alias",
      "undo_of_undo",
    ]) {
      expect(ok({ code: "rule_violation", message: "m", details: { rule } })).toBe(true);
    }
  });
});
