/**
 * Write skew in the organization engine, against the real MongoDB (S-12, S-13, S-06). A step that decides from a
 * document it does not write (the folder it moves into, the destination it redirects to) must still conflict with
 * every other writer of that document. These tests run the steps in parallel (15+ rounds) and hold a transaction
 * open before its commit to prove the order.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ActionError, createActions } from "../../src/actions/index.js";
import { createChangeBus } from "../../src/contracts/bus.js";
import { holdBeforeCommit } from "../helpers/organize-gate.js";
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

async function fresh(): Promise<void> {
  stack = await buildStack(database);
  world = createWorld(stack);
}

beforeEach(fresh);

const REASON = { reason: "organizando" };

function ruleOf(result: PromiseSettledResult<unknown>): string | null {
  if (result.status === "fulfilled" || !(result.reason instanceof ActionError)) return null;
  return (result.reason.details as { rule?: string } | undefined)?.rule ?? null;
}

describe("write skew between a folder and its subjects (S-12, S-13)", () => {
  const ROUNDS = 18;

  async function archivedFolderWithLiveSubject(groupId: string): Promise<boolean> {
    const group = (await stack.actions.listGroups("archived")).find((candidate) => candidate.id === groupId);
    if (group === undefined) return false;
    const inside = await stack.actions.listSubjects({ groupId, limit: 100 });
    return inside.some((subject) => subject.state === "open" || subject.state === "closed");
  }

  it(`Given a folder and a subject outside it, When group_archive and subject_move into that folder run at once (${ROUNDS} rounds), Then exactly one wins and the folder is never archived with a live subject`, async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      await fresh();
      const groupId = await world.group("Projeto Atlas");
      const subject = await world.subject("Chamados de produção");

      const results = await Promise.allSettled([
        stack.actions.organizeStep("group_archive", { groupId, ...REASON }, "assistant"),
        stack.actions.organizeStep(
          "subject_move",
          { subjectId: subject.id, groupId, ...REASON },
          "assistant",
        ),
      ]);

      expect(await archivedFolderWithLiveSubject(groupId)).toBe(false);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const refusal = results.find((result) => result.status === "rejected");
      expect(["group_not_empty", "group_archived"]).toContain(
        ruleOf(refusal as PromiseSettledResult<unknown>),
      );
    }
  });

  it(`Given an empty folder, When group_archive and subject_create inside it run at once (${ROUNDS} rounds), Then exactly one wins and the folder is never archived with a live subject`, async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      await fresh();
      const groupId = await world.group("Projeto Atlas");

      const results = await Promise.allSettled([
        stack.actions.organizeStep("group_archive", { groupId, ...REASON }, "session"),
        stack.actions.organizeStep(
          "subject_create",
          { title: "Chamados de produção", groupId, ...REASON },
          "assistant",
        ),
      ]);

      expect(await archivedFolderWithLiveSubject(groupId)).toBe(false);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    }
  });

  it(`Given a subject in a folder, When group_archive runs against a move OUT of it (${ROUNDS} rounds), Then the archive only wins when the subject left first`, async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      await fresh();
      const groupId = await world.group("Projeto Atlas");
      const subject = await world.subject("Chamados de produção", groupId);

      await Promise.allSettled([
        stack.actions.organizeStep("group_archive", { groupId, ...REASON }, "assistant"),
        stack.actions.organizeStep(
          "subject_move",
          { subjectId: subject.id, groupId: null, ...REASON },
          "assistant",
        ),
      ]);

      expect(await archivedFolderWithLiveSubject(groupId)).toBe(false);
    }
  });
});

describe("a lock taken by the owner is not overtaken by a write that read the old state (S-06)", () => {
  const HOLD_MS = 400;

  /** Runs `held` (assistant step kept open before its commit) against `lock` (owner write) and says who finished first. */
  async function race(
    held: (actions: TestStack["actions"]) => Promise<unknown>,
    lock: () => Promise<unknown>,
  ) {
    const gate = holdBeforeCommit(stack.organize);
    const holder = createActions({
      repos: stack.repos,
      organize: gate.store,
      limits: { organizeStepsPerHour: () => 60 },
      daemon: stack.daemon,
      bus: createChangeBus(),
      language: "pt-BR",
      version: "test",
    });
    let sequence = 0;
    const order: Record<string, number> = {};
    const heldRun = held(holder).then(
      () => {
        order.held = sequence++;
        return "ok" as const;
      },
      (error: unknown) => {
        order.held = sequence++;
        return error instanceof ActionError ? error.code : "unexpected";
      },
    );
    await gate.reached;
    const lockRun = lock().then(() => {
      order.lock = sequence++;
    });
    setTimeout(() => gate.release(), HOLD_MS);
    const heldOutcome = await heldRun;
    await lockRun;
    return { heldOutcome, order };
  }

  it("Given a move into a folder held open, When the owner locks that folder meanwhile, Then the lock cannot finish before the move commits unless the move is refused", async () => {
    const groupId = await world.group("Projeto Atlas");
    const subject = await world.subject("Chamados de produção");

    const { heldOutcome, order } = await race(
      (actions) =>
        actions.organizeStep("subject_move", { subjectId: subject.id, groupId, ...REASON }, "assistant"),
      () => stack.actions.patchGroup(groupId, { field: "locked", value: true }),
    );

    // A move that commits AFTER the lock answered would put a subject in a folder the owner already locked.
    if (heldOutcome === "ok") expect(order.held).toBeLessThan(order.lock ?? Number.POSITIVE_INFINITY);
    expect((await stack.actions.getSubject(subject.id)).groupId === groupId).toBe(heldOutcome === "ok");
  });

  it("Given a redirect into a subject held open, When the owner locks the destination meanwhile, Then the lock cannot finish before the redirect commits unless the redirect is refused", async () => {
    const source = await world.subject("Chamados de produção");
    const destination = await world.subject("Janela de mudança");

    const { heldOutcome, order } = await race(
      (actions) =>
        actions.organizeStep(
          "subject_redirect",
          { fromSubjectId: source.id, toSubjectId: destination.id, ...REASON },
          "assistant",
        ),
      () => stack.actions.updateSubject(destination.id, { locked: true }),
    );

    if (heldOutcome === "ok") expect(order.held).toBeLessThan(order.lock ?? Number.POSITIVE_INFINITY);
    expect((await stack.actions.getSubject(source.id)).state === "merged").toBe(heldOutcome === "ok");
  });

  it("Given a subject created in a folder held open, When the owner locks the folder meanwhile, Then the lock cannot finish before the creation commits unless it is refused", async () => {
    const groupId = await world.group("Projeto Atlas");

    const { heldOutcome, order } = await race(
      (actions) =>
        actions.organizeStep(
          "subject_create",
          { title: "Chamados de produção", groupId, ...REASON },
          "assistant",
        ),
      () => stack.actions.patchGroup(groupId, { field: "locked", value: true }),
    );

    if (heldOutcome === "ok") expect(order.held).toBeLessThan(order.lock ?? Number.POSITIVE_INFINITY);
    const inside = await stack.actions.listSubjects({ groupId, limit: 10 });
    expect(inside.length).toBe(heldOutcome === "ok" ? 1 : 0);
  });

  it("Given a pending rename held open, When the owner locks the subject meanwhile, Then the lock cannot finish before the rename commits unless it is refused", async () => {
    const subject = await world.subject("Chamados de produção");
    const pending = await world.pendingEvent(subject.id, 50, "Responder a Ana");

    const { heldOutcome, order } = await race(
      (actions) =>
        actions.organizeStep(
          "pending_rename",
          { eventId: pending.id, title: "Cobrar a Ana", ...REASON },
          "assistant",
        ),
      () => stack.actions.updateSubject(subject.id, { locked: true }),
    );

    if (heldOutcome === "ok") expect(order.held).toBeLessThan(order.lock ?? Number.POSITIVE_INFINITY);
  });
});

describe("the touch is invisible to the owner", () => {
  it("Given a move into a folder and a redirect into a subject, When the owner reads them, Then version and updatedAt did not move and no hidden field leaks", async () => {
    const groupId = await world.group("Projeto Atlas");
    const subject = await world.subject("Chamados de produção");
    const source = await world.subject("Janela de mudança");
    const groupBefore = (await stack.actions.listGroups("active")).find((group) => group.id === groupId);
    const destinationBefore = await stack.actions.getSubject(subject.id);

    await stack.actions.organizeStep(
      "subject_move",
      { subjectId: subject.id, groupId, ...REASON },
      "assistant",
    );
    await stack.actions.organizeStep(
      "subject_redirect",
      { fromSubjectId: source.id, toSubjectId: subject.id, ...REASON },
      "assistant",
    );

    const groupAfter = (await stack.actions.listGroups("active")).find((group) => group.id === groupId);
    const destinationAfter = await stack.actions.getSubject(subject.id);
    expect(groupAfter).toEqual({ ...groupBefore, subjectCount: 1 });
    expect(destinationAfter.version).toBe(destinationBefore.version + 1); // the move itself bumped it, once
    expect(destinationAfter.updatedAt).toBeGreaterThan(destinationBefore.updatedAt);
    expect(Object.keys(groupAfter ?? {})).not.toContain("touchEpoch");
    expect(Object.keys(destinationAfter)).not.toContain("touchEpoch");
    const stored = await database.db.collection("groups").findOne({ _id: groupId } as never);
    expect(stored).toMatchObject({ touchEpoch: 1 });
  });
});
