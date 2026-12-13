import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import { setTimeout } from "node:timers/promises";
import { CONTRACT_VERSION, healthResponseSchema } from "@wa-agent/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PanelEvent, Subject } from "../../src/contracts/domain.js";
import { seedSubject } from "../helpers/seed-subjects.js";
import { chatMessage } from "../helpers/server-fake-daemon.js";
import { AGENT_TOKEN, buildTestServer, OWNER_TOKEN, type TestServer } from "../helpers/server-http.js";
import {
  MONGO_START_TIMEOUT_MS,
  mkTempDir,
  openTestDatabase,
  type TestDatabase,
} from "../helpers/server-mongo.js";

let database: TestDatabase;
let server: TestServer;
const cleanup: string[] = [];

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
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function createSubject(title: string, at: number): Promise<Subject> {
  return seedSubject(database.db, {
    title,
    status: `Situação de ${title}`,
    sessions: [],
    createdBy: "owner",
    at,
  });
}

async function createEvent(subjectId: string | null, at: number, withPending: boolean): Promise<PanelEvent> {
  return server.repos.events.insert({
    subjectId,
    kind: "note",
    at,
    summary: `Evento ${at}`,
    sessions: [],
    pending: withPending
      ? { title: "Responder a Ana", status: "open", openedAt: at, doneAt: null, doneBy: null }
      : null,
    source: { type: "agent" },
    viewId: null,
    createdBy: "agent",
  });
}

describe("authentication", () => {
  it("Given no credential, When an api route is called, Then 401 unauthorized with the error format", async () => {
    const response = await server.anonymous({ method: "GET", url: "/api/subjects" });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: { code: "unauthorized", message: expect.any(String) } });
  });

  it("Given the wrong token, When /auth is called, Then 401 and no cookie", async () => {
    const response = await server.anonymous({ method: "GET", url: "/auth?token=wrong" });

    expect(response.statusCode).toBe(401);
    expect(response.headers["set-cookie"]).toBeUndefined();
  });

  it("Given the owner token, When /auth is called, Then 303 to / with a strict HttpOnly 30-day cookie that is not the token", async () => {
    const response = await server.anonymous({ method: "GET", url: `/auth?token=${OWNER_TOKEN}` });

    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe("/");
    const cookie = response.cookies[0];
    expect(cookie).toMatchObject({
      name: "wa_panel_session",
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      maxAge: 2592000,
    });
    expect(cookie?.value).not.toContain(OWNER_TOKEN);
    expect(cookie?.value).not.toBe(OWNER_TOKEN);
  });

  it("Given a valid session cookie, When an api route is called, Then it answers", async () => {
    const response = await server.asOwner({ method: "GET", url: "/api/subjects" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ subjects: [] });
  });

  it("Given a forged cookie or the raw token as a cookie, When an api route is called, Then 401", async () => {
    const forged = await server.anonymous({
      method: "GET",
      url: "/api/subjects",
      headers: { cookie: "wa_panel_session=abc" },
    });
    const raw = await server.anonymous({
      method: "GET",
      url: "/api/subjects",
      headers: { cookie: `wa_panel_session=${OWNER_TOKEN}` },
    });

    expect(forged.statusCode).toBe(401);
    expect(raw.statusCode).toBe(401);
  });

  it("Given the owner token sent as a bearer, When an api route is called, Then it is refused", async () => {
    const response = await server.anonymous({
      method: "GET",
      url: "/api/subjects",
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });

    expect(response.statusCode).toBe(401);
  });

  it("Given a foreign Host, When any route is called, Then it is refused, even with the cookie", async () => {
    const response = await server.asOwner({
      method: "GET",
      url: "/api/health",
      headers: { host: "evil.example:80" },
    });
    const rebinding = await server.asOwner({
      method: "GET",
      url: "/api/subjects",
      headers: { host: `evil.example:${server.port}` },
    });

    expect(response.statusCode).toBe(403);
    expect(rebinding.statusCode).toBe(403);
  });

  it("Given the host localhost with the right port, When a route is called, Then it is accepted", async () => {
    const response = await server.asOwner({
      method: "GET",
      url: "/api/subjects",
      headers: { host: `localhost:${server.port}` },
    });

    expect(response.statusCode).toBe(200);
  });

  it("Given a foreign Origin or none, When the owner writes, Then it is refused; the same origin is accepted", async () => {
    const subject = await createSubject("Reforma da cozinha", 100);
    const patch = {
      method: "PATCH",
      url: `/api/subjects/${subject.id}`,
      payload: { title: "Cozinha" },
    } as const;

    const foreign = await server.asOwner({ ...patch, headers: { origin: "http://evil.example" } });
    const wrongPort = await server.asOwner({ ...patch, headers: { origin: "http://127.0.0.1:1" } });
    const missing = await server.app.inject({
      ...patch,
      headers: { host: `127.0.0.1:${server.port}`, cookie: server.ownerCookie },
    });
    const same = await server.asOwner(patch);

    expect(foreign.statusCode).toBe(403);
    expect(wrongPort.statusCode).toBe(403);
    expect(missing.statusCode).toBe(403);
    expect(same.statusCode).toBe(200);
  });

  it("Given logging on, When requests carry a token, a cookie and a body, Then the logs hold none of them", async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, done) {
        lines.push(String(chunk));
        done();
      },
    });
    await server.app.close();
    server = await buildTestServer(database, { logStream: stream });

    await server.anonymous({ method: "GET", url: "/auth?token=secret-query-value" });
    await server.asOwner({
      method: "POST",
      url: "/api/assistant/messages",
      payload: { text: "texto-privado-da-mensagem" },
    });
    await server.asAgent({ method: "GET", url: "/api/subjects" });
    await server.asOwner({
      method: "PATCH",
      url: "/api/subjects/x",
      payload: "{not json",
      headers: { "content-type": "application/json" },
    });

    const logged = lines.join("");
    expect(logged).toContain("/auth");
    expect(logged).not.toContain("secret-query-value");
    expect(logged).not.toContain("texto-privado-da-mensagem");
    expect(logged).not.toContain(OWNER_TOKEN);
    expect(logged).not.toContain(AGENT_TOKEN);
    expect(logged).not.toContain("wa_panel_session");
    expect(logged).not.toContain("not json");
  });
});

describe("agent scope (AC-12)", () => {
  it("Given the agent token, When owner-only routes are called, Then 403 forbidden and nothing changes", async () => {
    const subject = await createSubject("Reforma da cozinha", 100);
    const event = await createEvent(subject.id, 200, true);
    await server.actions.resolvePending(event.id, "owner");
    const attempts = [
      { method: "POST", url: "/api/assistant/messages", payload: { text: "oi" } },
      { method: "PATCH", url: `/api/subjects/${subject.id}`, payload: { state: "closed" } },
      { method: "POST", url: `/api/events/${event.id}/reopen` },
      { method: "PATCH", url: `/api/events/${event.id}`, payload: { subjectId: null } },
      { method: "GET", url: `/api/events/${event.id}/message` },
      { method: "GET", url: "/api/stream" },
      { method: "GET", url: "/views/any/frame" },
    ] as const;

    for (const attempt of attempts) {
      const response = await server.asAgent(attempt);
      expect(response.statusCode, `${attempt.method} ${attempt.url}`).toBe(403);
      expect(response.json().error.code).toBe("forbidden");
    }
    expect(server.daemon.asked).toEqual([]);
    expect((await server.repos.subjects.get(subject.id))?.state).toBe("open");
  });

  it("Given the agent token, When the agent routes are called, Then they work without an Origin", async () => {
    const subject = await createSubject("Reforma da cozinha", 100);
    const event = await createEvent(subject.id, 200, true);

    const list = await server.asAgent({ method: "GET", url: "/api/subjects" });
    const resolve = await server.asAgent({ method: "POST", url: `/api/events/${event.id}/resolve` });
    const post = await server.asAgent({
      method: "POST",
      url: "/api/agent/events",
      payload: { subjectId: subject.id, summary: "Bruno terminou a etapa", pendingTitle: "Conferir a obra" },
    });

    expect(list.statusCode).toBe(200);
    expect(resolve.json().event.pending).toMatchObject({ status: "done", doneBy: "agent" });
    expect(post.statusCode).toBe(200);
    expect(post.json().event).toMatchObject({ createdBy: "agent", kind: "note" });
  });

  it("Given the owner cookie, When the agent-only route is called, Then 403", async () => {
    const response = await server.asOwner({
      method: "POST",
      url: "/api/agent/events",
      payload: { newSubjectTitle: "x", summary: "y" },
    });

    expect(response.statusCode).toBe(403);
  });
});

describe("subjects (AC-6)", () => {
  it("Given three subjects, When listed, Then the newest activity is first with status and pending count", async () => {
    await createSubject("Reforma da cozinha", 100);
    const trip = await createSubject("Viagem", 300);
    await createSubject("Mudança", 200);
    await createEvent(trip.id, 300, true);
    await server.repos.subjects.touch(trip.id, 300);

    const response = await server.asOwner({ method: "GET", url: "/api/subjects" });

    const subjects = response.json().subjects as Subject[];
    expect(subjects.map((s) => s.title)).toEqual(["Viagem", "Mudança", "Reforma da cozinha"]);
    expect(subjects[0]).toMatchObject({
      status: "Situação de Viagem",
      openPendingCount: 1,
      lastActivityAt: 300,
    });
  });

  it("Given a closed subject, When filtering by state, Then closed ones are reachable and open ones are not mixed in", async () => {
    const a = await createSubject("Reforma da cozinha", 100);
    await createSubject("Viagem", 200);
    await server.asOwner({ method: "PATCH", url: `/api/subjects/${a.id}`, payload: { state: "closed" } });

    const closed = await server.asOwner({ method: "GET", url: "/api/subjects?state=closed" });
    const open = await server.asOwner({ method: "GET", url: "/api/subjects?state=open" });

    expect((closed.json().subjects as Subject[]).map((s) => s.title)).toEqual(["Reforma da cozinha"]);
    expect((open.json().subjects as Subject[]).map((s) => s.title)).toEqual(["Viagem"]);
  });

  it("Given invalid input, When the api is called, Then 400 invalid_input; unknown ids give 404", async () => {
    const badLimit = await server.asOwner({ method: "GET", url: "/api/subjects?limit=0" });
    const badState = await server.asOwner({ method: "GET", url: "/api/subjects?state=weird" });
    const badBody = await server.asOwner({ method: "PATCH", url: "/api/subjects/x", payload: {} });
    const missing = await server.asOwner({ method: "GET", url: "/api/subjects/nope" });
    const unknownRoute = await server.asOwner({ method: "GET", url: "/api/nothing" });

    expect(badLimit.json().error.code).toBe("invalid_input");
    expect(badState.statusCode).toBe(400);
    expect(badBody.statusCode).toBe(400);
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe("not_found");
    expect(unknownRoute.statusCode).toBe(404);
  });
});

describe("events and pending items (AC-7, AC-8)", () => {
  it("Given a subject with open and done items, When events are listed, Then newest first and the filters apply", async () => {
    const subject = await createSubject("Reforma da cozinha", 100);
    const older = await createEvent(subject.id, 200, true);
    await createEvent(subject.id, 300, false);
    const newest = await createEvent(subject.id, 400, true);
    await server.asOwner({ method: "POST", url: `/api/events/${older.id}/resolve` });
    const summaries = async (query: string) =>
      (
        (await server.asOwner({ method: "GET", url: `/api/events?subjectId=${subject.id}${query}` })).json()
          .events as PanelEvent[]
      ).map((e) => e.summary);

    expect(await summaries("")).toEqual(["Evento 400", "Evento 300", "Evento 200"]);
    expect(await summaries("&filter=pending_open")).toEqual(["Evento 400"]);
    expect(await summaries("&filter=pending_done")).toEqual(["Evento 200"]);
    expect(await summaries("&before=300&limit=1")).toEqual(["Evento 200"]);
    expect(await summaries(`&before=400&beforeId=${newest.id}&limit=1`)).toEqual(["Evento 300"]);
    expect(newest.pending?.status).toBe("open");
  });

  it("Given events without subject, When listed with subjectId=none, Then only those return", async () => {
    const subject = await createSubject("Reforma da cozinha", 100);
    await createEvent(subject.id, 200, false);
    await createEvent(null, 300, false);

    const response = await server.asOwner({ method: "GET", url: "/api/events?subjectId=none" });

    expect((response.json().events as PanelEvent[]).map((e) => e.summary)).toEqual(["Evento 300"]);
  });

  it("Given open items in two subjects and none, When the assistant lists open items without subjectId, Then all of them return, newest first", async () => {
    const kitchen = await createSubject("Reforma da cozinha", 100);
    const trip = await createSubject("Viagem da Ana", 100);
    await createEvent(kitchen.id, 200, true);
    await createEvent(trip.id, 300, true);
    await createEvent(null, 400, true);
    await createEvent(trip.id, 500, false);

    const response = await server.asAgent({ method: "GET", url: "/api/events?filter=pending_open&limit=10" });

    expect(response.statusCode).toBe(200);
    expect((response.json().events as PanelEvent[]).map((e) => e.summary)).toEqual([
      "Evento 400",
      "Evento 300",
      "Evento 200",
    ]);
  });

  it("Given an open item, When resolved then reopened, Then the subject count and the item follow", async () => {
    const subject = await createSubject("Reforma da cozinha", 100);
    const event = await createEvent(subject.id, 200, true);

    const resolved = await server.asOwner({ method: "POST", url: `/api/events/${event.id}/resolve` });
    const afterResolve = await server.asOwner({ method: "GET", url: `/api/subjects/${subject.id}` });
    const reopened = await server.asOwner({ method: "POST", url: `/api/events/${event.id}/reopen` });
    const afterReopen = await server.asOwner({ method: "GET", url: `/api/subjects/${subject.id}` });

    expect(resolved.json().event.pending).toMatchObject({ status: "done", doneBy: "owner" });
    expect(afterResolve.json().subject.openPendingCount).toBe(0);
    expect(reopened.json().event.pending).toMatchObject({ status: "open", doneAt: null });
    expect(afterReopen.json().subject.openPendingCount).toBe(1);
  });

  it("Given an event, When it is moved, Then it appears in the new subject", async () => {
    const from = await createSubject("Reforma da cozinha", 100);
    const to = await createSubject("Viagem", 100);
    const event = await createEvent(from.id, 200, false);

    const response = await server.asOwner({
      method: "PATCH",
      url: `/api/events/${event.id}`,
      payload: { subjectId: to.id },
    });

    expect(response.json().event.subjectId).toBe(to.id);
  });

  it("Given a WhatsApp event, When its message is requested, Then neighbours return with the focus", async () => {
    const event = await server.repos.events.insert({
      subjectId: null,
      kind: "owner_message",
      at: 50,
      summary: "Ana pediu algo",
      sessions: [],
      pending: null,
      source: { type: "whatsapp", messageId: "m2", seq: 2 },
      viewId: null,
      createdBy: "classifier",
    });
    server.daemon.messages = [
      chatMessage({ messageId: "m1", at: 40 }),
      chatMessage({ messageId: "m2", at: 50 }),
    ];

    const response = await server.asOwner({
      method: "GET",
      url: `/api/events/${event.id}/message?before=1&after=0`,
    });

    expect(response.json().messages).toEqual([
      expect.objectContaining({ messageId: "m1", focus: false }),
      expect.objectContaining({ messageId: "m2", focus: true }),
    ]);
    expect(server.daemon.contextCalls[0]).toMatchObject({ before: 1, after: 0 });
  });
});

describe("assistant messages (AC-9)", () => {
  it("Given a subject, When the owner sends a text, Then the outcome and the event come back", async () => {
    const subject = await createSubject("Reforma da cozinha", 100);

    const response = await server.asOwner({
      method: "POST",
      url: "/api/assistant/messages",
      payload: { text: "Resuma o orçamento", subjectId: subject.id },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().outgoing).toMatchObject({ status: "accepted", subjectId: subject.id });
    expect(response.json().event).toMatchObject({ kind: "panel_message", subjectId: subject.id });
    expect(server.daemon.asked[0]).toContain("Reforma da cozinha");
  });

  it("Given the daemon refuses, When the owner sends a text, Then the reason is shown", async () => {
    server.daemon.askResult = { accepted: false, reason: "Pedido recusado", runId: null };

    const response = await server.asOwner({
      method: "POST",
      url: "/api/assistant/messages",
      payload: { text: "Faça algo" },
    });

    expect(response.json().outgoing).toMatchObject({ status: "refused", reason: "Pedido recusado" });
  });

  it("Given an empty text, When sent, Then 400", async () => {
    const response = await server.asOwner({
      method: "POST",
      url: "/api/assistant/messages",
      payload: { text: "   " },
    });

    expect(response.statusCode).toBe(400);
  });
});

describe("assistant messages with pending references", () => {
  it("Given an open pending, When the owner references it by id, Then the stored title comes from the panel and the event shows the link", async () => {
    const subject = await createSubject("Reforma da cozinha", 100);
    const event = await createEvent(subject.id, 200, true);

    const response = await server.asOwner({
      method: "POST",
      url: "/api/assistant/messages",
      payload: { text: "Decida", subjectId: subject.id, pendingRefs: [{ eventId: event.id }] },
    });

    expect(response.statusCode).toBe(200);
    const { outgoing } = response.json();
    expect(outgoing.pendingRefs).toEqual([{ eventId: event.id, title: "Responder a Ana" }]);
    const listed = await server.asOwner({ method: "GET", url: `/api/events?subjectId=${subject.id}` });
    const linked = listed.json().events.find((e: PanelEvent) => e.id === event.id);
    expect(linked.pending.linkedOutgoingIds).toEqual([outgoing.id]);
  });

  it("Given a title sent in the reference, When the owner asks, Then 400 and nothing is sent", async () => {
    const subject = await createSubject("Reforma da cozinha", 100);
    const event = await createEvent(subject.id, 200, true);

    const response = await server.asOwner({
      method: "POST",
      url: "/api/assistant/messages",
      payload: { text: "Decida", pendingRefs: [{ eventId: event.id, title: "Forjado" }] },
    });

    expect(response.statusCode).toBe(400);
    expect(server.daemon.asked).toEqual([]);
  });

  it("Given six references, When the owner asks, Then 400", async () => {
    const pendingRefs = Array.from({ length: 6 }, (_, index) => ({ eventId: `e${index}` }));

    const response = await server.asOwner({
      method: "POST",
      url: "/api/assistant/messages",
      payload: { text: "Decida", pendingRefs },
    });

    expect(response.statusCode).toBe(400);
  });

  it("Given a reference to a done pending, When the owner asks, Then 400 invalid_input and nothing is sent", async () => {
    const subject = await createSubject("Reforma da cozinha", 100);
    const event = await createEvent(subject.id, 200, true);
    await server.actions.resolvePending(event.id, "owner");

    const response = await server.asOwner({
      method: "POST",
      url: "/api/assistant/messages",
      payload: { text: "Decida", pendingRefs: [{ eventId: event.id }] },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("invalid_input");
    expect(server.daemon.asked).toEqual([]);
  });

  it("Given a reference to an unknown event, When the owner asks, Then 404 not_found", async () => {
    const response = await server.asOwner({
      method: "POST",
      url: "/api/assistant/messages",
      payload: { text: "Decida", pendingRefs: [{ eventId: "ffffffffffffffffffffffff" }] },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe("not_found");
  });
});

describe("views (AC-10)", () => {
  async function publish(format: "markdown" | "html", body: string) {
    const response = await server.asAgent({
      method: "POST",
      url: "/api/views",
      payload: { title: "Comparativo", format, body },
    });
    return response.json().view as { id: string };
  }

  it("Given an html view, When its frame is requested, Then the document comes with the sandbox headers", async () => {
    const view = await publish("html", "<p>ola</p>");

    const response = await server.asOwner({ method: "GET", url: `/views/${view.id}/frame` });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("<p>ola</p>");
    expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(response.headers["content-security-policy"]).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: https:; font-src data: https:; media-src data: https:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
    );
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("Given a markdown view, When its frame is requested, Then 404, and the api returns the markdown", async () => {
    const view = await publish("markdown", "# titulo");

    const frame = await server.asOwner({ method: "GET", url: `/views/${view.id}/frame` });
    const api = await server.asOwner({ method: "GET", url: `/api/views/${view.id}` });

    expect(frame.statusCode).toBe(404);
    expect(api.json().view).toMatchObject({ format: "markdown", body: "# titulo" });
  });

  it("Given the frame route, When there is no cookie, Then 401", async () => {
    const view = await publish("html", "<p>ola</p>");

    expect((await server.anonymous({ method: "GET", url: `/views/${view.id}/frame` })).statusCode).toBe(401);
  });

  it("Given published views, When listed and updated, Then bodies are omitted in the list and the update is saved", async () => {
    const view = await publish("markdown", "a");
    await server.asAgent({
      method: "PUT",
      url: `/api/views/${view.id}`,
      payload: { body: "b", title: "Novo" },
    });

    const list = await server.asOwner({ method: "GET", url: "/api/views" });
    const one = await server.asAgent({ method: "GET", url: `/api/views/${view.id}` });

    expect(list.json().views).toEqual([expect.objectContaining({ title: "Novo", body: "" })]);
    expect(one.json().view.body).toBe("b");
  });

  it("Given a view body with an unknown field, When posted, Then 400", async () => {
    const response = await server.asAgent({
      method: "POST",
      url: "/api/views",
      payload: { title: "x", format: "html", body: "x", extra: true },
    });

    expect(response.statusCode).toBe(400);
  });
});

describe("live stream (AC-11)", () => {
  it("Given an open stream, When a pending item is resolved, Then a change event arrives", async () => {
    await server.app.close();
    server = await buildTestServer(database, { heartbeatMs: 50, realHeartbeat: true });
    const subject = await createSubject("Reforma da cozinha", 100);
    const event = await createEvent(subject.id, 200, true);
    await server.app.listen({ host: "127.0.0.1", port: server.port });
    const controller = new AbortController();
    const response = await fetch(`${server.origin}/api/stream`, {
      headers: { cookie: server.ownerCookie },
      signal: controller.signal,
    });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();

    await server.asOwner({ method: "POST", url: `/api/events/${event.id}/resolve` });
    let received = "";
    while (!received.includes("event: change") || !received.includes(": ping")) {
      const chunk = await reader.read();
      received += decoder.decode(chunk.value);
    }
    controller.abort();

    expect(received).toContain(
      `data: ${JSON.stringify({ type: "event", eventId: event.id, subjectId: subject.id })}`,
    );
    expect(received).toContain(`data: ${JSON.stringify({ type: "subject", subjectId: subject.id })}`);
  });

  function countSubscriptions(): { active(): number } {
    let active = 0;
    const original = server.bus.subscribe.bind(server.bus);
    server.bus.subscribe = (listener) => {
      active += 1;
      const unsubscribe = original(listener);
      return () => {
        active -= 1;
        unsubscribe();
      };
    };
    return { active: () => active };
  }

  async function until(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 100 && !condition(); attempt += 1) await setTimeout(20);
  }

  it("Given an open stream, When the client disconnects, Then the subscription is released", async () => {
    const subscriptions = countSubscriptions();
    await server.app.listen({ host: "127.0.0.1", port: server.port });
    const controller = new AbortController();
    const response = await fetch(`${server.origin}/api/stream`, {
      headers: { cookie: server.ownerCookie },
      signal: controller.signal,
    });
    await (response.body as ReadableStream<Uint8Array>).getReader().read();
    expect(subscriptions.active()).toBe(1);

    controller.abort();
    await until(() => subscriptions.active() === 0);

    expect(subscriptions.active()).toBe(0);
  });

  it("Given an open stream, When the server closes, Then the close finishes and the subscription is released", async () => {
    const subscriptions = countSubscriptions();
    await server.app.listen({ host: "127.0.0.1", port: server.port });
    const response = await fetch(`${server.origin}/api/stream`, { headers: { cookie: server.ownerCookie } });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();

    await server.app.close();

    expect(subscriptions.active()).toBe(0);
    await reader.read().then(
      (result) => expect(result.done).toBe(true),
      (error) => expect(error).toBeInstanceOf(TypeError),
    );
  });
});

describe("daemon down (AC-13)", () => {
  it("Given the daemon is down, When lists are read, Then they work; the message route says daemon_unavailable", async () => {
    server.daemon.reachable = false;
    const subject = await createSubject("Reforma da cozinha", 100);
    const event = await server.repos.events.insert({
      subjectId: subject.id,
      kind: "owner_message",
      at: 10,
      summary: "Ana pediu algo",
      sessions: [],
      pending: null,
      source: { type: "whatsapp", messageId: "m1", seq: 1 },
      viewId: null,
      createdBy: "classifier",
    });

    const subjects = await server.asOwner({ method: "GET", url: "/api/subjects" });
    const events = await server.asOwner({ method: "GET", url: `/api/events?subjectId=${subject.id}` });
    const message = await server.asOwner({ method: "GET", url: `/api/events/${event.id}/message` });
    const health = await server.anonymous({ method: "GET", url: "/api/health" });

    expect(subjects.statusCode).toBe(200);
    expect(events.json().events).toHaveLength(1);
    expect(message.statusCode).toBe(503);
    expect(message.json().error.code).toBe("daemon_unavailable");
    expect(health.json()).toMatchObject({ ok: true, daemon: { reachable: false, state: null } });
  });
});

describe("health and web assets", () => {
  it("Given the real health route, When it is read, Then it carries the contract version and parses as the contract (AC-O-73)", async () => {
    const response = await server.anonymous({ method: "GET", url: "/api/health" });

    expect(response.statusCode).toBe(200);
    expect(healthResponseSchema.parse(response.json()).contractVersion).toBe(CONTRACT_VERSION);
  });

  it("Given no credential, When health is read, Then it answers with no secret in it", async () => {
    const response = await server.anonymous({ method: "GET", url: "/api/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true, version: "0.0.0-test" });
    expect(response.body).not.toContain(OWNER_TOKEN);
    expect(response.body).not.toContain(AGENT_TOKEN);
    expect(response.body).not.toMatch(/sock|5511900000000/);
  });

  it("Given a built UI, When a client route is requested, Then the entry point is served; api paths still give json 404", async () => {
    const webRoot = mkTempDir("wa-panel-web");
    cleanup.push(webRoot);
    mkdirSync(join(webRoot, "assets"));
    writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>painel</title>");
    writeFileSync(join(webRoot, "assets", "app.js"), "console.log(1)");
    await server.app.close();
    server = await buildTestServer(database, { webRoot });

    const root = await server.anonymous({ method: "GET", url: "/" });
    const clientRoute = await server.anonymous({ method: "GET", url: "/assuntos/abc" });
    const asset = await server.anonymous({ method: "GET", url: "/assets/app.js" });
    const apiMissing = await server.asOwner({ method: "GET", url: "/api/nothing" });
    const viewMissing = await server.asOwner({ method: "GET", url: "/views/x/other" });

    expect(root.body).toContain("painel");
    expect(clientRoute.statusCode).toBe(200);
    expect(clientRoute.body).toContain("painel");
    expect(asset.body).toBe("console.log(1)");
    expect(apiMissing.headers["content-type"]).toContain("application/json");
    expect(apiMissing.statusCode).toBe(404);
    expect(viewMissing.statusCode).toBe(404);
    expect(viewMissing.headers["content-type"]).toContain("application/json");
  });

  it("Given a response, When any route answers, Then the hardening headers are present", async () => {
    const response = await server.asOwner({ method: "GET", url: "/api/subjects" });

    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["x-frame-options"]).toBe("DENY");
  });
});
