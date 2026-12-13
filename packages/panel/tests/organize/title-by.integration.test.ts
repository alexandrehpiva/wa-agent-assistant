/**
 * `titleBy`: who last wrote a title (subject, folder, pending item). The readers treat text written by anyone but the
 * owner as unverified, so every write of a title records its author and the routes carry the field.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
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

afterEach(async () => {
  await server.app.close();
});

const REASON = { reason: "organizando" };

async function subjectOver(id: string) {
  const response = await server.asOwner({ method: "GET", url: `/api/subjects/${id}` });
  return (response.json() as { subject: { title: string; titleBy?: string } }).subject;
}

async function groupOver(id: string) {
  const response = await server.asOwner({ method: "GET", url: "/api/groups" });
  return (response.json() as { groups: { id: string; title: string; titleBy?: string }[] }).groups.find(
    (group) => group.id === id,
  );
}

async function pendingOver(subjectId: string) {
  const response = await server.asOwner({ method: "GET", url: `/api/events?subjectId=${subjectId}` });
  const events = (response.json() as { events: { pending: { title: string; titleBy?: string } | null }[] })
    .events;
  return events[0]?.pending;
}

describe("titleBy on subjects", () => {
  it("Given a subject the owner created, When the assistant renames it and the owner renames it back, Then titleBy follows the last writer on the route", async () => {
    const subject = await world.subject("Reforma da cozinha");
    expect(await subjectOver(subject.id)).toMatchObject({ titleBy: "owner" });

    await world.step(
      "subject_rename",
      { subjectId: subject.id, title: "Cozinha nova", ...REASON },
      "assistant",
    );
    expect(await subjectOver(subject.id)).toMatchObject({ title: "Cozinha nova", titleBy: "assistant" });

    const back = await server.asOwner({
      method: "PATCH",
      url: `/api/subjects/${subject.id}`,
      payload: { title: "Reforma da cozinha" },
    });
    expect(back.statusCode).toBe(200);
    expect(await subjectOver(subject.id)).toMatchObject({ title: "Reforma da cozinha", titleBy: "owner" });
  });

  it("Given a session renamed a subject, When the assistant edits its status, Then titleBy stays the session (only a title write changes it)", async () => {
    const subject = await world.subject("Chamados de produção");
    await world.step("subject_rename", { subjectId: subject.id, title: "Chamados", ...REASON }, "session");

    await world.step(
      "subject_edit",
      { subjectId: subject.id, field: "status", value: "em análise", ...REASON },
      "assistant",
    );

    expect(await subjectOver(subject.id)).toMatchObject({ titleBy: "session" });
  });

  it("Given a new subject created by the assistant, When it is read, Then titleBy is the assistant", async () => {
    const created = await world.step(
      "subject_create",
      { title: "Janela de mudança", ...REASON },
      "assistant",
    );

    expect(await subjectOver(created.target.id)).toMatchObject({ titleBy: "assistant" });
  });
});

describe("titleBy on folders", () => {
  it("Given a folder the assistant created, When the owner edits its title, Then titleBy is the owner, and a color edit by the assistant leaves it alone", async () => {
    const id = await world.group("Projeto Atlas", "assistant");
    expect(await groupOver(id)).toMatchObject({ titleBy: "assistant" });

    const edited = await server.asOwner({
      method: "PATCH",
      url: `/api/groups/${id}`,
      payload: { field: "title", value: "Projeto Atlas 2" },
    });
    expect(edited.statusCode).toBe(200);
    expect(await groupOver(id)).toMatchObject({ title: "Projeto Atlas 2", titleBy: "owner" });

    await world.step("group_edit", { groupId: id, field: "color", value: "blue", ...REASON }, "assistant");

    expect(await groupOver(id)).toMatchObject({ titleBy: "owner" });
  });
});

describe("titleBy on pending items", () => {
  it("Given a pending item, When the assistant renames it and the owner renames it back, Then pending.titleBy follows the last writer", async () => {
    const subject = await world.subject("Chamados de produção");
    const event = await world.pendingEvent(subject.id, 50, "Responder a Ana");

    await world.step("pending_rename", { eventId: event.id, title: "Cobrar a Ana", ...REASON }, "assistant");
    expect(await pendingOver(subject.id)).toMatchObject({ title: "Cobrar a Ana", titleBy: "assistant" });

    await world.step("pending_rename", { eventId: event.id, title: "Responder a Ana" }, "owner");
    expect(await pendingOver(subject.id)).toMatchObject({ title: "Responder a Ana", titleBy: "owner" });
  });

  it("Given a post with a new subject title and a pending title, When a session writes it, Then both carry the session", async () => {
    const result = await server.actions.agentPostEvent(
      {
        newSubjectTitle: "Troca de fornecedor",
        kind: "note",
        summary: "Proposta recebida",
        sessions: [],
        pendingTitle: "Comparar propostas",
      },
      "session",
    );

    expect(result.event.pending).toMatchObject({ title: "Comparar propostas", titleBy: "session" });
    expect(await subjectOver(result.event.subjectId ?? "")).toMatchObject({ titleBy: "session" });
    expect(await pendingOver(result.event.subjectId ?? "")).toMatchObject({ titleBy: "session" });
  });
});
