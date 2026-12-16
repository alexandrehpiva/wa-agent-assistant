/**
 * The hourly limit (S-09) under concurrency, against the real MongoDB. The database isolates transactions by snapshot,
 * so two transactions that count and then write different subjects do not conflict; these tests send many steps at
 * once and check that exactly the limit passes.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ActionError } from "../../src/actions/index.js";
import { createWorld, type World } from "../helpers/organize-world.js";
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

async function fresh(): Promise<void> {
  stack = await buildStack(database);
  world = createWorld(stack);
}

beforeEach(fresh);

const REASON = { reason: "organizando" };

function codeOf(result: PromiseSettledResult<unknown>): string | null {
  if (result.status === "fulfilled") return null;
  return result.reason instanceof ActionError ? result.reason.code : "unexpected";
}

describe("hourly limit under concurrency (S-09)", () => {
  const CASES: { limit: number; calls: number }[] = [
    { limit: 3, calls: 12 },
    { limit: 5, calls: 9 },
    { limit: 1, calls: 6 },
    { limit: 4, calls: 4 },
  ];

  for (const { limit, calls } of CASES) {
    it(`Given a limit of ${limit}, When the assistant and a session send ${calls} steps at once on different subjects, Then exactly ${Math.min(limit, calls)} pass and the others are rate_limited (3 rounds)`, async () => {
      for (let round = 0; round < 3; round += 1) {
        await fresh();
        stack.limits.stepsPerHour = limit;
        const subjects = [];
        for (let index = 0; index < calls; index += 1) subjects.push(await world.subject(`Assunto ${index}`));

        const results = await Promise.allSettled(
          subjects.map((subject, index) =>
            stack.actions.organizeStep(
              "subject_rename",
              { subjectId: subject.id, title: `Novo ${index}`, ...REASON },
              index % 2 === 0 ? "assistant" : "session",
            ),
          ),
        );

        const passed = results.filter((result) => result.status === "fulfilled").length;
        expect(passed).toBe(Math.min(limit, calls));
        for (const result of results) expect([null, "rate_limited"]).toContain(codeOf(result));
        const rows = await stack.actions.listChanges({ limit: 200 });
        expect(rows.filter((row) => row.op === "subject_rename")).toHaveLength(Math.min(limit, calls));
      }
    });
  }

  it("Given the limit reached by the assistant, When the owner writes in parallel with more assistant calls, Then every owner step passes and the assistant stays at the limit", async () => {
    stack.limits.stepsPerHour = 2;
    const subjects = [];
    for (let index = 0; index < 8; index += 1) subjects.push(await world.subject(`Assunto ${index}`));

    const results = await Promise.allSettled(
      subjects.map((subject, index) =>
        stack.actions.organizeStep(
          "subject_rename",
          { subjectId: subject.id, title: `Novo ${index}`, ...(index < 4 ? REASON : {}) },
          index < 4 ? "assistant" : "owner",
        ),
      ),
    );

    expect(results.slice(4).every((result) => result.status === "fulfilled")).toBe(true);
    expect(results.slice(0, 4).filter((result) => result.status === "fulfilled")).toHaveLength(2);
    expect(
      results
        .slice(0, 4)
        .map(codeOf)
        .filter((code) => code !== null),
    ).toEqual(["rate_limited", "rate_limited"]);
  });
});
