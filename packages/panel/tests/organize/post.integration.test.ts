import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SessionRef } from "../../src/contracts/domain.js";
import { createWorld, failureOf, type World } from "../helpers/organize-world.js";
import { editSubjectDirectly } from "../helpers/seed-subjects.js";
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

const note = { kind: "note" as const, summary: "Bruno confirmou a janela", sessions: [] as SessionRef[] };

describe("wa_panel_post produces changes with the author and no reason", () => {
  it("Given a new subject with status and sessions, When the assistant posts, Then subject_create and session_link rows exist with actor assistant and reason null", async () => {
    const { event } = await stack.actions.agentPostEvent(
      {
        ...note,
        newSubjectTitle: "Janela de mudança",
        subjectStatus: "Aguardando aprovação",
        sessions: [{ code: "infra-atlas", name: "Infra" }],
        pendingTitle: "Aprovar a janela",
      },
      "assistant",
    );

    const subject = await stack.actions.getSubject(event.subjectId ?? "");
    const changes = await stack.actions.listChanges({ subjectId: subject.id, limit: 10 });
    expect(subject).toMatchObject({
      status: "Aguardando aprovação",
      openPendingCount: 1,
      createdBy: "agent",
    });
    expect(subject.sessions).toEqual([{ code: "infra-atlas", name: "Infra" }]);
    expect(changes.map((c) => [c.op, c.actor, c.reason])).toEqual([
      ["session_link", "assistant", null],
      ["subject_create", "assistant", null],
    ]);
  });

  it("Given an existing subject, When a session posts the same status and sessions again, Then only the note is written (a repeat is not a change)", async () => {
    const subject = await world.subject("Reforma");
    await stack.actions.agentPostEvent(
      { ...note, subjectId: subject.id, subjectStatus: "Em obra", sessions: [{ code: "obra", name: null }] },
      "session",
    );
    const before = (await stack.actions.listChanges({ subjectId: subject.id, limit: 20 })).length;

    const again = await stack.actions.agentPostEvent(
      { ...note, subjectId: subject.id, subjectStatus: "Em obra", sessions: [{ code: "obra", name: null }] },
      "session",
    );

    expect(again.event.subjectId).toBe(subject.id);
    expect((await stack.actions.listChanges({ subjectId: subject.id, limit: 20 })).length).toBe(before);
    const rows = await stack.actions.listChanges({ subjectId: subject.id, limit: 20 });
    expect(
      rows
        .filter((c) => c.actor === "session")
        .map((c) => c.op)
        .sort(),
    ).toEqual(["session_link", "subject_edit"]);
  });

  it("Given a tombstone id (S-17), When a note is posted, Then it goes into the destination and the answer carries redirectedFrom", async () => {
    const target = await world.subject("Chamados");
    const dup = await world.subject("Duplicado");
    await world.step("subject_redirect", { fromSubjectId: dup.id, toSubjectId: target.id });

    const result = await stack.actions.agentPostEvent({ ...note, subjectId: dup.id }, "assistant");

    expect(result.event.subjectId).toBe(target.id);
    expect(result.redirectedFrom).toBe(dup.id);
  });

  it("Given an unknown subject id, When posted, Then not_found and no event exists", async () => {
    const failure = await failureOf(
      stack.actions.agentPostEvent({ ...note, subjectId: "nope" }, "assistant"),
    );

    expect(failure.code).toBe("not_found");
    expect(await stack.actions.listEvents({ filter: "all", limit: 5 })).toMatchObject({ events: [] });
  });
});

describe("posts to a locked subject (S-06, AC-O-10)", () => {
  it("Given a locked subject, When the assistant posts only a note or a pending item, Then it succeeds", async () => {
    const subject = await world.subject("Chamados");
    await stack.actions.updateSubject(subject.id, { locked: true });

    const result = await stack.actions.agentPostEvent(
      { ...note, subjectId: subject.id, pendingTitle: "Confirmar sábado" },
      "assistant",
    );

    expect(result.event.subjectId).toBe(subject.id);
    expect((await stack.actions.getSubject(subject.id)).openPendingCount).toBe(1);
  });

  it("Given a locked subject, When the post carries subjectStatus or new sessions, Then it is locked and the note is not written either", async () => {
    const subject = await world.subject("Chamados");
    await stack.actions.updateSubject(subject.id, { locked: true });

    const withStatus = await failureOf(
      stack.actions.agentPostEvent({ ...note, subjectId: subject.id, subjectStatus: "Novo" }, "assistant"),
    );
    const withSession = await failureOf(
      stack.actions.agentPostEvent(
        { ...note, subjectId: subject.id, sessions: [{ code: "obra", name: null }] },
        "session",
      ),
    );

    expect(withStatus.code).toBe("locked");
    expect(withSession.code).toBe("locked");
    expect(
      (await stack.actions.listEvents({ subjectId: subject.id, filter: "all", limit: 5 })).events,
    ).toEqual([]);
  });
});

describe("version bumps by other writers (S-07)", () => {
  it("Given a legacy update and a new pending item, When the counts change, Then the version rises; a plain note leaves it", async () => {
    const subject = await world.subject("Chamados");
    const start = subject.version;

    await stack.actions.agentPostEvent({ ...note, subjectId: subject.id }, "assistant");
    const afterNote = (await stack.actions.getSubject(subject.id)).version;
    await stack.actions.agentPostEvent(
      { ...note, subjectId: subject.id, pendingTitle: "Responder" },
      "assistant",
    );
    const afterPending = (await stack.actions.getSubject(subject.id)).version;
    await editSubjectDirectly(database.db, subject.id, { status: "Atualizado" });
    const afterClassifier = (await stack.actions.getSubject(subject.id)).version;

    expect(afterNote).toBe(start);
    expect(afterPending).toBe(start + 1);
    expect(afterClassifier).toBe(start + 2);
  });
});
