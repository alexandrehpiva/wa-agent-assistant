import { batchResponseSchema, proposalSchema, proposalStaleDetailsSchema } from "@wa-agent/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { holdFirstThenRun } from "../helpers/organize-gate.js";
import { createWorld, type World } from "../helpers/organize-world.js";
import { buildTestServer, type TestServer } from "../helpers/server-http.js";
import { MONGO_START_TIMEOUT_MS, openTestDatabase, type TestDatabase } from "../helpers/server-mongo.js";

let database: TestDatabase;
let server: TestServer;
let world: World;

beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);

afterAll(async () => {
  await database.drop();
});

beforeEach(async () => {
  server = await buildTestServer(database);
  world = createWorld(server);
});

const AS_ASSISTANT = { "x-panel-actor": "assistant" };

type Step = Parameters<TestServer["actions"]["propose"]>[0]["steps"][number];

const propose = (steps: Step[], title = "Arrumar a casa") =>
  server.asAgent({
    method: "POST",
    url: "/api/proposals",
    headers: AS_ASSISTANT,
    payload: { title, explanation: "Agrupar os assuntos da reforma.", steps },
  });

const apply = (id: string, body: object = {}) =>
  server.asOwner({ method: "POST", url: `/api/proposals/${id}/apply`, payload: body });

const rename = (subjectId: string, title: string): Step => ({
  tool: "subject_rename",
  input: { subjectId, title },
});

async function changeCount(): Promise<number> {
  return database.db.collection("changes").countDocuments();
}

describe("proposing (AC-O-44)", () => {
  it("Given a plan, When the assistant proposes it, Then it is stored pending with a preview, and nothing else changes", async () => {
    const subject = await world.subject("Reforma");
    const before = await changeCount();

    const response = await propose([rename(subject.id, "Cozinha")]);

    expect(response.statusCode).toBe(200);
    const { proposal } = response.json();
    expect(proposalSchema.parse(proposal)).toMatchObject({
      state: "pending",
      createdBy: "assistant",
      appliedBatchId: null,
      decidedAt: null,
    });
    expect(proposal.preview).toMatchObject({ dryRun: true, ok: true, batchId: null });
    expect(await changeCount()).toBe(before);
    expect((await server.actions.getSubject(subject.id)).title).toBe("Reforma");
  });

  it("Given a locked subject, When a step of the proposal targets it, Then the preview marks the step as refused and the proposal is stored anyway", async () => {
    const subject = await world.subject("Reforma");
    await server.actions.updateSubject(subject.id, { locked: true });

    const response = await propose([rename(subject.id, "Cozinha")]);

    expect(response.statusCode).toBe(200);
    const preview = batchResponseSchema.parse(response.json().proposal.preview);
    expect(preview.ok).toBe(false);
    expect(preview.steps[0]).toMatchObject({ status: "refused", error: { code: "locked" } });
  });

  it("Given the owner cookie, When it posts a proposal, Then 403 (only the agent proposes)", async () => {
    const response = await server.asOwner({
      method: "POST",
      url: "/api/proposals",
      payload: { title: "x", explanation: "y", steps: [{ tool: "group_create", input: { title: "Obras" } }] },
    });

    expect(response.statusCode).toBe(403);
  });

  it("Given a limit of 1 step per hour, When the assistant proposes many times, Then proposals do not count toward the limit", async () => {
    server.limits.stepsPerHour = 1;

    for (let i = 0; i < 3; i += 1) {
      const response = await propose([{ tool: "group_create", input: { title: `Pasta ${i}` } }]);
      expect(response.statusCode).toBe(200);
    }
  });

  it("Given 30 pending proposals, When the 31st arrives, Then rate_limited; after one is rejected it is accepted", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      const response = await propose([{ tool: "group_create", input: { title: `Pasta ${i}` } }]);
      expect(response.statusCode).toBe(200);
      ids.push(response.json().proposal.id);
    }

    const blocked = await propose([{ tool: "group_create", input: { title: "Pasta 31" } }]);
    await server.asOwner({ method: "POST", url: `/api/proposals/${ids[0]}/reject` });
    const accepted = await propose([{ tool: "group_create", input: { title: "Pasta 31" } }]);

    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe("rate_limited");
    expect(blocked.json().error.details).toMatchObject({ limit: 30 });
    expect(blocked.json().error.details.retryAfterSec).toBeGreaterThan(0);
    expect(accepted.statusCode).toBe(200);
  });

  it("Given 29 proposals waiting and the 30th held open, When a 31st starts meanwhile, Then the 30th is stored and the 31st is rate_limited (exactly 30 stored)", async () => {
    for (let i = 0; i < 29; i += 1) {
      await server.actions.propose(
        {
          title: `Pasta ${i}`,
          explanation: "x",
          steps: [{ tool: "group_create", input: { title: `P${i}` } }],
        },
        "assistant",
      );
    }
    const input = (title: string) => ({
      title,
      explanation: "x",
      steps: [{ tool: "group_create" as const, input: { title } }],
    });

    const race = await holdFirstThenRun(
      server,
      (actions) => actions.propose(input("Trigésima"), "assistant"),
      (actions) => actions.propose(input("Trigésima primeira"), "assistant"),
    );

    expect(race.first.ok).toBe(true);
    expect(race.second.ok).toBe(false);
    expect(!race.second.ok && race.second.error).toMatchObject({
      code: "rate_limited",
      details: { limit: 30 },
    });
    expect((await server.actions.listProposals("pending")).length).toBe(30);
  });
});

describe("listing (AC-O-44)", () => {
  it("Given proposals in several states, When listed with and without a state, Then newest first and filtered", async () => {
    const first = (await propose([{ tool: "group_create", input: { title: "Um" } }])).json().proposal;
    const second = (await propose([{ tool: "group_create", input: { title: "Dois" } }])).json().proposal;
    await server.asOwner({ method: "POST", url: `/api/proposals/${first.id}/reject` });

    const all = await server.asOwner({ method: "GET", url: "/api/proposals" });
    const pending = await server.asOwner({ method: "GET", url: "/api/proposals?state=pending" });
    const asAgent = await server.asAgent({ method: "GET", url: "/api/proposals?state=rejected" });

    expect(all.json().proposals.map((p: { id: string }) => p.id)).toEqual([second.id, first.id]);
    expect(pending.json().proposals.map((p: { id: string }) => p.id)).toEqual([second.id]);
    expect(asAgent.json().proposals.map((p: { id: string }) => p.id)).toEqual([first.id]);
  });
});

describe("applying (AC-O-45, AC-O-46)", () => {
  it("Given a proposal, When the owner applies it, Then it becomes one batch by the owner and the proposal is applied", async () => {
    const subject = await world.subject("Reforma");
    const { proposal } = (
      await propose([
        rename(subject.id, "Cozinha"),
        { tool: "group_create", as: "g", input: { title: "Obras" } },
        { tool: "subject_move", input: { subjectId: subject.id, groupId: { ref: "g" } } },
      ])
    ).json();

    const response = await apply(proposal.id);

    expect(response.statusCode).toBe(200);
    const body = batchResponseSchema.parse(response.json());
    expect(body).toMatchObject({ dryRun: false, ok: true });
    const rows = (await server.actions.listChanges({ batchId: body.batchId as string, limit: 50 })).filter(
      (row) => row.op !== "undo",
    );
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.actor === "owner")).toBe(true);
    const stored = (await server.actions.listProposals(undefined))[0];
    expect(stored).toMatchObject({ state: "applied", appliedBatchId: body.batchId, skippedSteps: [] });
    expect(stored?.decidedAt).toEqual(expect.any(Number));
  });

  it("Given a locked subject, When the owner applies the proposal, Then the lock does not stop the owner", async () => {
    const subject = await world.subject("Reforma");
    await server.actions.updateSubject(subject.id, { locked: true });
    const { proposal } = (await propose([rename(subject.id, "Cozinha")])).json();

    const response = await apply(proposal.id);

    expect(response.statusCode).toBe(200);
    expect((await server.actions.getSubject(subject.id)).title).toBe("Cozinha");
  });

  it("Given a proposal of three steps, When the owner skips the middle one, Then only the other two are applied", async () => {
    const a = await world.subject("A");
    const b = await world.subject("B");
    const c = await world.subject("C");
    const { proposal } = (
      await propose([rename(a.id, "A novo"), rename(b.id, "B novo"), rename(c.id, "C novo")])
    ).json();

    const response = await apply(proposal.id, { skipSteps: [1] });

    expect(response.statusCode).toBe(200);
    expect((await server.actions.getSubject(a.id)).title).toBe("A novo");
    expect((await server.actions.getSubject(b.id)).title).toBe("B");
    expect((await server.actions.getSubject(c.id)).title).toBe("C novo");
  });

  it("Given a proposal applied with a step left out, When it is read, Then skippedSteps lists the left-out indexes, ascending", async () => {
    const a = await world.subject("A");
    const b = await world.subject("B");
    const c = await world.subject("C");
    const { proposal } = (
      await propose([rename(a.id, "A novo"), rename(b.id, "B novo"), rename(c.id, "C novo")])
    ).json();

    await apply(proposal.id, { skipSteps: [2, 0] });

    const stored = (await server.asOwner({ method: "GET", url: "/api/proposals?state=applied" })).json()
      .proposals[0];
    expect(proposalSchema.parse(stored).skippedSteps).toEqual([0, 2]);
    expect((await server.actions.getSubject(b.id)).title).toBe("B novo");
  });

  it("Given a pending proposal and a rejected one, When read, Then neither carries skippedSteps", async () => {
    const subject = await world.subject("Reforma");
    const pending = (await propose([rename(subject.id, "Cozinha")])).json().proposal;
    const rejected = (await propose([rename(subject.id, "Outro")])).json().proposal;
    await server.asOwner({ method: "POST", url: `/api/proposals/${rejected.id}/reject` });

    const all = (await server.asOwner({ method: "GET", url: "/api/proposals" })).json().proposals as {
      id: string;
      skippedSteps?: number[];
    }[];

    expect(all.find((p) => p.id === pending.id)?.skippedSteps).toBeUndefined();
    expect(all.find((p) => p.id === rejected.id)?.skippedSteps).toBeUndefined();
  });

  it("Given an index beyond the steps of the proposal, When applied, Then invalid_input names it and nothing is written", async () => {
    const subject = await world.subject("Reforma");
    const { proposal } = (await propose([rename(subject.id, "Cozinha")])).json();
    const before = await changeCount();

    const response = await apply(proposal.id, { skipSteps: [7] });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatchObject({ code: "invalid_input", details: { stepIndex: 7 } });
    expect(await changeCount()).toBe(before);
    expect((await server.actions.getSubject(subject.id)).title).toBe("Reforma");
    expect((await server.actions.listProposals("pending")).length).toBe(1);
  });

  it("Given the same index twice, When applied, Then invalid_input and nothing is written", async () => {
    const a = await world.subject("A");
    const b = await world.subject("B");
    const { proposal } = (await propose([rename(a.id, "A novo"), rename(b.id, "B novo")])).json();
    const before = await changeCount();

    const response = await apply(proposal.id, { skipSteps: [0, 0] });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatchObject({ code: "invalid_input", details: { stepIndex: 0 } });
    expect(await changeCount()).toBe(before);
  });

  it("Given a skipped creation that a later step cites, When applied, Then invalid_input names the dependent step and nothing is written", async () => {
    const { proposal } = (
      await propose([
        { tool: "group_create", as: "g", input: { title: "Obras" } },
        { tool: "subject_create", input: { title: "Reforma", groupId: { ref: "g" } } },
      ])
    ).json();
    const before = await changeCount();

    const response = await apply(proposal.id, { skipSteps: [0] });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatchObject({ code: "invalid_input", details: { stepIndex: 1 } });
    expect(await changeCount()).toBe(before);
    expect((await server.actions.listProposals("pending")).length).toBe(1);
  });

  it("Given a skipped creation and the step that cites it also skipped, When applied, Then the rest applies", async () => {
    const subject = await world.subject("Reforma");
    const { proposal } = (
      await propose([
        { tool: "group_create", as: "g", input: { title: "Obras" } },
        { tool: "subject_move", input: { subjectId: subject.id, groupId: { ref: "g" } } },
        rename(subject.id, "Cozinha"),
      ])
    ).json();

    const response = await apply(proposal.id, { skipSteps: [0, 1] });

    expect(response.statusCode).toBe(200);
    expect((await server.actions.getSubject(subject.id)).title).toBe("Cozinha");
    expect((await server.actions.listGroups("active")).length).toBe(0);
  });

  it("Given the agent token, When it applies or rejects, Then 403 and the proposal stays pending", async () => {
    const { proposal } = (await propose([{ tool: "group_create", input: { title: "Obras" } }])).json();

    const applied = await server.asAgent({
      method: "POST",
      url: `/api/proposals/${proposal.id}/apply`,
      payload: {},
    });
    const rejected = await server.asAgent({ method: "POST", url: `/api/proposals/${proposal.id}/reject` });

    expect(applied.statusCode).toBe(403);
    expect(rejected.statusCode).toBe(403);
    expect((await server.actions.listProposals("pending")).length).toBe(1);
  });

  it("Given an applied proposal, When it is applied or rejected again, Then invalid_input and nothing is written twice", async () => {
    const { proposal } = (await propose([{ tool: "group_create", input: { title: "Obras" } }])).json();
    await apply(proposal.id);
    const before = await changeCount();

    const again = await apply(proposal.id);
    const reject = await server.asOwner({ method: "POST", url: `/api/proposals/${proposal.id}/reject` });

    expect(again.statusCode).toBe(400);
    expect(reject.statusCode).toBe(400);
    expect(await changeCount()).toBe(before);
  });

  it("Given an application held open and a second one started meanwhile, When both finish, Then the first wins, the second is invalid_input and one batch was written", async () => {
    const { proposal } = (await propose([{ tool: "group_create", input: { title: "Obras" } }])).json();

    const race = await holdFirstThenRun(
      server,
      (actions) => actions.applyProposal(proposal.id, {}),
      (actions) => actions.applyProposal(proposal.id, {}),
    );

    expect(race.first.ok).toBe(true);
    expect(!race.second.ok && race.second.error).toMatchObject({ code: "invalid_input" });
    expect((await server.actions.listGroups("active")).length).toBe(1);
    expect(await changeCount()).toBe(1);
  });

  it("Given an unknown proposal, When applied, Then 404", async () => {
    const response = await apply("does-not-exist");

    expect(response.statusCode).toBe(404);
  });
});

describe("stale proposals (AC-O-46)", () => {
  it("Given a subject merged away after the proposal, When the owner applies, Then 409 proposal_stale with a new preview that marks the step and nothing is written", async () => {
    const a = await world.subject("Reforma");
    const b = await world.subject("Cozinha");
    const c = await world.subject("Outro");
    const { proposal } = (await propose([rename(c.id, "Outro novo"), rename(a.id, "Reforma nova")])).json();
    await world.step("subject_redirect", { fromSubjectId: a.id, toSubjectId: b.id });
    const before = await changeCount();

    const response = await apply(proposal.id);

    expect(response.statusCode).toBe(409);
    const error = response.json().error;
    expect(error.code).toBe("proposal_stale");
    const details = proposalStaleDetailsSchema.parse(error.details);
    expect(details.preview.ok).toBe(false);
    expect(details.preview.steps.map((step) => step.status)).toEqual(["would_apply", "refused"]);
    expect(error.details).toMatchObject({ stepIndex: 1 });
    expect(await changeCount()).toBe(before);
    expect((await server.actions.getSubject(c.id)).title).toBe("Outro");
    expect((await server.actions.listProposals("pending")).length).toBe(1);
  });

  it("Given a stale proposal, When the owner skips the stale step, Then the rest applies", async () => {
    const a = await world.subject("Reforma");
    const b = await world.subject("Cozinha");
    const c = await world.subject("Outro");
    const { proposal } = (await propose([rename(c.id, "Outro novo"), rename(a.id, "Reforma nova")])).json();
    await world.step("subject_redirect", { fromSubjectId: a.id, toSubjectId: b.id });

    const response = await apply(proposal.id, { skipSteps: [1] });

    expect(response.statusCode).toBe(200);
    expect((await server.actions.getSubject(c.id)).title).toBe("Outro novo");
  });
});

describe("rejecting (AC-O-47)", () => {
  it("Given a proposal, When the owner rejects it, Then it is rejected, nothing is written and the bus announces it", async () => {
    const subject = await world.subject("Reforma");
    const { proposal } = (await propose([rename(subject.id, "Cozinha")])).json();
    const before = await changeCount();
    server.changes.length = 0;

    const response = await server.asOwner({ method: "POST", url: `/api/proposals/${proposal.id}/reject` });

    expect(response.statusCode).toBe(200);
    expect(proposalSchema.parse(response.json().proposal)).toMatchObject({ state: "rejected" });
    expect(await changeCount()).toBe(before);
    expect(server.changes).toContainEqual({ type: "proposal", proposalId: proposal.id });
    expect((await server.actions.getSubject(subject.id)).title).toBe("Reforma");
  });

  it("Given a new proposal, When it is created, Then the bus announces a proposal notice", async () => {
    server.changes.length = 0;

    const { proposal } = (await propose([{ tool: "group_create", input: { title: "Obras" } }])).json();

    expect(server.changes).toContainEqual({ type: "proposal", proposalId: proposal.id });
  });
});
