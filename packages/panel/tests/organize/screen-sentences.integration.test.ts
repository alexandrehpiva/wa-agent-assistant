/**
 * The server writes the change rows and the screen turns each one into a sentence. This test runs EVERY step through
 * the real engine (real MongoDB), reads the rows the way the screen reads them and passes them through the screen's
 * own functions. The server is the source of the format: a row the screen cannot name (the neutral "fez uma
 * alteração") or a value it would print raw is a mismatch between the two.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ChangeOp, StepName } from "../../src/contracts/domain.js";
import { changeDiffs, describeBatch, describeChange } from "../../web/src/features/groups/describe-change.js";
import { referencedIds, type TitleLookup } from "../../web/src/features/groups/titles.js";
import { t } from "../../web/src/i18n/pt-BR.js";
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

beforeEach(async () => {
  stack = await buildStack(database);
  world = createWorld(stack);
});

const REASON = { reason: "organizing" };
const words = t.organization.changes;

/** What the screen would know about titles: the real stored names, found by id like the screen finds them. */
async function realTitles(
  changes: Awaited<ReturnType<typeof stack.actions.listChanges>>,
): Promise<TitleLookup> {
  const subjects = new Map<string, string>();
  const groups = new Map<string, string>();
  const { subjectIds } = referencedIds(changes);
  for (const id of subjectIds) subjects.set(id, (await stack.actions.getSubject(id)).title);
  for (const state of ["active", "archived"] as const) {
    for (const group of await stack.actions.listGroups(state)) groups.set(group.id, group.title);
  }
  return {
    subject: (id) => (id ? (subjects.get(id) ?? null) : null),
    group: (id) => (id ? (groups.get(id) ?? null) : null),
  };
}

const GENERIC: ReadonlySet<string> = new Set([
  words.other,
  words.mergeUnknown,
  words.undo,
  words.unnamedSubject,
  words.unnamedFolder,
]);

/** Runs one action and returns the rows it wrote (the newest ones), oldest first. */
async function wrote(action: () => Promise<unknown>) {
  const before = new Set(
    (await stack.actions.listChanges({ limit: 200, includeUndone: true })).map((c) => c.id),
  );
  await action();
  const after = await stack.actions.listChanges({ limit: 200, includeUndone: true });
  return after.filter((change) => !before.has(change.id)).reverse();
}

describe("what the engine writes and what the screen says", () => {
  it("Given every step run by the engine, When each change goes through the screen, Then each reads as its own sentence with no raw value", async () => {
    const atlas = await world.group("Atlas");
    const casa = await world.group("Casa");
    const chamados = await world.subject("Chamados");
    const reforma = await world.subject("Reforma");
    const viagem = await world.subject("Viagem");
    const duplicado = await world.subject("Viagem duplicada");
    const pending = await world.pendingEvent(reforma.id, 1_000);
    const note = await world.event(reforma.id, 2_000);

    // Each case: what runs, and the sentence the screen must give for the (first) row it writes.
    const cases: { name: string; run: () => Promise<unknown>; op: string; sentence: string }[] = [
      {
        name: "group_create",
        run: () =>
          world.step("group_create", { title: "Projeto Atlas", description: "Obras", color: "teal" }),
        op: ChangeOp.GroupCreate,
        sentence: "criou a pasta “Projeto Atlas”",
      },
      {
        name: "group_edit title",
        run: () => world.step("group_edit", { groupId: atlas, field: "title", value: "Projeto Atlas 2" }),
        op: ChangeOp.GroupEdit,
        sentence: "renomeou a pasta “Atlas” para “Projeto Atlas 2”",
      },
      {
        name: "group_edit description",
        run: () => world.step("group_edit", { groupId: atlas, field: "description", value: "Obras" }),
        op: ChangeOp.GroupEdit,
        sentence: "mudou a descrição da pasta “Projeto Atlas 2”",
      },
      {
        name: "group_edit description cleared",
        run: () => world.step("group_edit", { groupId: atlas, field: "description", value: null }),
        op: ChangeOp.GroupEdit,
        sentence: "mudou a descrição da pasta “Projeto Atlas 2”",
      },
      {
        name: "group_edit color",
        run: () => world.step("group_edit", { groupId: atlas, field: "color", value: "teal" }),
        op: ChangeOp.GroupEdit,
        sentence: "mudou a cor da pasta “Projeto Atlas 2”",
      },
      {
        name: "group_edit order",
        run: () => world.step("group_edit", { groupId: atlas, field: "order", value: 900 }),
        op: ChangeOp.GroupEdit,
        sentence: "mudou a posição da pasta “Projeto Atlas 2”",
      },
      {
        name: "group lock",
        run: () => stack.actions.patchGroup(atlas, { field: "locked", value: true }),
        op: ChangeOp.GroupEdit,
        sentence: "travou a pasta “Projeto Atlas 2”",
      },
      {
        name: "group unlock",
        run: () => stack.actions.patchGroup(atlas, { field: "locked", value: false }),
        op: ChangeOp.GroupEdit,
        sentence: "destravou a pasta “Projeto Atlas 2”",
      },
      {
        name: "group_archive",
        run: () => world.step("group_archive", { groupId: casa }),
        op: ChangeOp.GroupArchive,
        sentence: "arquivou a pasta “Casa”",
      },
      {
        name: "group reactivate",
        run: () => stack.actions.patchGroup(casa, { field: "state", value: "active" }),
        op: ChangeOp.GroupEdit,
        sentence: "reativou a pasta “Casa”",
      },
      {
        name: "subject_create",
        run: () => world.step("subject_create", { title: "Compras", groupId: atlas, status: "Começando" }),
        op: ChangeOp.SubjectCreate,
        sentence: "criou o assunto “Compras”",
      },
      {
        name: "subject_rename",
        run: () => world.step("subject_rename", { subjectId: chamados.id, title: "Chamados de produção" }),
        op: ChangeOp.SubjectRename,
        sentence: "renomeou o assunto “Chamados” para “Chamados de produção”",
      },
      {
        name: "subject_edit status",
        run: () =>
          world.step("subject_edit", { subjectId: chamados.id, field: "status", value: "Em andamento" }),
        op: ChangeOp.SubjectEdit,
        sentence: "atualizou a situação de “Chamados de produção”",
      },
      {
        name: "subject_edit description",
        run: () =>
          world.step("subject_edit", { subjectId: chamados.id, field: "description", value: "Fila" }),
        op: ChangeOp.SubjectEdit,
        sentence: "mudou a descrição de “Chamados de produção”",
      },
      {
        name: "subject lock",
        run: () => stack.actions.updateSubject(chamados.id, { locked: true }),
        op: ChangeOp.SubjectEdit,
        sentence: "travou o assunto “Chamados de produção”",
      },
      {
        name: "subject unlock",
        run: () => stack.actions.updateSubject(chamados.id, { locked: false }),
        op: ChangeOp.SubjectEdit,
        sentence: "destravou o assunto “Chamados de produção”",
      },
      {
        name: "subject_move in",
        run: () => world.step("subject_move", { subjectId: chamados.id, groupId: atlas }),
        op: ChangeOp.SubjectMove,
        sentence: "colocou “Chamados de produção” na pasta “Projeto Atlas 2”",
      },
      {
        name: "subject_move out",
        run: () => world.step("subject_move", { subjectId: chamados.id, groupId: null }),
        op: ChangeOp.SubjectMove,
        sentence: "tirou “Chamados de produção” da pasta",
      },
      {
        name: "subject_state closed",
        run: () => world.step("subject_state", { subjectId: chamados.id, state: "closed" }),
        op: ChangeOp.SubjectState,
        sentence: "encerrou o assunto “Chamados de produção”",
      },
      {
        name: "subject_state open",
        run: () => world.step("subject_state", { subjectId: chamados.id, state: "open" }),
        op: ChangeOp.SubjectState,
        sentence: "reabriu o assunto “Chamados de produção”",
      },
      {
        name: "events_move to a subject",
        run: () => world.step("events_move", { eventIds: [note.id], toSubjectId: viagem.id }),
        op: ChangeOp.EventsMove,
        sentence: "moveu 1 mensagem para “Viagem”",
      },
      {
        name: "events_move out of every subject",
        run: () => world.step("events_move", { eventIds: [note.id], toSubjectId: null }),
        op: ChangeOp.EventsMove,
        sentence: "tirou 1 mensagem de qualquer assunto",
      },
      {
        name: "pending_rename",
        run: () => world.step("pending_rename", { eventId: pending.id, title: "Responder a Bruno" }),
        op: ChangeOp.PendingRename,
        sentence: "renomeou uma pendência",
      },
      {
        name: "pending resolve",
        run: () => stack.actions.resolvePending(pending.id, "owner"),
        op: ChangeOp.PendingResolve,
        sentence: "resolveu uma pendência",
      },
      {
        name: "pending reopen",
        run: () => stack.actions.reopenPending(pending.id, "owner"),
        op: ChangeOp.PendingReopen,
        sentence: "reabriu uma pendência",
      },
      {
        name: "session_link",
        run: () =>
          world.step(
            "session_link",
            { subjectId: reforma.id, code: "obra", name: "Obra", ...REASON },
            "assistant",
          ),
        op: ChangeOp.SessionLink,
        sentence: "ligou uma sessão a “Reforma”",
      },
      {
        name: "session_unlink",
        run: () =>
          world.step("session_unlink", { subjectId: reforma.id, code: "obra", ...REASON }, "assistant"),
        op: ChangeOp.SessionUnlink,
        sentence: "desligou uma sessão de “Reforma”",
      },
      {
        name: "subject_redirect",
        run: () =>
          world.step(
            "subject_redirect",
            { fromSubjectId: duplicado.id, toSubjectId: viagem.id, ...REASON },
            "assistant",
          ),
        op: ChangeOp.SubjectRedirect,
        sentence: "mesclou “Viagem duplicada” em “Viagem”",
      },
    ];

    const seenOps = new Set<string>();
    const everything: Awaited<ReturnType<typeof wrote>> = [];
    const perCase: {
      name: string;
      changes: Awaited<ReturnType<typeof wrote>>;
      op: string;
      sentence: string;
    }[] = [];
    for (const testCase of cases) {
      const changes = await wrote(testCase.run);
      expect(changes.length, `${testCase.name} wrote no change`).toBeGreaterThan(0);
      perCase.push({ ...testCase, changes });
      everything.push(...changes);
    }
    const titles = await realTitles(everything);

    for (const { name, changes, op, sentence } of perCase) {
      const main = changes.find((change) => change.op === op);
      expect(main, `${name}: no row with op ${op}`).toBeDefined();
      if (!main) continue;
      seenOps.add(main.op);
      expect(describeChange(main, titles), name).toBe(sentence);
    }

    // No row of any case falls on a neutral sentence, and no line of the diff prints a raw value.
    const ids = new Set([atlas, casa, chamados.id, reforma.id, viagem.id, duplicado.id, pending.id, note.id]);
    const rawValues = new Set<string>([
      "slate",
      "teal",
      "open",
      "closed",
      "merged",
      "active",
      "archived",
      "undefined",
      "null",
      "true",
      "false",
    ]);
    for (const change of everything) {
      expect(GENERIC.has(describeChange(change, titles)), `${change.op} ${change.fields.join(",")}`).toBe(
        false,
      );
      for (const line of changeDiffs(change, titles)) {
        expect(line.before, `${change.op}.${line.field} shows a line with nothing changed`).not.toBe(
          line.after,
        );
        for (const value of [line.before, line.after]) {
          expect(ids.has(value), `${change.op}.${line.field} shows an id`).toBe(false);
          expect(rawValues.has(value), `${change.op}.${line.field} shows the raw value ${value}`).toBe(false);
          expect(value, `${change.op}.${line.field}`).not.toMatch(/\[object|undefined|^\d+$/);
        }
      }
    }

    // Values come in product words: the color by name, the state of a folder and of a subject by its own words.
    const diffOf = (name: string, field: string) => {
      const found = perCase
        .find((entry) => entry.name === name)
        ?.changes.find((change) => change.fields.includes(field));
      return found ? changeDiffs(found, titles).find((line) => line.field === field) : undefined;
    };
    expect(diffOf("group_edit color", "color")).toMatchObject({ before: "Cinza", after: "Verde-água" });
    expect(diffOf("group_archive", "state")).toMatchObject({ before: "ativa", after: "arquivada" });
    expect(diffOf("group reactivate", "state")).toMatchObject({ before: "arquivada", after: "ativa" });
    expect(diffOf("subject_state closed", "state")).toMatchObject({ before: "aberto", after: "encerrado" });
    expect(diffOf("subject_redirect", "mergedInto")).toMatchObject({ after: "Viagem" });
    // The folder position has no line: a number means nothing to the owner and the sentence already says it.
    expect(diffOf("group_edit order", "order")).toBeUndefined();

    // The redirect of a tombstone (A into B, then B into C) writes a repoint the screen can name too.
    const third = await world.subject("Viagem de fim de ano");
    const redirect = await wrote(() =>
      world.step(
        "subject_redirect",
        { fromSubjectId: viagem.id, toSubjectId: third.id, ...REASON },
        "assistant",
      ),
    );
    const repoint = redirect.find((change) => change.op === ChangeOp.Repoint);
    expect(repoint, "the second redirect repoints the first tombstone").toBeDefined();
    const redirectTitles = await realTitles(redirect);
    for (const change of redirect) {
      expect(GENERIC.has(describeChange(change, titles)) && change.op !== ChangeOp.Repoint).toBe(false);
      expect(describeChange(change, redirectTitles)).not.toBe("");
    }
    expect(describeBatch(redirect, redirectTitles)).toBe("mesclou “Viagem” em “Viagem de fim de ano”");
    seenOps.add(ChangeOp.Repoint);

    // Every operation the engine can write was covered (the undo row belongs to the undo, which is not built yet).
    const engineOps = Object.values(ChangeOp).filter((op) => op !== ChangeOp.Undo);
    expect([...seenOps].sort()).toEqual([...engineOps].sort());
    expect(Object.values(StepName).length).toBe(13);
  });
});
