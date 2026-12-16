import type { BatchResponse, ChangeView, Proposal } from "../../api/types.js";
import { json, makeChange, minutesAgo, type RouteHandler } from "../../test/fakes.js";
import { organizationServer } from "../../test/organization-server.js";
import { allSubjects, atlas } from "../groups/fixtures.js";

type Steps = Proposal["steps"];

/** Four steps: create a folder, put two subjects in it (by reference), rename another subject. */
export const reorganizeSteps: Steps = [
  { tool: "group_create", input: { title: "Chamados" }, as: "new-folder" },
  { tool: "subject_move", input: { subjectId: "s-tickets", groupId: { ref: "new-folder" } } },
  { tool: "subject_move", input: { subjectId: "s-deploy", groupId: { ref: "new-folder" } } },
  { tool: "subject_rename", input: { subjectId: "s-trip", title: "Viagem de fim de ano 2027" } },
];

/** A merge: move the events, link the session and redirect. */
export const mergeSteps: Steps = [
  { tool: "events_move", input: { eventIds: ["e1", "e2", "e3"], toSubjectId: "s-trip" } },
  { tool: "session_link", input: { subjectId: "s-trip", code: "a1b2c3d4" } },
  { tool: "subject_redirect", input: { fromSubjectId: "s-kitchen", toSubjectId: "s-trip" } },
];

export const previewOf = (
  steps: Steps,
  statuses: Record<number, "refused" | "skipped"> = {},
  errors: Record<number, { code: string; details: Record<string, unknown> }> = {},
): BatchResponse => {
  const refusedAny = Object.keys(statuses).length > 0;
  return {
    dryRun: true,
    ok: !refusedAny,
    batchId: null,
    steps: steps.map((step, index) => ({
      index,
      tool: step.tool,
      status: statuses[index] ?? "would_apply",
      effect: null,
      error: errors[index] ?? null,
    })) as BatchResponse["steps"],
    totals: { subjects: [], groups: [] },
  };
};

export function makeProposal(overrides: Partial<Proposal> & Pick<Proposal, "id" | "steps">): Proposal {
  return {
    title: "Juntar os chamados em uma pasta",
    explanation: "Os dois assuntos tratam do mesmo projeto e ficam melhor juntos.",
    preview: previewOf(overrides.steps),
    state: "pending",
    createdBy: "assistant",
    createdAt: minutesAgo(20),
    decidedAt: null,
    appliedBatchId: null,
    ...overrides,
  };
}

export const reorganize = makeProposal({ id: "p1", steps: reorganizeSteps });
export const mergeProposal = makeProposal({
  id: "p2",
  steps: mergeSteps,
  title: "Mesclar a reforma na viagem",
  explanation: "O mesmo assunto foi criado duas vezes.",
  createdBy: "session",
  createdAt: minutesAgo(50),
});

export interface Applied {
  id: string;
  skipSteps: number[] | undefined;
}

/** A panel server with the suggestions: the lists by state, apply and reject (answers set by the test). */
export function proposalsServer(proposals: Proposal[], overrides: Record<string, RouteHandler> = {}) {
  const server = organizationServer({ subjects: allSubjects, groups: [atlas] });
  const state = { proposals: [...proposals], applied: [] as Applied[], rejected: [] as string[] };
  const changes: ChangeView[] = [
    makeChange({
      id: "pc1",
      op: "group_create",
      actor: "owner",
      target: { kind: "group", id: "g-new" },
      fields: ["title"],
      after: { title: "Chamados" },
      batchId: "b-proposal",
    }),
  ];
  server.state.changes = changes;
  server.routes["GET /api/proposals"] = ({ url }) =>
    json({
      proposals: state.proposals.filter(
        (proposal) => proposal.state === (url.searchParams.get("state") ?? "pending"),
      ),
    });
  server.routes["POST /api/proposals/:id/apply"] = ({ params, body }) => {
    state.applied.push({ id: params.id ?? "", skipSteps: (body as { skipSteps?: number[] }).skipSteps });
    const proposal = state.proposals.find((candidate) => candidate.id === params.id);
    const skipped = new Set((body as { skipSteps?: number[] }).skipSteps ?? []);
    const steps = (proposal?.steps ?? []).filter((_, index) => !skipped.has(index));
    state.proposals = state.proposals.map((candidate) =>
      candidate.id === params.id
        ? {
            ...candidate,
            state: "applied",
            decidedAt: Date.now(),
            appliedBatchId: "b-proposal",
            skippedSteps: [...skipped].sort((a, b) => a - b),
          }
        : candidate,
    );
    return json({
      dryRun: false,
      ok: true,
      batchId: "b-proposal",
      steps: steps.map((step, index) => ({
        index,
        tool: step.tool,
        status: "applied",
        effect: null,
        error: null,
        changeIds: [`c${index}`],
      })),
      totals: { subjects: [], groups: [] },
    });
  };
  server.routes["POST /api/proposals/:id/reject"] = ({ params }) => {
    state.rejected.push(params.id ?? "");
    state.proposals = state.proposals.map((candidate) =>
      candidate.id === params.id ? { ...candidate, state: "rejected", decidedAt: Date.now() } : candidate,
    );
    return json({ proposal: state.proposals.find((candidate) => candidate.id === params.id) });
  };
  Object.assign(server.routes, overrides);
  return { server, state };
}

export const staleError = (preview: BatchResponse) => ({
  status: 409,
  json: {
    error: {
      code: "proposal_stale",
      message: "stale",
      details: { preview, stepIndex: 3, tool: "subject_rename" },
    },
  },
});
