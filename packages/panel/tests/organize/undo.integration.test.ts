import { undoResponseSchema } from "@wa-agent/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { OrganizeActor } from "../../src/contracts/domain.js";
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

const REASON = "organizando o painel";
const WHY = "desfazendo";

const undo = (changeId: string, actor: OrganizeActor = "owner", reason?: string) =>
  server.actions.organizeUndo({ changeId, ...(reason === undefined ? {} : { reason }) }, actor);

const undoBatch = (batchId: string, actor: OrganizeActor = "owner", reason?: string) =>
  server.actions.organizeUndo({ batchId, ...(reason === undefined ? {} : { reason }) }, actor);

const rows = (subjectId?: string) =>
  server.actions.listChanges({ ...(subjectId === undefined ? {} : { subjectId }), limit: 200 });

const assistantRename = (subjectId: string, title: string) =>
  server.actions.organizeStep("subject_rename", { subjectId, title, reason: REASON }, "assistant");

async function lastChangeId(subjectId?: string): Promise<string> {
  const [row] = await rows(subjectId);
  if (row === undefined) throw new Error("no change");
  return row.id;
}

describe("undo restores the previous value (AC-O-24)", () => {
  it("Given a rename by the owner, When the owner undoes it, Then the title is back and the row records an undo that points at the original", async () => {
    const subject = await world.subject("Reforma");
    const renamed = await world.step("subject_rename", { subjectId: subject.id, title: "Cozinha" });
    const changeId = renamed.changeId;

    const done = await undo(changeId);

    expect(undoResponseSchema.parse(done)).toEqual({
      undoChangeIds: [expect.any(String)],
      revertedChangeIds: [changeId],
    });
    expect((await server.actions.getSubject(subject.id)).title).toBe("Reforma");
    const all = await rows(subject.id);
    const original = all.find((row) => row.id === changeId);
    const undoRow = all.find((row) => row.op === "undo");
    expect(undoRow).toMatchObject({ undoOf: changeId, actor: "owner" });
    expect(original?.undone).toBe(true);
    expect(original?.undoneBy).toBe(undoRow?.id);
  });

  it("Given each of the field-level ops, When undone, Then the previous value returns", async () => {
    const group = await world.group("Obras");
    const subject = await world.subject("Reforma");
    const initialStatus = (await server.actions.getSubject(subject.id)).status;
    const cases: [string, () => Promise<{ changeId: string }>, () => Promise<unknown>, unknown][] = [
      [
        "status",
        () => world.step("subject_edit", { subjectId: subject.id, field: "status", value: "pendente" }),
        async () => (await server.actions.getSubject(subject.id)).status,
        initialStatus,
      ],
      [
        "move",
        () => world.step("subject_move", { subjectId: subject.id, groupId: group }),
        async () => (await server.actions.getSubject(subject.id)).groupId,
        null,
      ],
      [
        "state",
        () => world.step("subject_state", { subjectId: subject.id, state: "closed" }),
        async () => (await server.actions.getSubject(subject.id)).state,
        "open",
      ],
      [
        "session",
        () => world.step("session_link", { subjectId: subject.id, code: "abc12", name: "Sessão A" }),
        async () => (await server.actions.getSubject(subject.id)).sessions,
        [],
      ],
    ];

    for (const [name, apply, read, expected] of cases) {
      const written = await apply();
      await undo(written.changeId);
      expect(await read(), name).toEqual(expected);
    }
  });

  it("Given a folder edit and an archive, When undone, Then the old title is back and the folder is active again", async () => {
    const group = await world.group("Obras");
    const edit = await world.step("group_edit", { groupId: group, field: "title", value: "Reformas" });
    await undo(edit.changeId);
    const archive = await world.step("group_archive", { groupId: group });
    expect((await server.actions.listGroups("active")).length).toBe(0);

    await undo(archive.changeId);

    const groups = await server.actions.listGroups("active");
    expect(groups.map((g) => g.title)).toEqual(["Obras"]);
  });

  it("Given events moved to another subject, When undone, Then the events return to the source", async () => {
    const from = await world.subject("Reforma");
    const to = await world.subject("Cozinha");
    const event = await world.event(from.id, 100);
    const moved = await world.step("events_move", { eventIds: [event.id], toSubjectId: to.id });

    await undo(moved.changeId);

    const back = await server.repos.events.get(event.id);
    expect(back?.subjectId).toBe(from.id);
  });

  it("Given a pending renamed, When undone, Then the old pending title returns", async () => {
    const subject = await world.subject("Reforma");
    const pending = await world.pendingEvent(subject.id, 100, "Responder a Ana");
    const renamed = await world.step("pending_rename", { eventId: pending.id, title: "Responder ao Bruno" });

    await undo(renamed.changeId);

    expect((await server.repos.events.get(pending.id))?.pending?.title).toBe("Responder a Ana");
  });
});

describe("undo of a subject creation (AC-O-30)", () => {
  it("Given an empty subject created by a step, When undone, Then it is archived and leaves the default list", async () => {
    const empty = await world.step("subject_create", { title: "Reforma" });

    await undo(empty.changeId);

    expect((await server.actions.getSubject(empty.target.id)).state).toBe("archived");
    const listed = await server.actions.listSubjects({ limit: 50 });
    expect(listed.some((subject) => subject.id === empty.target.id)).toBe(false);
  });

  it("Given a created subject that events arrived in with no change naming them, When undone, Then rule_violation names the subject, not an empty undo_blocked", async () => {
    const full = await world.step("subject_create", { title: "Cozinha" });
    await world.event(full.target.id, 100);

    const failure = await failureOf(undo(full.changeId));

    expect(failure.code).toBe("rule_violation");
    expect(failure.details).toMatchObject({
      rule: "tombstone_not_empty",
      targetKind: "subject",
      targetId: full.target.id,
    });
    expect((await server.actions.getSubject(full.target.id)).state).toBe("open");
  });

  it("Given a created subject that a later move put events into, When undone, Then undo_blocked names that move", async () => {
    const source = await world.subject("Origem");
    const event = await world.event(source.id, 100);
    const created = await world.step("subject_create", { title: "Destino" });
    const moved = await world.step("events_move", { eventIds: [event.id], toSubjectId: created.target.id });

    const failure = await failureOf(undo(created.changeId));

    expect(failure.code).toBe("undo_blocked");
    expect(failure.details).toMatchObject({ blockedBy: [{ changeId: moved.changeId, op: "events_move" }] });
  });
});

describe("dependency rule (AC-O-25, AC-O-27)", () => {
  it("Given a rename followed by another rename, When the first is undone, Then undo_blocked names the later change; after undoing the later one it works", async () => {
    const subject = await world.subject("Reforma");
    const first = await world.step("subject_rename", { subjectId: subject.id, title: "Cozinha" });
    const second = await world.step("subject_rename", { subjectId: subject.id, title: "Cozinha nova" });

    const blocked = await failureOf(undo(first.changeId));
    const preview = await server.asOwner({
      method: "GET",
      url: `/api/changes/${first.changeId}/undo-preview`,
    });

    expect(blocked.code).toBe("undo_blocked");
    expect(blocked.details).toMatchObject({
      blockedBy: [{ changeId: second.changeId, op: "subject_rename", targetKind: "subject" }],
    });
    expect(preview.statusCode).toBe(200);
    expect(undoResponseSchema.parse(preview.json())).toMatchObject({
      ok: false,
      blockedBy: [{ changeId: second.changeId }],
    });
    await undo(second.changeId);
    await undo(first.changeId);
    expect((await server.actions.getSubject(subject.id)).title).toBe("Reforma");
  });

  it("Given two changes on different fields of the same subject, When the earlier is undone, Then it is not blocked", async () => {
    const subject = await world.subject("Reforma");
    const rename = await world.step("subject_rename", { subjectId: subject.id, title: "Cozinha" });
    await world.step("subject_edit", { subjectId: subject.id, field: "status", value: "pendente" });

    await undo(rename.changeId);

    const current = await server.actions.getSubject(subject.id);
    expect(current.title).toBe("Reforma");
    expect(current.status).toBe("pendente");
  });

  it("Given events moved twice, When the first move is undone, Then it is blocked by the second", async () => {
    const a = await world.subject("A");
    const b = await world.subject("B");
    const c = await world.subject("C");
    const event = await world.event(a.id, 100);
    const first = await world.step("events_move", { eventIds: [event.id], toSubjectId: b.id });
    const second = await world.step("events_move", { eventIds: [event.id], toSubjectId: c.id });

    const blocked = await failureOf(undo(first.changeId));

    expect(blocked.details).toMatchObject({ blockedBy: [{ changeId: second.changeId }] });
  });

  it("Given a folder created and a subject moved into it, When the creation is undone, Then it is blocked until the subject leaves", async () => {
    const group = await world.step("group_create", { title: "Obras" });
    const subject = await world.subject("Reforma");
    const move = await world.step("subject_move", { subjectId: subject.id, groupId: group.target.id });

    const blocked = await failureOf(undo(group.changeId));
    await undo(move.changeId);
    await undo(group.changeId);

    expect(blocked.code).toBe("undo_blocked");
    expect((await server.actions.listGroups("active")).length).toBe(0);
  });
});

describe("authority (AC-O-28)", () => {
  it("Given an assistant step, When another label and then the same label undo it, Then only the same label may", async () => {
    const subject = await world.subject("Reforma");
    const written = await assistantRename(subject.id, "Cozinha");
    const changeId = written.changeId;

    const other = await failureOf(undo(changeId, "session", WHY));
    const own = await undo(changeId, "assistant", WHY);

    expect(other.code).toBe("forbidden");
    expect(own).toMatchObject({ revertedChangeIds: [changeId] });
    const undoRow = (await rows(subject.id)).find((row) => row.op === "undo");
    expect(undoRow).toMatchObject({ actor: "assistant", reason: WHY });
  });

  it("Given an owner step, When the assistant tries to undo it, Then forbidden", async () => {
    const subject = await world.subject("Reforma");
    const written = await world.step("subject_rename", { subjectId: subject.id, title: "Cozinha" });

    const failure = await failureOf(undo(written.changeId, "assistant", WHY));

    expect(failure.code).toBe("forbidden");
  });

  it("Given an assistant undo and no reason, Then invalid_input; the owner needs none", async () => {
    const subject = await world.subject("Reforma");
    const written = await assistantRename(subject.id, "Cozinha");

    const failure = await failureOf(undo(written.changeId, "assistant"));
    const owner = await undo(written.changeId, "owner");

    expect(failure.code).toBe("invalid_input");
    expect(owner).toMatchObject({ revertedChangeIds: [written.changeId] });
  });

  it("Given a locked subject, When the assistant undoes its own earlier change, Then locked (AC-O-32); the owner may", async () => {
    const subject = await world.subject("Reforma");
    const written = await assistantRename(subject.id, "Cozinha");
    await server.actions.updateSubject(subject.id, { locked: true });

    const failure = await failureOf(undo(written.changeId, "assistant", WHY));

    expect(failure.code).toBe("locked");
    expect((await server.actions.getSubject(subject.id)).title).toBe("Cozinha");
    await undo(written.changeId, "owner");
    expect((await server.actions.getSubject(subject.id)).title).toBe("Reforma");
  });

  it("Given the agent token over HTTP, When it undoes with the assistant header, Then the undo row carries that label", async () => {
    const subject = await world.subject("Reforma");
    const written = await assistantRename(subject.id, "Cozinha");

    const response = await server.asAgent({
      method: "POST",
      url: "/api/organize/undo",
      headers: { "x-panel-actor": "assistant" },
      payload: { changeId: written.changeId, reason: WHY },
    });

    expect(response.statusCode).toBe(200);
    expect(undoResponseSchema.parse(response.json())).toMatchObject({
      revertedChangeIds: [written.changeId],
    });
  });
});

describe("undo of an undo and repeats (AC-O-31)", () => {
  it("Given an undone change, When the undo row is undone, Then rule_violation undo_of_undo; the original again is no_change", async () => {
    const subject = await world.subject("Reforma");
    const written = await world.step("subject_rename", { subjectId: subject.id, title: "Cozinha" });
    const done = (await undo(written.changeId)) as { undoChangeIds: string[] };

    const ofUndo = await failureOf(undo(done.undoChangeIds[0] as string));
    const again = await failureOf(undo(written.changeId));

    expect(ofUndo.code).toBe("rule_violation");
    expect(ofUndo.details).toMatchObject({ rule: "undo_of_undo" });
    expect(again.code).toBe("rule_violation");
    expect(again.details).toMatchObject({ rule: "no_change" });
  });
});

describe("undo of a batch (AC-O-29)", () => {
  async function applyBatch() {
    const subject = await world.subject("Reforma");
    const response = await server.actions.organizeBatch(
      {
        steps: [
          { tool: "subject_rename", input: { subjectId: subject.id, title: "Cozinha" } },
          { tool: "subject_edit", input: { subjectId: subject.id, field: "status", value: "pendente" } },
          { tool: "group_create", as: "g", input: { title: "Obras" } },
          { tool: "subject_move", input: { subjectId: subject.id, groupId: { ref: "g" } } },
        ],
        reason: REASON,
      },
      "assistant",
    );
    return {
      subject,
      batchId: response.batchId as string,
      changeIds: response.steps.flatMap((s) => s.changeIds ?? []),
    };
  }

  it("Given a batch, When it is undone, Then all steps are reverted in reverse order under one batch id", async () => {
    const { subject, batchId, changeIds } = await applyBatch();

    const done = (await undoBatch(batchId, "assistant", WHY)) as {
      undoChangeIds: string[];
      revertedChangeIds: string[];
    };

    expect(new Set(done.revertedChangeIds)).toEqual(new Set(changeIds));
    expect(done.undoChangeIds).toHaveLength(4);
    const current = await server.actions.getSubject(subject.id);
    expect(current).toMatchObject({ title: "Reforma", groupId: null });
    expect((await server.actions.listGroups("active")).length).toBe(0);
    const all = await rows();
    const undoRows = all.filter((row) => row.op === "undo");
    expect(new Set(undoRows.map((row) => row.batchId)).size).toBe(1);
    // Then the move was undone before the creation of the folder it pointed at
    const created = all.find((row) => row.op === "group_create");
    const moved = all.find((row) => row.op === "subject_move");
    const undoOfMove = undoRows.find((row) => row.undoOf === moved?.id);
    const undoOfCreate = undoRows.find((row) => row.undoOf === created?.id);
    expect(undoOfMove?.at).toBeLessThan(undoOfCreate?.at as number);
  });

  it("Given a later change that blocks one step, When the batch is undone, Then nothing is reverted and the blocker is named", async () => {
    const { subject, batchId } = await applyBatch();
    const later = await world.step("subject_rename", { subjectId: subject.id, title: "Outro nome" });

    const failure = await failureOf(undoBatch(batchId, "assistant", WHY));

    expect(failure.code).toBe("undo_blocked");
    expect(failure.details).toMatchObject({ blockedBy: [{ changeId: later.changeId }] });
    expect((await server.actions.getSubject(subject.id)).title).toBe("Outro nome");
    expect((await rows(subject.id)).some((row) => row.op === "undo")).toBe(false);
  });

  it("Given a batch, When a dry run undo is made, Then ok true and nothing changes", async () => {
    const { subject, batchId } = await applyBatch();
    const before = (await rows()).length;

    const preview = await server.actions.organizeUndo({ batchId, dryRun: true }, "owner");

    expect(preview).toEqual({ ok: true, blockedBy: [] });
    expect((await rows()).length).toBe(before);
    expect((await server.actions.getSubject(subject.id)).title).toBe("Cozinha");
  });
});

describe("undo of what a step forced (AC-O-08)", () => {
  it("Given a redirect chain, When the later redirect is undone, Then the earlier tombstone returns to its own target", async () => {
    const a = await world.subject("A");
    const b = await world.subject("B");
    const c = await world.subject("C");
    const first = await world.step("subject_redirect", { fromSubjectId: a.id, toSubjectId: b.id });
    const second = await world.step("subject_redirect", { fromSubjectId: b.id, toSubjectId: c.id });

    const blocked = await failureOf(undo(first.changeId));
    const done = (await undo(second.changeId)) as { revertedChangeIds: string[] };

    expect(blocked.code).toBe("undo_blocked");
    expect(done.revertedChangeIds.length).toBeGreaterThan(1);
    expect(await server.actions.getSubject(b.id)).toMatchObject({ state: "open", mergedInto: null });
    expect((await server.actions.getSubject(a.id)).mergedInto).toBe(b.id);
    await undo(first.changeId);
    expect(await server.actions.getSubject(a.id)).toMatchObject({ state: "open", mergedInto: null });
  });

  it("Given a repoint row, When undone on its own, Then forbidden (it goes with its parent)", async () => {
    const a = await world.subject("A");
    const b = await world.subject("B");
    const c = await world.subject("C");
    await world.step("subject_redirect", { fromSubjectId: a.id, toSubjectId: b.id });
    const second = await world.step("subject_redirect", { fromSubjectId: b.id, toSubjectId: c.id });
    const child = (await rows()).find((row) => row.causedBy === second.changeId)?.id as string;
    expect(child).toBeDefined();

    const failure = await failureOf(undo(child));

    expect(failure.code).toBe("forbidden");
  });
});

describe("undoing a redirect never puts a live subject in an archived folder (S-13)", () => {
  /** A subject inside a folder, redirected away (so the folder counts it no more) and the folder then archived. */
  async function redirectedThenFolderArchived() {
    const group = await world.group("Projeto Atlas");
    const source = await world.subject("Chamados duplicados", group);
    const destination = await world.subject("Chamados de produção");
    const redirect = await world.step("subject_redirect", {
      fromSubjectId: source.id,
      toSubjectId: destination.id,
    });
    await world.step("group_archive", { groupId: group });
    return { group, source, destination, redirect };
  }

  it("Given a redirected subject whose folder was archived, When the redirect is undone, Then group_archived and the tombstone stays", async () => {
    const { group, source, redirect } = await redirectedThenFolderArchived();

    const failure = await failureOf(undo(redirect.changeId));

    expect(failure.code).toBe("rule_violation");
    expect(failure.details).toMatchObject({ rule: "group_archived", targetKind: "group", targetId: group });
    expect(await server.actions.getSubject(source.id)).toMatchObject({ state: "merged", groupId: group });
    expect((await rows()).some((row) => row.op === "undo")).toBe(false);
  });

  it("Given the folder reactivated, When the redirect is undone, Then the subject returns live inside the folder", async () => {
    const { group, source, redirect } = await redirectedThenFolderArchived();
    const archive = (await rows()).find((row) => row.op === "group_archive");
    await undo(archive?.id as string);

    await undo(redirect.changeId);

    expect(await server.actions.getSubject(source.id)).toMatchObject({ state: "open", groupId: group });
  });

  it("Given a batch with a redirect whose folder was archived, When the batch is undone, Then nothing is reverted", async () => {
    const group = await world.group("Projeto Atlas");
    const source = await world.subject("Chamados duplicados", group);
    const destination = await world.subject("Chamados de produção");
    const other = await world.subject("Reforma");
    const applied = await server.actions.organizeBatch(
      {
        steps: [
          { tool: "subject_rename", input: { subjectId: other.id, title: "Cozinha" } },
          { tool: "subject_redirect", input: { fromSubjectId: source.id, toSubjectId: destination.id } },
        ],
        reason: REASON,
      },
      "assistant",
    );
    await world.step("group_archive", { groupId: group });

    const failure = await failureOf(undoBatch(applied.batchId as string, "owner"));

    expect(failure.details).toMatchObject({ rule: "group_archived" });
    expect((await server.actions.getSubject(other.id)).title).toBe("Cozinha");
    expect((await server.actions.getSubject(source.id)).state).toBe("merged");
    expect((await rows()).some((row) => row.op === "undo")).toBe(false);
  });

  it("Given a subject moved into a folder that was archived after it left, When the move is undone, Then group_archived", async () => {
    const origin = await world.group("Origem");
    const subject = await world.subject("Reforma", origin);
    const target = await world.group("Destino");
    const move = await world.step("subject_move", { subjectId: subject.id, groupId: target });
    await world.step("group_archive", { groupId: origin });

    const failure = await failureOf(undo(move.changeId));

    expect(failure.details).toMatchObject({ rule: "group_archived", targetId: origin });
    expect((await server.actions.getSubject(subject.id)).groupId).toBe(target);
  });
});

describe("history filters (undone flag, changeId)", () => {
  it("Given an undone change, When listing, Then undone is true on the original and the changeId filter returns that row only", async () => {
    const subject = await world.subject("Reforma");
    const written = await world.step("subject_rename", { subjectId: subject.id, title: "Cozinha" });
    await undo(written.changeId);

    const one = await server.asOwner({ method: "GET", url: `/api/changes?changeId=${written.changeId}` });
    const all = await rows(subject.id);

    expect(one.statusCode).toBe(200);
    const body = one.json() as { changes: { id: string; undone: boolean }[] };
    expect(body.changes).toHaveLength(1);
    expect(body.changes[0]).toMatchObject({ id: written.changeId, undone: true });
    expect(all.filter((row) => row.undone).map((row) => row.op)).toEqual(["subject_rename"]);
  });

  it("Given an undone change, When includeUndone is false, Then the undone original is hidden; actor, batch and folder filters narrow", async () => {
    const subject = await world.subject("Reforma");
    const kept = await assistantRename(subject.id, "Cozinha");
    const dropped = await assistantRename(subject.id, "Cozinha nova");
    await undo(dropped.changeId, "assistant", WHY);
    const batch = await server.actions.organizeBatch(
      { steps: [{ tool: "group_create", input: { title: "Obras" } }], reason: REASON },
      "assistant",
    );

    const visible = await server.actions.listChanges({ includeUndone: false, limit: 50 });
    const byActor = await server.actions.listChanges({ actor: "assistant", limit: 50 });
    const byBatch = await server.actions.listChanges({ batchId: batch.batchId as string, limit: 50 });
    const byGroup = await server.actions.listChanges({
      groupId: batch.steps[0]?.effect?.createdId,
      limit: 50,
    });

    expect(visible.some((row) => row.id === dropped.changeId)).toBe(false);
    expect(visible.some((row) => row.id === kept.changeId)).toBe(true);
    expect(byActor.every((row) => row.actor === "assistant")).toBe(true);
    expect(byBatch).toHaveLength(1);
    expect(byGroup.map((row) => row.op)).toEqual(["group_create"]);
  });
});

describe("undoing a move keeps what was decided meanwhile (AC-O-26)", () => {
  it("Given moved events of which one pending was resolved afterwards, When the move is undone, Then the events return and the resolved status stays", async () => {
    const source = await world.subject("Origem");
    const target = await world.subject("Destino");
    const first = await world.pendingEvent(source.id, 100, "Enviar planta");
    const second = await world.pendingEvent(source.id, 110, "Pagar sinal");
    const moved = await world.step("events_move", {
      eventIds: [first.id, second.id],
      toSubjectId: target.id,
    });
    await server.actions.resolvePending(first.id, "owner");

    await undo(moved.changeId);

    const back = (await server.actions.listEvents({ subjectId: source.id, filter: "all", limit: 50 })).events;
    expect(back.map((event) => event.id).sort()).toEqual([first.id, second.id].sort());
    const resolved = back.find((event) => event.id === first.id);
    const untouched = back.find((event) => event.id === second.id);
    expect(resolved?.pending).toMatchObject({ status: "done", doneBy: "owner" });
    expect(untouched?.pending?.status).toBe("open");
    expect(await server.actions.getSubject(source.id)).toMatchObject({ openPendingCount: 1 });
    expect(await server.actions.getSubject(target.id)).toMatchObject({ openPendingCount: 0 });
  });
});

describe("merging two subjects in one batch and undoing it (AC-O-05)", () => {
  it("Given a batch that moves the events and redirects, When it is read and then undone, Then every count, the tombstone and the events go back", async () => {
    const a = await world.subject("Reforma A");
    const b = await world.subject("Reforma B");
    const aEvents = [
      await world.pendingEvent(a.id, 100, "Um"),
      await world.pendingEvent(a.id, 110, "Dois"),
      await world.pendingEvent(a.id, 120, "Tres"),
    ];
    const bEvent = await world.pendingEvent(b.id, 130, "Quatro");

    const applied = await server.actions.organizeBatch(
      {
        steps: [
          { tool: "events_move", input: { eventIds: aEvents.map((event) => event.id), toSubjectId: b.id } },
          { tool: "subject_redirect", input: { fromSubjectId: a.id, toSubjectId: b.id } },
        ],
        reason: REASON,
      },
      "assistant",
    );

    expect(await server.actions.getSubject(b.id)).toMatchObject({ openPendingCount: 4 });
    expect(await server.actions.getSubject(a.id)).toMatchObject({ state: "merged", mergedInto: b.id });
    const followed = await server.actions.listEvents({ subjectId: a.id, filter: "all", limit: 50 });
    expect(followed.events).toHaveLength(4);
    expect(followed.redirectedFrom).toBe(a.id);
    expect(followed.subject?.id).toBe(b.id);

    await undoBatch(applied.batchId as string);

    const backA = (await server.actions.listEvents({ subjectId: a.id, filter: "all", limit: 50 })).events;
    const backB = (await server.actions.listEvents({ subjectId: b.id, filter: "all", limit: 50 })).events;
    expect(backA.map((event) => event.id).sort()).toEqual(aEvents.map((event) => event.id).sort());
    expect(backB.map((event) => event.id)).toEqual([bEvent.id]);
    expect(await server.actions.getSubject(a.id)).toMatchObject({
      state: "open",
      mergedInto: null,
      openPendingCount: 3,
    });
    expect(await server.actions.getSubject(b.id)).toMatchObject({ openPendingCount: 1 });
  });
});

describe("undo and the hourly limit (AC-O-18)", () => {
  it("Given a limit of 1 reached by a step, When the assistant undoes it, Then the undo is accepted and does not count", async () => {
    server.limits.stepsPerHour = 1;
    const subject = await world.subject("Reforma");
    const written = await assistantRename(subject.id, "Cozinha");

    await undo(written.changeId, "assistant", WHY);

    const again = await failureOf(assistantRename(subject.id, "Outro"));
    expect(again.code).toBe("rate_limited");
  });
});

describe("undo preview leaves no trace", () => {
  it("Given a blocked and an allowed undo, When previewed, Then collections are untouched", async () => {
    const subject = await world.subject("Reforma");
    const first = await world.step("subject_rename", { subjectId: subject.id, title: "Cozinha" });
    await world.step("subject_rename", { subjectId: subject.id, title: "Cozinha nova" });
    const dump = async () =>
      JSON.stringify([
        await database.db.collection("changes").find({}).sort({ _id: 1 }).toArray(),
        await database.db.collection("subjects").find({}).sort({ _id: 1 }).toArray(),
        await database.db.collection("organize_guards").find({}).sort({ _id: 1 }).toArray(),
      ]);
    const before = await dump();

    const blocked = await server.actions.undoPreview(first.changeId);
    const open = await server.actions.undoPreview(await lastChangeId(subject.id));

    expect(blocked.ok).toBe(false);
    expect(open).toEqual({ ok: true, blockedBy: [] });
    expect(await dump()).toBe(before);
  });
});
