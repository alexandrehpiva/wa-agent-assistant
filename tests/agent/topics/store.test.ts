import { afterEach, describe, expect, it } from "vitest";
import {
  TOPIC_ACTIVE_MAX_IDLE_MS,
  TOPIC_DORMANT_MAX_IDLE_MS,
  TopicStatus,
  TopicStore,
} from "../../../src/agent/topics/store.js";
import { WaError } from "../../../src/core/types.js";
import {
  createTopicFixture,
  DAY_MS,
  HOUR_MS,
  TAINTED_ORIGIN,
  type TopicFixture,
  TRUSTED_ORIGIN,
} from "./helpers.js";

let fx: TopicFixture;
afterEach(() => fx?.dispose());

describe("TopicStore", () => {
  it("given a new topic, when created, then it is active, version 1, with a history row and the run that wrote it", () => {
    fx = createTopicFixture();

    const topic = fx.store.create(
      { title: "Trip to Lisbon", summary: "Flight chosen: 14/03" },
      TRUSTED_ORIGIN,
    );

    expect(topic).toMatchObject({
      status: TopicStatus.Active,
      version: 1,
      unverified: false,
      createdRunId: "run_1",
      updatedRunId: "run_1",
      sessionId: null,
    });
    expect(topic.id).toMatch(/^tpc_[0-9a-f]{8}$/);
    expect(fx.store.history(topic.id)).toEqual([
      expect.objectContaining({ version: 1, title: "Trip to Lisbon", status: "active", runId: "run_1" }),
    ]);
  });

  it("given a topic, when updated, then only the given fields change, the version grows and the old text stays in the history", () => {
    fx = createTopicFixture();
    const topic = fx.store.create(
      { title: "Acme", summary: "Review pending", sessionId: "s-1", sessionName: "Acme docs" },
      TRUSTED_ORIGIN,
    );
    fx.clock.advance(HOUR_MS);

    const updated = fx.store.update(
      topic.id,
      { summary: "Review done; still to send" },
      { runId: "run_9", unverified: false },
    );

    expect(updated).toMatchObject({
      title: "Acme",
      summary: "Review done; still to send",
      sessionId: "s-1",
      sessionName: "Acme docs",
      version: 2,
      updatedRunId: "run_9",
      createdRunId: "run_1",
    });
    expect(updated.updatedAt).toBeGreaterThan(topic.updatedAt);
    expect(fx.store.history(topic.id).map((v) => [v.version, v.summary])).toEqual([
      [1, "Review pending"],
      [2, "Review done; still to send"],
    ]);
  });

  it("given a null session, when updated, then the link is cleared; given no status, then a dormant topic is revived", () => {
    fx = createTopicFixture();
    const topic = fx.store.create(
      { title: "A", summary: "b", sessionId: "s-1", status: TopicStatus.Dormant },
      TRUSTED_ORIGIN,
    );

    const updated = fx.store.update(topic.id, { sessionId: null }, TRUSTED_ORIGIN);

    expect(updated.sessionId).toBeNull();
    expect(updated.status).toBe(TopicStatus.Active);
  });

  it("given an explicit status, when updated to archived, then the topic is archived and listed only by status or search", () => {
    fx = createTopicFixture();
    const topic = fx.store.create({ title: "Apartment move", summary: "Done" }, TRUSTED_ORIGIN);

    fx.store.update(topic.id, { status: TopicStatus.Archived }, TRUSTED_ORIGIN);

    expect(fx.store.list()).toEqual([]);
    expect(fx.store.list({ status: TopicStatus.Archived }).map((t) => t.id)).toEqual([topic.id]);
    expect(fx.store.list({ query: "apartment" }).map((t) => t.id)).toEqual([topic.id]);
  });

  it("given accented text, when searching without accents and in another case, then title and summary both match", () => {
    fx = createTopicFixture();
    const a = fx.store.create({ title: "Reunião de orçamento", summary: "Pauta fechada" }, TRUSTED_ORIGIN);
    const b = fx.store.create(
      { title: "Outro", summary: "Falar com a Conceição sobre o contrato" },
      TRUSTED_ORIGIN,
    );

    expect(fx.store.list({ query: "REUNIAO orcamento" }).map((t) => t.id)).toEqual([a.id]);
    expect(fx.store.list({ query: "conceicao" }).map((t) => t.id)).toEqual([b.id]);
    expect(fx.store.list({ query: "inexistente" })).toEqual([]);
  });

  it("given a query with FTS operators and quotes, when searching, then they are plain words and nothing throws", () => {
    fx = createTopicFixture();
    fx.store.create({ title: "Plan", summary: "x" }, TRUSTED_ORIGIN);

    expect(fx.store.list({ query: 'plan" OR *' }).length).toBe(0);
    expect(fx.store.list({ query: '"""' })).toEqual([]);
  });

  it("given an updated title, when searching the old and the new word, then the index follows the update", () => {
    fx = createTopicFixture();
    const topic = fx.store.create({ title: "Alpha", summary: "one" }, TRUSTED_ORIGIN);

    fx.store.update(topic.id, { title: "Beta" }, TRUSTED_ORIGIN);

    expect(fx.store.list({ query: "alpha" })).toEqual([]);
    expect(fx.store.list({ query: "beta" }).map((t) => t.id)).toEqual([topic.id]);
  });

  it("given text over the limits or empty, when saving, then it is refused with INVALID_INPUT and nothing is written", () => {
    fx = createTopicFixture();

    const attempt = (fn: () => unknown): string | undefined => {
      try {
        fn();
      } catch (error) {
        return error instanceof WaError ? error.code : "other";
      }
      return undefined;
    };

    expect(attempt(() => fx.store.create({ title: "t".repeat(121), summary: "s" }, TRUSTED_ORIGIN))).toBe(
      "INVALID_INPUT",
    );
    expect(attempt(() => fx.store.create({ title: "t", summary: "s".repeat(2001) }, TRUSTED_ORIGIN))).toBe(
      "INVALID_INPUT",
    );
    expect(attempt(() => fx.store.create({ title: "   ", summary: "s" }, TRUSTED_ORIGIN))).toBe(
      "INVALID_INPUT",
    );
    expect(attempt(() => fx.store.update("tpc_nope", { title: "x" }, TRUSTED_ORIGIN))).toBe("NOT_FOUND");
    expect(fx.store.counts()).toEqual({ active: 0, dormant: 0, archived: 0 });
  });

  it("given exactly the limits, when saving, then it is accepted", () => {
    fx = createTopicFixture();

    const topic = fx.store.create({ title: "t".repeat(120), summary: "s".repeat(2000) }, TRUSTED_ORIGIN);

    expect(topic.title.length).toBe(120);
    expect(topic.summary.length).toBe(2000);
  });

  it("given a trusted topic, when updated from an untrusted origin, then it becomes unverified; a trusted update does not clear it", () => {
    fx = createTopicFixture();
    const topic = fx.store.create({ title: "A", summary: "b" }, TRUSTED_ORIGIN);

    const tainted = fx.store.update(topic.id, { summary: "c" }, TAINTED_ORIGIN);
    const again = fx.store.update(topic.id, { summary: "d" }, TRUSTED_ORIGIN);

    expect(tainted.unverified).toBe(true);
    expect(again.unverified).toBe(true);
    expect(fx.store.markVerified(topic.id).unverified).toBe(false);
  });

  it("given many topics over months, when time passes, then nothing is ever purged and old ones stay searchable", () => {
    fx = createTopicFixture();
    const topic = fx.store.create({ title: "Old", summary: "history" }, TRUSTED_ORIGIN);

    fx.clock.advance(400 * DAY_MS);
    fx.store.applyTimeCeiling();
    fx.clock.advance(400 * DAY_MS);
    fx.store.applyTimeCeiling();

    expect(fx.store.get(topic.id)?.status).toBe(TopicStatus.Archived);
    expect(fx.store.list({ query: "history" }).map((t) => t.id)).toEqual([topic.id]);
    expect(fx.store.history(topic.id).length).toBe(3);
  });

  it("given the same store opened twice on one database, when constructed again, then the tables and rows are kept", () => {
    fx = createTopicFixture();
    const topic = fx.store.create({ title: "A", summary: "b" }, TRUSTED_ORIGIN);

    const reopened = new TopicStore(fx.db, fx.clock);

    expect(reopened.get(topic.id)?.title).toBe("A");
  });
});

describe("TopicStore time ceiling", () => {
  it("given an active topic idle for just under 24 h, when the ceiling runs, then it stays active", () => {
    fx = createTopicFixture();
    const topic = fx.store.create({ title: "A", summary: "b" }, TRUSTED_ORIGIN);
    fx.clock.advance(TOPIC_ACTIVE_MAX_IDLE_MS);

    expect(fx.store.applyTimeCeiling()).toEqual({ dormant: 0, archived: 0 });
    expect(fx.store.get(topic.id)?.status).toBe(TopicStatus.Active);
  });

  it("given an active topic idle for more than 24 h, when the ceiling runs, then it becomes dormant with a history version without run", () => {
    fx = createTopicFixture();
    const topic = fx.store.create({ title: "A", summary: "b" }, TRUSTED_ORIGIN);
    fx.clock.advance(TOPIC_ACTIVE_MAX_IDLE_MS + 1);

    const moved = fx.store.applyTimeCeiling();

    expect(moved).toEqual({ dormant: 1, archived: 0 });
    expect(fx.store.get(topic.id)).toMatchObject({ status: "dormant", version: 2, updatedRunId: null });
    expect(fx.store.history(topic.id).at(-1)).toMatchObject({ version: 2, status: "dormant", runId: null });
  });

  it("given a topic that just became dormant, when the ceiling runs again at once, then it is not archived in the same pass", () => {
    fx = createTopicFixture();
    const topic = fx.store.create({ title: "A", summary: "b" }, TRUSTED_ORIGIN);
    fx.clock.advance(TOPIC_DORMANT_MAX_IDLE_MS * 3);

    fx.store.applyTimeCeiling();

    expect(fx.store.get(topic.id)?.status).toBe(TopicStatus.Dormant);
  });

  it("given a dormant topic for more than 7 days, when the ceiling runs, then it is archived with a new version and the text is kept", () => {
    fx = createTopicFixture();
    const topic = fx.store.create({ title: "A", summary: "long summary" }, TRUSTED_ORIGIN);
    fx.clock.advance(TOPIC_ACTIVE_MAX_IDLE_MS + 1);
    fx.store.applyTimeCeiling();
    fx.clock.advance(TOPIC_DORMANT_MAX_IDLE_MS + 1);

    expect(fx.store.applyTimeCeiling()).toEqual({ dormant: 0, archived: 1 });

    expect(fx.store.get(topic.id)).toMatchObject({ status: "archived", version: 3, summary: "long summary" });
    expect(fx.store.history(topic.id).map((v) => [v.version, v.status, v.runId])).toEqual([
      [1, "active", "run_1"],
      [2, "dormant", null],
      [3, "archived", null],
    ]);
  });

  it("given an update, when it happens before the limit, then the 24 h count restarts", () => {
    fx = createTopicFixture();
    const topic = fx.store.create({ title: "A", summary: "b" }, TRUSTED_ORIGIN);
    fx.clock.advance(20 * HOUR_MS);
    fx.store.update(topic.id, { summary: "c" }, TRUSTED_ORIGIN);
    fx.clock.advance(20 * HOUR_MS);

    fx.store.applyTimeCeiling();

    expect(fx.store.get(topic.id)?.status).toBe(TopicStatus.Active);
  });
});
