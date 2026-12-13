import { afterEach, describe, expect, it } from "vitest";
import { type Change, createChangeBus } from "../../src/contracts/bus.js";
import { type IngestHandle, startIngest } from "../../src/ingest/index.js";
import { testConfig } from "../helpers/ingest-config.js";
import {
  FakeClassifier,
  FakeDaemon,
  kitchenAnswer,
  message,
  pause,
  recordingLogger,
  until,
} from "../helpers/ingest-fakes.js";
import { createMemoryRepos } from "../helpers/ingest-memory-repos.js";

const MINUTE = 60_000;

function kitchenClassifier(onCall?: () => Promise<void>): FakeClassifier {
  return new FakeClassifier(kitchenAnswer, onCall);
}

function setup(configOverrides = {}) {
  const now = Date.now();
  const repos = createMemoryRepos();
  const daemon = new FakeDaemon();
  const bus = createChangeBus();
  const changes: Change[] = [];
  bus.subscribe((change) => changes.push(change));
  const logger = recordingLogger();
  const cursorsAtClassify: (number | null)[] = [];
  const classifier = kitchenClassifier(async () => {
    cursorsAtClassify.push((await repos.ingest.get()).lastSeq);
  });
  const config = testConfig(configOverrides);
  const start = (overrides: { classifier?: FakeClassifier } = {}) =>
    startIngest({
      daemon,
      classifier: overrides.classifier ?? classifier,
      repos,
      writer: repos.writer,
      bus,
      logger,
      config,
    });
  return { now, repos, daemon, bus, changes, logger, classifier, cursorsAtClassify, config, start };
}

const running: IngestHandle[] = [];
function track(handle: IngestHandle): IngestHandle {
  running.push(handle);
  return handle;
}
afterEach(async () => {
  await Promise.all(running.splice(0).map((handle) => handle.stop()));
});

describe("ingest: backfill on the first run", () => {
  it("classifies the recent history oldest first, in batches, and saves the highest seq", async () => {
    // Given five messages in the last hour and one from two days ago, with a batch size of 2
    const { now, repos, daemon, classifier, start } = setup({ batchSize: 2, backfillHours: 24 });
    daemon.add(message(1, "velha", now - 48 * 60 * MINUTE));
    for (let seq = 2; seq <= 6; seq += 1) daemon.add(message(seq, `msg ${seq}`, now - (10 - seq) * MINUTE));
    // When the ingestion starts
    track(start());
    await until(async () => (await repos.ingest.get()).backfilled);
    // Then only the window was read, in order, 2 + 2 + 1, and the cursor is the highest seq
    expect(classifier.inputs.map((i) => i.messages.map((m) => m.seq))).toEqual([[2, 3], [4, 5], [6]]);
    const state = await repos.ingest.get();
    expect(state).toMatchObject({ lastSeq: 6, backfilled: true, lastError: null });
    expect(state.lastBatchAt).not.toBeNull();
    expect(repos.allEvents()).toHaveLength(5);
  });

  it("stops at backfillMax, keeping the newest messages", async () => {
    // Given ten recent messages and a cap of three
    const { now, repos, daemon, classifier, start } = setup({ backfillMax: 3 });
    for (let seq = 1; seq <= 10; seq += 1) daemon.add(message(seq, `msg ${seq}`, now - (20 - seq) * MINUTE));
    // When the ingestion starts
    track(start());
    await until(async () => (await repos.ingest.get()).backfilled);
    // Then only the three newest were classified
    expect(classifier.inputs.flatMap((i) => i.messages.map((m) => m.seq))).toEqual([8, 9, 10]);
  });

  it("marks the backfill done with the daemon's latest seq when the window is empty", async () => {
    // Given only a message older than the window
    const { now, repos, daemon, classifier, start } = setup({ backfillHours: 1 });
    daemon.add(message(5, "velha", now - 5 * 60 * MINUTE));
    // When the ingestion starts
    track(start());
    await until(async () => (await repos.ingest.get()).backfilled);
    // Then nothing was classified and the cursor sits at the latest seq
    expect(classifier.inputs).toHaveLength(0);
    expect((await repos.ingest.get()).lastSeq).toBe(5);
  });

  it("resumes an interrupted backfill after the last applied batch", async () => {
    // Given a state where the first two messages were applied but the backfill did not finish
    const { now, repos, daemon, classifier, start } = setup({ batchSize: 2 });
    for (let seq = 1; seq <= 4; seq += 1) daemon.add(message(seq, `msg ${seq}`, now - (10 - seq) * MINUTE));
    await repos.ingest.save({ lastSeq: 2, backfilled: false });
    // When the ingestion starts
    track(start());
    await until(async () => (await repos.ingest.get()).backfilled);
    // Then only the rest was classified
    expect(classifier.inputs.flatMap((i) => i.messages.map((m) => m.seq))).toEqual([3, 4]);
  });
});

describe("ingest: following the chat", () => {
  it("keeps a batch open for the debounce, then classifies, applies and only then saves the cursor", async () => {
    // Given a finished backfill and a classifier that records the cursor it sees while running
    const { now, repos, daemon, classifier, cursorsAtClassify, start } = setup({ debounceMs: 60 });
    daemon.add(message(1, "antiga", now - MINUTE));
    track(start());
    await until(async () => (await repos.ingest.get()).backfilled);
    classifier.inputs.length = 0;
    cursorsAtClassify.length = 0;
    // When two messages arrive a little apart
    daemon.add(message(2, "um", now));
    await pause(15);
    daemon.add(message(3, "dois", now + 1));
    await until(async () => (await repos.ingest.get()).lastSeq === 3);
    // Then both went in one batch, and the cursor was still at 1 while the batch was being classified
    expect(classifier.inputs[0]?.messages.map((m) => m.seq)).toEqual([2, 3]);
    expect(cursorsAtClassify).toEqual([1]);
  });

  it("closes the batch as soon as it is full", async () => {
    // Given a long debounce and a batch size of two
    const { now, repos, daemon, classifier, start } = setup({
      batchSize: 2,
      debounceMs: 10_000,
      pollTimeoutMs: 50,
    });
    track(start());
    await until(async () => (await repos.ingest.get()).backfilled);
    // When five messages arrive
    for (let seq = 1; seq <= 5; seq += 1) daemon.add(message(seq, `m${seq}`, now + seq));
    // Then two full batches are classified without waiting for the debounce
    await until(() => classifier.inputs.length === 2);
    expect(classifier.inputs.map((i) => i.messages.map((m) => m.seq))).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect((await repos.ingest.get()).lastSeq).toBe(4);
  });

  it("files new messages under the subject that already exists", async () => {
    // Given a subject created from the history
    const { now, repos, daemon, classifier, start } = setup();
    daemon.add(message(1, "começo", now - MINUTE));
    track(start());
    await until(async () => (await repos.ingest.get()).backfilled);
    // When another message arrives
    daemon.add(message(2, "continua", now));
    await until(() => repos.allEvents().length === 2);
    // Then the classifier saw the subject in its input and no second subject exists
    expect(classifier.inputs.at(-1)?.subjects.map((s) => s.title)).toEqual(["Reforma da cozinha"]);
    expect(repos.allSubjects()).toHaveLength(1);
  });

  it("tells the panel after each batch", async () => {
    // Given a running ingestion
    const { now, repos, daemon, changes, start } = setup();
    track(start());
    await until(async () => (await repos.ingest.get()).backfilled);
    changes.length = 0;
    // When a message is applied
    daemon.add(message(1, "oi", now));
    await until(async () => (await repos.ingest.get()).lastSeq === 1);
    // Then the bus heard about the event, the subject and the ingest state
    expect(changes.map((c) => c.type).sort()).toEqual(["event", "ingest", "organize", "subject"]);
  });
});

describe("ingest: failures and resumption (AC-13)", () => {
  it("waits with a recorded error while the daemon is down, then works when it comes back", async () => {
    // Given a daemon that is down and a message waiting for it
    const { now, repos, daemon, changes, classifier, start } = setup();
    daemon.add(message(1, "oi", now - MINUTE));
    daemon.reachable = false;
    // When the ingestion starts
    track(start());
    await until(async () => (await repos.ingest.get()).lastError !== null);
    // Then the error is recorded, the panel was told, and nothing was classified
    expect((await repos.ingest.get()).lastError).toContain("not reachable");
    expect(changes.some((c) => c.type === "ingest")).toBe(true);
    expect(classifier.inputs).toHaveLength(0);
    // When the daemon returns
    daemon.reachable = true;
    await until(async () => (await repos.ingest.get()).lastSeq === 1);
    // Then the message is processed and the error is cleared
    expect((await repos.ingest.get()).lastError).toBeNull();
    expect(repos.allEvents()).toHaveLength(1);
  });

  it("waits while the daemon does not know the self chat yet", async () => {
    // Given a reachable daemon without a self chat
    const { now, repos, daemon, start } = setup();
    daemon.add(message(1, "oi", now - MINUTE));
    daemon.selfChat = null;
    track(start());
    await until(async () => (await repos.ingest.get()).lastError !== null);
    expect((await repos.ingest.get()).lastError).toContain("self chat");
    // When the chat becomes known
    daemon.selfChat = "5511900000000";
    // Then the message is processed
    await until(() => repos.allEvents().length === 1);
  });

  it("does not move the cursor when the classifier fails, and retries until it works", async () => {
    // Given a finished backfill and a classifier that fails twice
    const { now, repos, daemon, classifier, start } = setup();
    track(start());
    await until(async () => (await repos.ingest.get()).backfilled);
    classifier.failures = 2;
    // When a message arrives
    daemon.add(message(1, "oi", now));
    await until(async () => (await repos.ingest.get()).lastError !== null);
    // Then the cursor has not moved and the error is recorded
    expect((await repos.ingest.get()).lastSeq).toBe(0);
    expect(repos.allEvents()).toHaveLength(0);
    // And after the retries the batch is applied once and the error is gone
    await until(async () => (await repos.ingest.get()).lastSeq === 1);
    expect(repos.allEvents()).toHaveLength(1);
    expect((await repos.ingest.get()).lastError).toBeNull();
    expect(classifier.inputs).toHaveLength(3);
  });

  it("retries after the daemon cuts a long poll", async () => {
    // Given a finished backfill and a daemon that fails the next poll
    const { now, repos, daemon, start } = setup();
    track(start());
    await until(async () => (await repos.ingest.get()).backfilled);
    daemon.waitFailures = 1;
    // When a message arrives
    daemon.add(message(1, "oi", now));
    // Then it is still processed
    await until(() => repos.allEvents().length === 1);
  });

  it("resumes from the saved cursor after a restart, without losing or repeating events", async () => {
    // Given a first run that processed message 1 and was stopped
    const { now, repos, daemon, classifier, start } = setup();
    daemon.add(message(1, "um", now - MINUTE));
    const first = track(start());
    await until(async () => (await repos.ingest.get()).lastSeq === 1);
    // When messages 2 and 3 arrive while it is stopped and a new run starts
    await first.stop();
    daemon.add(message(2, "dois", now), message(3, "três", now + 1));
    classifier.inputs.length = 0;
    track(start());
    await until(async () => (await repos.ingest.get()).lastSeq === 3);
    // Then only the new messages were classified and every message has exactly one event
    expect(classifier.inputs.flatMap((i) => i.messages.map((m) => m.seq))).toEqual([2, 3]);
    expect(repos.allEvents().map((e) => (e.source.type === "whatsapp" ? e.source.seq : -1))).toEqual([
      1, 2, 3,
    ]);
  });

  it("keeps the messages when the process stops while the classifier is failing", async () => {
    // Given a classifier that always fails and a message that arrives
    const { now, repos, daemon, classifier, start } = setup();
    const first = track(start());
    await until(async () => (await repos.ingest.get()).backfilled);
    classifier.failures = Number.POSITIVE_INFINITY;
    daemon.add(message(1, "oi", now));
    await until(async () => (await repos.ingest.get()).lastError !== null);
    // When the process stops and a new run starts with a working classifier
    await first.stop();
    classifier.failures = 0;
    track(start());
    // Then the message is processed once
    await until(async () => (await repos.ingest.get()).lastSeq === 1);
    expect(repos.allEvents()).toHaveLength(1);
  });

  it("stops promptly even in the middle of a long poll", async () => {
    // Given a long poll timeout
    const { repos, start } = setup({ pollTimeoutMs: 20_000 });
    const handle = track(start());
    await until(async () => (await repos.ingest.get()).backfilled);
    await pause(20);
    // When it is stopped
    const started = Date.now();
    await handle.stop();
    // Then it returns well before the poll would end
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("never writes message text to the logs or to the recorded error", async () => {
    // Given a classifier that fails while handling a message with a recognisable text
    const { now, repos, daemon, classifier, logger, start } = setup();
    classifier.failures = 1;
    daemon.add(message(1, "TEXTO-SECRETO-DA-ANA", now));
    track(start());
    await until(async () => (await repos.ingest.get()).lastSeq === 1);
    // Then neither the logs nor the stored error mention it
    expect(JSON.stringify(logger.lines)).not.toContain("TEXTO-SECRETO-DA-ANA");
    expect(JSON.stringify(await repos.ingest.get())).not.toContain("TEXTO-SECRETO-DA-ANA");
  });
});
