/**
 * The classifier writer over the engine (real) and the in-memory writer of the ingestion tests must answer the same
 * to the same script: both take their "nothing to write" decisions from `organize/classifier-rules.ts`, and this test
 * runs one script through both so a drift shows here and not as a silent difference between the unit tests of the
 * ingestion and what runs in production.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PanelEvent, PendingStatus } from "../../src/contracts/domain.js";
import { ActionError } from "../../src/contracts/errors.js";
import type { ClassifierWriter } from "../../src/contracts/ports.js";
import { createClassifierWriter } from "../../src/organize/classifier-writer.js";
import { createMemoryRepos } from "../helpers/ingest-memory-repos.js";
import { createWorld } from "../helpers/organize-world.js";
import { editSubjectDirectly } from "../helpers/seed-subjects.js";
import { buildStack, type TestStack } from "../helpers/server-actions.js";
import { MONGO_START_TIMEOUT_MS, openTestDatabase, type TestDatabase } from "../helpers/server-mongo.js";

let database: TestDatabase;
let stack: TestStack;

beforeAll(async () => {
  database = await openTestDatabase();
}, MONGO_START_TIMEOUT_MS);

afterAll(async () => {
  await database.drop();
});

beforeEach(async () => {
  stack = await buildStack(database);
});

/** What one side needs to set a scene; each side builds it its own way (engine and database, or memory). */
interface Scene {
  writer: ClassifierWriter;
  subject(title: string): Promise<string>;
  lock(subjectId: string): Promise<void>;
  merge(subjectId: string): Promise<void>;
  archive(subjectId: string): Promise<void>;
  event(subjectId: string | null, pendingTitle: string | null): Promise<string>;
  pendingStatus(eventId: string): Promise<PendingStatus | null>;
}

function realScene(): Scene {
  const world = createWorld(stack);
  return {
    writer: createClassifierWriter(stack.organize, () => Date.now()),
    subject: async (title) => (await world.subject(title)).id,
    lock: async (id) => {
      await stack.actions.updateSubject(id, { locked: true });
    },
    merge: async (id) => {
      const destination = await world.subject(`Destino de ${id}`);
      await world.step("subject_redirect", { fromSubjectId: id, toSubjectId: destination.id });
    },
    archive: (id) => editSubjectDirectly(database.db, id, { state: "archived" }),
    event: async (subjectId, pendingTitle) =>
      (pendingTitle === null
        ? await world.event(subjectId, 100)
        : await world.pendingEvent(subjectId, 100, pendingTitle)
      ).id,
    pendingStatus: async (id) => (await stack.repos.events.get(id))?.pending?.status ?? null,
  };
}

function memoryScene(): Scene {
  const repos = createMemoryRepos(() => 1_000);
  const insert = (subjectId: string | null, pendingTitle: string | null): Promise<PanelEvent> =>
    repos.events.insert({
      subjectId,
      kind: "note",
      at: 100,
      summary: "Nota",
      sessions: [],
      pending:
        pendingTitle === null
          ? null
          : { title: pendingTitle, status: "open", openedAt: 100, doneAt: null, doneBy: null },
      source: { type: "agent" },
      viewId: null,
      createdBy: "agent",
    });
  return {
    writer: repos.writer,
    subject: async (title) =>
      (await repos.subjects.create({ title, status: "", sessions: [], createdBy: "owner", at: 1 })).id,
    lock: async (id) => {
      await repos.subjects.update(id, { locked: true });
    },
    merge: async (id) => {
      await repos.subjects.update(id, { state: "merged", mergedInto: "elsewhere" });
    },
    archive: async (id) => {
      await repos.subjects.update(id, { state: "archived" });
    },
    event: async (subjectId, pendingTitle) => (await insert(subjectId, pendingTitle)).id,
    pendingStatus: async (id) => (await repos.events.get(id))?.pending?.status ?? null,
  };
}

/** The answer of a write as the script compares it: the result, whether a row was written, or the error code. */
async function answerOf(write: () => Promise<{ result?: string; changeId: string | null }>): Promise<string> {
  try {
    const answer = await write();
    return `${answer.result ?? "done"}:${answer.changeId === null ? "no-row" : "row"}`;
  } catch (error) {
    if (error instanceof ActionError) return `error:${error.code}`;
    throw error;
  }
}

/** One script, run on a scene: every case ends in one answer string. */
async function runScript(scene: Scene): Promise<Record<string, string>> {
  const { writer } = scene;
  const answers: Record<string, string> = {};

  const plain = await scene.subject("Reforma da cozinha");
  answers.statusNew = await answerOf(() => writer.setStatus(plain, "Em obra"));
  answers.statusSame = await answerOf(() => writer.setStatus(plain, "Em obra"));

  const locked = await scene.subject("Viagem");
  await scene.lock(locked);
  answers.statusLocked = await answerOf(() => writer.setStatus(locked, "Qualquer"));

  const merged = await scene.subject("Duplicado");
  await scene.merge(merged);
  answers.statusMerged = await answerOf(() => writer.setStatus(merged, "Qualquer"));

  const archived = await scene.subject("Engano");
  await scene.archive(archived);
  answers.statusArchived = await answerOf(() => writer.setStatus(archived, "Qualquer"));

  const pendingEvent = await scene.event(plain, "Responder a Ana");
  answers.retitleNew = await answerOf(() => writer.retitlePending(pendingEvent, "Responder ao Bruno"));
  answers.retitleSame = await answerOf(() => writer.retitlePending(pendingEvent, "Responder ao Bruno"));
  const orphan = await scene.event(null, "Sem assunto");
  answers.retitleNoSubject = await answerOf(() => writer.retitlePending(orphan, "Outro"));
  const lockedEvent = await scene.event(locked, "Pendência travada");
  answers.retitleLocked = await answerOf(() => writer.retitlePending(lockedEvent, "Outro"));
  const noPending = await scene.event(plain, null);
  answers.retitleNoPending = await answerOf(() => writer.retitlePending(noPending, "Outro"));

  answers.resolve = await answerOf(() => writer.setPending(pendingEvent, "done", 500));
  answers.resolveAgain = await answerOf(() => writer.setPending(pendingEvent, "done", 600));
  answers.reopen = await answerOf(() => writer.setPending(pendingEvent, "open", 700));
  answers.resolveNoPending = await answerOf(() => writer.setPending(noPending, "done", 800));
  answers.statusAfter = String(await scene.pendingStatus(pendingEvent));
  return answers;
}

describe("the classifier writers agree", () => {
  it("Given one script of writes, When it runs on the writer over the engine and on the in-memory writer, Then every answer is the same", async () => {
    const real = await runScript(realScene());
    const memory = await runScript(memoryScene());

    expect(memory).toEqual(real);
  });

  it("Given that script, When it runs on the engine, Then the answers are the ones the rules ask for (neither side is wrong together)", async () => {
    const answers = await runScript(realScene());

    expect(answers).toEqual({
      statusNew: "applied:row",
      statusSame: "unchanged:no-row",
      statusLocked: "locked:no-row",
      statusMerged: "unchanged:no-row",
      statusArchived: "unchanged:no-row",
      retitleNew: "applied:row",
      retitleSame: "unchanged:no-row",
      retitleNoSubject: "applied:row",
      retitleLocked: "locked:no-row",
      retitleNoPending: "error:invalid_input",
      resolve: "done:row",
      resolveAgain: "done:no-row",
      reopen: "done:row",
      resolveNoPending: "error:invalid_input",
      statusAfter: "open",
    });
  });
});
