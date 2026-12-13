import { afterEach, describe, expect, it } from "vitest";
import { createChangeBus } from "../../src/contracts/bus.js";
import { Actor, PendingStatus } from "../../src/contracts/domain.js";
import type { ClassifierOutput } from "../../src/contracts/ports.js";
import { type IngestHandle, startIngest } from "../../src/ingest/index.js";
import { testConfig } from "../helpers/ingest-config.js";
import {
  emptyOutput,
  FakeClassifier,
  FakeDaemon,
  kitchenAnswer,
  message,
  recordingLogger,
  until,
} from "../helpers/ingest-fakes.js";
import { createMemoryRepos } from "../helpers/ingest-memory-repos.js";

const MINUTE = 60_000;
const START = 1_800_000_000_000;

/** A controllable clock: the loop polls in real time (short timeouts) but every decision reads this one. */
function fakeClock(start = START) {
  let now = start;
  return {
    read: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

async function setup(options: { withPending: boolean; config?: Parameters<typeof testConfig>[0] }) {
  const clock = fakeClock();
  const repos = createMemoryRepos(clock.read);
  const daemon = new FakeDaemon();
  const logger = recordingLogger();
  // Given an install that already finished its first backfill
  await repos.ingest.save({ backfilled: true, lastSeq: 0, lastBatchAt: null });
  let pendingId = "";
  if (options.withPending) {
    const subject = await repos.subjects.create({
      title: "Reforma da cozinha",
      status: "Em andamento",
      sessions: [],
      createdBy: Actor.Owner,
      at: START - 60 * MINUTE,
    });
    const event = await repos.events.insert({
      subjectId: subject.id,
      kind: "session_question",
      at: START - 60 * MINUTE,
      summary: "Ana pediu a escolha da bancada.",
      sessions: [],
      pending: {
        title: "Escolher a bancada",
        status: PendingStatus.Open,
        openedAt: START - 60 * MINUTE,
        doneAt: null,
        doneBy: null,
      },
      source: { type: "agent" },
      viewId: null,
      createdBy: Actor.Agent,
    });
    pendingId = event.id;
  }
  const answers: ClassifierOutput[] = [];
  const classifier = new FakeClassifier((input) => {
    const next = answers.shift();
    return next ?? (input.mode === "review" ? emptyOutput() : kitchenAnswer(input));
  });
  const config = testConfig({ reviewIntervalMs: 30 * MINUTE, reviewIdleMs: 10 * MINUTE, ...options.config });
  const start = () =>
    startIngest({
      daemon,
      classifier,
      repos,
      writer: repos.writer,
      bus: createChangeBus(),
      logger,
      config,
      clock: clock.read,
    });
  return { clock, repos, daemon, logger, classifier, answers, pendingId, start };
}

const running: IngestHandle[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((handle) => handle.stop()));
});

/** Lets the loop run a few rounds, so a review that was due has had its chance. */
async function rounds(daemon: FakeDaemon, count = 3): Promise<void> {
  const target = daemon.waitCalls.length + count;
  await until(() => daemon.waitCalls.length >= target);
}

describe("review of the open pending items by interval (AC-15)", () => {
  it("reviews every open item once the interval passed, with no new messages, and applies the answer", async () => {
    // Given an open pending item and a classifier that says it was settled
    const { clock, repos, daemon, classifier, answers, pendingId, start } = await setup({
      withPending: true,
    });
    answers.push({
      ...emptyOutput(),
      pendingChanges: [{ target: { eventId: pendingId }, action: "resolve", title: null }],
    });
    running.push(start());
    await rounds(daemon);
    // When less than the interval passed, then nothing is reviewed
    expect(classifier.inputs).toHaveLength(0);
    clock.advance(31 * MINUTE);
    await until(() => classifier.inputs.length === 1);
    await until(async () => (await repos.events.get(pendingId))?.pending?.status === PendingStatus.Done);
    // Then the review asked for mode review with no messages, and closed the item as the classifier
    expect(classifier.inputs[0]).toMatchObject({ mode: "review", messages: [] });
    expect(classifier.inputs[0]?.openPendings.map((p) => p.eventId)).toEqual([pendingId]);
    expect((await repos.events.get(pendingId))?.pending).toMatchObject({ doneBy: Actor.Classifier });
  });

  it("does not repeat the review before the next interval", async () => {
    // Given a review that just ran
    const { clock, daemon, classifier, start } = await setup({ withPending: true });
    running.push(start());
    clock.advance(31 * MINUTE);
    await until(() => classifier.inputs.length === 1);
    // When the loop runs several more rounds within the interval
    await rounds(daemon, 5);
    clock.advance(10 * MINUTE);
    await rounds(daemon, 3);
    // Then there is still one review; after another interval there are two
    expect(classifier.inputs).toHaveLength(1);
    clock.advance(21 * MINUTE);
    await until(() => classifier.inputs.length === 2);
  });

  it("does not call the classifier when no pending item is open", async () => {
    // Given no pending item
    const { clock, daemon, classifier, start } = await setup({ withPending: false });
    running.push(start());
    // When the interval passes and the loop goes on
    clock.advance(31 * MINUTE);
    await rounds(daemon, 5);
    // Then the classifier was never consulted
    expect(classifier.inputs).toHaveLength(0);
  });
});

describe("review of the open pending items by idleness (AC-15)", () => {
  it("reviews after ten quiet minutes once a batch came in, and only once per batch", async () => {
    // Given a batch that ended now (the interval is a whole day, so only idleness can trigger)
    const { clock, repos, daemon, classifier, start } = await setup({
      withPending: true,
      config: { reviewIntervalMs: 24 * 60 * MINUTE },
    });
    await repos.ingest.save({ lastBatchAt: clock.read() });
    running.push(start());
    // When five minutes pass, then nothing; after eleven, one review
    clock.advance(5 * MINUTE);
    await rounds(daemon);
    expect(classifier.inputs).toHaveLength(0);
    clock.advance(6 * MINUTE);
    await until(() => classifier.inputs.length === 1);
    await rounds(daemon, 5);
    expect(classifier.inputs).toHaveLength(1);
    // And a new batch followed by ten quiet minutes brings another review
    await repos.ingest.save({ lastBatchAt: clock.read() });
    clock.advance(11 * MINUTE);
    await until(() => classifier.inputs.length === 2);
  });

  it("does not review by idleness when no batch came in since the last review", async () => {
    // Given an install that never saw a batch and an interval of a day
    const { clock, daemon, classifier, start } = await setup({
      withPending: true,
      config: { reviewIntervalMs: 24 * 60 * MINUTE },
    });
    running.push(start());
    // When a long quiet time passes
    clock.advance(5 * 60 * MINUTE);
    await rounds(daemon, 5);
    // Then there is no review
    expect(classifier.inputs).toHaveLength(0);
  });
});

describe("a failing review does not stop the ingestion (AC-15)", () => {
  it("records the error and keeps classifying messages", async () => {
    // Given a classifier that is unavailable and an open pending item
    const { clock, repos, daemon, logger, classifier, start } = await setup({ withPending: true });
    classifier.failWith = new Error("claude unavailable");
    running.push(start());
    // When the review is due and fails
    clock.advance(31 * MINUTE);
    await until(async () => (await repos.ingest.get()).lastError !== null);
    // Then the error is recorded and logged
    expect((await repos.ingest.get()).lastError).toContain("claude unavailable");
    expect(logger.lines.some((line) => line.level === "warn" && line.message === "ingest round failed")).toBe(
      true,
    );
    // And a new message is still ingested once the classifier is back
    classifier.failWith = null;
    daemon.add(message(1, "Ana: bancada escolhida", clock.read()));
    // (the debounce of the batch counts on the fake clock too, so the test lets it tick)
    await until(async () => {
      clock.advance(1000);
      return (await repos.ingest.get()).lastSeq === 1;
    });
    expect(repos.allEvents().some((event) => event.source.type === "whatsapp")).toBe(true);
  });

  it("clears the error it left when a later review works", async () => {
    // Given a review that failed and left its error
    const { clock, repos, classifier, start } = await setup({ withPending: true });
    classifier.failWith = new Error("claude unavailable");
    running.push(start());
    clock.advance(31 * MINUTE);
    await until(async () => (await repos.ingest.get()).lastError !== null);
    // When the classifier is back and the next interval passes
    classifier.failWith = null;
    clock.advance(31 * MINUTE);
    // Then the error is gone
    await until(async () => (await repos.ingest.get()).lastError === null);
  });
});
