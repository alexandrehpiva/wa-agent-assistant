/**
 * Corrections of the classifier (assistant ADR 0007, spec section 9): recorded when a batch holds the assistant's reply
 * to a turn and the classifier resolves or opens a pending item or changes a status for that batch.
 */
import { describe, expect, it } from "vitest";
import { createChangeBus } from "../../src/contracts/bus.js";
import { Actor, type SelfChatMessage } from "../../src/contracts/domain.js";
import type { ClassifierOutput } from "../../src/contracts/ports.js";
import { applyClassification } from "../../src/ingest/apply.js";
import { buildClassifierInput } from "../../src/ingest/build-input.js";
import { emptyOutput, FakeDaemon, message } from "../helpers/ingest-fakes.js";
import { createMemoryRepos } from "../helpers/ingest-memory-repos.js";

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

async function setup(clock = 7_000_000) {
  const repos = createMemoryRepos(() => clock);
  const subject = await repos.subjects.create({
    title: "Reforma da cozinha",
    status: "Orçamento em andamento",
    sessions: [],
    createdBy: Actor.Owner,
    at: 10,
  });
  const pending = await repos.events.insert({
    subjectId: subject.id,
    kind: "owner_message",
    at: 20,
    summary: "Ana pediu o orçamento",
    sessions: [],
    pending: { title: "Enviar o orçamento", status: "open", openedAt: 20, doneAt: null, doneBy: null },
    source: { type: "whatsapp", messageId: "earlier", seq: 1 },
    viewId: null,
    createdBy: Actor.Classifier,
  });
  const warnings: string[] = [];
  const apply = async (messages: SelfChatMessage[], output: ClassifierOutput, repoOverride = repos) => {
    const input = await buildClassifierInput({
      language: "pt-BR",
      messages,
      repos: repoOverride,
      daemon: new FakeDaemon(),
    });
    return applyClassification(
      {
        repos: repoOverride,
        writer: repos.writer,
        bus: createChangeBus(),
        language: "pt-BR",
        clock: () => clock,
        warn: (m) => void warnings.push(m),
      },
      input,
      output,
    );
  };
  return { repos, subject, pending, apply, warnings };
}

const OWNER_AT = 9_000_000;
const REPLY_AT = 9_004_000;

describe("classifier corrections", () => {
  it("Given a batch with the assistant reply, When the classifier resolves a pending item, Then a pending_resolved correction is recorded with the batch window", async () => {
    const { repos, subject, pending, apply } = await setup();
    const output: ClassifierOutput = {
      ...emptyOutput(),
      items: [
        item(10, { subjectRef: subject.id }),
        item(11, { subjectRef: subject.id, kind: "assistant_reply" }),
      ],
      pendingChanges: [{ target: { eventId: pending.id }, action: "resolve", title: null }],
    };

    await apply([message(10, "Ana: mandei o orçamento", OWNER_AT), message(11, "Feito.", REPLY_AT)], output);

    expect(repos.allCorrections()).toEqual([
      {
        at: 7_000_000,
        kind: "pending_resolved",
        subjectId: subject.id,
        turnWindow: { from: OWNER_AT, to: REPLY_AT },
      },
    ]);
  });

  it("Given a batch with the assistant reply, When the classifier opens a pending item and changes a status, Then both are recorded", async () => {
    const { repos, subject, apply } = await setup();
    const output: ClassifierOutput = {
      ...emptyOutput(),
      items: [
        item(10, { subjectRef: subject.id, pendingTitle: "Confirmar a data com Bruno" }),
        item(11, { subjectRef: subject.id, kind: "assistant_reply" }),
      ],
      statusUpdates: [{ subjectRef: subject.id, status: "Aguardando Bruno" }],
    };

    await apply([message(10, "Bruno: vejo a data", OWNER_AT), message(11, "Anotado.", REPLY_AT)], output);

    expect(
      repos
        .allCorrections()
        .map((c) => [c.kind, c.subjectId])
        .sort(),
    ).toEqual([
      ["pending_opened", subject.id],
      ["status_changed", subject.id],
    ]);
  });

  it("Given a batch without any assistant reply, When the classifier resolves a pending item, Then nothing is recorded", async () => {
    const { repos, subject, pending, apply } = await setup();
    const output: ClassifierOutput = {
      ...emptyOutput(),
      items: [item(10, { subjectRef: subject.id })],
      pendingChanges: [{ target: { eventId: pending.id }, action: "resolve", title: null }],
      statusUpdates: [{ subjectRef: subject.id, status: "Orçamento enviado" }],
    };

    await apply([message(10, "Ana: recebi o orçamento", OWNER_AT)], output);

    expect(repos.allCorrections()).toEqual([]);
  });

  it("Given a batch with the assistant reply, When the classifier changes nothing about pending items or status, Then nothing is recorded", async () => {
    const { repos, subject, apply } = await setup();
    const output: ClassifierOutput = {
      ...emptyOutput(),
      items: [
        item(10, { subjectRef: subject.id }),
        item(11, { subjectRef: subject.id, kind: "assistant_reply" }),
      ],
    };

    await apply([message(10, "Bom dia", OWNER_AT), message(11, "Bom dia!", REPLY_AT)], output);

    expect(repos.allCorrections()).toEqual([]);
  });

  it("Given the classifier only reopens or retitles a pending item in a batch with the assistant reply, When applied, Then it is not a correction", async () => {
    const { repos, subject, pending, apply } = await setup();
    const output: ClassifierOutput = {
      ...emptyOutput(),
      items: [item(11, { subjectRef: subject.id, kind: "assistant_reply" })],
      pendingChanges: [
        { target: { eventId: pending.id }, action: "retitle", title: "Enviar o orçamento revisado" },
      ],
    };

    await apply([message(11, "Ok.", REPLY_AT)], output);

    expect(repos.allCorrections()).toEqual([]);
  });

  it("Given a storage failure while recording, When the batch is applied, Then the batch still applies and a warning without text is logged", async () => {
    const { repos, subject, pending, apply, warnings } = await setup();
    const broken = {
      ...repos,
      corrections: {
        record: async () => {
          throw new Error("write failed with a secret message text");
        },
        list: repos.corrections.list,
      },
    };
    const output: ClassifierOutput = {
      ...emptyOutput(),
      items: [item(11, { subjectRef: subject.id, kind: "assistant_reply" })],
      pendingChanges: [{ target: { eventId: pending.id }, action: "resolve", title: null }],
    };

    const result = await apply([message(11, "Feito.", REPLY_AT)], output, broken);

    expect(result.pendingsResolved).toBe(1);
    expect(warnings).toEqual(["classifier corrections were not recorded"]);
  });
});
