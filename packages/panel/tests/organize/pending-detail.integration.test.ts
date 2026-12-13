/**
 * The detail of a pending item: free text the assistant or a session attaches, kept with its author, changed by
 * `pending_rename`, taken back by undo, and absent from items stored before the field existed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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

const REASON = { reason: "adding what I want approved" };
const DETAIL = "Suggested reply: confirm Friday at ten and ask for the invoice.";

const pendingOf = async (eventId: string) => (await server.repos.events.get(eventId))?.pending;

describe("a pending item opened with a detail", () => {
  it("Given the assistant posts a pending item with a detail, When the event is read back, Then the detail and its author are kept", async () => {
    const subject = await world.subject("Reforma");
    const { event } = await server.actions.agentPostEvent(
      {
        subjectId: subject.id,
        kind: "note",
        summary: "Bruno asked about the window",
        sessions: [],
        pendingTitle: "Answer Bruno",
        pendingDetail: DETAIL,
      },
      "assistant",
    );

    const stored = await pendingOf(event.id);
    expect(stored).toMatchObject({
      title: "Answer Bruno",
      titleBy: "assistant",
      detail: DETAIL,
      detailBy: "assistant",
    });
    const served = await server.asOwner({ method: "GET", url: `/api/events?subjectId=${subject.id}` });
    expect((served.json() as { events: { pending: { detail?: string } }[] }).events[0]?.pending.detail).toBe(
      DETAIL,
    );
  });

  it("Given a pending item stored before the detail existed, When it is read and renamed, Then it has no detail and works as before", async () => {
    const subject = await world.subject("Reforma");
    const old = await world.pendingEvent(subject.id, 100, "Answer Ana");

    expect((await pendingOf(old.id))?.detail).toBeUndefined();
    await world.step("pending_rename", { eventId: old.id, title: "Answer Ana today" });
    const after = await pendingOf(old.id);
    expect(after?.title).toBe("Answer Ana today");
    expect(after?.detail).toBeUndefined();
  });

  it("Given a post with a detail but no pending title, When posted over the route, Then it is refused", async () => {
    const subject = await world.subject("Reforma");
    const response = await server.asAgent({
      method: "POST",
      url: "/api/agent/events",
      payload: { subjectId: subject.id, summary: "x", pendingDetail: DETAIL },
    });
    expect(response.statusCode).toBe(400);
  });
});

describe("pending_rename with a detail", () => {
  it("Given an open item, When the assistant sets a detail only, Then the title stays, the author is recorded and one change lists only the detail", async () => {
    const subject = await world.subject("Reforma");
    const pending = await world.pendingEvent(subject.id, 100, "Answer Ana");

    const written = await world.step(
      "pending_rename",
      { eventId: pending.id, detail: DETAIL, ...REASON },
      "assistant",
    );

    expect(await pendingOf(pending.id)).toMatchObject({
      title: "Answer Ana",
      detail: DETAIL,
      detailBy: "assistant",
    });
    const [row] = await server.actions.listChanges({ subjectId: subject.id, limit: 5 });
    expect(row).toMatchObject({ id: written.changeId, op: "pending_rename", fields: ["pendingDetail"] });
  });

  it("Given a detail, When the same detail is sent again, Then nothing is written (no_change)", async () => {
    const subject = await world.subject("Reforma");
    const pending = await world.pendingEvent(subject.id, 100);
    await world.step("pending_rename", { eventId: pending.id, detail: DETAIL, ...REASON }, "assistant");

    const failure = await failureOf(
      world.step("pending_rename", { eventId: pending.id, detail: DETAIL, ...REASON }, "assistant"),
    );

    expect(failure.code).toBe("rule_violation");
  });

  it("Given a detail, When it is set to null, Then the detail and its author are gone", async () => {
    const subject = await world.subject("Reforma");
    const pending = await world.pendingEvent(subject.id, 100);
    await world.step("pending_rename", { eventId: pending.id, detail: DETAIL, ...REASON }, "assistant");

    await world.step("pending_rename", { eventId: pending.id, detail: null, ...REASON }, "assistant");

    const after = await pendingOf(pending.id);
    expect(after?.detail).toBeUndefined();
    expect(after?.detailBy).toBeUndefined();
  });

  it("Given a call with neither title nor detail, When sent, Then the contract refuses it", async () => {
    const subject = await world.subject("Reforma");
    const pending = await world.pendingEvent(subject.id, 100);
    const response = await server.asOwner({
      method: "POST",
      url: "/api/organize/pending-rename",
      payload: { eventId: pending.id },
    });
    expect(response.statusCode).toBe(400);
  });

  it("Given a locked subject, When the assistant sets a detail, Then it is refused as locked", async () => {
    const subject = await world.subject("Reforma");
    const pending = await world.pendingEvent(subject.id, 100);
    await server.asOwner({
      method: "PATCH",
      url: `/api/subjects/${subject.id}`,
      payload: { locked: true },
    });

    const failure = await failureOf(
      world.step("pending_rename", { eventId: pending.id, detail: DETAIL, ...REASON }, "assistant"),
    );

    expect(failure.code).toBe("locked");
    expect((await pendingOf(pending.id))?.detail).toBeUndefined();
  });
});

describe("undo of a detail", () => {
  it("Given a detail set over an older one, When undone, Then the older detail returns with its author", async () => {
    const subject = await world.subject("Reforma");
    const pending = await world.pendingEvent(subject.id, 100);
    await world.step("pending_rename", { eventId: pending.id, detail: "First", ...REASON }, "session");
    const second = await world.step(
      "pending_rename",
      { eventId: pending.id, detail: "Second", ...REASON },
      "assistant",
    );

    await server.actions.organizeUndo({ changeId: second.changeId }, "owner");

    expect(await pendingOf(pending.id)).toMatchObject({ detail: "First", detailBy: "session" });
  });

  it("Given a first detail, When undone, Then the item has no detail again", async () => {
    const subject = await world.subject("Reforma");
    const pending = await world.pendingEvent(subject.id, 100);
    const written = await world.step(
      "pending_rename",
      { eventId: pending.id, detail: DETAIL, ...REASON },
      "assistant",
    );

    await server.actions.organizeUndo({ changeId: written.changeId }, "owner");

    const after = await pendingOf(pending.id);
    expect(after?.detail).toBeUndefined();
    expect(after?.detailBy).toBeUndefined();
  });

  it("Given a rename of title and detail together, When undone, Then both come back", async () => {
    const subject = await world.subject("Reforma");
    const pending = await world.pendingEvent(subject.id, 100, "Answer Ana");
    const written = await world.step(
      "pending_rename",
      { eventId: pending.id, title: "Answer Ana today", detail: DETAIL, ...REASON },
      "assistant",
    );

    await server.actions.organizeUndo({ changeId: written.changeId }, "owner");

    const after = await pendingOf(pending.id);
    expect(after?.title).toBe("Answer Ana");
    expect(after?.detail).toBeUndefined();
  });
});
