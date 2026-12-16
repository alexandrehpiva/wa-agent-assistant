import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { executeStep, runSteps } from "../../src/organize/executor.js";
import type { StepEnv } from "../../src/organize/types.js";
import { holdFirstThenRun } from "../helpers/organize-gate.js";
import { createWorld, failureOf, type World } from "../helpers/organize-world.js";
import { buildStack, type TestStack } from "../helpers/server-actions.js";
import { MONGO_START_TIMEOUT_MS, openTestDatabase, type TestDatabase } from "../helpers/server-mongo.js";

let database: TestDatabase;
let stack: TestStack;
let world: World;

beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);

afterAll(async () => {
  await database.drop();
});

beforeEach(async () => {
  stack = await buildStack(database);
  world = createWorld(stack);
});

const env = (patch: Partial<StepEnv> = {}): StepEnv => ({
  actor: "owner",
  reason: null,
  batchId: "batch-1",
  proposalId: null,
  now: () => 7_000_000,
  ...patch,
});

describe("the executor in one transaction (the base of the batch)", () => {
  it("Given two steps where the second is refused, When run in one transaction, Then nothing of the first persists", async () => {
    const subject = await world.subject("Reforma");
    const before = (await stack.actions.listChanges({ limit: 100 })).length;

    const failure = await failureOf(
      stack.organize.transaction((data) =>
        runSteps(data, env(), [
          { tool: "subject_rename", input: { subjectId: subject.id, title: "Reforma da cozinha" } },
          { tool: "subject_rename", input: { subjectId: subject.id, title: "Reforma da cozinha" } },
        ]),
      ),
    );

    expect(failure.details).toMatchObject({ rule: "no_change" });
    expect(await stack.actions.getSubject(subject.id)).toMatchObject({ title: "Reforma", version: 1 });
    expect((await stack.actions.listChanges({ limit: 100 })).length).toBe(before);
  });

  it("Given steps in order, When a later step uses what an earlier one created, Then it sees the state the earlier left and all rows share the batch id", async () => {
    const subject = await world.subject("Reforma");

    const outcomes = await stack.organize.transaction(async (data) => {
      const created = await executeStep(data, env(), {
        tool: "group_create",
        input: { title: "Projeto Atlas" },
      });
      const groupId = created.effect.createdId ?? "";
      const moved = await executeStep(data, env(), {
        tool: "subject_move",
        input: { subjectId: subject.id, groupId },
      });
      return [created, moved];
    });

    expect(outcomes.flatMap((o) => o.changes).every((c) => c.batchId === "batch-1")).toBe(true);
    const groupId = outcomes[0]?.effect.createdId ?? "";
    expect((await stack.actions.getSubject(subject.id)).groupId).toBe(groupId);
    expect((await stack.actions.listGroups("active"))[0]?.subjectCount).toBe(1);
  });

  it("Given a preview, When it runs steps, Then it sees their effects inside and nothing persists afterwards", async () => {
    const subject = await world.subject("Reforma");
    const before = (await stack.actions.listChanges({ limit: 100 })).length;

    const seen = await stack.organize.preview(async (data) => {
      await runSteps(data, env(), [
        { tool: "subject_rename", input: { subjectId: subject.id, title: "Novo título" } },
      ]);
      return {
        title: (await data.subjects.get(subject.id))?.title,
        version: (await data.subjects.get(subject.id))?.version,
      };
    });

    expect(seen).toEqual({ title: "Novo título", version: 2 });
    expect(await stack.actions.getSubject(subject.id)).toMatchObject({ title: "Reforma", version: 1 });
    expect((await stack.actions.listChanges({ limit: 100 })).length).toBe(before);
  });

  it("Given a step with a proposal id, When it runs, Then the row carries it and the reason of the environment", async () => {
    const subject = await world.subject("Reforma");

    const outcome = await stack.organize.transaction((data) =>
      executeStep(data, env({ proposalId: "p-1", reason: "aplicado pelo dono" }), {
        tool: "subject_rename",
        input: { subjectId: subject.id, title: "Novo" },
      }),
    );

    expect(outcome.changes[0]).toMatchObject({
      proposalId: "p-1",
      reason: "aplicado pelo dono",
      actor: "owner",
    });
  });

  it("Given the owner, When a step is refused inside a preview, Then the refusal leaves the data as it found it (the next step can still run)", async () => {
    const subject = await world.subject("Reforma");

    const result = await stack.organize.preview(async (data) => {
      const refused = await executeStep(data, env(), {
        tool: "subject_rename",
        input: { subjectId: subject.id, title: "Reforma" },
      }).then(
        () => null,
        (error: { code: string }) => error.code,
      );
      const next = await executeStep(data, env(), {
        tool: "subject_rename",
        input: { subjectId: subject.id, title: "Outro" },
      });
      return { refused, version: (await data.subjects.get(subject.id))?.version, rows: next.changes.length };
    });

    expect(result).toEqual({ refused: "rule_violation", version: 2, rows: 1 });
  });
});

describe("storage", () => {
  it("Given the repositories, When created, Then the folder and history indexes exist", async () => {
    const groups = (await database.db.collection("groups").indexes()).map((i) => i.name);
    const changes = (await database.db.collection("changes").indexes()).map((i) => i.name);

    expect(groups).toEqual(expect.arrayContaining(["state_1_order_1_createdAt_1"]));
    expect(changes).toEqual(
      expect.arrayContaining([
        "at_-1",
        "subjectIds_1_at_-1",
        "groupIds_1_at_-1",
        "batchId_1",
        "actor_1_at_-1",
      ]),
    );
  });
});

describe("concurrent writes with the same expected version (S-07)", () => {
  it("Given a write held open and a second one with the same version started meanwhile, When both finish, Then the first applies and the second is version_conflict", async () => {
    const subject = await world.subject("Reforma");

    const race = await holdFirstThenRun(
      stack,
      (actions) =>
        actions.organizeStep(
          "subject_rename",
          { subjectId: subject.id, title: "Primeira", expectedVersion: 1 },
          "owner",
        ),
      (actions) =>
        actions.organizeStep(
          "subject_rename",
          { subjectId: subject.id, title: "Segunda", expectedVersion: 1 },
          "owner",
        ),
    );

    expect(race.first.ok).toBe(true);
    expect(!race.second.ok && race.second.error).toMatchObject({
      code: "version_conflict",
      details: { expectedVersion: 1, currentVersion: 2 },
    });
    const after = await stack.actions.getSubject(subject.id);
    expect(after).toMatchObject({ title: "Primeira", version: 2 });
  });
});
