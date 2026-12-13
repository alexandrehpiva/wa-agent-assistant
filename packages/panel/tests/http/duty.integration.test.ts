/** `GET /api/health/duty` and the `classifier_corrections` collection, over the test MongoDB (AC-O-57). */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AGENT_TOKEN, buildTestServer, type TestServer } from "../helpers/server-http.js";
import { MONGO_START_TIMEOUT_MS, openTestDatabase, type TestDatabase } from "../helpers/server-mongo.js";

let database: TestDatabase;
let server: TestServer;

beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);

afterAll(async () => {
  await database.drop();
});

beforeEach(async () => {
  server = await buildTestServer(database);
});

afterEach(async () => {
  await server.app.close();
});

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
/** The stack clock starts at 1_000_000 ms (a Thursday in 1970), so the current week starts the Monday before. */
const CURRENT_WEEK_START = Date.UTC(1970, 0, 1) - 3 * 24 * HOUR;
const AT = 1_000_000;

describe("GET /api/health/duty", () => {
  it("Given a week of turns and corrections, When the owner asks, Then the turns with a panel write, the corrections and the rate come per week", async () => {
    // Given turns reported by the assistant (one wrote to the panel, one was corrected) and a stored correction
    server.daemon.turnStats = [
      { turnId: "t1", at: AT, channel: "phone", panelWriteCalls: 2 },
      { turnId: "t2", at: AT + 60_000, channel: "phone", panelWriteCalls: 0 },
      { turnId: "t3", at: AT + 120_000, channel: "phone", panelWriteCalls: 0 },
    ];
    await server.repos.corrections.record(
      [{ kind: "pending_resolved", subjectId: "sub-1", turnWindow: { from: AT + 59_000, to: AT + 61_000 } }],
      AT + 70_000,
    );

    // When the owner reads the measurement
    const response = await server.asOwner({ method: "GET", url: "/api/health/duty?weeks=2" });

    // Then the weeks come newest first with the numbers
    expect(response.statusCode).toBe(200);
    const body = response.json() as { weeks: Record<string, unknown>[] };
    expect(body.weeks).toHaveLength(2);
    expect(body.weeks[0]).toEqual({
      weekStart: CURRENT_WEEK_START,
      turns: 3,
      turnsWithPanelWrite: 1,
      turnsWithChange: 2,
      classifierCorrections: 1,
      correctionRate: 0.5,
    });
    expect(body.weeks[1]).toEqual({
      weekStart: CURRENT_WEEK_START - WEEK,
      turns: 0,
      turnsWithPanelWrite: 0,
      turnsWithChange: 0,
      classifierCorrections: 0,
      correctionRate: null,
    });
  });

  it("Given no weeks in the query, When the owner asks, Then four weeks come", async () => {
    const response = await server.asOwner({ method: "GET", url: "/api/health/duty" });

    expect(response.statusCode).toBe(200);
    expect((response.json() as { weeks: unknown[] }).weeks).toHaveLength(4);
  });

  it.each(["0", "27", "abc"])(
    "Given weeks=%s, When the owner asks, Then it is refused as invalid input",
    async (weeks) => {
      const response = await server.asOwner({ method: "GET", url: `/api/health/duty?weeks=${weeks}` });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: { code: "invalid_input", message: expect.any(String) } });
    },
  );

  it("Given the limit of 26 weeks, When the owner asks for it, Then 26 weeks come", async () => {
    const response = await server.asOwner({ method: "GET", url: "/api/health/duty?weeks=26" });

    expect((response.json() as { weeks: unknown[] }).weeks).toHaveLength(26);
  });

  it("Given the agent token or no credential, When the route is called, Then the agent is forbidden and the anonymous caller is unauthorized", async () => {
    const agent = await server.asAgent({ method: "GET", url: "/api/health/duty" });
    const anonymous = await server.anonymous({ method: "GET", url: "/api/health/duty" });

    expect(agent.statusCode).toBe(403);
    expect(anonymous.statusCode).toBe(401);
    expect(JSON.stringify(agent.json())).not.toContain(AGENT_TOKEN);
  });

  it("Given the assistant is not reachable, When the owner asks, Then the weeks still come, with the corrections and no turns", async () => {
    server.daemon.statsFail = true;
    await server.repos.corrections.record(
      [{ kind: "status_changed", subjectId: "sub-1", turnWindow: { from: AT, to: AT + 1000 } }],
      AT + 2000,
    );

    const response = await server.asOwner({ method: "GET", url: "/api/health/duty?weeks=1" });

    expect(response.statusCode).toBe(200);
    expect((response.json() as { weeks: unknown[] }).weeks).toEqual([
      {
        weekStart: CURRENT_WEEK_START,
        turns: 0,
        turnsWithPanelWrite: 0,
        turnsWithChange: 0,
        classifierCorrections: 1,
        correctionRate: null,
      },
    ]);
  });
});

describe("collection classifier_corrections", () => {
  it("Given corrections of different batch windows, When they are listed for an interval, Then only the overlapping ones come, oldest window first, with no storage id", async () => {
    await server.repos.corrections.record(
      [
        { kind: "pending_opened", subjectId: "a", turnWindow: { from: 5000, to: 6000 } },
        { kind: "status_changed", subjectId: "b", turnWindow: { from: 1000, to: 2000 } },
        { kind: "pending_resolved", subjectId: "c", turnWindow: { from: 9000, to: 9500 } },
      ],
      10_000,
    );

    const found = await server.repos.corrections.list({ since: 1500, until: 7000 });

    expect(found).toEqual([
      { at: 10_000, kind: "status_changed", subjectId: "b", turnWindow: { from: 1000, to: 2000 } },
      { at: 10_000, kind: "pending_opened", subjectId: "a", turnWindow: { from: 5000, to: 6000 } },
    ]);
  });

  it("Given an empty list, When recording, Then nothing is stored and nothing throws", async () => {
    await server.repos.corrections.record([], 1);

    expect(await server.repos.corrections.list({ since: 0, until: 10 })).toEqual([]);
  });
});
