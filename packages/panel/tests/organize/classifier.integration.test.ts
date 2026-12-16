import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PendingStatus, type SelfChatMessage } from "../../src/contracts/domain.js";
import type { ClassifierOutput, PendingChange } from "../../src/contracts/ports.js";
import { applyClassification } from "../../src/ingest/apply.js";
import { buildClassifierInput } from "../../src/ingest/build-input.js";
import { createClassifierWriter } from "../../src/organize/classifier-writer.js";
import { emptyOutput, FakeDaemon, message } from "../helpers/ingest-fakes.js";
import { createWorld, type World } from "../helpers/organize-world.js";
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

type Item = ClassifierOutput["items"][number];

const item = (seq: number, overrides: Partial<Item> = {}): Item => ({
  seq,
  subjectRef: null,
  kind: "owner_message",
  summary: `Resumo ${seq}`,
  sessions: [],
  pendingTitle: null,
  ...overrides,
});

/** The real `applyClassification` over the real Mongo repositories and the engine-backed writer. */
async function apply(
  messages: SelfChatMessage[],
  output: ClassifierOutput,
  /** Runs after the classifier was shown the subjects and before its answer is applied (the owner acts meanwhile). */
  meanwhile: () => Promise<void> = async () => undefined,
  now: () => number = Date.now,
) {
  const input = await buildClassifierInput({
    language: "pt-BR",
    messages,
    repos: stack.repos,
    daemon: new FakeDaemon(),
  });
  await meanwhile();
  return applyClassification(
    {
      repos: stack.repos,
      writer: createClassifierWriter(stack.organize, now),
      bus: stack.bus,
      language: "pt-BR",
    },
    input,
    output,
  );
}

const classifierRows = async () =>
  (await stack.actions.listChanges({ actor: "classifier", limit: 200 })).sort((a, b) => a.at - b.at);

const pending = (
  eventId: string,
  action: PendingChange["action"],
  title: string | null = null,
): PendingChange => ({
  target: { eventId },
  action,
  title,
});

describe("the classifier writes through the engine (S-06, AC-O-11)", () => {
  it("Given a locked subject, When the classifier updates its status and retitles its pending, Then both are skipped, counted, and leave no row", async () => {
    const subject = await world.subject("Reforma da cozinha");
    const open = await world.pendingEvent(subject.id, 100, "Responder a Ana");
    await stack.actions.updateSubject(subject.id, { locked: true });
    const before = await stack.actions.getSubject(subject.id);

    const result = await apply([message(1, "Ana: andamento")], {
      ...emptyOutput(),
      items: [item(1, { subjectRef: subject.id })],
      statusUpdates: [{ subjectRef: subject.id, status: "Aguardando o orçamento" }],
      pendingChanges: [pending(open.id, "retitle", "Responder ao Bruno")],
    });

    expect(result.lockedSkipped).toBe(2);
    const after = await stack.actions.getSubject(subject.id);
    expect(after.status).toBe(before.status);
    expect((await stack.repos.events.get(open.id))?.pending?.title).toBe("Responder a Ana");
    expect(await classifierRows()).toEqual([]);
    // Then the event of the message itself is still filed under the locked subject (attribution is not a write)
    const filed = (await stack.repos.events.list({ subjectId: subject.id, limit: 10, filter: "all" })).filter(
      (event) => event.source.type === "whatsapp",
    );
    expect(filed).toHaveLength(1);
  });

  it("Given a locked subject with an open pending, When the classifier resolves it, Then it is closed by the classifier (S-06 does not list resolve) with a row", async () => {
    const subject = await world.subject("Reforma da cozinha");
    const open = await world.pendingEvent(subject.id, 100);
    await stack.actions.updateSubject(subject.id, { locked: true });

    await apply([message(1, "feito")], {
      ...emptyOutput(),
      items: [item(1, { subjectRef: subject.id })],
      pendingChanges: [pending(open.id, "resolve")],
    });

    const closed = await stack.repos.events.get(open.id);
    expect(closed?.pending).toMatchObject({ status: PendingStatus.Done, doneBy: "classifier" });
    expect((await classifierRows()).map((row) => row.op)).toEqual(["pending_resolve"]);
  });

  it("Given an unlocked subject, When the classifier retitles a pending and sets a status, Then rows by the classifier exist and the title author is the classifier", async () => {
    const subject = await world.subject("Reforma da cozinha");
    const open = await world.pendingEvent(subject.id, 100, "Responder a Ana");

    const result = await apply([message(1, "Ana: andamento")], {
      ...emptyOutput(),
      items: [item(1, { subjectRef: subject.id })],
      statusUpdates: [{ subjectRef: subject.id, status: "Aguardando o orçamento" }],
      pendingChanges: [pending(open.id, "retitle", "Responder ao Bruno")],
    });

    expect(result.lockedSkipped).toBe(0);
    expect((await stack.actions.getSubject(subject.id)).status).toBe("Aguardando o orçamento");
    const rows = await classifierRows();
    expect(rows.map((row) => row.op).sort()).toEqual(["pending_rename", "subject_edit"]);
    expect(rows.every((row) => row.reason === null)).toBe(true);
    const rename = rows.find((row) => row.op === "pending_rename");
    expect(rename?.after).toMatchObject({ pendingTitle: "Responder ao Bruno", titleBy: "classifier" });
  });

  it("Given classifier writes, When the hourly limit is 1, Then they are not counted and never limited", async () => {
    stack.limits.stepsPerHour = 1;
    const subject = await world.subject("Reforma da cozinha");

    for (let i = 1; i <= 3; i += 1) {
      await apply([message(i, "x")], {
        ...emptyOutput(),
        items: [item(i, { subjectRef: subject.id })],
        statusUpdates: [{ subjectRef: subject.id, status: `Etapa ${i}` }],
      });
    }

    expect((await stack.actions.getSubject(subject.id)).status).toBe("Etapa 3");
    expect(await classifierRows()).toHaveLength(3);
  });

  it("Given a status that is already the current one, When the classifier sets it, Then nothing is written", async () => {
    const subject = await world.subject("Reforma da cozinha");
    const current = (await stack.actions.getSubject(subject.id)).status;

    await apply([message(1, "x")], {
      ...emptyOutput(),
      items: [item(1, { subjectRef: subject.id })],
      statusUpdates: [{ subjectRef: subject.id, status: current }],
    });

    expect(await classifierRows()).toEqual([]);
  });
});

describe("tombstones and archived subjects (AC-O-22)", () => {
  it("Given a merged subject, When the classifier files a message under it, Then the event lands on the destination", async () => {
    const from = await world.subject("Reforma");
    const to = await world.subject("Cozinha");

    await apply(
      [message(1, "Ana: oi")],
      { ...emptyOutput(), items: [item(1, { subjectRef: from.id })] },
      async () => {
        await world.step("subject_redirect", { fromSubjectId: from.id, toSubjectId: to.id });
      },
    );

    const events = await stack.repos.events.list({ subjectId: to.id, limit: 10, filter: "all" });
    expect(events.filter((event) => event.source.type === "whatsapp")).toHaveLength(1);
    expect(await stack.repos.events.list({ subjectId: from.id, limit: 10, filter: "all" })).toHaveLength(0);
  });

  it("Given an archived subject, When the classifier points at it, Then the event stays without a subject", async () => {
    // (a subject becomes archived when the creation of an empty one is undone)
    const made = await world.step("subject_create", { title: "Antigo" });
    const archived = await stack.actions.getSubject(made.target.id);

    const result = await apply(
      [message(1, "Ana: oi")],
      { ...emptyOutput(), items: [item(1, { subjectRef: archived.id })] },
      async () => {
        await stack.actions.organizeUndo({ changeId: made.changeId }, "owner");
      },
    );

    expect(result.events).toBe(1);
    const stored = (await stack.repos.events.list({ limit: 10, filter: "all" })).filter(
      (event) => event.source.type === "whatsapp",
    );
    expect(stored.map((event) => event.subjectId)).toEqual([null]);
    expect(await stack.repos.events.list({ subjectId: archived.id, limit: 10, filter: "all" })).toHaveLength(
      0,
    );
  });

  it("Given a status update aimed at a merged subject, When applied, Then the destination receives it", async () => {
    const from = await world.subject("Reforma");
    const to = await world.subject("Cozinha");

    await apply(
      [message(1, "x")],
      {
        ...emptyOutput(),
        items: [item(1, { subjectRef: from.id })],
        statusUpdates: [{ subjectRef: from.id, status: "Em obra" }],
      },
      async () => {
        await world.step("subject_redirect", { fromSubjectId: from.id, toSubjectId: to.id });
      },
    );

    expect((await stack.actions.getSubject(to.id)).status).toBe("Em obra");
  });
});

describe("subjects the classifier creates (AC-O-23)", () => {
  it("Given a new subject, When the classifier creates it, Then it sits outside any folder with one subject_create row by the classifier, and its events write no rows", async () => {
    const messages = Array.from({ length: 20 }, (_, i) => message(i + 1, `Ana: ${i}`));

    await apply(messages, {
      newSubjects: [{ ref: "new:cozinha", title: "Reforma da cozinha", status: "Orçamento" }],
      items: messages.map((m) => item(m.seq, { subjectRef: "new:cozinha" })),
      pendingChanges: [],
      statusUpdates: [],
    });

    const [created] = await stack.actions.listSubjects({ state: "open", limit: 10 });
    expect(created).toMatchObject({ title: "Reforma da cozinha", groupId: null, createdBy: "classifier" });
    const rows = await classifierRows();
    expect(rows.map((row) => row.op)).toEqual(["subject_create"]);
    expect(rows[0]).toMatchObject({ actor: "classifier", reason: null });
    expect(
      (await stack.repos.events.list({ subjectId: created?.id ?? "", limit: 50, filter: "all" })).length,
    ).toBe(20);
  });

  it("Given a message at an earlier time, When the classifier creates the subject, Then its last activity is the message time", async () => {
    await apply([message(1, "Ana: oi", 777_000)], {
      newSubjects: [{ ref: "new:a", title: "Reforma da cozinha", status: "" }],
      items: [item(1, { subjectRef: "new:a" })],
      pendingChanges: [],
      statusUpdates: [],
    });

    const [created] = await stack.actions.listSubjects({ state: "open", limit: 10 });
    expect(created?.lastActivityAt).toBe(777_000);
  });
});

describe("what the owner sees of classifier rows", () => {
  it("Given a classifier subject that already holds events, When the owner undoes its creation, Then the undo is refused naming the subject (the events stay)", async () => {
    await apply([message(1, "Ana: oi")], {
      newSubjects: [{ ref: "new:a", title: "Reforma da cozinha", status: "" }],
      items: [item(1, { subjectRef: "new:a" })],
      pendingChanges: [],
      statusUpdates: [],
    });
    const [row] = await classifierRows();

    await expect(stack.actions.organizeUndo({ changeId: row?.id as string }, "owner")).rejects.toMatchObject({
      code: "rule_violation",
      details: { rule: "tombstone_not_empty", targetKind: "subject" },
    });
  });

  it("Given a classifier row, When the assistant tries to undo it, Then forbidden", async () => {
    await apply([message(1, "Ana: oi")], {
      newSubjects: [{ ref: "new:a", title: "Reforma da cozinha", status: "" }],
      items: [item(1, { subjectRef: "new:a" })],
      pendingChanges: [],
      statusUpdates: [],
    });
    const [row] = await classifierRows();

    await expect(
      stack.actions.organizeUndo({ changeId: row?.id as string, reason: "desfazendo" }, "assistant"),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});
