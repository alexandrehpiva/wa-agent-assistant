import type { BatchResponse, ChangeView, PanelEvent } from "../../api/types.js";
import {
  type FakeFetch,
  type FakeRequest,
  json,
  kitchen,
  makeChange,
  makeEvent,
  minutesAgo,
  trip,
} from "../../test/fakes.js";
import { organizationServer } from "../../test/organization-server.js";
import { allSubjects, atlas } from "../groups/fixtures.js";

/** The subject that is merged away, with one session and the events below; its destination is `trip`. */
export const source = kitchen;
export const destination = trip;

const open = (title: string) => ({
  title,
  status: "open" as const,
  openedAt: minutesAgo(30),
  doneAt: null,
  doneBy: null,
});

/** Four events of the source: two with an open pending item, one done, one plain note. */
export const sourceEvents: PanelEvent[] = [
  makeEvent({
    id: "e1",
    summary: "O marceneiro mandou o orçamento",
    at: minutesAgo(5),
    pending: open("Aprovar orçamento"),
  }),
  makeEvent({
    id: "e2",
    summary: "Escolhido o tampo de granito",
    at: minutesAgo(10),
    pending: open("Pagar o sinal"),
  }),
  makeEvent({
    id: "e3",
    summary: "Medidas conferidas",
    at: minutesAgo(15),
    pending: { ...open("Conferir medidas"), status: "done", doneAt: minutesAgo(12), doneBy: "owner" },
  }),
  makeEvent({ id: "e4", kind: "note", summary: "Anotação sobre a cor dos armários", at: minutesAgo(20) }),
];

export interface BatchCall {
  dryRun: boolean;
  steps: Array<{ tool: string; input: Record<string, unknown>; expectedVersion?: number }>;
}

/** The answer of the server to a batch, computed from its steps: what a real one would report for a merge. */
export function answerFor(body: BatchCall, tripEvents = 1, tripPending = 0): BatchResponse {
  const moved = body.steps
    .filter((step) => step.tool === "events_move")
    .flatMap((step) => step.input.eventIds as string[]);
  const movedPending = sourceEvents.filter(
    (event) => moved.includes(event.id) && event.pending?.status === "open",
  );
  const redirected = body.steps.some((step) => step.tool === "subject_redirect");
  return {
    dryRun: body.dryRun,
    ok: true,
    batchId: body.dryRun ? null : "b-merge",
    steps: body.steps.map((step, index) => ({
      index,
      tool: step.tool as BatchResponse["steps"][number]["tool"],
      status: body.dryRun ? "would_apply" : "applied",
      effect: null,
      error: null,
    })),
    totals: {
      subjects: [
        {
          id: destination.id,
          eventCount: tripEvents + moved.length,
          openPendingCount: tripPending + movedPending.length,
          state: "open",
          groupId: null,
          mergedInto: null,
        },
        {
          id: source.id,
          eventCount: sourceEvents.length - moved.length,
          openPendingCount: 0,
          state: redirected ? "merged" : "open",
          groupId: null,
          mergedInto: redirected ? destination.id : null,
        },
      ],
      groups: [],
    },
  };
}

/** The changes a real server records for a merge, so the notice with Desfazer can name it. */
export const mergeChanges: ChangeView[] = [
  makeChange({
    id: "mc1",
    op: "events_move",
    actor: "owner",
    target: { kind: "subject", id: destination.id },
    affectedEventCount: 4,
    batchId: "b-merge",
  }),
  makeChange({
    id: "mc2",
    op: "subject_redirect",
    actor: "owner",
    target: { kind: "subject", id: source.id },
    fields: ["state", "mergedInto"],
    before: { state: "open" },
    after: { state: "merged", mergedInto: destination.id },
    batchId: "b-merge",
  }),
];

export interface MergeSetup {
  events?: PanelEvent[];
  subjects?: typeof allSubjects;
  /** Replaces the answer to the dry run or to the apply. */
  answer?: (body: BatchCall) => ReturnType<typeof json>;
}

/** A panel server with the merge routes of the screen: the source's events and the batch (preview and apply). */
export function mergeServer({ events = sourceEvents, subjects = allSubjects, answer }: MergeSetup = {}) {
  const server = organizationServer({ subjects, groups: [atlas] });
  server.state.changes = mergeChanges;
  const batches: BatchCall[] = [];
  server.routes["GET /api/events"] = ({ url }) =>
    json({ events: url.searchParams.get("subjectId") === source.id ? events : [] });
  server.routes["POST /api/organize/batch"] = ({ body }) => {
    const call = body as BatchCall;
    batches.push({ ...call, dryRun: call.dryRun === true });
    return answer
      ? answer({ ...call, dryRun: call.dryRun === true })
      : json(answerFor({ ...call, dryRun: call.dryRun === true }));
  };
  return { server, batches };
}

export const batchCalls = (fake: FakeFetch, dryRun: boolean) =>
  fake.calls.filter(
    (call) =>
      call.method === "POST" &&
      call.url.pathname === "/api/organize/batch" &&
      ((call.body as { dryRun?: boolean }).dryRun === true) === dryRun,
  );

/** The tools of the steps of a batch request, in order. */
export const toolsOf = (call: FakeRequest | undefined): string[] =>
  ((call?.body as BatchCall | undefined)?.steps ?? []).map((step) => step.tool);
