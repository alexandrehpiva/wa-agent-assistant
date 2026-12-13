import { STEP_NAMES, STEP_TOOLS } from "@wa-agent/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Change } from "../../src/contracts/bus.js";
import { createWorld, type World } from "../helpers/organize-world.js";
import { editSubjectDirectly } from "../helpers/seed-subjects.js";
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

const AS_ASSISTANT = { "x-panel-actor": "assistant" };
const REASON = "organizando o painel";

describe("author of a write (spec section 2)", () => {
  it("Given the agent token, When the header says assistant, session, owner or nothing, Then the author is assistant, session, session, session", async () => {
    const subject = await world.subject("Reforma");
    const headers: [Record<string, string>, string][] = [
      [AS_ASSISTANT, "assistant"],
      [{ "x-panel-actor": "session" }, "session"],
      [{ "x-panel-actor": "owner" }, "session"],
      [{}, "session"],
    ];
    let index = 0;

    for (const [extra, expected] of headers) {
      index += 1;
      const response = await server.asAgent({
        method: "POST",
        url: "/api/organize/subject-rename",
        headers: extra,
        payload: { subjectId: subject.id, title: `Reforma ${index}`, reason: REASON },
      });
      expect(response.statusCode).toBe(200);
      const [change] = await server.actions.listChanges({ subjectId: subject.id, limit: 1 });
      expect(change?.actor, JSON.stringify(extra)).toBe(expected);
    }
  });

  it("Given the owner cookie, When it writes with a header claiming assistant, Then the author is still owner", async () => {
    const subject = await world.subject("Reforma");

    const response = await server.asOwner({
      method: "POST",
      url: "/api/organize/subject-rename",
      headers: AS_ASSISTANT,
      payload: { subjectId: subject.id, title: "Reforma da cozinha" },
    });

    expect(response.statusCode).toBe(200);
    const [change] = await server.actions.listChanges({ subjectId: subject.id, limit: 1 });
    expect(change).toMatchObject({ actor: "owner", reason: null });
  });

  it("Given the agent token, When it omits the reason, Then 400 invalid_input; an unknown field is also invalid_input", async () => {
    const subject = await world.subject("Reforma");

    const noReason = await server.asAgent({
      method: "POST",
      url: "/api/organize/subject-rename",
      payload: { subjectId: subject.id, title: "x" },
    });
    const extra = await server.asAgent({
      method: "POST",
      url: "/api/organize/subject-rename",
      payload: { subjectId: subject.id, title: "x", reason: REASON, locked: true },
    });

    expect(noReason.statusCode).toBe(400);
    expect(noReason.json().error.code).toBe("invalid_input");
    expect(extra.statusCode).toBe(400);
  });
});

describe("the agent token never reaches owner-only routes (AC-O-12)", () => {
  it("Given the agent token, When it sets locked, patches a folder or creates one by the owner route, Then 403 forbidden and nothing changes", async () => {
    const subject = await world.subject("Reforma");
    const group = await world.group("Atlas");
    const attempts = [
      { method: "PATCH", url: `/api/subjects/${subject.id}`, payload: { locked: true } },
      { method: "PATCH", url: `/api/groups/${group}`, payload: { field: "state", value: "active" } },
      { method: "PATCH", url: `/api/groups/${group}`, payload: { field: "locked", value: true } },
      { method: "POST", url: "/api/groups", payload: { title: "Nova" } },
    ] as const;

    for (const attempt of attempts) {
      const response = await server.asAgent({ ...attempt, headers: AS_ASSISTANT });
      expect(response.statusCode, `${attempt.method} ${attempt.url}`).toBe(403);
      expect(response.json().error.code).toBe("forbidden");
    }
    expect((await server.actions.getSubject(subject.id)).locked).toBe(false);
    expect((await server.actions.listGroups("active")).length).toBe(1);
  });

  it("Given the agent token, When it reads folders, subjects, detail, compare, similar and changes, Then 200", async () => {
    const a = await world.subject("Chamados de produção");
    const b = await world.subject("Chamados duplicado");
    await world.group("Atlas");
    const urls = [
      "/api/groups",
      "/api/subjects?state=open&groupId=none&includeRedirects=true&limit=10",
      `/api/subjects/${a.id}/detail`,
      `/api/compare?a=${a.id}&b=${b.id}`,
      `/api/similar?subjectId=${a.id}&limit=3`,
      "/api/similar?text=chamados",
      "/api/changes?actor=owner&limit=5&includeUndone=false",
      "/api/events?kinds=note,owner_message&from=0&to=99999999",
    ];

    for (const url of urls) {
      const response = await server.asAgent({ method: "GET", url });
      expect(response.statusCode, url).toBe(200);
    }
  });

  it("Given no credential, When an organization route is called, Then 401", async () => {
    const response = await server.anonymous({
      method: "POST",
      url: "/api/organize/group-create",
      payload: { title: "x" },
    });

    expect(response.statusCode).toBe(401);
  });
});

describe("errors map to the contract's status and details", () => {
  it("Given a locked subject, When the assistant writes, Then 409 locked with targetKind and targetId", async () => {
    const subject = await world.subject("Reforma");
    await server.asOwner({ method: "PATCH", url: `/api/subjects/${subject.id}`, payload: { locked: true } });

    const response = await server.asAgent({
      method: "POST",
      url: "/api/organize/subject-rename",
      headers: AS_ASSISTANT,
      payload: { subjectId: subject.id, title: "Novo", reason: REASON },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatchObject({
      code: "locked",
      details: { targetKind: "subject", targetId: subject.id },
    });
  });

  it("Given a stale version, When the write carries it, Then 409 version_conflict with both versions", async () => {
    const subject = await world.subject("Reforma");

    const response = await server.asOwner({
      method: "POST",
      url: "/api/organize/subject-rename",
      payload: { subjectId: subject.id, title: "Novo", expectedVersion: 7 },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error.details).toEqual({
      targetKind: "subject",
      targetId: subject.id,
      expectedVersion: 7,
      currentVersion: 1,
    });
  });

  it("Given a rule, When it is violated, Then 422 rule_violation with the rule", async () => {
    const subject = await world.subject("Reforma");

    const response = await server.asOwner({
      method: "POST",
      url: "/api/organize/subject-rename",
      payload: { subjectId: subject.id, title: "Reforma" },
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().error).toMatchObject({
      code: "rule_violation",
      details: { rule: "no_change", targetKind: "subject", targetId: subject.id },
    });
  });

  it("Given the hourly limit reached, When the assistant writes, Then 429 rate_limited with the details", async () => {
    server.limits.stepsPerHour = 1;
    const subject = await world.subject("Reforma");
    await server.asAgent({
      method: "POST",
      url: "/api/organize/subject-rename",
      headers: AS_ASSISTANT,
      payload: { subjectId: subject.id, title: "Um", reason: REASON },
    });

    const response = await server.asAgent({
      method: "POST",
      url: "/api/organize/subject-rename",
      headers: AS_ASSISTANT,
      payload: { subjectId: subject.id, title: "Dois", reason: REASON },
    });

    expect(response.statusCode).toBe(429);
    expect(response.json().error.details).toMatchObject({ limit: 1, windowSec: 3600 });
  });

  it("Given an unknown id or an invalid body, When written, Then 404 not_found and 400 invalid_input", async () => {
    const missing = await server.asOwner({
      method: "POST",
      url: "/api/organize/subject-rename",
      payload: { subjectId: "nope", title: "x" },
    });
    const invalid = await server.asOwner({
      method: "POST",
      url: "/api/organize/group-create",
      payload: { title: "" },
    });
    const badQuery = await server.asOwner({ method: "GET", url: "/api/subjects?state=bogus" });
    const both = await server.asOwner({ method: "GET", url: "/api/similar?subjectId=a&text=b" });

    expect(missing.statusCode).toBe(404);
    expect(invalid.statusCode).toBe(400);
    expect(badQuery.statusCode).toBe(400);
    expect(both.statusCode).toBe(400);
  });
});

describe("write responses hold only identifiers, numbers and states (S-16, AC-O-21)", () => {
  it("Given a fixture whose titles, statuses and summaries hold a marker, When the 13 steps run, Then no response contains the marker", async () => {
    const MARKER = "MARCADOR-DE-TERCEIROS";
    const group = await world.group(`Pasta ${MARKER}`);
    const a = await world.subject(`Assunto ${MARKER}`);
    const b = await world.subject(`Outro ${MARKER}`);
    const c = await world.subject(`Terceiro ${MARKER}`);
    await editSubjectDirectly(database.db, a.id, { status: `Status ${MARKER}` });
    const event = await world.pendingEvent(a.id, 100, `Pendência ${MARKER}`);
    await world.event(a.id, 110, { summary: `Resumo ${MARKER}` });
    const post = (url: string, payload: object) =>
      server.asAgent({ method: "POST", url, headers: AS_ASSISTANT, payload: { ...payload, reason: REASON } });
    const calls: [string, object][] = [
      ["group-create", { title: "Nova pasta" }],
      ["group-edit", { groupId: group, field: "color", value: "teal" }],
      ["subject-create", { title: "Criado", groupId: group }],
      ["subject-rename", { subjectId: b.id, title: "Renomeado" }],
      ["subject-edit", { subjectId: b.id, field: "status", value: "Novo estado" }],
      ["subject-move", { subjectId: b.id, groupId: group }],
      ["subject-state", { subjectId: b.id, state: "closed" }],
      ["events-move", { eventIds: [event.id], toSubjectId: b.id }],
      ["pending-rename", { eventId: event.id, title: "Renomeada" }],
      ["session-link", { subjectId: b.id, code: "obra" }],
      ["session-unlink", { subjectId: b.id, code: "obra" }],
      ["subject-redirect", { fromSubjectId: c.id, toSubjectId: a.id }],
      ["group-archive", { groupId: group }],
    ];

    const seen: string[] = [];
    for (const [step, payload] of calls) {
      const response = await post(`/api/organize/${step}`, payload);
      if (step !== "group-archive") expect(response.statusCode, step).toBe(200);
      expect(response.body, step).not.toContain(MARKER);
      seen.push(step);
    }

    expect(seen).toHaveLength(13);
  });

  it("Given every step name, When the routes are listed, Then each of the 13 has its dashed path registered", async () => {
    expect(STEP_NAMES).toHaveLength(13);
    for (const step of STEP_NAMES) {
      const route = STEP_TOOLS[step].route;
      const response = await server.anonymous({ method: "POST", url: route, payload: {} });
      expect(response.statusCode, route).toBe(401);
    }
  });
});

describe("folders over HTTP", () => {
  it("Given the owner, When a folder is created and patched, Then the answers carry the folder and the change", async () => {
    const created = await server.asOwner({
      method: "POST",
      url: "/api/groups",
      payload: { title: "Projeto Atlas", color: "blue", reason: "novo projeto" },
    });
    const id = created.json().group.id;
    const patched = await server.asOwner({
      method: "PATCH",
      url: `/api/groups/${id}`,
      payload: { field: "order", value: 500, expectedVersion: 1 },
    });
    const locked = await server.asOwner({
      method: "PATCH",
      url: `/api/groups/${id}`,
      payload: { field: "locked", value: true },
    });
    const archived = await server.asOwner({
      method: "PATCH",
      url: `/api/groups/${id}`,
      payload: { field: "state", value: "archived" },
    });

    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({
      group: { title: "Projeto Atlas", color: "blue", subjectCount: 0, version: 1 },
      change: { op: "group_create", actor: "owner", reason: "novo projeto" },
    });
    expect(patched.json().group).toMatchObject({ order: 500, version: 2 });
    expect(locked.json().group).toMatchObject({ locked: true, version: 3 });
    expect(archived.statusCode).toBe(200);
    expect(archived.json().group).toMatchObject({ state: "archived", version: 4 });
    const list = await server.asOwner({ method: "GET", url: "/api/groups?state=archived" });
    expect(list.json().groups.map((g: { id: string }) => g.id)).toEqual([id]);
  });
});

describe("subjects, events and the owner's patch", () => {
  it("Given a patch with several fields, When one is refused, Then none is applied; when all are valid, Then each is its own change in one batch", async () => {
    const subject = await world.subject("Reforma");
    const group = await world.group("Atlas");

    const refused = await server.asOwner({
      method: "PATCH",
      url: `/api/subjects/${subject.id}`,
      payload: { title: "Reforma da cozinha", state: "open" },
    });
    const applied = await server.asOwner({
      method: "PATCH",
      url: `/api/subjects/${subject.id}`,
      payload: { title: "Reforma da cozinha", status: "Em obra", groupId: group, reason: "arrumar" },
    });

    expect(refused.statusCode).toBe(422);
    expect(applied.statusCode).toBe(200);
    const body = applied.json();
    expect(body.subject).toMatchObject({
      title: "Reforma da cozinha",
      status: "Em obra",
      groupId: group,
      version: 4,
    });
    expect(body.changes.map((c: { op: string }) => c.op)).toEqual([
      "subject_rename",
      "subject_edit",
      "subject_move",
    ]);
    const batchIds = new Set(body.changes.map((c: { batchId: string }) => c.batchId));
    expect(batchIds.size).toBe(1);
    expect([...batchIds][0]).toEqual(expect.any(String));
    expect(body.changes.every((c: { reason: string }) => c.reason === "arrumar")).toBe(true);
  });

  it("Given a patch with an expected version, When it is stale, Then 409 and nothing changes", async () => {
    const subject = await world.subject("Reforma");

    const response = await server.asOwner({
      method: "PATCH",
      url: `/api/subjects/${subject.id}`,
      payload: { title: "Novo", status: "x", expectedVersion: 3 },
    });

    expect(response.statusCode).toBe(409);
    expect((await server.actions.getSubject(subject.id)).title).toBe("Reforma");
  });

  it("Given a locked subject, When the owner patches it, Then it succeeds (the owner ignores locks)", async () => {
    const subject = await world.subject("Reforma");
    await server.asOwner({ method: "PATCH", url: `/api/subjects/${subject.id}`, payload: { locked: true } });

    const response = await server.asOwner({
      method: "PATCH",
      url: `/api/subjects/${subject.id}`,
      payload: { title: "Novo", locked: false },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().subject).toMatchObject({ title: "Novo", locked: false });
  });

  it("Given an event, When the owner moves it by PATCH, Then it goes through events_move with history and movedFrom", async () => {
    const a = await world.subject("Chamados");
    const b = await world.subject("Janela");
    const event = await world.event(a.id, 100);

    const response = await server.asOwner({
      method: "PATCH",
      url: `/api/events/${event.id}`,
      payload: { subjectId: b.id },
    });

    expect(response.json().event).toMatchObject({ subjectId: b.id, movedFrom: a.id });
    const [change] = await server.actions.listChanges({ limit: 1 });
    expect(change).toMatchObject({ op: "events_move", actor: "owner", target: { id: b.id } });
  });

  it("Given a tombstone, When its events and the subject are read, Then events follow the destination and the subject is returned as the tombstone", async () => {
    const target = await world.subject("Chamados");
    const dup = await world.subject("Duplicado");
    await world.event(target.id, 100);
    await world.step("subject_redirect", { fromSubjectId: dup.id, toSubjectId: target.id });

    const events = await server.asAgent({ method: "GET", url: `/api/events?subjectId=${dup.id}` });
    const subject = await server.asAgent({ method: "GET", url: `/api/subjects/${dup.id}` });

    expect(events.json()).toMatchObject({ redirectedFrom: dup.id, subject: { id: target.id } });
    expect(events.json().events).toHaveLength(1);
    expect(subject.json().subject).toMatchObject({ state: "merged", mergedInto: target.id });
  });
});

describe("notices on the bus", () => {
  it("Given a step, When it commits, Then organize, group, subject and event notices follow; a refused step publishes nothing", async () => {
    const group = await world.group("Atlas");
    const a = await world.subject("Chamados");
    const b = await world.subject("Janela");
    const event = await world.event(a.id, 100);
    server.changes.length = 0;

    await server.asOwner({
      method: "POST",
      url: "/api/organize/subject-move",
      payload: { subjectId: a.id, groupId: group },
    });
    await server.asOwner({
      method: "POST",
      url: "/api/organize/events-move",
      payload: { eventIds: [event.id], toSubjectId: b.id },
    });
    const afterTwo = [...server.changes];
    server.changes.length = 0;
    await server.asOwner({
      method: "POST",
      url: "/api/organize/subject-move",
      payload: { subjectId: a.id, groupId: group },
    });

    expect(afterTwo[0]).toMatchObject({ type: "organize", changeId: expect.any(String) });
    expect(afterTwo).toEqual(
      expect.arrayContaining<Change>([
        { type: "group", groupId: group },
        { type: "subject", subjectId: a.id },
        { type: "subject", subjectId: b.id },
        { type: "event", eventId: event.id, subjectId: null },
      ]),
    );
    expect(server.changes).toEqual([]);
  });
});
