import { PANEL_LIMITS } from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import { makeEvent, makeSubject } from "../../test/fakes.js";
import { destination, source, sourceEvents } from "./fixtures.js";
import { buildMergePlan, destinationAfter, refusedSteps } from "./merge-plan.js";

const base = {
  source,
  destination,
  events: sourceEvents,
  excluded: new Set<string>(),
  status: destination.status,
};

describe("the steps of a merge", () => {
  it("Given nothing unchecked, When the plan is built, Then the events move, the missing session is linked and the source is redirected", () => {
    const plan = buildMergePlan(base);

    expect(plan.steps.map((step) => step.tool)).toEqual(["events_move", "session_link", "subject_redirect"]);
    expect(plan.steps[0]?.input).toEqual({ eventIds: ["e1", "e2", "e3", "e4"], toSubjectId: destination.id });
    expect(plan.steps[1]?.input).toEqual({ subjectId: destination.id, code: "a1b2c3d4", name: "Orçamento" });
    expect(plan.steps[2]?.input).toEqual({ fromSubjectId: source.id, toSubjectId: destination.id });
    expect(plan.redirects).toBe(true);
    expect(plan.movedOpenPending).toBe(2);
    expect(plan.keptCount).toBe(0);
  });

  it("Given a session the destination already has, When the plan is built, Then it is not linked again", () => {
    const withSession = makeSubject({ ...destination, sessions: [{ code: "a1b2c3d4", name: "Orçamento" }] });

    const plan = buildMergePlan({ ...base, destination: withSession });

    expect(plan.steps.map((step) => step.tool)).toEqual(["events_move", "subject_redirect"]);
    expect(plan.sessionsToLink).toEqual([]);
  });

  it("Given two events unchecked, When the plan is built, Then only the others move and there is no redirect and no session link", () => {
    const plan = buildMergePlan({ ...base, excluded: new Set(["e1", "e4"]) });

    expect(plan.steps.map((step) => step.tool)).toEqual(["events_move"]);
    expect(plan.steps[0]?.input).toEqual({ eventIds: ["e2", "e3"], toSubjectId: destination.id });
    expect(plan.redirects).toBe(false);
    expect(plan.keptCount).toBe(2);
    expect(plan.movedOpenPending).toBe(1);
    expect(plan.sessionsToLink).toEqual([]);
  });

  it("Given every event unchecked, When the plan is built, Then there is nothing to apply", () => {
    const plan = buildMergePlan({ ...base, excluded: new Set(sourceEvents.map((event) => event.id)) });

    expect(plan.steps).toEqual([]);
    expect(plan.tooMany).toBe(false);
  });

  it("Given a source with no events, When the plan is built, Then the only steps are the session link and the redirect", () => {
    const plan = buildMergePlan({ ...base, events: [] });

    expect(plan.steps.map((step) => step.tool)).toEqual(["session_link", "subject_redirect"]);
  });

  it("Given a new final status, When the plan is built, Then the destination status is edited before the redirect, without a version", () => {
    const plan = buildMergePlan({ ...base, status: "  Voos e hotel decididos.  " });

    expect(plan.steps.map((step) => step.tool)).toEqual([
      "events_move",
      "session_link",
      "subject_edit",
      "subject_redirect",
    ]);
    expect(plan.steps[2]).toEqual({
      tool: "subject_edit",
      input: { subjectId: destination.id, field: "status", value: "Voos e hotel decididos." },
    });
  });

  it("Given the same status or an empty one, When the plan is built, Then the status is not edited", () => {
    expect(buildMergePlan(base).editsStatus).toBe(false);
    expect(buildMergePlan({ ...base, status: "   " }).editsStatus).toBe(false);
  });

  it("Given more events than one step holds, When the plan is built, Then they are split in steps of the limit", () => {
    const many = Array.from({ length: PANEL_LIMITS.eventsPerMove + 5 }, (_, index) =>
      makeEvent({ id: `m${index}`, summary: "Mensagem" }),
    );

    const plan = buildMergePlan({ ...base, events: many });

    const moves = plan.steps.filter((step) => step.tool === "events_move");
    expect(moves).toHaveLength(2);
    expect(moves.map((step) => (step.input as { eventIds: string[] }).eventIds.length)).toEqual([
      PANEL_LIMITS.eventsPerMove,
      5,
    ]);
  });

  it("Given more steps than a batch holds, When the plan is built, Then it says so and builds none", () => {
    const many = Array.from({ length: PANEL_LIMITS.batchSteps * PANEL_LIMITS.eventsPerMove }, (_, index) =>
      makeEvent({ id: `m${index}`, summary: "Mensagem" }),
    );

    const plan = buildMergePlan({ ...base, events: many });

    expect(plan.tooMany).toBe(true);
    expect(plan.steps).toEqual([]);
  });
});

describe("reading the preview of the server", () => {
  const refused = {
    dryRun: true,
    ok: false,
    batchId: null,
    steps: [
      { index: 0, tool: "events_move", status: "would_apply", effect: null, error: null },
      {
        index: 1,
        tool: "subject_redirect",
        status: "refused",
        effect: null,
        error: { code: "rule_violation", details: { rule: "destination_invalid" } },
      },
    ],
    totals: {
      subjects: [
        { id: "s-trip", eventCount: 5, openPendingCount: 2, state: "open", groupId: null, mergedInto: null },
      ],
      groups: [],
    },
  } as const;

  it("Given a preview with a refused step, When read, Then the refusal is listed and the destination totals are found", () => {
    expect(refusedSteps(refused as never).map((step) => step.index)).toEqual([1]);
    expect(destinationAfter(refused as never, "s-trip")).toEqual({ events: 5, pending: 2 });
    expect(destinationAfter(refused as never, "other")).toBeNull();
  });

  it("Given no preview yet, When read, Then there is nothing to show", () => {
    expect(refusedSteps(null)).toEqual([]);
    expect(destinationAfter(null, "s-trip")).toBeNull();
  });
});
