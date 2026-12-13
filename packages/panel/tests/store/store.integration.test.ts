import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NewEvent, Repositories } from "../../src/contracts/ports.js";
import { createMongoRepositories } from "../../src/store/index.js";
import { MONGO_START_TIMEOUT_MS, openTestDatabase, type TestDatabase } from "../helpers/server-mongo.js";

let database: TestDatabase;
let repos: Repositories;
let clock = 1_000;

function event(patch: Partial<NewEvent> = {}): NewEvent {
  return {
    subjectId: null,
    kind: "owner_message",
    at: 100,
    summary: "Ana pediu o orçamento da cozinha",
    sessions: [],
    pending: null,
    source: { type: "agent" },
    viewId: null,
    createdBy: "classifier",
    ...patch,
  };
}

const OPEN_PENDING = {
  title: "Responder a Ana",
  status: "open",
  openedAt: 1,
  doneAt: null,
  doneBy: null,
} as const;

beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);

afterAll(async () => {
  await database.drop();
});

beforeEach(async () => {
  for (const collection of await database.db.collections()) await collection.deleteMany({});
  clock = 1_000;
  repos = await createMongoRepositories(database.db, { now: () => clock++ });
});

async function subject(title: string, at: number) {
  return repos.subjects.create({ title, status: "", sessions: [], createdBy: "classifier", at });
}

describe("indexes", () => {
  it("Given a fresh database, When the repositories are created, Then the documented indexes exist", async () => {
    const events = await database.db.collection("events").indexes();
    const names = events.map((index) => index.name);

    expect(names).toEqual(
      expect.arrayContaining(["subjectId_1_at_-1", "pending.status_1_at_-1", "source.messageId_1"]),
    );
    expect(events.find((index) => index.name === "source.messageId_1")?.unique).toBe(true);
    expect(await database.db.collection("subjects").indexes()).toHaveLength(2);
  });
});

describe("subjects", () => {
  it("Given three subjects, When listed, Then the newest activity comes first and the limit applies", async () => {
    await subject("Reforma da cozinha", 100);
    await subject("Viagem", 300);
    await subject("Mudança", 200);

    const all = await repos.subjects.list({ limit: 10 });
    const limited = await repos.subjects.list({ limit: 2 });

    expect(all.map((s) => s.title)).toEqual(["Viagem", "Mudança", "Reforma da cozinha"]);
    expect(limited).toHaveLength(2);
  });

  it("Given an open and a closed subject, When listed by state, Then only that state returns", async () => {
    const a = await subject("Reforma da cozinha", 100);
    await subject("Viagem", 200);
    await repos.subjects.update(a.id, { state: "closed" });

    const closed = await repos.subjects.list({ state: "closed", limit: 10 });

    expect(closed.map((s) => s.title)).toEqual(["Reforma da cozinha"]);
  });

  it("Given an unknown id, When fetched, Then null returns, and updating it fails", async () => {
    expect(await repos.subjects.get("0123456789abcdef01234567")).toBeNull();
    await expect(repos.subjects.update("0123456789abcdef01234567", { title: "x" })).rejects.toThrow(
      /not found/,
    );
  });

  it("Given a subject, When touched with an older time, Then lastActivityAt does not go back", async () => {
    const s = await subject("Reforma da cozinha", 500);

    const older = await repos.subjects.touch(s.id, 300);
    const newer = await repos.subjects.touch(s.id, 900);

    expect(older.lastActivityAt).toBe(500);
    expect(newer.lastActivityAt).toBe(900);
  });

  it("Given open pending events, When the subject is touched, Then openPendingCount is recomputed", async () => {
    const s = await subject("Reforma da cozinha", 100);
    await repos.events.insert(event({ subjectId: s.id, pending: OPEN_PENDING }));
    await repos.events.insert(
      event({
        subjectId: s.id,
        at: 101,
        pending: { ...OPEN_PENDING, status: "done", doneAt: 2, doneBy: "owner" },
      }),
    );

    const touched = await repos.subjects.touch(s.id, 100);

    expect(touched.openPendingCount).toBe(1);
  });

  it("Given a session with no name, When the same code arrives with a name, Then the name replaces the null", async () => {
    const s = await repos.subjects.create({
      title: "Reforma da cozinha",
      status: "",
      sessions: [{ code: "abc", name: null }],
      createdBy: "owner",
      at: 1,
    });

    const updated = await repos.subjects.update(s.id, {
      addSessions: [
        { code: "abc", name: "obra" },
        { code: "def", name: null },
        { code: "def", name: "pedidos" },
      ],
    });
    const again = await repos.subjects.update(s.id, { addSessions: [{ code: "abc", name: "outro" }] });

    expect(updated.sessions).toEqual([
      { code: "abc", name: "obra" },
      { code: "def", name: "pedidos" },
    ]);
    expect(again.sessions[0]?.name).toBe("obra");
  });
});

describe("events", () => {
  it("Given events with different times, When listed, Then they are ordered by time desc and filtered", async () => {
    const s = await subject("Reforma da cozinha", 1);
    await repos.events.insert(event({ subjectId: s.id, at: 10, summary: "a" }));
    await repos.events.insert(event({ subjectId: s.id, at: 30, summary: "c", pending: OPEN_PENDING }));
    await repos.events.insert(
      event({
        subjectId: s.id,
        at: 20,
        summary: "b",
        pending: { ...OPEN_PENDING, status: "done", doneAt: 5, doneBy: "owner" },
      }),
    );
    await repos.events.insert(event({ subjectId: null, at: 99, summary: "solto" }));

    const all = await repos.events.list({ subjectId: s.id, filter: "all", limit: 10 });
    const open = await repos.events.list({ subjectId: s.id, filter: "pending_open", limit: 10 });
    const done = await repos.events.list({ subjectId: s.id, filter: "pending_done", limit: 10 });
    const before = await repos.events.list({ subjectId: s.id, filter: "all", limit: 10, before: 20 });
    const loose = await repos.events.list({ subjectId: null, filter: "all", limit: 10 });

    expect(all.map((e) => e.summary)).toEqual(["c", "b", "a"]);
    expect(open.map((e) => e.summary)).toEqual(["c"]);
    expect(done.map((e) => e.summary)).toEqual(["b"]);
    expect(before.map((e) => e.summary)).toEqual(["a"]);
    expect(loose.map((e) => e.summary)).toEqual(["solto"]);
  });

  it("Given five events at the same time, When paged two by two with the (at, id) cursor, Then every event appears once, in order", async () => {
    const s = await subject("Reforma da cozinha", 1);
    for (const summary of ["um", "dois", "tres", "quatro", "cinco"]) {
      await repos.events.insert(event({ subjectId: s.id, at: 50, summary }));
    }

    const seen: string[] = [];
    let page = await repos.events.list({ subjectId: s.id, filter: "all", limit: 2 });
    while (page.length > 0) {
      seen.push(...page.map((e) => e.summary));
      const last = page[page.length - 1];
      if (last === undefined) break;
      page = await repos.events.list({
        subjectId: s.id,
        filter: "all",
        limit: 2,
        before: last.at,
        beforeId: last.id,
      });
    }

    expect(seen).toEqual(["cinco", "quatro", "tres", "dois", "um"]);
  });

  it("Given events at different times, When paged with before alone, Then only older events come back", async () => {
    const s = await subject("Reforma da cozinha", 1);
    await repos.events.insert(event({ subjectId: s.id, at: 50, summary: "novo" }));
    await repos.events.insert(event({ subjectId: s.id, at: 40, summary: "velho" }));

    const page = await repos.events.list({ subjectId: s.id, filter: "all", limit: 10, before: 50 });

    expect(page.map((e) => e.summary)).toEqual(["velho"]);
  });

  it("Given a WhatsApp event, When the same message id is inserted twice, Then the first event is returned", async () => {
    const source = { type: "whatsapp", messageId: "msg-1", seq: 1 } as const;

    const first = await repos.events.insert(event({ source }));
    const second = await repos.events.insert(event({ source, summary: "outro texto" }));

    expect(second.id).toBe(first.id);
    expect(await database.db.collection("events").countDocuments({})).toBe(1);
  });

  it("Given agent events, When several are inserted, Then they do not collide on the partial index", async () => {
    await repos.events.insert(event());
    await repos.events.insert(event());

    expect(await database.db.collection("events").countDocuments({})).toBe(2);
  });

  it("Given an open pending, When resolved and reopened, Then the item and the subject count follow", async () => {
    const s = await subject("Reforma da cozinha", 1);
    const created = await repos.events.insert(event({ subjectId: s.id, pending: OPEN_PENDING }));
    expect((await repos.subjects.get(s.id))?.openPendingCount).toBe(1);

    const done = await repos.events.setPending(created.id, "done", "owner", 777);
    expect(done.pending).toMatchObject({ status: "done", doneAt: 777, doneBy: "owner" });
    expect((await repos.subjects.get(s.id))?.openPendingCount).toBe(0);

    const reopened = await repos.events.setPending(created.id, "open", "owner", 800);
    expect(reopened.pending).toMatchObject({ status: "open", doneAt: null, doneBy: null });
    expect((await repos.subjects.get(s.id))?.openPendingCount).toBe(1);
  });

  it("Given an open pending, When it is retitled, Then only the title changes and the count stays", async () => {
    const s = await subject("Reforma da cozinha", 1);
    const created = await repos.events.insert(event({ subjectId: s.id, pending: OPEN_PENDING }));

    const retitled = await repos.events.retitlePending(created.id, "Escolher a cor da bancada");

    expect(retitled.pending).toEqual({ ...OPEN_PENDING, title: "Escolher a cor da bancada" });
    expect((await repos.events.get(created.id))?.pending?.title).toBe("Escolher a cor da bancada");
    expect((await repos.subjects.get(s.id))?.openPendingCount).toBe(1);
  });

  it("Given a missing event or one without pending, When it is retitled, Then it fails", async () => {
    const created = await repos.events.insert(event());

    await expect(repos.events.retitlePending(created.id, "x")).rejects.toThrow(/no pending/);
    await expect(repos.events.retitlePending("does-not-exist", "x")).rejects.toThrow(
      /not found|does-not-exist/,
    );
  });

  it("Given pending items done at different times, When recentlyDone is asked, Then it lists the ones since the cut, latest first", async () => {
    const s = await subject("Reforma da cozinha", 1);
    const old = await repos.events.insert(event({ subjectId: s.id, pending: OPEN_PENDING }));
    const recent = await repos.events.insert(event({ subjectId: s.id, pending: OPEN_PENDING }));
    const latest = await repos.events.insert(event({ subjectId: s.id, pending: OPEN_PENDING }));
    await repos.events.insert(event({ subjectId: s.id, pending: OPEN_PENDING }));
    await repos.events.setPending(old.id, "done", "owner", 100);
    await repos.events.setPending(recent.id, "done", "classifier", 500);
    await repos.events.setPending(latest.id, "done", "owner", 900);

    const listed = await repos.events.recentlyDone(200, 10);

    expect(listed.map((e) => e.id)).toEqual([latest.id, recent.id]);
    expect(await repos.events.recentlyDone(200, 1)).toHaveLength(1);
  });

  it("Given an event without pending, When setPending is called, Then it fails", async () => {
    const created = await repos.events.insert(event());

    await expect(repos.events.setPending(created.id, "done", "owner", 1)).rejects.toThrow(/no pending/);
  });

  it("Given an open pending, When the event moves to another subject, Then both counters are recomputed", async () => {
    const from = await subject("Reforma da cozinha", 1);
    const to = await subject("Viagem", 2);
    const created = await repos.events.insert(event({ subjectId: from.id, pending: OPEN_PENDING }));

    const moved = await repos.events.move(created.id, to.id);

    expect(moved.subjectId).toBe(to.id);
    expect((await repos.subjects.get(from.id))?.openPendingCount).toBe(0);
    expect((await repos.subjects.get(to.id))?.openPendingCount).toBe(1);
  });

  it("Given pending events in several subjects, When openPendings is read, Then only open ones return newest first", async () => {
    const s = await subject("Reforma da cozinha", 1);
    await repos.events.insert(event({ subjectId: s.id, at: 5, summary: "velha", pending: OPEN_PENDING }));
    await repos.events.insert(event({ subjectId: null, at: 9, summary: "nova", pending: OPEN_PENDING }));
    await repos.events.insert(
      event({
        subjectId: s.id,
        at: 7,
        pending: { ...OPEN_PENDING, status: "done", doneAt: 1, doneBy: "owner" },
      }),
    );

    const open = await repos.events.openPendings(10);

    expect(open.map((e) => e.summary)).toEqual(["nova", "velha"]);
    expect(await repos.events.countOpenPendings(s.id)).toBe(1);
  });
});

describe("views, outgoing and ingest state", () => {
  it("Given views, When listed, Then bodies are left out and newest update comes first, get returns the body", async () => {
    const a = await repos.views.create({
      subjectId: null,
      title: "A",
      format: "markdown",
      body: "# a",
      createdBy: "agent",
    });
    await repos.views.create({
      subjectId: "s",
      title: "B",
      format: "html",
      body: "<p>b</p>",
      createdBy: "agent",
    });
    await repos.views.update(a.id, { body: "# a2" });

    const all = await repos.views.list({ limit: 10 });
    const unassigned = await repos.views.list({ subjectId: null, limit: 10 });

    expect(all.map((v) => v.title)).toEqual(["A", "B"]);
    expect(all.every((v) => v.body === "")).toBe(true);
    expect(unassigned.map((v) => v.title)).toEqual(["A"]);
    expect((await repos.views.get(a.id))?.body).toBe("# a2");
  });

  it("Given outgoing messages, When listed, Then the newest comes first", async () => {
    await repos.outgoing.create({
      subjectId: null,
      text: "um",
      status: "accepted",
      reason: null,
      runId: "r1",
    });
    await repos.outgoing.create({
      subjectId: null,
      text: "dois",
      status: "refused",
      reason: "fora",
      runId: null,
    });

    const list = await repos.outgoing.list(10);

    expect(list.map((o) => o.text)).toEqual(["dois", "um"]);
  });

  it("Given no saved state, When read, Then defaults return; saving merges the patch", async () => {
    expect(await repos.ingest.get()).toEqual({
      lastSeq: null,
      lastBatchAt: null,
      lastError: null,
      lastErrorAt: null,
      backfilled: false,
    });

    await repos.ingest.save({ lastSeq: 42, backfilled: true });
    const saved = await repos.ingest.save({ lastError: "falhou", lastErrorAt: 5 });

    expect(saved).toMatchObject({ lastSeq: 42, backfilled: true, lastError: "falhou", lastErrorAt: 5 });
  });
});
