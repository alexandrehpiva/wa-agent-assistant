import { describe, expect, it } from "vitest";
import { ChangeOp, ChangeTargetKind } from "../../src/contracts/domain.js";
import { undoBlocked } from "../../src/organize/undo-blockers.js";

describe("undo_blocked always names what blocks", () => {
  it("Given no later change, When the refusal is built, Then it is a bug and throws instead of answering an empty list", () => {
    expect(() => undoBlocked([])).toThrow(/must name/);
  });

  it("Given a later change, When the refusal is built, Then it names the change, its op and its target", () => {
    const later = {
      id: "c2",
      op: ChangeOp.SubjectRename,
      target: { kind: ChangeTargetKind.Subject, id: "s1" },
    };

    const error = undoBlocked([later as never]);

    expect(error.code).toBe("undo_blocked");
    expect(error.details).toEqual({
      blockedBy: [{ changeId: "c2", op: "subject_rename", targetKind: "subject", targetId: "s1" }],
    });
  });
});
