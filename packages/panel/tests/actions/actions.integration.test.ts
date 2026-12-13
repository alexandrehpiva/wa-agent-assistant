import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ActionError } from "../../src/actions/index.js";
import { seedSubject } from "../helpers/seed-subjects.js";
import { buildStack, type TestStack } from "../helpers/server-actions.js";
import { chatMessage, SELF_CHAT } from "../helpers/server-fake-daemon.js";
import { MONGO_START_TIMEOUT_MS, openTestDatabase, type TestDatabase } from "../helpers/server-mongo.js";

let database: TestDatabase;
let stack: TestStack;

beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);

afterAll(async () => {
  await database.drop();
});

beforeEach(async () => {
  stack = await buildStack(database);
});

/** A post as the assistant; the tests read the event it recorded. */
async function agentPost(body: Parameters<TestStack["actions"]["agentPostEvent"]>[0]) {
  return (await stack.actions.agentPostEvent(body, "assistant")).event;
}

async function kitchenWithPending() {
  const post = await agentPost({
    newSubjectTitle: "Reforma da cozinha",
    kind: "session_question",
    summary: "Bruno pergunta qual bancada comprar",
    pendingTitle: "Escolher a bancada",
    sessions: [{ code: "k1", name: "obra" }],
  });
  return post;
}

async function failureOf(promise: Promise<unknown>): Promise<ActionError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ActionError) return error;
    throw error;
  }
  throw new Error("expected the action to fail");
}

describe("agentPostEvent", () => {
  it("Given a new subject title, When the agent posts a pending event, Then subject, event and counter exist", async () => {
    const event = await kitchenWithPending();

    const subject = await stack.actions.getSubject(event.subjectId ?? "");
    expect(subject).toMatchObject({ title: "Reforma da cozinha", openPendingCount: 1, createdBy: "agent" });
    expect(subject.sessions).toEqual([{ code: "k1", name: "obra" }]);
    expect(event).toMatchObject({ createdBy: "agent", source: { type: "agent" }, kind: "session_question" });
    expect(event.pending?.status).toBe("open");
    expect(stack.changes).toEqual(
      expect.arrayContaining([
        { type: "event", eventId: event.id, subjectId: subject.id },
        { type: "subject", subjectId: subject.id },
      ]),
    );
  });

  it("Given an existing subject, When the agent posts with a status and a session, Then both are applied", async () => {
    const first = await kitchenWithPending();

    await agentPost({
      subjectId: first.subjectId ?? "",
      kind: "note",
      summary: "Ana aprovou o orçamento",
      sessions: [
        { code: "k1", name: null },
        { code: "k2", name: "compras" },
      ],
      subjectStatus: "Orçamento aprovado",
    });

    const subject = await stack.actions.getSubject(first.subjectId ?? "");
    expect(subject.status).toBe("Orçamento aprovado");
    expect(subject.sessions).toEqual([
      { code: "k1", name: "obra" },
      { code: "k2", name: "compras" },
    ]);
  });

  it("Given an unknown subject id, When the agent posts, Then not_found", async () => {
    const error = await failureOf(agentPost({ subjectId: "nope", kind: "note", summary: "x", sessions: [] }));

    expect(error.code).toBe("not_found");
  });
});

describe("resolve and reopen", () => {
  it("Given an open pending, When the owner resolves it, Then it is done, counted and published", async () => {
    const event = await kitchenWithPending();
    stack.changes.length = 0;

    const done = await stack.actions.resolvePending(event.id, "owner");

    expect(done.pending).toMatchObject({ status: "done", doneBy: "owner" });
    expect((await stack.actions.getSubject(event.subjectId ?? "")).openPendingCount).toBe(0);
    expect(stack.changes).toContainEqual({ type: "event", eventId: event.id, subjectId: event.subjectId });
  });

  it("Given a done pending, When it is resolved again, Then nothing changes and nothing is published", async () => {
    const event = await kitchenWithPending();
    const first = await stack.actions.resolvePending(event.id, "assistant");
    stack.changes.length = 0;

    const second = await stack.actions.resolvePending(event.id, "owner");

    expect(second.pending?.doneBy).toBe("agent");
    expect(second.pending?.doneAt).toBe(first.pending?.doneAt);
    expect(stack.changes).toEqual([]);
  });

  it("Given a done pending, When the owner reopens it, Then it counts again", async () => {
    const event = await kitchenWithPending();
    await stack.actions.resolvePending(event.id, "owner");

    const reopened = await stack.actions.reopenPending(event.id, "owner");

    expect(reopened.pending?.status).toBe("open");
    expect((await stack.actions.getSubject(event.subjectId ?? "")).openPendingCount).toBe(1);
  });

  it("Given an event without pending, When resolved, Then invalid_input; unknown event gives not_found", async () => {
    const note = await agentPost({
      newSubjectTitle: "Viagem",
      kind: "note",
      summary: "so uma nota",
      sessions: [],
    });

    expect((await failureOf(stack.actions.resolvePending(note.id, "owner"))).code).toBe("invalid_input");
    expect((await failureOf(stack.actions.resolvePending("nope", "owner"))).code).toBe("not_found");
  });
});

describe("moveEvent and updateSubject", () => {
  it("Given an event, When it moves to another subject, Then both subjects are published and the target is touched", async () => {
    const event = await kitchenWithPending();
    const other = await seedSubject(database.db, {
      title: "Viagem",
      status: "",
      sessions: [],
      createdBy: "owner",
      at: 1,
    });
    stack.changes.length = 0;

    const moved = await stack.actions.moveEvent(event.id, other.id);

    expect(moved.subjectId).toBe(other.id);
    expect((await stack.actions.getSubject(other.id)).openPendingCount).toBe(1);
    expect(stack.changes).toEqual(
      expect.arrayContaining([
        { type: "subject", subjectId: event.subjectId },
        { type: "subject", subjectId: other.id },
      ]),
    );
  });

  it("Given a subject, When the owner renames and closes it, Then the changes are saved and published", async () => {
    const event = await kitchenWithPending();
    const id = event.subjectId ?? "";
    stack.changes.length = 0;

    const renamed = await stack.actions.updateSubject(id, { title: "Cozinha nova" });
    const closed = await stack.actions.updateSubject(id, { state: "closed" });
    const reopened = await stack.actions.updateSubject(id, { state: "open" });

    expect(renamed.subject.title).toBe("Cozinha nova");
    expect(closed.subject.state).toBe("closed");
    expect(reopened.subject.state).toBe("open");
    expect(stack.changes.filter((change) => change.type === "subject")).toHaveLength(3);
    expect((await failureOf(stack.actions.updateSubject("nope", { title: "x" }))).code).toBe("not_found");
  });
});

describe("askAssistant", () => {
  it("Given a subject, When the owner asks, Then the daemon gets the subject context and an event is recorded", async () => {
    const posted = await kitchenWithPending();
    const subjectId = posted.subjectId ?? "";
    stack.changes.length = 0;

    const { outgoing, event } = await stack.actions.askAssistant("Compare as duas bancadas", subjectId);

    expect(stack.daemon.asked).toHaveLength(1);
    expect(stack.daemon.asked[0]).toContain('"Reforma da cozinha"');
    expect(stack.daemon.asked[0]).toContain("obra");
    expect(stack.daemon.asked[0]).toContain("Compare as duas bancadas");
    expect(outgoing).toMatchObject({ status: "accepted", reason: null, runId: "run-1", subjectId });
    expect(event).toMatchObject({
      kind: "panel_message",
      summary: "Compare as duas bancadas",
      subjectId,
      createdBy: "owner",
      source: { type: "panel", outgoingId: outgoing.id },
    });
    expect(stack.changes).toContainEqual({ type: "event", eventId: event.id, subjectId });
  });

  it("Given the English catalog, When the owner asks inside a subject, Then the prefix is in English", async () => {
    stack = await buildStack(database, "en");
    const posted = await kitchenWithPending();

    await stack.actions.askAssistant("Compare", posted.subjectId);

    expect(stack.daemon.asked[0]).toMatch(/^\[Message sent from the panel, about the subject/);
  });

  it("Given the daemon refuses, When the owner asks, Then the refusal and its reason are recorded", async () => {
    stack.daemon.askResult = { accepted: false, reason: "Pedido recusado pela política", runId: null };

    const { outgoing, event } = await stack.actions.askAssistant("Faça algo", null);

    expect(outgoing).toMatchObject({ status: "refused", reason: "Pedido recusado pela política" });
    expect(event.subjectId).toBeNull();
  });

  it("Given the daemon is down, When the owner asks, Then a failed outgoing keeps the text", async () => {
    stack.daemon.askThrows = true;

    const { outgoing } = await stack.actions.askAssistant("Faça algo", null);

    expect(outgoing.status).toBe("failed");
    expect(outgoing.reason).toMatch(/não respondeu/);
    expect(await stack.repos.outgoing.list(10)).toHaveLength(1);
  });

  it("Given a very long text, When sent, Then the event summary is cut to the limit", async () => {
    const { event } = await stack.actions.askAssistant("a".repeat(900), null);

    expect(event.summary).toHaveLength(600);
    expect(event.summary.endsWith("...")).toBe(true);
  });

  it("Given an unknown subject, When the owner asks, Then not_found and the daemon is not called", async () => {
    expect((await failureOf(stack.actions.askAssistant("oi", "nope"))).code).toBe("not_found");
    expect(stack.daemon.asked).toEqual([]);
  });
});

describe("views", () => {
  it("Given a subject, When a view is created, Then a view_published event links it and the subject is touched", async () => {
    const posted = await kitchenWithPending();
    stack.changes.length = 0;

    const { view, event } = await stack.actions.createView(
      { subjectId: posted.subjectId, title: "Comparativo", format: "markdown", body: "# a" },
      "agent",
    );

    expect(event).toMatchObject({ kind: "view_published", viewId: view.id, subjectId: posted.subjectId });
    expect(event.summary).toBe("Vista publicada: Comparativo");
    expect(stack.changes).toContainEqual({ type: "view", viewId: view.id, subjectId: posted.subjectId });
  });

  it("Given no subject, When a view is created, Then the event has no subject", async () => {
    const { event } = await stack.actions.createView(
      { subjectId: null, title: "Painel", format: "html", body: "<p>oi</p>" },
      "owner",
    );

    expect(event.subjectId).toBeNull();
  });

  it("Given a view, When updated, Then the body changes and a view change is published", async () => {
    const { view } = await stack.actions.createView(
      { subjectId: null, title: "Painel", format: "markdown", body: "a" },
      "agent",
    );
    stack.changes.length = 0;

    const updated = await stack.actions.updateView(view.id, { body: "b" });

    expect(updated.body).toBe("b");
    expect(stack.changes).toEqual([{ type: "view", viewId: view.id, subjectId: null }]);
    expect((await failureOf(stack.actions.updateView("nope", { body: "x" }))).code).toBe("not_found");
  });

  it("Given an unknown subject, When a view is created for it, Then not_found", async () => {
    const error = await failureOf(
      stack.actions.createView({ subjectId: "nope", title: "x", format: "markdown", body: "x" }, "agent"),
    );

    expect(error.code).toBe("not_found");
  });
});

describe("messageOf", () => {
  async function whatsappEvent() {
    return stack.repos.events.insert({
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
  }

  it("Given a WhatsApp event, When its message is read, Then neighbours come in time order with the focus marked", async () => {
    const event = await whatsappEvent();
    stack.daemon.messages = [
      chatMessage({ messageId: "m3", at: 60 }),
      chatMessage({ messageId: "m2", at: 50 }),
      chatMessage({ messageId: "m1", at: 40 }),
    ];

    const messages = await stack.actions.messageOf(event.id, 1, 1);

    expect(messages.map((m) => [m.messageId, m.focus])).toEqual([
      ["m1", false],
      ["m2", true],
      ["m3", false],
    ]);
    expect(stack.daemon.contextCalls).toEqual([
      { selfChat: SELF_CHAT, messageId: "m2", before: 1, after: 1 },
    ]);
  });

  it("Given the daemon is down, When a message is read, Then daemon_unavailable", async () => {
    const event = await whatsappEvent();
    stack.daemon.reachable = false;

    expect((await failureOf(stack.actions.messageOf(event.id, 1, 1))).code).toBe("daemon_unavailable");
  });

  it("Given an event that came from the agent, When its message is read, Then invalid_input", async () => {
    const posted = await kitchenWithPending();

    expect((await failureOf(stack.actions.messageOf(posted.id, 1, 1))).code).toBe("invalid_input");
  });
});

describe("health", () => {
  it("Given a daemon that answers, When health is read, Then it reports the daemon and the ingest state", async () => {
    await stack.repos.ingest.save({ lastSeq: 7 });

    const health = await stack.actions.health();

    expect(health).toMatchObject({
      ok: true,
      version: "0.0.0-test",
      daemon: { reachable: true, state: "connected" },
    });
    expect(health.ingest.lastSeq).toBe(7);
  });

  it("Given the daemon is down, When health is read, Then it still answers", async () => {
    stack.daemon.reachable = false;

    expect((await stack.actions.health()).daemon).toEqual({ reachable: false, state: null });
  });
});
