import { describe, expect, it } from "vitest";
import { type Change, createChangeBus } from "../../src/contracts/bus.js";
import { Actor, PendingStatus, type SelfChatMessage, type SessionRef } from "../../src/contracts/domain.js";
import type { ClassifierOutput, PendingChange } from "../../src/contracts/ports.js";
import { applyClassification } from "../../src/ingest/apply.js";
import { buildClassifierInput } from "../../src/ingest/build-input.js";
import { emptyOutput, FakeDaemon, message } from "../helpers/ingest-fakes.js";
import { createMemoryRepos } from "../helpers/ingest-memory-repos.js";

const KITCHEN = "Reforma da cozinha";
const BUDGET_SESSION: SessionRef = { code: "a1b2c3d4", name: "Orçamento" };

type Item = ClassifierOutput["items"][number];

function item(seq: number, overrides: Partial<Item> = {}): Item {
  return {
    seq,
    subjectRef: null,
    kind: "owner_message",
    summary: `Resumo ${seq}`,
    sessions: [],
    pendingTitle: null,
    ...overrides,
  };
}

function resolve(eventId: string): PendingChange {
  return { target: { eventId }, action: "resolve", title: null };
}

function setup(language = "pt-BR") {
  const repos = createMemoryRepos(() => 5_000_000);
  const bus = createChangeBus();
  const changes: Change[] = [];
  bus.subscribe((change) => changes.push(change));
  const apply = async (messages: SelfChatMessage[], output: ClassifierOutput) => {
    const input = await buildClassifierInput({ language, messages, repos, daemon: new FakeDaemon() });
    return applyClassification({ repos, writer: repos.writer, bus, language }, input, output);
  };
  return { repos, changes, apply };
}

describe("applyClassification: placing messages (AC-1)", () => {
  it("creates a declared subject once and links every event that uses its ref", async () => {
    // Given two messages of Ana about a subject that does not exist yet
    const { repos, apply } = setup();
    const output: ClassifierOutput = {
      newSubjects: [{ ref: "new:cozinha", title: KITCHEN, status: "Orçamento em andamento" }],
      items: [item(1, { subjectRef: "new:cozinha" }), item(2, { subjectRef: "new:cozinha" })],
      pendingChanges: [],
      statusUpdates: [],
    };
    // When the batch is applied
    const result = await apply([message(1, "Ana: vamos reformar"), message(2, "Ana: orçamento?")], output);
    // Then there is one subject created by the classifier and both events point at it
    const subjects = repos.allSubjects();
    expect(subjects).toHaveLength(1);
    expect(subjects[0]).toMatchObject({ title: KITCHEN, createdBy: Actor.Classifier, state: "open" });
    expect(repos.allEvents().map((e) => e.subjectId)).toEqual([subjects[0]?.id, subjects[0]?.id]);
    expect(result).toMatchObject({ events: 2, subjectsCreated: 1, unplaced: 0 });
  });

  it("links an event to an existing open subject and moves its last activity forward", async () => {
    // Given an open subject with an old last activity
    const { repos, apply } = setup();
    const subject = await repos.subjects.create({
      title: KITCHEN,
      status: "x",
      sessions: [],
      createdBy: Actor.Owner,
      at: 10,
    });
    // When a later message is filed under it
    await apply([message(1, "Bruno: tinta escolhida", 9_000_000)], {
      ...emptyOutput(),
      items: [item(1, { subjectRef: subject.id })],
    });
    // Then the event is linked and the subject shows the message time
    expect(repos.allEvents()[0]).toMatchObject({ subjectId: subject.id, at: 9_000_000 });
    expect((await repos.subjects.get(subject.id))?.lastActivityAt).toBe(9_000_000);
  });

  it("keeps a message without an item as an event without subject with the neutral summary", async () => {
    // Given a batch of two messages and an answer that covers only the first
    const { repos, apply } = setup();
    const created = await repos.subjects.create({
      title: KITCHEN,
      status: "x",
      sessions: [],
      createdBy: Actor.Owner,
      at: 1,
    });
    // When it is applied
    const result = await apply([message(1, "um"), message(2, "dois")], {
      ...emptyOutput(),
      items: [item(1, { subjectRef: created.id })],
    });
    // Then the second message is an event of kind other, with no subject, in the configured language
    const orphan = repos.allEvents().find((e) => e.source.type === "whatsapp" && e.source.seq === 2);
    expect(orphan).toMatchObject({
      subjectId: null,
      kind: "other",
      summary: "Mensagem ainda sem classificação.",
    });
    expect(result.unplaced).toBe(1);
  });

  it.each([
    ["en", "Message not classified yet."],
    ["en-US", "Message not classified yet."],
    ["pt-BR", "Mensagem ainda sem classificação."],
    ["fr", "Message not classified yet."],
  ])("writes the neutral summary of language %s", async (language, expected) => {
    // Given a batch the classifier did not place
    const { repos, apply } = setup(language);
    // When it is applied
    await apply([message(1, "texto")], emptyOutput());
    // Then the summary comes from the catalog of that language, English when unknown
    expect(repos.allEvents()[0]?.summary).toBe(expected);
  });

  it("drops an item whose seq is not in the batch", async () => {
    // Given an answer with an item for a seq nobody sent
    const { repos, apply } = setup();
    // When it is applied
    await apply([message(1, "um")], { ...emptyOutput(), items: [item(1), item(99)] });
    // Then only the real message became an event
    expect(repos.allEvents()).toHaveLength(1);
  });

  it("treats an unknown subjectRef as no subject", async () => {
    // Given an item that points at an id that does not exist and at a ref nobody declared
    const { repos, apply } = setup();
    // When it is applied
    await apply([message(1, "um"), message(2, "dois")], {
      ...emptyOutput(),
      items: [item(1, { subjectRef: "subject-404" }), item(2, { subjectRef: "new:ghost" })],
    });
    // Then both events stay without subject and no subject was created
    expect(repos.allEvents().map((e) => e.subjectId)).toEqual([null, null]);
    expect(repos.allSubjects()).toHaveLength(0);
  });

  it("does not create a declared subject that no item uses", async () => {
    // Given a declaration with no item pointing at it
    const { repos, apply } = setup();
    // When it is applied
    await apply([message(1, "um")], {
      newSubjects: [{ ref: "new:sobra", title: "Sobra", status: "" }],
      items: [item(1)],
      pendingChanges: [],
      statusUpdates: [],
    });
    // Then nothing was created
    expect(repos.allSubjects()).toHaveLength(0);
  });

  it("keeps the first item when the answer repeats a seq", async () => {
    // Given two items for the same seq
    const { repos, apply } = setup();
    // When it is applied
    await apply([message(1, "um")], {
      ...emptyOutput(),
      items: [item(1, { summary: "primeiro" }), item(1, { summary: "segundo" })],
    });
    // Then one event exists, with the first summary
    expect(repos.allEvents().map((e) => e.summary)).toEqual(["primeiro"]);
  });

  it("stores the message reference and time, never its text", async () => {
    // Given a message with a recognisable text
    const { repos, apply } = setup();
    // When it is applied
    await apply([message(7, "TEXTO-SECRETO-DA-ANA", 8_000_000)], { ...emptyOutput(), items: [item(7)] });
    // Then the event carries messageId, seq and time, and the text is nowhere in it
    const event = repos.allEvents()[0];
    expect(event?.source).toEqual({ type: "whatsapp", messageId: "msg-7", seq: 7 });
    expect(event?.at).toBe(8_000_000);
    expect(JSON.stringify(event)).not.toContain("TEXTO-SECRETO-DA-ANA");
  });

  it("does not duplicate events when the same batch is applied twice", async () => {
    // Given a batch that was already applied once (a restart before the cursor was saved)
    const { repos, apply } = setup();
    const messages = [message(1, "um"), message(2, "dois")];
    const output: ClassifierOutput = { ...emptyOutput(), items: [item(1), item(2)] };
    await apply(messages, output);
    // When it is applied again
    await apply(messages, output);
    // Then the repository still has two events
    expect(repos.allEvents()).toHaveLength(2);
    expect(repos.insertCalls()).toBe(4);
  });

  it("publishes an event change per event and one subject change per touched subject", async () => {
    // Given a batch with two messages in one new subject
    const { repos, changes, apply } = setup();
    // When it is applied
    await apply([message(1, "um"), message(2, "dois")], {
      newSubjects: [{ ref: "new:a", title: KITCHEN, status: "" }],
      items: [item(1, { subjectRef: "new:a" }), item(2, { subjectRef: "new:a" })],
      pendingChanges: [],
      statusUpdates: [],
    });
    // Then the bus heard two events and one subject
    const subjectId = repos.allSubjects()[0]?.id;
    expect(changes.filter((c) => c.type === "event")).toHaveLength(2);
    expect(changes.filter((c) => c.type === "subject")).toEqual([{ type: "subject", subjectId }]);
  });
});

describe("applyClassification: sessions (AC-2)", () => {
  it("records the session on each event and once on the subject, even when it is named twice", async () => {
    // Given two messages of one subject that name the same session
    const { repos, apply } = setup();
    await apply([message(1, "relatório"), message(2, "pergunta")], {
      newSubjects: [{ ref: "new:a", title: KITCHEN, status: "" }],
      items: [
        item(1, { subjectRef: "new:a", kind: "session_report", sessions: [BUDGET_SESSION, BUDGET_SESSION] }),
        item(2, { subjectRef: "new:a", kind: "session_question", sessions: [BUDGET_SESSION] }),
      ],
      pendingChanges: [],
      statusUpdates: [],
    });
    // Then both events carry it once and the subject lists it once
    expect(repos.allEvents().map((e) => e.sessions)).toEqual([[BUDGET_SESSION], [BUDGET_SESSION]]);
    expect(repos.allSubjects()[0]?.sessions).toEqual([BUDGET_SESSION]);
  });

  it("lets one subject list two sessions", async () => {
    // Given two messages of one subject, each naming a different session
    const { repos, apply } = setup();
    const other: SessionRef = { code: "e5f6a7b8", name: "Fornecedores" };
    await apply([message(1, "um"), message(2, "dois")], {
      newSubjects: [{ ref: "new:a", title: KITCHEN, status: "" }],
      items: [
        item(1, { subjectRef: "new:a", sessions: [BUDGET_SESSION] }),
        item(2, { subjectRef: "new:a", sessions: [other] }),
      ],
      pendingChanges: [],
      statusUpdates: [],
    });
    // Then the subject has both
    expect(repos.allSubjects()[0]?.sessions.map((s) => s.code)).toEqual(["a1b2c3d4", "e5f6a7b8"]);
  });

  it("adds the session to an existing subject without repeating one it already has", async () => {
    // Given a subject that already lists the session
    const { repos, apply } = setup();
    const subject = await repos.subjects.create({
      title: KITCHEN,
      status: "",
      sessions: [BUDGET_SESSION],
      createdBy: Actor.Owner,
      at: 1,
    });
    // When a later batch names it again
    await apply([message(1, "de novo")], {
      ...emptyOutput(),
      items: [item(1, { subjectRef: subject.id, sessions: [BUDGET_SESSION] })],
    });
    // Then it is still listed once
    expect((await repos.subjects.get(subject.id))?.sessions).toHaveLength(1);
  });

  it("keeps the session on the event of an unplaced message without touching any subject", async () => {
    // Given a message that names a session but has no subject
    const { repos, apply } = setup();
    // When it is applied
    await apply([message(1, "relatório")], {
      ...emptyOutput(),
      items: [item(1, { sessions: [BUDGET_SESSION] })],
    });
    // Then the event keeps the session and no subject exists
    expect(repos.allEvents()[0]?.sessions).toEqual([BUDGET_SESSION]);
    expect(repos.allSubjects()).toHaveLength(0);
  });
});

describe("applyClassification: status (AC-3)", () => {
  it("updates the status text and the last activity of a subject", async () => {
    // Given an open subject with an old status
    const { repos, apply } = setup();
    const subject = await repos.subjects.create({
      title: KITCHEN,
      status: "Aguardando orçamento",
      sessions: [],
      createdBy: Actor.Owner,
      at: 100,
    });
    // When the classifier reports a new status
    await apply([message(1, "orçamento aprovado", 7_000_000)], {
      ...emptyOutput(),
      items: [item(1, { subjectRef: subject.id })],
      statusUpdates: [{ subjectRef: subject.id, status: "Orçamento aprovado" }],
    });
    // Then the status text and the last activity changed
    const updated = await repos.subjects.get(subject.id);
    expect(updated?.status).toBe("Orçamento aprovado");
    expect(updated?.lastActivityAt).toBe(7_000_000);
  });

  it("applies a status update to a subject created in the same batch", async () => {
    // Given a new subject and a status update for it
    const { repos, apply } = setup();
    await apply([message(1, "início")], {
      newSubjects: [{ ref: "new:a", title: KITCHEN, status: "Começando" }],
      items: [item(1, { subjectRef: "new:a" })],
      pendingChanges: [],
      statusUpdates: [{ subjectRef: "new:a", status: "Em andamento" }],
    });
    // Then the final status is the update
    expect(repos.allSubjects()[0]?.status).toBe("Em andamento");
  });

  it("ignores a status update for a subject that is not known", async () => {
    // Given an update for an unknown id
    const { repos, apply } = setup();
    // When it is applied
    await apply([message(1, "um")], {
      ...emptyOutput(),
      items: [item(1)],
      statusUpdates: [{ subjectRef: "subject-404", status: "x" }],
    });
    // Then nothing was created
    expect(repos.allSubjects()).toHaveLength(0);
  });
});

describe("applyClassification: pending items (AC-4)", () => {
  it("opens a pending item on the event and raises the open count of the subject", async () => {
    // Given a message that asks Bruno to decide something
    const { repos, apply } = setup();
    const result = await apply([message(1, "Bruno, escolhe a bancada", 6_000_000)], {
      newSubjects: [{ ref: "new:a", title: KITCHEN, status: "" }],
      items: [item(1, { subjectRef: "new:a", kind: "session_question", pendingTitle: "Escolher a bancada" })],
      pendingChanges: [],
      statusUpdates: [],
    });
    // Then the event carries an open pending item and the subject counts it
    expect(repos.allEvents()[0]?.pending).toEqual({
      title: "Escolher a bancada",
      status: PendingStatus.Open,
      openedAt: 6_000_000,
      doneAt: null,
      doneBy: null,
    });
    expect(repos.allSubjects()[0]?.openPendingCount).toBe(1);
    expect(result.pendingsOpened).toBe(1);
  });

  it("marks a pending item done when a later message settles it, and lowers the count", async () => {
    // Given an open pending item from an earlier batch
    const { repos, apply } = setup();
    await apply([message(1, "escolhe a bancada", 1_000_000)], {
      newSubjects: [{ ref: "new:a", title: KITCHEN, status: "" }],
      items: [item(1, { subjectRef: "new:a", pendingTitle: "Escolher a bancada" })],
      pendingChanges: [],
      statusUpdates: [],
    });
    const opened = repos.allEvents()[0];
    const subjectId = repos.allSubjects()[0]?.id ?? "";
    // When a later message settles it
    const result = await apply([message(2, "bancada escolhida", 2_000_000)], {
      ...emptyOutput(),
      items: [item(2, { subjectRef: subjectId })],
      pendingChanges: [resolve(opened?.id ?? "")],
    });
    // Then it is done by the classifier at the message time and the count is back to zero
    const settled = await repos.events.get(opened?.id ?? "");
    expect(settled?.pending).toMatchObject({
      status: PendingStatus.Done,
      doneBy: Actor.Classifier,
      doneAt: 2_000_000,
    });
    expect((await repos.subjects.get(subjectId))?.openPendingCount).toBe(0);
    expect(result.pendingsResolved).toBe(1);
  });

  it("settles an item of another subject than the one of the settling message", async () => {
    // Given an open pending item in one subject
    const { repos, apply } = setup();
    await apply([message(1, "pede")], {
      newSubjects: [{ ref: "new:a", title: KITCHEN, status: "" }],
      items: [item(1, { subjectRef: "new:a", pendingTitle: "Responder" })],
      pendingChanges: [],
      statusUpdates: [],
    });
    const opened = repos.allEvents()[0];
    // When a message that has no subject settles it
    await apply([message(2, "feito")], {
      ...emptyOutput(),
      items: [item(2)],
      pendingChanges: [resolve(opened?.id ?? "")],
    });
    // Then the item is done and its subject counts zero
    expect((await repos.events.get(opened?.id ?? ""))?.pending?.status).toBe(PendingStatus.Done);
    expect(repos.allSubjects()[0]?.openPendingCount).toBe(0);
  });

  it("ignores ids that were not in the list of open pending items", async () => {
    // Given a pending item that is not open any more and an id that does not exist
    const { repos, apply } = setup();
    await apply([message(1, "pede")], { ...emptyOutput(), items: [item(1, { pendingTitle: "Responder" })] });
    const opened = repos.allEvents()[0];
    // When a message tries to settle an event that was never a pending item
    const result = await apply([message(2, "nada")], {
      ...emptyOutput(),
      items: [item(2)],
      pendingChanges: [resolve("event-9999"), resolve("msg-2")],
    });
    // Then the open item stays open and both changes are counted as discarded
    expect((await repos.events.get(opened?.id ?? ""))?.pending?.status).toBe(PendingStatus.Open);
    expect(result).toMatchObject({ pendingsResolved: 0, pendingChangesDiscarded: 2 });
  });

  it("settles an item once even if two changes of the answer name it", async () => {
    // Given one open item and two settling changes in one answer
    const { repos, apply } = setup();
    await apply([message(1, "pede")], { ...emptyOutput(), items: [item(1, { pendingTitle: "Responder" })] });
    const opened = repos.allEvents()[0];
    // When both name it
    const result = await apply([message(2, "feito", 2_000_000), message(3, "feito mesmo", 3_000_000)], {
      ...emptyOutput(),
      items: [item(2), item(3)],
      pendingChanges: [resolve(opened?.id ?? ""), resolve(opened?.id ?? "")],
    });
    // Then it was settled once, at the time of the last message of the batch
    expect(result).toMatchObject({ pendingsResolved: 1, pendingChangesDiscarded: 1 });
    expect((await repos.events.get(opened?.id ?? ""))?.pending?.doneAt).toBe(3_000_000);
  });
});

describe("buildClassifierInput", () => {
  it("sends open subjects with sessions, open pending items and the assistant topics", async () => {
    // Given an open subject with a session, a closed subject, an open pending item and one topic
    const { repos, apply } = setup();
    await apply([message(1, "pede")], {
      newSubjects: [{ ref: "new:a", title: KITCHEN, status: "Aberto" }],
      items: [item(1, { subjectRef: "new:a", sessions: [BUDGET_SESSION], pendingTitle: "Responder" })],
      pendingChanges: [],
      statusUpdates: [],
    });
    const closed = await repos.subjects.create({
      title: "Encerrado",
      status: "",
      sessions: [],
      createdBy: Actor.Owner,
      at: 1,
    });
    await repos.subjects.update(closed.id, { state: "closed" });
    const daemon = new FakeDaemon();
    daemon.topics = [{ id: "t1", title: "Fornecedores", status: "active" }];
    // When the input is built
    const input = await buildClassifierInput({
      language: "pt-BR",
      messages: [message(2, "novo")],
      repos,
      daemon,
    });
    // Then it lists only the open subject, the open item and the topic
    expect(input.subjects.map((s) => s.title)).toEqual([KITCHEN]);
    expect(input.subjects[0]?.sessions).toEqual([BUDGET_SESSION]);
    expect(input.openPendings).toEqual([
      {
        eventId: repos.allEvents()[0]?.id,
        openedAt: 1_001_000,
        subjectId: repos.allSubjects()[0]?.id,
        title: "Responder",
      },
    ]);
    expect(input.assistantTopics).toEqual([{ id: "t1", title: "Fornecedores", status: "active" }]);
  });
});
