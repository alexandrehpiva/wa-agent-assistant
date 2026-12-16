import { describe, expect, it } from "vitest";
import { type Change, createChangeBus } from "../../src/contracts/bus.js";
import { Actor, PendingStatus, type SelfChatMessage } from "../../src/contracts/domain.js";
import type { ClassifierOutput, PendingChange } from "../../src/contracts/ports.js";
import { applyClassification } from "../../src/ingest/apply.js";
import { buildClassifierInput } from "../../src/ingest/build-input.js";
import { emptyOutput, FakeDaemon, message } from "../helpers/ingest-fakes.js";
import { createMemoryRepos } from "../helpers/ingest-memory-repos.js";

const KITCHEN = "Reforma da cozinha";
const HOUR = 3_600_000;
const NOW = 100 * HOUR;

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

const resolve = (eventId: string): PendingChange => ({ target: { eventId }, action: "resolve", title: null });
const reopen = (eventId: string): PendingChange => ({ target: { eventId }, action: "reopen", title: null });
const retitle = (eventId: string, title: string | null): PendingChange => ({
  target: { eventId },
  action: "retitle",
  title,
});

function setup() {
  const repos = createMemoryRepos(() => NOW);
  const bus = createChangeBus();
  const changes: Change[] = [];
  bus.subscribe((change) => changes.push(change));
  const buildInput = (messages: SelfChatMessage[]) =>
    buildClassifierInput({ language: "pt-BR", messages, repos, daemon: new FakeDaemon(), now: NOW });
  const apply = async (messages: SelfChatMessage[], output: ClassifierOutput) =>
    applyClassification(
      { repos, writer: repos.writer, bus, language: "pt-BR", clock: () => NOW },
      await buildInput(messages),
      output,
    );
  /** A subject of Ana's kitchen renovation with one open pending item, opened by an earlier batch. */
  const withOpenPending = async (title = "Responder à Ana", seq = 1) => {
    await apply([message(seq, "Ana: qual bancada?", NOW - 5 * HOUR)], {
      ...emptyOutput(),
      newSubjects: [{ ref: "new:a", title: KITCHEN, status: "Em andamento" }],
      items: [item(seq, { subjectRef: "new:a", pendingTitle: title })],
    });
    const event = repos.allEvents().at(-1);
    return { eventId: event?.id ?? "", subjectId: event?.subjectId ?? "" };
  };
  return { repos, changes, buildInput, apply, withOpenPending };
}

describe("pending changes: a pending item opened and settled in the same batch (AC-15)", () => {
  it("resolves, by the seq of the message that opened it, an item created in this very batch", async () => {
    // Given a batch where Ana asks something and Bruno answers it right after
    const { repos, apply } = setup();
    // When the classifier opens a pending item on the first message and resolves it by that seq
    const result = await apply(
      [message(1, "Ana: qual bancada?", NOW - 2000), message(2, "Bruno: granito", NOW - 1000)],
      {
        ...emptyOutput(),
        newSubjects: [{ ref: "new:a", title: KITCHEN, status: "" }],
        items: [
          item(1, { subjectRef: "new:a", pendingTitle: "Responder à Ana" }),
          item(2, { subjectRef: "new:a" }),
        ],
        pendingChanges: [{ target: { seq: 1 }, action: "resolve", title: null }],
      },
    );
    // Then the item is born done, by the classifier, at the last message, and the subject counts none
    expect(repos.allEvents()[0]?.pending).toMatchObject({
      status: PendingStatus.Done,
      doneBy: Actor.Classifier,
      doneAt: NOW - 1000,
    });
    expect(repos.allSubjects()[0]?.openPendingCount).toBe(0);
    expect(result).toMatchObject({ pendingsOpened: 1, pendingsResolved: 1, pendingChangesDiscarded: 0 });
  });
});

describe("pending changes: reopen and retitle", () => {
  it("reopens an item the classifier closed earlier when the situation turned back", async () => {
    // Given an item closed by the classifier two hours ago
    const { repos, changes, apply, withOpenPending } = setup();
    const { eventId, subjectId } = await withOpenPending();
    await repos.events.setPending(eventId, PendingStatus.Done, Actor.Classifier, NOW - 2 * HOUR);
    await repos.subjects.touch(subjectId, NOW - 2 * HOUR);
    changes.length = 0;
    // When a later message says the answer did not hold and the classifier reopens the item
    const result = await apply([message(2, "Ana: a bancada não serve", NOW - 1000)], {
      ...emptyOutput(),
      items: [item(2, { subjectRef: subjectId })],
      pendingChanges: [reopen(eventId)],
    });
    // Then it is open again with no trace of the closing, counted, and the change is announced
    expect((await repos.events.get(eventId))?.pending).toMatchObject({
      status: PendingStatus.Open,
      doneAt: null,
      doneBy: null,
    });
    expect((await repos.subjects.get(subjectId))?.openPendingCount).toBe(1);
    expect(result.pendingsReopened).toBe(1);
    expect(changes).toContainEqual({ type: "event", eventId, subjectId });
  });

  it("reopens an item the owner closed in the panel, because the owner's closing is not final either", async () => {
    // Given an item the owner resolved an hour ago
    const { repos, apply, withOpenPending } = setup();
    const { eventId } = await withOpenPending();
    await repos.events.setPending(eventId, PendingStatus.Done, Actor.Owner, NOW - HOUR);
    // When the classifier reopens it
    await apply([], { ...emptyOutput(), pendingChanges: [reopen(eventId)] });
    // Then it is open
    expect((await repos.events.get(eventId))?.pending?.status).toBe(PendingStatus.Open);
  });

  it("retitles an open item and keeps it open", async () => {
    // Given an open item "Responder à Ana"
    const { repos, apply, withOpenPending } = setup();
    const { eventId, subjectId } = await withOpenPending();
    // When the classifier retitles it
    const result = await apply([message(2, "Ana: agora só falta a cor", NOW - 1000)], {
      ...emptyOutput(),
      items: [item(2, { subjectRef: subjectId })],
      pendingChanges: [retitle(eventId, "Escolher a cor da bancada")],
    });
    // Then the title changed and the item is still open and counted
    expect((await repos.events.get(eventId))?.pending).toMatchObject({
      title: "Escolher a cor da bancada",
      status: PendingStatus.Open,
    });
    expect((await repos.subjects.get(subjectId))?.openPendingCount).toBe(1);
    expect(result.pendingsRetitled).toBe(1);
  });
});

describe("pending changes: what the code refuses", () => {
  it("drops, and counts, ids and seqs the classifier was never shown", async () => {
    // Given an open item and a batch of one message that opens no pending item
    const { repos, apply, withOpenPending } = setup();
    const { eventId } = await withOpenPending();
    const output: ClassifierOutput = {
      ...emptyOutput(),
      items: [item(2)],
      pendingChanges: [
        resolve("event-9999"),
        reopen(eventId),
        { target: { seq: 2 }, action: "resolve", title: null },
        { target: { seq: 77 }, action: "retitle", title: "Fantasma" },
        retitle(eventId, null),
      ],
    };
    // When it is applied
    const result = await apply([message(2, "nada", NOW - 1000)], output);
    // Then nothing changed and all five were discarded
    expect((await repos.events.get(eventId))?.pending).toMatchObject({
      title: "Responder à Ana",
      status: PendingStatus.Open,
    });
    expect(result).toMatchObject({
      pendingsResolved: 0,
      pendingsReopened: 0,
      pendingsRetitled: 0,
      pendingChangesDiscarded: 5,
    });
  });

  it("does not reopen an item finished more than 48 hours ago, nor resolve one that is already done", async () => {
    // Given one item done 60 hours ago and one done an hour ago
    const { repos, apply, withOpenPending } = setup();
    const old = await withOpenPending("Antiga");
    await repos.events.setPending(old.eventId, PendingStatus.Done, Actor.Owner, NOW - 60 * HOUR);
    const recent = await withOpenPending("Recente", 4);
    await repos.events.setPending(recent.eventId, PendingStatus.Done, Actor.Owner, NOW - HOUR);
    // When the classifier tries to reopen the old one and to resolve the recent one
    const result = await apply([], {
      ...emptyOutput(),
      pendingChanges: [reopen(old.eventId), resolve(recent.eventId)],
    });
    // Then both are refused: the first left the window, the second is not open
    expect(result.pendingChangesDiscarded).toBe(2);
    expect((await repos.events.get(old.eventId))?.pending?.status).toBe(PendingStatus.Done);
  });

  it("drops a second change for the same item", async () => {
    // Given an open item
    const { repos, apply, withOpenPending } = setup();
    const { eventId } = await withOpenPending();
    // When the answer resolves it and then retitles it
    const result = await apply([], {
      ...emptyOutput(),
      pendingChanges: [resolve(eventId), retitle(eventId, "Outro")],
    });
    // Then only the first one counts
    expect(result).toMatchObject({ pendingsResolved: 1, pendingsRetitled: 0, pendingChangesDiscarded: 1 });
    expect((await repos.events.get(eventId))?.pending?.title).toBe("Responder à Ana");
  });

  it("keeps the owner's closing when he resolved the item in the panel while the classifier was working", async () => {
    // Given an open item and an input built before the owner acts
    const { repos, buildInput, withOpenPending } = setup();
    const { eventId } = await withOpenPending();
    const input = await buildInput([message(2, "feito", NOW - 1000)]);
    // When the owner resolves it in the panel and then the classifier's answer, which also resolves it, is applied
    await repos.events.setPending(eventId, PendingStatus.Done, Actor.Owner, NOW - 500);
    const bus = createChangeBus();
    const result = await applyClassification(
      { repos, writer: repos.writer, bus, language: "pt-BR", clock: () => NOW },
      input,
      {
        ...emptyOutput(),
        items: [item(2)],
        pendingChanges: [resolve(eventId)],
      },
    );
    // Then the item still says it was done by the owner
    expect((await repos.events.get(eventId))?.pending).toMatchObject({
      doneBy: Actor.Owner,
      doneAt: NOW - 500,
    });
    expect(result.pendingChangesDiscarded).toBe(1);
  });
});

describe("buildClassifierInput: reconciliation context", () => {
  it("sends when the item opened, the items finished in the last 48 hours and the latest events of the subject", async () => {
    // Given a subject with an open item, an item the owner finished an hour ago and one finished 60 hours ago
    const { repos, buildInput, apply, withOpenPending } = setup();
    const open = await withOpenPending("Aberta");
    await apply([message(2, "Bruno: ok", NOW - 3000)], {
      ...emptyOutput(),
      items: [item(2, { subjectRef: open.subjectId, pendingTitle: "Fechada hoje" })],
    });
    const doneId = repos.allEvents()[1]?.id ?? "";
    await repos.events.setPending(doneId, PendingStatus.Done, Actor.Owner, NOW - HOUR);
    await apply([message(3, "Bruno: ok", NOW - 2000)], {
      ...emptyOutput(),
      items: [item(3, { subjectRef: open.subjectId, pendingTitle: "Fechada antiga" })],
    });
    await repos.events.setPending(
      repos.allEvents()[2]?.id ?? "",
      PendingStatus.Done,
      Actor.Owner,
      NOW - 60 * HOUR,
    );
    // When the input of a review is built
    const input = await buildInput([]);
    // Then the open item carries its opening time, only the recent finished one is listed, and the events show their pending state
    expect(input.openPendings).toEqual([
      { eventId: open.eventId, subjectId: open.subjectId, title: "Aberta", openedAt: NOW - 5 * HOUR },
    ]);
    expect(input.recentlyDone).toEqual([
      {
        eventId: doneId,
        subjectId: open.subjectId,
        title: "Fechada hoje",
        doneAt: NOW - HOUR,
        doneBy: Actor.Owner,
      },
    ]);
    expect(input.recentEvents.map((e) => [e.summary, e.pendingStatus])).toEqual([
      ["Resumo 3", "done"],
      ["Resumo 2", "done"],
      ["Resumo 1", "open"],
    ]);
  });

  it("caps the recent events per subject, the subjects and the total", async () => {
    // Given 20 subjects with 10 events each
    const { repos, buildInput } = setup();
    for (let s = 0; s < 20; s += 1) {
      const subject = await repos.subjects.create({
        title: `Assunto ${s}`,
        status: "",
        sessions: [],
        createdBy: Actor.Owner,
        at: s,
      });
      for (let e = 0; e < 10; e += 1) {
        await repos.events.insert({
          subjectId: subject.id,
          kind: "note",
          at: s * 100 + e,
          summary: `n${s}-${e}`,
          sessions: [],
          pending: null,
          source: { type: "agent" },
          viewId: null,
          createdBy: Actor.Agent,
        });
      }
    }
    // When the input is built
    const input = await buildInput([]);
    // Then at most 15 subjects with at most 6 events each appear, newest first
    const bySubject = new Map<string, number>();
    for (const event of input.recentEvents)
      bySubject.set(event.subjectId, (bySubject.get(event.subjectId) ?? 0) + 1);
    expect(bySubject.size).toBe(15);
    expect(Math.max(...bySubject.values())).toBe(6);
    expect(input.recentEvents.length).toBeLessThanOrEqual(120);
  });
});
