import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { executeStep } from "../../src/organize/executor.js";
import type { World } from "../helpers/organize-world.js";
import { createWorld, failureOf } from "../helpers/organize-world.js";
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

const REASON = { reason: "arrumando" };

async function lockedSubject(title: string) {
  const subject = await world.subject(title);
  await stack.actions.updateSubject(subject.id, { locked: true });
  return subject;
}

describe("locks (S-06, AC-O-09)", () => {
  it("Given a subject locked by the owner, When the assistant tries each write, Then every one is locked with the target in the details", async () => {
    const subject = await lockedSubject("Chamados de produção");
    const other = await world.subject("Janela de mudança");
    const own = await world.event(subject.id, 100);
    const foreign = await world.pendingEvent(other.id, 110);
    const group = await world.group("Atlas");
    const attempts: [string, () => Promise<unknown>][] = [
      [
        "rename",
        () => world.step("subject_rename", { subjectId: subject.id, title: "Novo", ...REASON }, "assistant"),
      ],
      [
        "edit",
        () =>
          world.step(
            "subject_edit",
            { subjectId: subject.id, field: "status", value: "x", ...REASON },
            "assistant",
          ),
      ],
      [
        "move",
        () => world.step("subject_move", { subjectId: subject.id, groupId: group, ...REASON }, "assistant"),
      ],
      [
        "state",
        () => world.step("subject_state", { subjectId: subject.id, state: "closed", ...REASON }, "assistant"),
      ],
      [
        "link",
        () => world.step("session_link", { subjectId: subject.id, code: "obra", ...REASON }, "assistant"),
      ],
      [
        "unlink",
        () => world.step("session_unlink", { subjectId: subject.id, code: "obra", ...REASON }, "assistant"),
      ],
      [
        "events out",
        () =>
          world.step("events_move", { eventIds: [own.id], toSubjectId: other.id, ...REASON }, "assistant"),
      ],
      [
        "events in",
        () =>
          world.step(
            "events_move",
            { eventIds: [foreign.id], toSubjectId: subject.id, ...REASON },
            "assistant",
          ),
      ],
      [
        "redirect as source",
        () =>
          world.step(
            "subject_redirect",
            { fromSubjectId: subject.id, toSubjectId: other.id, ...REASON },
            "assistant",
          ),
      ],
      [
        "redirect as destination",
        () =>
          world.step(
            "subject_redirect",
            { fromSubjectId: other.id, toSubjectId: subject.id, ...REASON },
            "assistant",
          ),
      ],
    ];

    for (const [name, attempt] of attempts) {
      const failure = await failureOf(attempt());
      expect(failure.code, name).toBe("locked");
      expect(failure.details, name).toEqual({ targetKind: "subject", targetId: subject.id });
    }
    expect((await stack.actions.getSubject(subject.id)).title).toBe("Chamados de produção");
  });

  it("Given a locked pending item subject, When the assistant renames the item, Then locked", async () => {
    const subject = await lockedSubject("Chamados");
    const pending = await world.pendingEvent(subject.id, 100);

    const failure = await failureOf(
      world.step("pending_rename", { eventId: pending.id, title: "x", ...REASON }, "session"),
    );

    expect(failure.code).toBe("locked");
  });

  it("Given a folder locked by the owner, When the assistant moves a subject in or out, edits or archives it, Then each is locked", async () => {
    const group = await world.group("Atlas");
    const inside = await world.subject("Chamados", group);
    const outside = await world.subject("Janela");
    await stack.actions.patchGroup(group, { field: "locked", value: true });
    const attempts: [string, () => Promise<unknown>][] = [
      [
        "move in",
        () => world.step("subject_move", { subjectId: outside.id, groupId: group, ...REASON }, "assistant"),
      ],
      [
        "move out",
        () => world.step("subject_move", { subjectId: inside.id, groupId: null, ...REASON }, "assistant"),
      ],
      [
        "edit",
        () =>
          world.step("group_edit", { groupId: group, field: "title", value: "Novo", ...REASON }, "assistant"),
      ],
      ["archive", () => world.step("group_archive", { groupId: group, ...REASON }, "assistant")],
      [
        "create in",
        () => world.step("subject_create", { title: "Novo", groupId: group, ...REASON }, "assistant"),
      ],
    ];

    for (const [name, attempt] of attempts) {
      const failure = await failureOf(attempt());
      expect(failure.code, name).toBe("locked");
      expect(failure.details, name).toEqual({ targetKind: "group", targetId: group });
    }
  });

  it("Given a locked subject (AC-O-11), When the owner edits it, Then it succeeds; when the classifier changes its status, Then it is refused and no change is written", async () => {
    const subject = await lockedSubject("Chamados");
    const before = (await stack.actions.listChanges({ limit: 100 })).length;

    const owner = await world.step("subject_edit", {
      subjectId: subject.id,
      field: "status",
      value: "Aprovado",
    });
    const classifier = await failureOf(
      stack.organize.transaction((data) =>
        executeStep(
          data,
          { actor: "classifier", reason: null, batchId: null, proposalId: null, now: () => 5_000_000 },
          { tool: "subject_edit", input: { subjectId: subject.id, field: "status", value: "Outro" } },
        ),
      ),
    );

    expect(owner.target.version).toBeGreaterThan(1);
    expect(classifier.code).toBe("locked");
    expect((await stack.actions.listChanges({ limit: 100 })).length).toBe(before + 1);
    expect((await stack.actions.getSubject(subject.id)).status).toBe("Aprovado");
  });

  it("Given the owner, When the lock is turned on and off, Then each is a recorded change and a repeat is no_change", async () => {
    const subject = await world.subject("Chamados");

    await stack.actions.updateSubject(subject.id, { locked: true });
    const repeat = await failureOf(stack.actions.updateSubject(subject.id, { locked: true }));
    await stack.actions.updateSubject(subject.id, { locked: false });

    expect(repeat.details).toMatchObject({ rule: "no_change" });
    const lockRows = (await stack.actions.listChanges({ subjectId: subject.id, limit: 20 })).filter((c) =>
      c.fields.includes("locked"),
    );
    expect(lockRows.map((c) => c.after)).toEqual([{ locked: false }, { locked: true }]);
  });
});

describe("what the classifier may run (section 2)", () => {
  const classifier = (request: Parameters<typeof executeStep>[2]) =>
    stack.organize.transaction((data) =>
      executeStep(
        data,
        { actor: "classifier", reason: null, batchId: null, proposalId: null, now: () => 5_000_000 },
        request,
      ),
    );

  it("Given the classifier, When it creates a subject, edits a status and closes it, Then the changes carry actor classifier and a null reason", async () => {
    const created = await classifier({ tool: "subject_create", input: { title: "Nova conversa" } });
    const id = created.effect.createdId ?? "";
    await classifier({
      tool: "subject_edit",
      input: { subjectId: id, field: "status", value: "Em andamento" },
    });
    await classifier({ tool: "subject_state", input: { subjectId: id, state: "closed" } });

    const rows = await stack.actions.listChanges({ subjectId: id, limit: 10 });
    expect(rows.map((r) => [r.op, r.actor, r.reason])).toEqual([
      ["subject_state", "classifier", null],
      ["subject_edit", "classifier", null],
      ["subject_create", "classifier", null],
    ]);
    expect((await stack.actions.getSubject(id)).createdBy).toBe("classifier");
    expect((await stack.actions.getSubject(id)).groupId).toBeNull();
  });

  it("Given the classifier, When it tries anything else, Then forbidden", async () => {
    const subject = await world.subject("Chamados");
    const group = await world.group("Atlas");
    const attempts = [
      { tool: "subject_rename", input: { subjectId: subject.id, title: "x" } },
      { tool: "subject_edit", input: { subjectId: subject.id, field: "description", value: "x" } },
      { tool: "subject_move", input: { subjectId: subject.id, groupId: group } },
      { tool: "group_create", input: { title: "x" } },
      { tool: "subject_create", input: { title: "x", groupId: group } },
      { tool: "subject_lock", input: { subjectId: subject.id, locked: true } },
    ] as const;

    for (const attempt of attempts) {
      const failure = await failureOf(classifier(attempt as Parameters<typeof executeStep>[2]));
      expect(failure.code, attempt.tool).toBe("forbidden");
    }
  });

  it("Given the assistant, When it tries an owner-only step through the engine, Then forbidden", async () => {
    const subject = await world.subject("Chamados");

    const failure = await failureOf(
      stack.organize.transaction((data) =>
        executeStep(
          data,
          { actor: "assistant", reason: "tentando", batchId: null, proposalId: null, now: () => 5_000_000 },
          { tool: "subject_lock", input: { subjectId: subject.id, locked: true } },
        ),
      ),
    );

    expect(failure.code).toBe("forbidden");
  });
});
