import { afterEach, describe, expect, it } from "vitest";
import { ClassifierOutputError, ClassifierRunError } from "../../src/classifier/index.js";
import { createChangeBus } from "../../src/contracts/bus.js";
import { type IngestHandle, startIngest } from "../../src/ingest/index.js";
import { testConfig } from "../helpers/ingest-config.js";
import {
  FakeClassifier,
  FakeDaemon,
  kitchenAnswer,
  message,
  recordingLogger,
  until,
} from "../helpers/ingest-fakes.js";
import { createMemoryRepos } from "../helpers/ingest-memory-repos.js";

const POISON = "TEXTO-QUE-O-MODELO-NAO-ENTENDE";

const running: IngestHandle[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((handle) => handle.stop()));
});

function setup(classifier: FakeClassifier, overrides = {}) {
  const repos = createMemoryRepos();
  const daemon = new FakeDaemon();
  const logger = recordingLogger();
  const start = () => {
    const handle = startIngest({
      daemon,
      classifier,
      repos,
      writer: repos.writer,
      bus: createChangeBus(),
      logger,
      config: testConfig({ debounceMs: 20, ...overrides }),
    });
    running.push(handle);
    return handle;
  };
  return { repos, daemon, logger, start };
}

/** Rejects, like a schema refusal, every batch that contains the poisonous message. */
function pickyClassifier(): FakeClassifier {
  return new FakeClassifier((input) => {
    if (input.messages.some((m) => m.text === POISON))
      throw new ClassifierOutputError("does not match the schema: items.0.seq invalid_type");
    return kitchenAnswer(input);
  });
}

describe("ingest: a batch the classifier keeps rejecting", () => {
  it("classifies the other messages, files the poisonous one without subject and moves the cursor", async () => {
    // Given a finished backfill and a batch of five messages whose third one the classifier always rejects
    const classifier = pickyClassifier();
    const { repos, daemon, start } = setup(classifier, { batchSize: 5, debounceMs: 10_000 });
    start();
    await until(async () => (await repos.ingest.get()).backfilled);
    const now = Date.now();
    daemon.add(
      message(1, "um", now),
      message(2, "dois", now),
      message(3, POISON, now),
      message(4, "quatro", now),
      message(5, "cinco", now),
    );
    // When the batch is classified
    await until(async () => (await repos.ingest.get()).lastSeq === 5);
    // Then four messages sit in the subject, the poisonous one has no subject, and nothing was lost
    const bySeq = new Map(
      repos.allEvents().map((e) => [e.source.type === "whatsapp" ? e.source.seq : -1, e]),
    );
    expect([...bySeq.keys()].sort()).toEqual([1, 2, 3, 4, 5]);
    const subjectId = repos.allSubjects()[0]?.id;
    for (const seq of [1, 2, 4, 5]) expect(bySeq.get(seq)?.subjectId).toBe(subjectId);
    expect(bySeq.get(3)).toMatchObject({
      subjectId: null,
      kind: "other",
      summary: "Mensagem ainda sem classificação.",
    });
    // And a message alone was tried the allowed number of times before being given up
    expect(classifier.inputs.filter((i) => i.messages.length === 1 && i.messages[0]?.seq === 3)).toHaveLength(
      3,
    );
  });

  it("records why in lastError, with the seq and no message text, and clears it on the next good batch", async () => {
    // Given a batch with a poisonous message
    const { repos, daemon, logger, start } = setup(pickyClassifier(), { batchSize: 2, debounceMs: 10_000 });
    start();
    await until(async () => (await repos.ingest.get()).backfilled);
    const now = Date.now();
    daemon.add(message(1, POISON, now), message(2, "dois", now));
    await until(async () => (await repos.ingest.get()).lastSeq === 2);
    // Then lastError names the seq and the reason, and neither it nor the logs hold the text
    const state = await repos.ingest.get();
    expect(state.lastError).toContain("seq 1");
    expect(state.lastError).toContain("does not match the schema");
    expect(JSON.stringify([state, logger.lines])).not.toContain(POISON);
    // When the next batch is fine
    daemon.add(message(3, "três", now), message(4, "quatro", now));
    await until(async () => (await repos.ingest.get()).lastSeq === 4);
    // Then the note is gone
    expect((await repos.ingest.get()).lastError).toBeNull();
  });

  it("files a lone poisonous message without subject and goes on", async () => {
    // Given a batch size of one
    const { repos, daemon, start } = setup(pickyClassifier(), { batchSize: 1, debounceMs: 10 });
    start();
    await until(async () => (await repos.ingest.get()).backfilled);
    const now = Date.now();
    // When a poisonous message and a good one arrive
    daemon.add(message(1, POISON, now), message(2, "dois", now));
    await until(async () => (await repos.ingest.get()).lastSeq === 2);
    // Then both are events, the first without subject
    expect(repos.allEvents().map((e) => e.subjectId === null)).toEqual([true, false]);
  });
});

describe("ingest: a classifier that is unavailable", () => {
  it("skips nothing and does not split the batch, however long it fails", async () => {
    // Given a classifier whose command cannot run
    const classifier = new FakeClassifier(kitchenAnswer);
    classifier.failWith = new ClassifierRunError("exit code 1");
    const { repos, daemon, start } = setup(classifier, { batchSize: 2, debounceMs: 10_000 });
    start();
    await until(async () => (await repos.ingest.get()).backfilled);
    const now = Date.now();
    // When a batch of two messages arrives and the classifier keeps failing
    daemon.add(message(1, "um", now), message(2, "dois", now));
    await until(() => classifier.inputs.length >= 6);
    // Then every attempt carries the whole batch, no event exists and the cursor has not moved
    expect(classifier.inputs.every((i) => i.messages.length === 2)).toBe(true);
    expect(repos.allEvents()).toHaveLength(0);
    expect((await repos.ingest.get()).lastSeq).toBe(0);
    expect((await repos.ingest.get()).lastError).toContain("exit code 1");
  });
});
