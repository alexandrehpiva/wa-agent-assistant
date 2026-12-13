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
  stack.setNow(10);
  world = createWorld(stack);
});

describe("wa_panel_subjects (AC-O-33)", () => {
  it("Given subjects inside and outside folders, When filtered by none, a folder, and with redirects, Then each list is right", async () => {
    const atlas = await world.group("Projeto Atlas");
    const inside = await world.subject("Chamados de produção", atlas);
    const outside = await world.subject("Viagem");
    const duplicate = await world.subject("Chamados duplicado");
    await world.step("subject_redirect", { fromSubjectId: duplicate.id, toSubjectId: inside.id });
    const archived = await world.subject("Engano");
    await editSubjectDirectly(database.db, archived.id, { state: "archived" });

    const none = await stack.actions.listSubjects({ groupId: "none", limit: 50 });
    const inFolder = await stack.actions.listSubjects({ groupId: atlas, limit: 50 });
    const withRedirects = await stack.actions.listSubjects({ includeRedirects: true, limit: 50 });
    const merged = await stack.actions.listSubjects({ state: "merged", limit: 50 });
    const archivedOnly = await stack.actions.listSubjects({ state: "archived", limit: 50 });
    const defaults = await stack.actions.listSubjects({ limit: 50 });

    expect(none.map((s) => s.id)).toEqual([outside.id]);
    expect(inFolder.map((s) => s.id)).toEqual([inside.id]);
    expect(withRedirects.map((s) => s.id).sort()).toEqual([duplicate.id, inside.id, outside.id].sort());
    expect(merged.map((s) => s.id)).toEqual([duplicate.id]);
    expect(archivedOnly.map((s) => s.id)).toEqual([archived.id]);
    expect(defaults.map((s) => s.id).sort()).toEqual([inside.id, outside.id].sort());
  });

  it("Given a subject stored before folders existed, When listed by none, Then it appears and reads with the defaults", async () => {
    await database.db.collection("subjects").insertOne({
      _id: "legacy-1" as never,
      title: "Antigo",
      status: "",
      state: "open",
      sessions: [],
      openPendingCount: 0,
      lastActivityAt: 5,
      createdAt: 5,
      updatedAt: 5,
      createdBy: "owner",
    });

    const none = await stack.actions.listSubjects({ groupId: "none", limit: 10 });
    const legacy = none.find((s) => s.id === "legacy-1");
    const renamed = await world.step("subject_rename", { subjectId: "legacy-1", title: "Antigo 2" });

    expect(legacy).toMatchObject({
      groupId: null,
      locked: false,
      description: null,
      mergedInto: null,
      version: 1,
    });
    expect(renamed.target.version).toBe(2);
  });
});

describe("wa_panel_subject_get (AC-O-34)", () => {
  it("Given a subject with sessions, events, a tombstone and a lock, When read, Then the detail carries counts, activity, sessions, tombstones, lock and version", async () => {
    const atlas = await world.group("Projeto Atlas");
    const main = await world.subject("Chamados de produção", atlas);
    const dup = await world.subject("Chamados duplicado");
    await world.step("session_link", { subjectId: main.id, code: "infra-atlas", name: "Infra" });
    await world.event(main.id, 100, { kind: "owner_message" });
    await world.event(main.id, 200, { kind: "note" });
    await world.pendingEvent(main.id, 300);
    const done = await world.pendingEvent(main.id, 400);
    await stack.actions.resolvePending(done.id, "owner");
    await world.step("subject_redirect", { fromSubjectId: dup.id, toSubjectId: main.id });
    await stack.actions.updateSubject(main.id, { locked: true });

    const detail = await stack.actions.getSubjectDetail(main.id);
    const tombstone = await stack.actions.getSubjectDetail(dup.id);

    expect(detail.group).toMatchObject({ id: atlas, title: "Projeto Atlas" });
    expect(detail.sessions).toEqual([{ code: "infra-atlas", name: "Infra" }]);
    expect(detail.eventCounts).toEqual({
      byKind: { owner_message: 1, note: 3 },
      total: 4,
      pendingOpen: 1,
      pendingDone: 1,
    });
    expect(detail.firstActivityAt).toBe(100);
    expect(detail.lastActivityAt).toBeGreaterThanOrEqual(400);
    expect(detail.tombstones).toEqual([dup.id]);
    expect(detail.locked).toBe(true);
    expect(detail.version).toBe((await stack.actions.getSubject(main.id)).version);
    expect(tombstone.subject).toMatchObject({ id: dup.id, state: "merged", mergedInto: main.id });
    expect(tombstone.tombstones).toEqual([]);
  });

  it("Given an unknown id, When read, Then not_found", async () => {
    expect((await failureOf(stack.actions.getSubjectDetail("nope"))).code).toBe("not_found");
  });
});

describe("wa_panel_events (AC-O-35, S-17)", () => {
  it("Given events of several kinds and times, When filtered by kinds, from and to, Then only the matching return", async () => {
    const subject = await world.subject("Chamados");
    await world.event(subject.id, 100, { kind: "owner_message" });
    await world.event(subject.id, 200, { kind: "assistant_reply" });
    await world.event(subject.id, 300, { kind: "owner_message" });
    await world.event(subject.id, 400, { kind: "owner_message" });

    const view = await stack.actions.listEvents({
      subjectId: subject.id,
      filter: "all",
      kinds: ["owner_message"],
      from: 150,
      to: 350,
      limit: 50,
    });

    expect(view.events.map((e) => e.at)).toEqual([300]);
    expect(view.subject?.id).toBe(subject.id);
    expect(view.redirectedFrom).toBeUndefined();
  });

  it("Given a tombstone id, When its events are read, Then the destination's events return with redirectedFrom and the destination subject", async () => {
    const target = await world.subject("Chamados");
    const dup = await world.subject("Chamados duplicado");
    await world.event(target.id, 100);
    await world.step("subject_redirect", { fromSubjectId: dup.id, toSubjectId: target.id });

    const view = await stack.actions.listEvents({ subjectId: dup.id, filter: "all", limit: 50 });

    expect(view.events).toHaveLength(1);
    expect(view.redirectedFrom).toBe(dup.id);
    expect(view.subject?.id).toBe(target.id);
  });

  it("Given no subject or none, When read, Then there is no subject in the answer; an unknown id gives an empty list", async () => {
    const orphan = await world.event(null, 100);

    const none = await stack.actions.listEvents({ subjectId: null, filter: "all", limit: 50 });
    const unknown = await stack.actions.listEvents({ subjectId: "nope", filter: "all", limit: 50 });

    expect(none.events.map((e) => e.id)).toEqual([orphan.id]);
    expect(none.subject).toBeUndefined();
    expect(unknown.events).toEqual([]);
  });

  it("Given events with the same time, When paged with before and beforeId, Then none is skipped or repeated", async () => {
    const subject = await world.subject("Chamados");
    for (let i = 0; i < 5; i += 1) await world.event(subject.id, 100);

    const first = await stack.actions.listEvents({ subjectId: subject.id, filter: "all", limit: 2 });
    const last = first.events[1];
    const second = await stack.actions.listEvents({
      subjectId: subject.id,
      filter: "all",
      limit: 10,
      before: last?.at ?? 0,
      beforeId: last?.id ?? "",
    });

    expect(new Set([...first.events, ...second.events].map((e) => e.id)).size).toBe(5);
  });
});

describe("wa_panel_compare (AC-O-36)", () => {
  it("Given two subjects, When compared, Then sessions, overlap, gap and sources are right and there is no verdict", async () => {
    const a = await world.subject("Chamados");
    const b = await world.subject("Janela");
    const c = await world.subject("Viagem");
    await world.step("session_link", { subjectId: a.id, code: "infra" });
    await world.step("session_link", { subjectId: a.id, code: "obra" });
    await world.step("session_link", { subjectId: b.id, code: "infra" });
    await world.step("session_link", { subjectId: b.id, code: "deploy" });
    await world.event(a.id, 100, { source: { type: "whatsapp", messageId: "m1", seq: 1 } });
    await world.event(a.id, 300);
    await world.event(b.id, 250, { source: { type: "whatsapp", messageId: "m2", seq: 2 } });
    await world.event(b.id, 400);
    await world.event(c.id, 1000);
    await world.event(c.id, 1100);

    const overlapping = await stack.actions.compare(a.id, b.id);
    const disjoint = await stack.actions.compare(a.id, c.id);

    expect(overlapping.shared).toEqual({
      sessions: ["infra"],
      sessionsOnlyA: ["obra"],
      sessionsOnlyB: ["deploy"],
      activityOverlapMs: 50,
      gapMs: 0,
      sharedSourceMessageIds: [],
    });
    expect(overlapping.a).toMatchObject({
      id: a.id,
      title: "Chamados",
      firstActivityAt: 100,
      state: "open",
      locked: false,
    });
    expect(overlapping.a.eventCountsByKind).toEqual({ note: 2 });
    expect(disjoint.shared).toMatchObject({ activityOverlapMs: 0, gapMs: 700 });
    expect(Object.keys(overlapping).sort()).toEqual(["a", "b", "shared"]);
    expect((await failureOf(stack.actions.compare(a.id, "nope"))).code).toBe("not_found");
  });
});

describe("wa_panel_find_similar (AC-O-37)", () => {
  async function fixture() {
    stack.setNow(10);
    const main = await world.subject("Chamados de produção");
    const titled = await world.subject("Chamados de produção duplicado");
    const sessioned = await world.subject("Janela de mudança");
    const unrelated = await world.subject("Viagem de férias");
    await world.step("session_link", { subjectId: main.id, code: "infra-atlas" });
    await world.step("session_link", { subjectId: sessioned.id, code: "infra-atlas" });
    await world.event(main.id, 100);
    await world.event(sessioned.id, 150);
    return { main, titled, sessioned, unrelated };
  }

  it("Given a subject with a similar title and another with a shared session, When searched, Then both appear with their signals, in order, and the unrelated one does not", async () => {
    const { main, titled, sessioned, unrelated } = await fixture();

    const result = await stack.actions.similar({ subjectId: main.id });

    expect(result.candidates.map((c) => c.subjectId)).toEqual([titled.id, sessioned.id]);
    expect(result.candidates[0]?.signals.titleTokenOverlap).toBeCloseTo(2 / 3, 5);
    expect(result.candidates[1]?.signals).toMatchObject({
      titleTokenOverlap: 0,
      sharedSessions: ["infra-atlas"],
      activityOverlapMs: 0,
      gapMs: 50,
    });
    expect(result.candidates.map((c) => c.subjectId)).not.toContain(unrelated.id);
    expect(result.candidates.map((c) => c.subjectId)).not.toContain(main.id);
  });

  it("Given a text, When searched, Then only the title signal is present, and the limit applies", async () => {
    await fixture();

    const result = await stack.actions.similar({ text: "Chamados producao", limit: 1 });

    expect(result.candidates).toEqual([
      {
        subjectId: expect.any(String),
        title: expect.any(String),
        signals: { titleTokenOverlap: expect.any(Number) },
      },
    ]);
    expect(Object.keys(result.candidates[0]?.signals ?? {})).toEqual(["titleTokenOverlap"]);
    expect(result.candidates).toHaveLength(1);
  });

  it("Given a tombstone and a closed subject, When searched, Then only live subjects are candidates", async () => {
    const { main, titled } = await fixture();
    const dup = await world.subject("Chamados de produção antigo");
    await world.step("subject_redirect", { fromSubjectId: dup.id, toSubjectId: main.id });

    const result = await stack.actions.similar({ subjectId: main.id });

    expect(result.candidates.map((c) => c.subjectId)).not.toContain(dup.id);
    expect(result.candidates.map((c) => c.subjectId)).toContain(titled.id);
  });
});

describe("wa_panel_changes (AC-O-38)", () => {
  it("Given changes by several actors on different days, When filtered by actor and since, Then only the assistant's of that day return with batch and undone flags", async () => {
    const subject = await world.subject("Chamados");
    stack.setNow(1_000);
    await world.step("subject_rename", { subjectId: subject.id, title: "Chamados 1" }, "owner");
    stack.setNow(2_000);
    await world.step(
      "subject_rename",
      { subjectId: subject.id, title: "Chamados 2", reason: "antes" },
      "assistant",
    );
    stack.setNow(9_000);
    await world.step(
      "subject_rename",
      { subjectId: subject.id, title: "Chamados 3", reason: "hoje" },
      "assistant",
    );
    stack.setNow(9_500);
    await world.step("subject_rename", { subjectId: subject.id, title: "Chamados 4" }, "owner");

    const changes = await stack.actions.listChanges({ actor: "assistant", since: 5_000, limit: 50 });
    const noUndone = await stack.actions.listChanges({
      subjectId: subject.id,
      includeUndone: false,
      limit: 50,
    });
    const paged = await stack.actions.listChanges({ subjectId: subject.id, before: 9_000, limit: 50 });

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ actor: "assistant", reason: "hoje", batchId: null, undone: false });
    expect(noUndone.length).toBeGreaterThan(0);
    expect(paged.every((c) => c.at < 9_000)).toBe(true);
    const byBatch = await stack.actions.listChanges({ batchId: "nope", limit: 5 });
    expect(byBatch).toEqual([]);
  });
});

describe("groups view", () => {
  it("Given folders with subjects, When listed, Then the count is recomputed and tombstones are not counted", async () => {
    const atlas = await world.group("Atlas");
    const a = await world.subject("A", atlas);
    const b = await world.subject("B", atlas);
    await world.step("subject_redirect", { fromSubjectId: a.id, toSubjectId: b.id });

    const [group] = await stack.actions.listGroups("active");

    expect(group?.subjectCount).toBe(1);
  });
});
