import { type BatchBody, batchResponseSchema } from "@wa-agent/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { holdFirstThenRun } from "../helpers/organize-gate.js";
import { createWorld, failureOf, type World } from "../helpers/organize-world.js";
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

const REASON = "organizando o painel";
const AS_ASSISTANT = { "x-panel-actor": "assistant" };

type Steps = BatchBody["steps"];

const post = (body: unknown, headers: Record<string, string> = AS_ASSISTANT) =>
  server.asAgent({ method: "POST", url: "/api/organize/batch", headers, payload: body as object });

/** What a preview must leave untouched, read straight from the collections. */
async function snapshot() {
  const db = database.db;
  const read = async (name: string) =>
    (await db.collection(name).find({}).sort({ _id: 1 }).toArray()).map((doc) => JSON.stringify(doc));
  return {
    changes: await read("changes"),
    subjects: await read("subjects"),
    groups: await read("groups"),
    events: await read("events"),
    guards: await read("organize_guards"),
  };
}

const plan = (title: string): Steps => [
  { tool: "group_create", as: "pasta", input: { title: "Obras" } },
  { tool: "subject_create", as: "reforma", input: { title, groupId: { ref: "pasta" } } },
  { tool: "subject_rename", input: { subjectId: { ref: "reforma" }, title: `${title} (fase 1)` } },
];

describe("batch apply (AC-O-15)", () => {
  it("Given a plan that creates a folder and a subject in it, When the assistant applies it, Then everything lands in one batch and the response matches the contract (AC-O-17)", async () => {
    const response = await post({ steps: plan("Reforma da cozinha"), reason: REASON });

    expect(response.statusCode).toBe(200);
    const body = batchResponseSchema.parse(response.json());
    expect(body).toMatchObject({ dryRun: false, ok: true });
    expect(body.batchId).toEqual(expect.any(String));
    expect(body.steps.map((step) => step.status)).toEqual(["applied", "applied", "applied"]);
    const subjectId = body.steps[1]?.effect?.createdId as string;
    const groupId = body.steps[0]?.effect?.createdId as string;
    const subject = await server.actions.getSubject(subjectId);
    expect(subject).toMatchObject({ title: "Reforma da cozinha (fase 1)", groupId });
    const rows = await server.actions.listChanges({ limit: 50 });
    expect(rows.filter((row) => row.batchId === body.batchId)).toHaveLength(3);
    expect(rows.every((row) => row.actor === "assistant" && row.reason === REASON)).toBe(true);
  });

  it("Given a plan whose third step is refused, When it is applied, Then nothing was written and the error names the step", async () => {
    const subject = await world.subject("Reforma");
    const before = await snapshot();

    const response = await post({
      steps: [
        { tool: "group_create", input: { title: "Obras" } },
        { tool: "subject_rename", input: { subjectId: subject.id, title: "Reforma 2" } },
        { tool: "subject_move", input: { subjectId: "does-not-exist", groupId: null } },
      ],
      reason: REASON,
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().error.details).toMatchObject({ stepIndex: 2, tool: "subject_move" });
    const after = await snapshot();
    expect(after.changes).toEqual(before.changes);
    expect(after.subjects).toEqual(before.subjects);
    expect(after.groups).toEqual(before.groups);
  });

  it("Given a reference to an unknown alias, a duplicate alias and a ref to a step that makes nothing, Then each is a rule violation with its step index (AC-O-17)", async () => {
    const subject = await world.subject("Reforma");
    const cases: [Steps, string, number][] = [
      [
        [{ tool: "subject_rename", input: { subjectId: { ref: "ghost" }, title: "x" } }],
        "unknown_reference",
        0,
      ],
      [
        [
          { tool: "group_create", as: "a", input: { title: "Um" } },
          { tool: "group_create", as: "a", input: { title: "Dois" } },
        ],
        "duplicate_alias",
        1,
      ],
      [
        [
          { tool: "subject_rename", as: "r", input: { subjectId: subject.id, title: "Outro" } },
          { tool: "subject_rename", input: { subjectId: { ref: "r" }, title: "Mais um" } },
        ],
        "unknown_reference",
        1,
      ],
    ];

    for (const [steps, rule, stepIndex] of cases) {
      const response = await post({ steps, reason: REASON });
      expect(response.statusCode, rule).toBe(422);
      expect(response.json().error.details, rule).toMatchObject({ rule, stepIndex });
    }
  });

  it("Given the agent token and no reason, When it posts a batch, Then 400 invalid_input; the owner needs none", async () => {
    const asAgent = await post({ steps: [{ tool: "group_create", input: { title: "Obras" } }] });
    const asOwner = await server.asOwner({
      method: "POST",
      url: "/api/organize/batch",
      payload: { steps: [{ tool: "group_create", input: { title: "Obras" } }] },
    });

    expect(asAgent.statusCode).toBe(400);
    expect(asOwner.statusCode).toBe(200);
    expect((await server.actions.listChanges({ limit: 5 }))[0]).toMatchObject({
      actor: "owner",
      reason: null,
    });
  });

  it("Given 51 steps or none, When posted, Then 400 invalid_input", async () => {
    const step = { tool: "group_create", input: { title: "Obras" } };

    const many = await post({ steps: Array.from({ length: 51 }, () => step), reason: REASON });
    const none = await post({ steps: [], reason: REASON });

    expect(many.statusCode).toBe(400);
    expect(none.statusCode).toBe(400);
  });

  it("Given a locked subject in the middle of a batch, When the assistant applies it, Then locked with the step index and nothing is written", async () => {
    const subject = await world.subject("Reforma");
    await server.actions.updateSubject(subject.id, { locked: true });
    const before = await snapshot();

    const response = await post({
      steps: [
        { tool: "group_create", input: { title: "Obras" } },
        { tool: "subject_rename", input: { subjectId: subject.id, title: "Novo" } },
      ],
      reason: REASON,
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe("locked");
    expect(response.json().error.details).toMatchObject({ stepIndex: 1 });
    expect(await snapshot()).toEqual(before);
  });
});

describe("batch dry run (AC-O-16)", () => {
  it("Given a plan with references, When dryRun is true, Then 200 with preview ids, would_apply, totals and no trace", async () => {
    // (the guard documents are created on first use, so one warm-up dry run comes before the snapshot)
    await post({ steps: plan("Aquecimento"), reason: REASON, dryRun: true });
    const before = await snapshot();

    const response = await post({ steps: plan("Reforma da cozinha"), reason: REASON, dryRun: true });

    expect(response.statusCode).toBe(200);
    const body = batchResponseSchema.parse(response.json());
    expect(body).toMatchObject({ dryRun: true, ok: true, batchId: null });
    expect(body.steps.map((step) => step.status)).toEqual(["would_apply", "would_apply", "would_apply"]);
    expect(body.steps[0]?.effect?.createdId).toBe("preview:pasta");
    expect(body.steps[1]?.effect?.createdId).toBe("preview:reforma");
    expect(body.steps.every((step) => step.changeIds === undefined)).toBe(true);
    expect(body.totals.groups).toEqual([{ id: "preview:pasta", subjectCount: 1 }]);
    expect(body.totals.subjects[0]).toMatchObject({ id: "preview:reforma", groupId: "preview:pasta" });
    // Then nothing was written: no rows, no version bump, no hidden counter, no guard count
    expect(await snapshot()).toEqual(before);
  });

  it("Given an existing subject, When a dry run renames it, Then its version, touchEpoch and the guard stay the same", async () => {
    const subject = await world.subject("Reforma");
    const before = await snapshot();

    await post({
      steps: [{ tool: "subject_rename", input: { subjectId: subject.id, title: "Outro" } }],
      reason: REASON,
      dryRun: true,
    });

    expect(await snapshot()).toEqual(before);
    expect((await server.actions.getSubject(subject.id)).title).toBe("Reforma");
  });

  it("Given a plan with a refused step and a dependent one, When dryRun is true, Then 200 ok false with refused and skipped, and the independent steps still evaluated", async () => {
    const subject = await world.subject("Reforma");
    const locked = await world.subject("Janela de mudança");
    await server.actions.updateSubject(locked.id, { locked: true });

    const response = await post({
      steps: [
        { tool: "subject_rename", input: { subjectId: locked.id, title: "Novo" } },
        { tool: "subject_rename", input: { subjectId: subject.id, title: "Reforma 2" } },
        { tool: "group_create", as: "a", input: { title: "Obras" } },
      ],
      reason: REASON,
      dryRun: true,
    });

    expect(response.statusCode).toBe(200);
    const body = batchResponseSchema.parse(response.json());
    expect(body.ok).toBe(false);
    expect(body.steps.map((step) => step.status)).toEqual(["refused", "would_apply", "would_apply"]);
    expect(body.steps[0]?.error?.code).toBe("locked");
  });

  it("Given a step that depends on a refused creation, When dryRun is true, Then the dependent is skipped", async () => {
    const response = await post({
      steps: [
        { tool: "subject_create", as: "s", input: { title: "Reforma", groupId: "no-such-group" } },
        { tool: "subject_rename", input: { subjectId: { ref: "s" }, title: "Outro" } },
      ],
      reason: REASON,
      dryRun: true,
    });

    const body = batchResponseSchema.parse(response.json());
    expect(body.steps.map((step) => step.status)).toEqual(["refused", "skipped"]);
    expect(body.ok).toBe(false);
  });

  it("Given an agent with no reason, When dryRun is true, Then it is accepted (nothing is written)", async () => {
    const response = await post({
      steps: [{ tool: "group_create", input: { title: "Obras" } }],
      dryRun: true,
    });

    expect(response.statusCode).toBe(200);
  });
});

describe("batch and the hourly limit (AC-O-18)", () => {
  it("Given a limit of 5, When a batch of 3 and then a batch of 3 are applied, Then the second is rate_limited and writes nothing", async () => {
    server.limits.stepsPerHour = 5;
    const steps = (n: number): Steps =>
      Array.from({ length: 3 }, (_, i) => ({
        tool: "group_create" as const,
        input: { title: `Pasta ${n}-${i}` },
      }));
    await post({ steps: steps(1), reason: REASON });
    const before = await snapshot();

    const response = await post({ steps: steps(2), reason: REASON });

    expect(response.statusCode).toBe(429);
    expect(response.json().error.code).toBe("rate_limited");
    expect(await snapshot()).toEqual(before);
  });

  it("Given a limit of 3, When a dry run of 10 steps is made, Then it does not count; an apply of 4 is refused as a whole", async () => {
    server.limits.stepsPerHour = 3;
    const ten: Steps = Array.from({ length: 10 }, (_, i) => ({
      tool: "group_create" as const,
      input: { title: `Pasta ${i}` },
    }));

    const dry = await post({ steps: ten, reason: REASON, dryRun: true });
    const four = await post({ steps: ten.slice(0, 4), reason: REASON });
    const three = await post({ steps: ten.slice(0, 3), reason: REASON });

    expect(dry.statusCode).toBe(200);
    expect(four.statusCode).toBe(429);
    expect(three.statusCode).toBe(200);
  });

  it("Given the limit reached, When the owner applies a batch, Then it is not limited", async () => {
    server.limits.stepsPerHour = 1;
    await post({ steps: [{ tool: "group_create", input: { title: "Um" } }], reason: REASON });

    const response = await server.asOwner({
      method: "POST",
      url: "/api/organize/batch",
      payload: {
        steps: [
          { tool: "group_create", input: { title: "Dois" } },
          { tool: "group_create", input: { title: "Tres" } },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
  });
});

describe("batch size and concurrency", () => {
  it("Given 50 steps, When applied, Then it finishes in reasonable time, in one batch", async () => {
    const steps: Steps = Array.from({ length: 50 }, (_, i) => ({
      tool: "subject_create" as const,
      input: { title: `Assunto ${i}` },
    }));
    const started = Date.now();

    const response = await server.asOwner({
      method: "POST",
      url: "/api/organize/batch",
      payload: { steps },
    });

    expect(response.statusCode).toBe(200);
    expect(Date.now() - started).toBeLessThan(15_000);
    const body = batchResponseSchema.parse(response.json());
    expect(body.steps).toHaveLength(50);
    expect(new Set(body.steps.flatMap((step) => step.changeIds ?? [])).size).toBe(50);
  });

  it("Given a batch held open and a single step started meanwhile on the same subject, When both finish, Then both applied one after the other with no lost update", async () => {
    server.limits.stepsPerHour = 100;
    const subject = await world.subject("Reforma");

    const race = await holdFirstThenRun(
      server,
      (actions) =>
        actions.organizeBatch(
          {
            steps: [
              { tool: "subject_rename", input: { subjectId: subject.id, title: "Do lote" } },
              {
                tool: "subject_edit",
                input: { subjectId: subject.id, field: "status", value: "em andamento" },
              },
            ],
            reason: REASON,
          },
          "assistant",
        ),
      (actions) =>
        actions.organizeStep(
          "subject_rename",
          { subjectId: subject.id, title: "Avulso", reason: REASON },
          "assistant",
        ),
    );

    // The held batch commits first; the step that started while it was open had to wait and rebuild on its result.
    expect(race.first.ok).toBe(true);
    expect(race.second.ok).toBe(true);
    expect(race.finishedAt.first).toBeLessThan(race.finishedAt.second);
    const final = await server.actions.getSubject(subject.id);
    expect(final).toMatchObject({ title: "Avulso", status: "em andamento", version: 4 });
    const renames = (await server.actions.listChanges({ subjectId: subject.id, limit: 50 }))
      .filter((row) => row.op === "subject_rename")
      .sort((a, b) => a.at - b.at);
    expect(renames.map((row) => row.after.title)).toEqual(["Do lote", "Avulso"]);
    expect(renames[1]?.before.title).toBe("Do lote");
    expect(renames[0]?.batchId).not.toBeNull();
    expect(renames[1]?.batchId).toBeNull();
  });

  it("Given a batch held open and a second batch started meanwhile on the same subject, When both finish, Then both applied in order, each whole", async () => {
    server.limits.stepsPerHour = 100;
    const subject = await world.subject("Reforma");
    const batch = (title: string) => (actions: TestServer["actions"]) =>
      actions.organizeBatch(
        {
          steps: [
            { tool: "subject_rename", input: { subjectId: subject.id, title } },
            { tool: "subject_edit", input: { subjectId: subject.id, field: "status", value: title } },
          ],
          reason: REASON,
        },
        "assistant",
      );

    const race = await holdFirstThenRun(server, batch("Lote A"), batch("Lote B"));

    expect(race.first.ok).toBe(true);
    expect(race.second.ok).toBe(true);
    expect(race.finishedAt.first).toBeLessThan(race.finishedAt.second);
    const final = await server.actions.getSubject(subject.id);
    expect(final).toMatchObject({ title: "Lote B", status: "Lote B", version: 5 });
    const rows = (await server.actions.listChanges({ subjectId: subject.id, limit: 50 }))
      .filter((row) => row.batchId !== null)
      .sort((a, b) => a.at - b.at);
    expect(rows.map((row) => [row.op, row.after.title ?? row.after.status])).toEqual([
      ["subject_rename", "Lote A"],
      ["subject_edit", "Lote A"],
      ["subject_rename", "Lote B"],
      ["subject_edit", "Lote B"],
    ]);
    expect(rows[2]?.before.title).toBe("Lote A");
    expect(new Set(rows.map((row) => row.batchId)).size).toBe(2);
  });

  it("Given the same alias used by the owner route with a stale expectedVersion, When the step is refused, Then the batch writes nothing", async () => {
    const subject = await world.subject("Reforma");
    const before = await snapshot();

    const response = await server.asOwner({
      method: "POST",
      url: "/api/organize/batch",
      payload: {
        steps: [
          { tool: "group_create", input: { title: "Obras" } },
          {
            tool: "subject_rename",
            expectedVersion: subject.version + 5,
            input: { subjectId: subject.id, title: "Outro" },
          },
        ],
      },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error.details).toMatchObject({ stepIndex: 1 });
    expect(await snapshot()).toEqual(before);
  });
});

describe("batch notices", () => {
  it("Given an applied batch, When it commits, Then the bus announces one organize notice with the batch id; a dry run announces nothing", async () => {
    await post({ steps: plan("Reforma da cozinha"), reason: REASON, dryRun: true });
    expect(server.changes).toEqual([]);

    const response = await post({ steps: plan("Reforma da cozinha"), reason: REASON });

    const { batchId } = response.json();
    expect(server.changes).toContainEqual({ type: "organize", batchId });
  });
});

describe("batch through the actions", () => {
  it("Given a failing apply, When called as an action, Then the ActionError carries the step index", async () => {
    const failure = await failureOf(
      server.actions.organizeBatch(
        { steps: [{ tool: "subject_move", input: { subjectId: "nope", groupId: null } }], reason: REASON },
        "assistant",
      ),
    );

    expect(failure.details).toMatchObject({ stepIndex: 0 });
  });
});
