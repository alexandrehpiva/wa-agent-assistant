import { describe, expect, it } from "vitest";
import { makeChange } from "../../test/fakes.js";
import { changeDiffs, describeBatch, describeChange } from "./describe-change.js";
import { groupChanges, isUndone, undoTargetOf } from "./history-model.js";
import type { TitleLookup } from "./titles.js";

const titles: TitleLookup = {
  subject: (id) => ({ s1: "Reforma da cozinha", s2: "Viagem de fim de ano" })[id ?? ""] ?? null,
  group: (id) => ({ g1: "Projeto Atlas" })[id ?? ""] ?? null,
};
const subject = (id: string) => ({ kind: "subject", id }) as const;

describe("describing a change", () => {
  it("Given a move into a folder and out of it, When described, Then the sentences name the subject and the folder", () => {
    const into = makeChange({
      id: "1",
      op: "subject_move",
      target: subject("s1"),
      fields: ["groupId"],
      after: { groupId: "g1" },
    });
    const out = makeChange({
      id: "2",
      op: "subject_move",
      target: subject("s1"),
      fields: ["groupId"],
      after: { groupId: null },
    });

    expect(describeChange(into, titles)).toBe("colocou “Reforma da cozinha” na pasta “Projeto Atlas”");
    expect(describeChange(out, titles)).toBe("tirou “Reforma da cozinha” da pasta");
  });

  it("Given a pending change that wrote only the detail, a title, or a row from before the detail, When described, Then only the first says detail", () => {
    const target = { kind: "event", id: "e1" } as const;
    const detail = makeChange({ id: "1", op: "pending_rename", target, fields: ["pendingDetail"] });
    const title = makeChange({ id: "2", op: "pending_rename", target, fields: ["pendingTitle"] });
    const both = makeChange({
      id: "3",
      op: "pending_rename",
      target,
      fields: ["pendingTitle", "pendingDetail"],
    });

    expect(describeChange(detail, titles)).toBe("atualizou o detalhe de uma pendência");
    expect(describeChange(title, titles)).toBe("renomeou uma pendência");
    expect(describeChange(both, titles)).toBe("renomeou uma pendência");
  });

  it("Given a lock, a close and a folder archive, When described, Then each reads as what the owner did", () => {
    const lock = makeChange({
      id: "1",
      op: "subject_edit",
      target: subject("s1"),
      fields: ["locked"],
      after: { locked: true },
    });
    const close = makeChange({
      id: "2",
      op: "subject_state",
      target: subject("s1"),
      fields: ["state"],
      after: { state: "closed" },
    });
    const archive = makeChange({
      id: "3",
      op: "group_edit",
      target: { kind: "group", id: "g1" },
      fields: ["state"],
      after: { state: "archived" },
    });
    const reactivate = makeChange({
      id: "4",
      op: "group_edit",
      target: { kind: "group", id: "g1" },
      fields: ["state"],
      after: { state: "active" },
    });

    expect(describeChange(lock, titles)).toBe("travou o assunto “Reforma da cozinha”");
    expect(describeChange(close, titles)).toBe("encerrou o assunto “Reforma da cozinha”");
    expect(describeChange(archive, titles)).toBe("arquivou a pasta “Projeto Atlas”");
    expect(describeChange(reactivate, titles)).toBe("reativou a pasta “Projeto Atlas”");
  });

  it("Given a title that cannot be found, When described, Then a neutral name is used instead of an id", () => {
    const change = makeChange({
      id: "1",
      op: "subject_state",
      target: subject("unknown-id"),
      fields: ["state"],
      after: { state: "open" },
    });

    expect(describeChange(change, titles)).toBe("reabriu o assunto “um assunto”");
    expect(describeChange(change, titles)).not.toContain("unknown-id");
  });

  it("Given events moved to a subject or out of every subject, When described, Then the number of messages is told", () => {
    const to = makeChange({ id: "1", op: "events_move", target: subject("s2"), affectedEventCount: 4 });
    const none = makeChange({ id: "2", op: "events_move", target: subject("none"), affectedEventCount: 1 });

    expect(describeChange(to, titles)).toBe("moveu 4 mensagens para “Viagem de fim de ano”");
    expect(describeChange(none, titles)).toBe("tirou 1 mensagem de qualquer assunto");
  });

  it("Given a batch with a merge, When described, Then it reads as a merge; a plain batch is counted", () => {
    const move = makeChange({
      id: "1",
      op: "events_move",
      target: subject("s2"),
      affectedEventCount: 4,
      batchId: "b",
    });
    const redirect = makeChange({
      id: "2",
      op: "subject_redirect",
      target: subject("s1"),
      after: { mergedInto: "s2" },
      batchId: "b",
    });
    const rename = makeChange({
      id: "3",
      op: "subject_rename",
      target: subject("s1"),
      before: { title: "A" },
      after: { title: "B" },
    });

    expect(describeBatch([move, redirect], titles)).toBe(
      "mesclou “Reforma da cozinha” em “Viagem de fim de ano”",
    );
    expect(describeBatch([move, rename], titles)).toBe("fez 2 alterações");
    expect(describeBatch([rename], titles)).toBe("renomeou o assunto “A” para “B”");
  });

  it("Given a field change, When its lines are built, Then before and after use names the owner knows, not stored ids", () => {
    const change = makeChange({
      id: "1",
      op: "subject_move",
      target: subject("s1"),
      fields: ["groupId"],
      before: { groupId: null },
      after: { groupId: "g1" },
    });
    const lock = makeChange({
      id: "2",
      op: "subject_edit",
      target: subject("s1"),
      fields: ["locked"],
      before: { locked: false },
      after: { locked: true },
    });

    expect(changeDiffs(change, titles)).toEqual([
      { field: "groupId", label: "Pasta", before: "vazio", after: "Projeto Atlas" },
    ]);
    expect(changeDiffs(lock, titles)).toEqual([
      { field: "locked", label: "Travado", before: "não", after: "sim" },
    ]);
  });
});

describe("history cards", () => {
  it("Given steps of one batch and a lone change, When grouped, Then the batch is one card and the order is kept", () => {
    const a = makeChange({ id: "a", op: "subject_move", target: subject("s1"), batchId: "b" });
    const lone = makeChange({ id: "l", op: "subject_rename", target: subject("s1") });
    const b = makeChange({ id: "b2", op: "subject_move", target: subject("s2"), batchId: "b" });

    const groups = groupChanges([a, lone, b]);

    expect(groups.map((group) => group.changes.map((change) => change.id))).toEqual([["a", "b2"], ["l"]]);
  });

  it("Given each kind of card, When the undo target is chosen, Then a batch undoes by batch, a lone change by change, and undone, undo and consequence cards offer none", () => {
    const batch = groupChanges([
      makeChange({ id: "a", op: "subject_move", target: subject("s1"), batchId: "b" }),
    ]);
    const lone = groupChanges([makeChange({ id: "l", op: "subject_rename", target: subject("s1") })]);
    const done = groupChanges([
      makeChange({ id: "d", op: "subject_rename", target: subject("s1"), undone: true }),
    ]);
    const undo = groupChanges([makeChange({ id: "u", op: "undo", target: subject("s1"), undoOf: "x" })]);
    const consequence = groupChanges([
      makeChange({ id: "r", op: "repoint", target: subject("s3"), causedBy: "x" }),
    ]);

    expect(undoTargetOf(batch[0] as never)).toEqual({ batchId: "b" });
    expect(undoTargetOf(lone[0] as never)).toEqual({ changeId: "l" });
    expect(isUndone(done[0] as never)).toBe(true);
    expect(undoTargetOf(done[0] as never)).toBeNull();
    expect(undoTargetOf(undo[0] as never)).toBeNull();
    expect(undoTargetOf(consequence[0] as never)).toBeNull();
  });
});
