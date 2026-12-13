import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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

const changesOf = (filter: { subjectId?: string; groupId?: string } = {}) =>
  stack.actions.listChanges({ ...filter, limit: 100 });

describe("folders", () => {
  it("Given no folders, When two are created, Then each gets the highest order plus 100 and version 1", async () => {
    const first = await world.group("Projeto Atlas");
    const second = await world.group("Casa");

    const groups = await stack.actions.listGroups("active");

    expect(groups.map((g) => [g.title, g.order, g.version, g.subjectCount, g.state, g.color])).toEqual([
      ["Projeto Atlas", 100, 1, 0, "active", "slate"],
      ["Casa", 200, 1, 0, "active", "slate"],
    ]);
    expect([first, second]).toEqual(groups.map((g) => g.id));
  });

  it("Given a folder, When one field is edited, Then the version rises and the change keeps before and after", async () => {
    const id = await world.group("Atlas");

    const response = await world.step("group_edit", { groupId: id, field: "title", value: "Projeto Atlas" });

    expect(response.target).toEqual({ kind: "group", id, version: 2 });
    const [change] = await changesOf({ groupId: id });
    expect(change).toMatchObject({
      op: "group_edit",
      actor: "owner",
      reason: null,
      fields: ["title"],
      before: { title: "Atlas" },
      after: { title: "Projeto Atlas" },
    });
  });

  it("Given a folder with a subject (AC-O-03), When it is archived, Then group_not_empty; with the subject out, it archives", async () => {
    const id = await world.group("Atlas");
    const subject = await world.subject("Chamados de produção", id);

    const refused = await failureOf(world.step("group_archive", { groupId: id }));
    await world.step("subject_move", { subjectId: subject.id, groupId: null });
    const archived = await world.step("group_archive", { groupId: id });

    expect(refused.code).toBe("rule_violation");
    expect(refused.details).toMatchObject({ rule: "group_not_empty", targetKind: "group", targetId: id });
    expect(archived.target.version).toBe(2);
    expect(await stack.actions.listGroups("active")).toEqual([]);
    expect((await stack.actions.listGroups("archived")).map((g) => g.id)).toEqual([id]);
  });

  it("Given an archived folder, When the owner reactivates it through the patch, Then it is active again and recorded", async () => {
    const id = await world.group("Atlas");
    await world.step("group_archive", { groupId: id });

    const response = await stack.actions.patchGroup(id, { field: "state", value: "active" });

    expect(response.group).toMatchObject({ state: "active", version: 3 });
    expect(response.change).toMatchObject({ op: "group_edit", fields: ["state"], undone: false });
  });
});

describe("subjects: move, rename, edit, state, sessions", () => {
  it("Given a folder and a subject (AC-O-01), When the subject is moved in, Then groupId, version and count follow and the change has before null", async () => {
    const group = await world.group("Projeto Atlas");
    const subject = await world.subject("Chamados de produção");
    expect(subject.version).toBe(1);

    await world.step("subject_move", { subjectId: subject.id, groupId: group });

    const after = await stack.actions.getSubject(subject.id);
    expect(after).toMatchObject({ groupId: group, version: 2 });
    expect((await stack.actions.listGroups("active"))[0]?.subjectCount).toBe(1);
    const [change] = await changesOf({ subjectId: subject.id });
    expect(change).toMatchObject({
      op: "subject_move",
      before: { groupId: null },
      after: { groupId: group },
    });
    expect(change?.groupIds).toEqual([group]);
  });

  it("Given an archived folder (AC-O-02), When a subject is moved into it, Then group_archived", async () => {
    const group = await world.group("Atlas");
    await world.step("group_archive", { groupId: group });
    const subject = await world.subject("Chamados");

    const failure = await failureOf(world.step("subject_move", { subjectId: subject.id, groupId: group }));

    expect(failure.code).toBe("rule_violation");
    expect(failure.details).toMatchObject({ rule: "group_archived" });
    expect((await stack.actions.getSubject(subject.id)).version).toBe(1);
  });

  it("Given a subject, When it is renamed, edited, closed and reopened, Then each is one change and the version counts them", async () => {
    const subject = await world.subject("Reforma");

    await world.step("subject_rename", { subjectId: subject.id, title: "Reforma da cozinha" });
    await world.step("subject_edit", { subjectId: subject.id, field: "status", value: "Orçamento enviado" });
    await world.step("subject_edit", { subjectId: subject.id, field: "description", value: "Obra da casa" });
    await world.step("subject_state", { subjectId: subject.id, state: "closed" });
    await world.step("subject_state", { subjectId: subject.id, state: "open" });

    const after = await stack.actions.getSubject(subject.id);
    expect(after).toMatchObject({
      title: "Reforma da cozinha",
      status: "Orçamento enviado",
      description: "Obra da casa",
      state: "open",
      version: 6,
    });
    expect((await changesOf({ subjectId: subject.id })).map((c) => c.op)).toEqual([
      "subject_state",
      "subject_state",
      "subject_edit",
      "subject_edit",
      "subject_rename",
      "subject_create",
    ]);
  });

  it("Given a session, When it is linked, repeated and unlinked, Then repeats and unknown codes change nothing", async () => {
    const subject = await world.subject("Reforma");

    await world.step("session_link", { subjectId: subject.id, code: "obra", name: "Obra da casa" });
    const repeat = await failureOf(
      world.step("session_link", { subjectId: subject.id, code: "obra", name: "Outro" }),
    );
    const unknown = await failureOf(world.step("session_unlink", { subjectId: subject.id, code: "xx" }));
    await world.step("session_unlink", { subjectId: subject.id, code: "obra" });

    expect(repeat.details).toMatchObject({ rule: "no_change" });
    expect(unknown.details).toMatchObject({ rule: "no_change" });
    expect((await stack.actions.getSubject(subject.id)).sessions).toEqual([]);
  });

  it("Given a step that changes nothing (AC-O-20), When sent, Then no_change and nothing is written", async () => {
    const subject = await world.subject("Reforma");
    const before = (await changesOf()).length;

    const failure = await failureOf(
      world.step("subject_rename", { subjectId: subject.id, title: "Reforma" }),
    );

    expect(failure.details).toMatchObject({ rule: "no_change", targetKind: "subject", targetId: subject.id });
    expect((await changesOf()).length).toBe(before);
    expect((await stack.actions.getSubject(subject.id)).version).toBe(1);
  });

  it("Given a merged subject (S-14), When its state changes, Then subject_not_live", async () => {
    const source = await world.subject("Chamados duplicado");
    const target = await world.subject("Chamados");
    await world.step("subject_redirect", { fromSubjectId: source.id, toSubjectId: target.id });

    const failure = await failureOf(world.step("subject_state", { subjectId: source.id, state: "closed" }));

    expect(failure.details).toMatchObject({ rule: "subject_not_live" });
  });
});

describe("versions (S-07)", () => {
  it("Given a subject at version 5 (AC-O-13), When expectedVersion is 4, Then version_conflict with currentVersion 5; with 5 it succeeds", async () => {
    const subject = await world.subject("Reforma");
    for (const title of ["a", "b", "c", "d"]) {
      await world.step("subject_rename", { subjectId: subject.id, title: `Reforma ${title}` });
    }
    expect((await stack.actions.getSubject(subject.id)).version).toBe(5);

    const stale = await failureOf(
      world.step("subject_rename", { subjectId: subject.id, title: "Nova", expectedVersion: 4 }),
    );
    const fresh = await world.step("subject_rename", {
      subjectId: subject.id,
      title: "Nova",
      expectedVersion: 5,
    });

    expect(stale.code).toBe("version_conflict");
    expect(stale.details).toEqual({
      targetKind: "subject",
      targetId: subject.id,
      expectedVersion: 4,
      currentVersion: 5,
    });
    expect(fresh.target.version).toBe(6);
  });

  it("Given the classifier-style write after a read (AC-O-14), When the stale version is used, Then it is refused", async () => {
    const subject = await world.subject("Reforma");
    const readAt = (await stack.actions.getSubject(subject.id)).version;
    await editSubjectDirectly(database.db, subject.id, { status: "Atualizado pelo classificador" });

    const failure = await failureOf(
      world.step(
        "subject_edit",
        { subjectId: subject.id, field: "status", value: "x", expectedVersion: readAt },
        "assistant",
      ),
    );

    expect(failure.code).toBe("invalid_input");
    const withReason = await failureOf(
      world.step(
        "subject_edit",
        { subjectId: subject.id, field: "status", value: "x", expectedVersion: readAt, reason: "update" },
        "assistant",
      ),
    );
    expect(withReason.code).toBe("version_conflict");
    expect(withReason.details).toMatchObject({ currentVersion: readAt + 1 });
  });

  it("Given a folder, When the version is stale, Then version_conflict names the folder", async () => {
    const id = await world.group("Atlas");

    const failure = await failureOf(
      world.step("group_edit", { groupId: id, field: "color", value: "teal", expectedVersion: 9 }),
    );

    expect(failure.details).toMatchObject({ targetKind: "group", targetId: id, currentVersion: 1 });
  });
});

describe("reason (S-02)", () => {
  it("Given the assistant, a session and the owner (AC-O-04), When each writes without a reason, Then only the owner succeeds, with null", async () => {
    const group = await world.group("Atlas");
    const subject = await world.subject("Reforma");

    const assistant = await failureOf(
      world.step("subject_move", { subjectId: subject.id, groupId: group }, "assistant"),
    );
    const session = await failureOf(
      world.step("subject_move", { subjectId: subject.id, groupId: group }, "session"),
    );
    await world.step("subject_move", { subjectId: subject.id, groupId: group }, "owner");

    expect(assistant.code).toBe("invalid_input");
    expect(session.code).toBe("invalid_input");
    const [change] = await changesOf({ subjectId: subject.id });
    expect(change).toMatchObject({ op: "subject_move", actor: "owner", reason: null });
  });

  it("Given the assistant with a reason, When it writes, Then the change carries actor and reason", async () => {
    const subject = await world.subject("Reforma");

    await world.step(
      "subject_rename",
      { subjectId: subject.id, title: "Reforma da cozinha", reason: "mais claro" },
      "assistant",
    );

    const [change] = await changesOf({ subjectId: subject.id });
    expect(change).toMatchObject({
      actor: "assistant",
      reason: "mais claro",
      batchId: null,
      proposalId: null,
    });
  });
});

describe("events_move", () => {
  it("Given events with pending items in two subjects, When moved, Then both are recounted, movedFrom is set and the destination activity rises", async () => {
    const a = await world.subject("Chamados de produção");
    const b = await world.subject("Janela de mudança");
    await world.event(a.id, 100);
    const pendingA = await world.pendingEvent(a.id, 200);
    const pendingB = await world.pendingEvent(b.id, 300, "Aprovar a janela");
    expect((await stack.actions.getSubject(a.id)).openPendingCount).toBe(1);

    const response = await world.step("events_move", { eventIds: [pendingA.id], toSubjectId: b.id });

    expect(response).toMatchObject({ target: { kind: "subject", id: b.id }, movedEventIds: [pendingA.id] });
    if (!("subjects" in response)) throw new Error("expected the events_move response");
    expect(response.subjects).toEqual(
      expect.arrayContaining([
        { id: a.id, eventCount: 1, openPendingCount: 0 },
        { id: b.id, eventCount: 2, openPendingCount: 2 },
      ]),
    );
    const moved = (await stack.actions.listEvents({ subjectId: b.id, filter: "all", limit: 10 })).events;
    expect(moved.find((event) => event.id === pendingA.id)).toMatchObject({
      subjectId: b.id,
      movedFrom: a.id,
    });
    expect(moved.find((event) => event.id === pendingB.id)?.movedFrom).toBeNull();
    const after = await stack.actions.getSubject(b.id);
    expect(after.lastActivityAt).toBeGreaterThanOrEqual(300);
    expect(after.version).toBeGreaterThan(b.version);
  });

  it("Given events moved out of every subject, When read, Then they have no subject and the change target is none", async () => {
    const a = await world.subject("Chamados");
    const event = await world.event(a.id, 100);

    const response = await world.step("events_move", { eventIds: [event.id], toSubjectId: null });

    expect(response.target).toEqual({ kind: "subject", id: "none", version: null });
    const [change] = await changesOf({ subjectId: a.id });
    expect(change).toMatchObject({
      op: "events_move",
      target: { kind: "subject", id: "none" },
      before: { moved: [{ eventId: event.id, subjectId: a.id, movedFrom: null }] },
      affectedEventIds: [event.id],
      affectedEventCount: 1,
    });
  });

  it("Given events already in the destination, When moved there, Then no_change; unknown ids are not_found", async () => {
    const a = await world.subject("Chamados");
    const event = await world.event(a.id, 100);

    const same = await failureOf(world.step("events_move", { eventIds: [event.id], toSubjectId: a.id }));
    const unknown = await failureOf(world.step("events_move", { eventIds: ["nope"], toSubjectId: a.id }));

    expect(same.details).toMatchObject({ rule: "no_change" });
    expect(unknown.code).toBe("not_found");
  });

  it("Given a pending item, When its title is renamed, Then the event keeps its subject and a change is written", async () => {
    const a = await world.subject("Chamados");
    const pending = await world.pendingEvent(a.id, 100);

    const response = await world.step("pending_rename", { eventId: pending.id, title: "Responder a Bruno" });
    const same = await failureOf(
      world.step("pending_rename", { eventId: pending.id, title: "Responder a Bruno" }),
    );
    const note = await world.event(a.id, 200);
    const noPending = await failureOf(world.step("pending_rename", { eventId: note.id, title: "x" }));

    expect(response.target).toEqual({ kind: "event", id: pending.id, version: null });
    expect(same.details).toMatchObject({ rule: "no_change" });
    expect(noPending.code).toBe("invalid_input");
    const events = (await stack.actions.listEvents({ subjectId: a.id, filter: "pending_open", limit: 5 }))
      .events;
    expect(events[0]?.pending?.title).toBe("Responder a Bruno");
  });
});

describe("redirects (S-03, S-04, S-05)", () => {
  it("Given a subject with events (AC-O-06), When redirected, Then tombstone_not_empty; empty, it is accepted", async () => {
    const source = await world.subject("Janela de mudança");
    const target = await world.subject("Chamados");
    const event = await world.event(source.id, 100);

    const refused = await failureOf(
      world.step("subject_redirect", { fromSubjectId: source.id, toSubjectId: target.id }),
    );
    await world.step("events_move", { eventIds: [event.id], toSubjectId: target.id });
    const done = await world.step("subject_redirect", { fromSubjectId: source.id, toSubjectId: target.id });

    expect(refused.details).toMatchObject({ rule: "tombstone_not_empty" });
    expect(done).toMatchObject({ repointed: [] });
    expect(await stack.actions.getSubject(source.id)).toMatchObject({
      state: "merged",
      mergedInto: target.id,
    });
  });

  it("Given invalid destinations (AC-O-07), When redirected, Then destination_invalid for a tombstone, itself, archived and missing", async () => {
    const source = await world.subject("Janela");
    const tomb = await world.subject("Antigo");
    const live = await world.subject("Chamados");
    await world.step("subject_redirect", { fromSubjectId: tomb.id, toSubjectId: live.id });
    const archived = await world.subject("Arquivado");
    await editSubjectDirectly(database.db, archived.id, { state: "archived" });

    for (const destination of [tomb.id, source.id, archived.id, "nope"]) {
      const failure = await failureOf(
        world.step("subject_redirect", { fromSubjectId: source.id, toSubjectId: destination }),
      );
      expect(failure.details, destination).toMatchObject({ rule: "destination_invalid" });
    }
  });

  it("Given tombstone A pointing at B (AC-O-08, without undo), When B is redirected to C, Then A points at C with one repoint caused by the redirect", async () => {
    const a = await world.subject("A");
    const b = await world.subject("B");
    const c = await world.subject("C");
    await world.step("subject_redirect", { fromSubjectId: a.id, toSubjectId: b.id });

    const response = await world.step("subject_redirect", { fromSubjectId: b.id, toSubjectId: c.id });

    expect(response).toMatchObject({ repointed: [a.id] });
    expect((await stack.actions.getSubject(a.id)).mergedInto).toBe(c.id);
    const repoints = (await changesOf()).filter((change) => change.op === "repoint");
    expect(repoints).toHaveLength(1);
    expect(repoints[0]).toMatchObject({
      target: { kind: "subject", id: a.id },
      before: { mergedInto: b.id },
      after: { mergedInto: c.id },
      causedBy: response.changeId,
    });
    const tombstones = (await stack.actions.listSubjects({ state: "merged", limit: 10 })).map(
      (s) => s.mergedInto,
    );
    expect(tombstones.every((id) => id === c.id)).toBe(true);
  });
});

describe("counts (S-10) and history (S-01, S-11)", () => {
  it("Given a sequence of steps (AC-O-19), When they finish, Then every count equals a recount of the stored data", async () => {
    const group = await world.group("Atlas");
    const a = await world.subject("Chamados", group);
    const b = await world.subject("Janela");
    const e1 = await world.pendingEvent(a.id, 100);
    await world.pendingEvent(a.id, 110);
    await world.event(b.id, 120);
    await world.step("events_move", { eventIds: [e1.id], toSubjectId: b.id });
    await stack.actions.resolvePending(e1.id, "owner");
    await world.step("subject_move", { subjectId: b.id, groupId: group });

    for (const subject of await stack.actions.listSubjects({ limit: 10 })) {
      const open = (
        await stack.actions.listEvents({ subjectId: subject.id, filter: "pending_open", limit: 200 })
      ).events;
      expect(subject.openPendingCount, subject.title).toBe(open.length);
    }
    const groups = await stack.actions.listGroups("active");
    expect(groups[0]?.subjectCount).toBe(2);
  });

  it("Given a batch that moves events, redirects and moves a subject, When it finishes, Then the totals and the folder counts equal a recount of the stored events (AC-O-19)", async () => {
    const group = await world.group("Atlas");
    const a = await world.subject("Chamados", group);
    const b = await world.subject("Janela");
    const c = await world.subject("Viagem");
    const e1 = await world.pendingEvent(a.id, 100);
    const e2 = await world.pendingEvent(a.id, 110);
    await world.event(a.id, 115);
    await world.pendingEvent(b.id, 120);
    await world.event(c.id, 130);

    const response = await stack.actions.organizeBatch(
      {
        steps: [
          { tool: "events_move", input: { eventIds: [e1.id, e2.id], toSubjectId: b.id } },
          { tool: "subject_move", input: { subjectId: c.id, groupId: group } },
        ],
        reason: "organizando",
      },
      "assistant",
    );

    expect(response.totals.groups).toEqual([{ id: group, subjectCount: 2 }]);
    for (const total of response.totals.subjects) {
      const stored = (await stack.actions.listEvents({ subjectId: total.id, filter: "all", limit: 200 }))
        .events;
      const open = stored.filter((event) => event.pending?.status === "open");
      expect(total.eventCount, total.id).toBe(stored.length);
      expect(total.openPendingCount, total.id).toBe(open.length);
    }
    const byId = new Map(response.totals.subjects.map((total) => [total.id, total]));
    expect(byId.get(a.id)).toMatchObject({ eventCount: 1, openPendingCount: 0 });
    expect(byId.get(b.id)).toMatchObject({ eventCount: 3, openPendingCount: 3 });
  });

  it("Given a sequence of steps, When history is read, Then nothing was deleted and every row has actor, target and time", async () => {
    const group = await world.group("Atlas");
    const subject = await world.subject("Chamados", group);
    await world.step("subject_move", { subjectId: subject.id, groupId: null });
    await world.step("group_archive", { groupId: group });

    const changes = await changesOf();

    expect(changes.map((c) => c.op)).toEqual([
      "group_archive",
      "subject_move",
      "subject_create",
      "group_create",
    ]);
    expect(
      changes.every((c) => c.actor === "owner" && c.at > 0 && c.undoneBy === null && c.undone === false),
    ).toBe(true);
    // The subject outlives the folder that was archived around it: out of every folder, still open, nothing erased.
    expect(await stack.actions.getSubject(subject.id)).toMatchObject({
      id: subject.id,
      title: "Chamados",
      state: "open",
      groupId: null,
    });
    expect((await stack.actions.listGroups("archived")).length).toBe(1);
  });

  it("Given a pending item resolved and reopened, When history is read, Then pending changes are recorded with the author", async () => {
    const subject = await world.subject("Chamados");
    const pending = await world.pendingEvent(subject.id, 100);

    await stack.actions.resolvePending(pending.id, "assistant");
    await stack.actions.resolvePending(pending.id, "assistant");
    await stack.actions.reopenPending(pending.id, "owner");

    const ops = (await changesOf({ subjectId: subject.id })).filter((c) => c.op.startsWith("pending_"));
    expect(ops.map((c) => [c.op, c.actor, c.reason])).toEqual([
      ["pending_reopen", "owner", null],
      ["pending_resolve", "assistant", null],
    ]);
  });
});
