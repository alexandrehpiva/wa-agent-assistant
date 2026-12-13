import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createActions } from "../../src/actions/index.js";
import { createChangeBus } from "../../src/contracts/bus.js";
import { createOrganizeStore } from "../../src/store/index.js";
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

const HOUR_MS = 3_600_000;
const START = 10_000_000;

beforeEach(async () => {
  stack = await buildStack(database);
  stack.setNow(START);
  world = createWorld(stack);
});

async function rename(subjectId: string, title: string, actor: "assistant" | "session" | "owner") {
  return world.step(
    "subject_rename",
    { subjectId, title, ...(actor === "owner" ? {} : { reason: "organizando" }) },
    actor,
  );
}

describe("hourly limit (S-09, AC-O-18 without batches)", () => {
  it("Given a limit of 3, When the assistant and a session apply 3 steps, Then the 4th is rate_limited with retryAfterSec", async () => {
    stack.limits.stepsPerHour = 3;
    const subject = await world.subject("Reforma");
    stack.setNow(START);
    await rename(subject.id, "A1", "assistant");
    await rename(subject.id, "A2", "session");
    await rename(subject.id, "A3", "assistant");

    const failure = await failureOf(rename(subject.id, "A4", "session"));

    expect(failure.code).toBe("rate_limited");
    expect(failure.details).toMatchObject({ limit: 3, windowSec: 3600 });
    const retry = (failure.details as { retryAfterSec: number }).retryAfterSec;
    expect(retry).toBeGreaterThan(3590);
    expect(retry).toBeLessThanOrEqual(3600);
    expect((await stack.actions.getSubject(subject.id)).title).toBe("A3");
  });

  it("Given the limit reached, When the first step leaves the window, Then the next step is accepted", async () => {
    stack.limits.stepsPerHour = 2;
    const subject = await world.subject("Reforma");
    stack.setNow(START);
    await rename(subject.id, "B1", "assistant");
    stack.setNow(START + 1000);
    await rename(subject.id, "B2", "assistant");

    stack.setNow(START + 2000);
    const blocked = await failureOf(rename(subject.id, "B3", "assistant"));
    stack.setNow(START + HOUR_MS + 100);
    const accepted = await rename(subject.id, "B3", "assistant");

    const retry = (blocked.details as { retryAfterSec: number }).retryAfterSec;
    expect(retry).toBeGreaterThanOrEqual(3597);
    expect(retry).toBeLessThanOrEqual(3599);
    expect(accepted.target.version).toBeGreaterThan(1);
  });

  it("Given the limit reached, When the owner writes, Then no limit applies", async () => {
    stack.limits.stepsPerHour = 1;
    const subject = await world.subject("Reforma");
    stack.setNow(START);
    await rename(subject.id, "C1", "assistant");

    await rename(subject.id, "C2", "owner");
    await rename(subject.id, "C3", "owner");

    expect((await stack.actions.getSubject(subject.id)).title).toBe("C3");
  });

  it("Given a note, a pending resolution and a redirect that re-points, When counted, Then notes and repoints do not count and the redirect counts 1", async () => {
    stack.limits.stepsPerHour = 2;
    const a = await world.subject("A");
    const b = await world.subject("B");
    const c = await world.subject("C");
    await world.step("subject_redirect", { fromSubjectId: a.id, toSubjectId: b.id }, "owner");
    stack.setNow(START);
    await stack.actions.agentPostEvent(
      {
        subjectId: c.id,
        kind: "note",
        summary: "nota",
        sessions: [{ code: "k", name: null }],
        subjectStatus: "novo",
      },
      "assistant",
    );
    const pending = await world.pendingEvent(c.id, 5);
    await stack.actions.resolvePending(pending.id, "assistant");

    await world.step(
      "subject_redirect",
      { fromSubjectId: b.id, toSubjectId: c.id, reason: "mesmo assunto" },
      "assistant",
    );
    const second = await rename(c.id, "C novo", "assistant");

    expect(second.target.id).toBe(c.id);
    const third = await failureOf(rename(c.id, "C mais novo", "assistant"));
    expect(third.code).toBe("rate_limited");
  });

  it("Given a limit of 0 (proposals only), When the assistant writes, Then rate_limited, and a full window wait is announced", async () => {
    stack.limits.stepsPerHour = 0;
    const subject = await world.subject("Reforma");

    const failure = await failureOf(rename(subject.id, "D1", "assistant"));

    expect(failure.details).toEqual({ limit: 0, windowSec: 3600, retryAfterSec: 3600 });
  });

  it("Given steps already counted, When the process restarts, Then the count is still right", async () => {
    stack.limits.stepsPerHour = 1;
    const subject = await world.subject("Reforma");
    stack.setNow(START);
    await rename(subject.id, "E1", "assistant");

    const restarted = createActions({
      repos: stack.repos,
      organize: createOrganizeStore(database.connection.client, database.db),
      limits: { organizeStepsPerHour: () => 1 },
      daemon: stack.daemon,
      bus: createChangeBus(),
      language: "pt-BR",
      version: "test",
      now: () => START + 5,
    });
    const failure = await failureOf(
      restarted.organizeStep(
        "subject_rename",
        { subjectId: subject.id, title: "E2", reason: "de novo" },
        "assistant",
      ),
    );

    expect(failure.code).toBe("rate_limited");
  });

  it("Given no limits supplied, When the assistant applies steps, Then exactly the registry default (60) pass and the 61st is rate_limited", async () => {
    const defaults = createActions({
      repos: stack.repos,
      organize: stack.organize,
      daemon: stack.daemon,
      bus: createChangeBus(),
      language: "pt-BR",
      version: "test",
    });
    const subject = await world.subject("Reforma");

    for (let step = 1; step <= 60; step += 1) {
      const response = await defaults.organizeStep(
        "subject_rename",
        { subjectId: subject.id, title: `F${step}`, reason: "ok" },
        "assistant",
      );
      expect(response.target.version).toBe(step + 1);
    }
    const failure = await failureOf(
      defaults.organizeStep(
        "subject_rename",
        { subjectId: subject.id, title: "F61", reason: "ok" },
        "assistant",
      ),
    );

    expect(failure.code).toBe("rate_limited");
    expect(failure.details).toMatchObject({ limit: 60, windowSec: 3600 });
    expect((await stack.actions.getSubject(subject.id)).title).toBe("F60");
  });
});
