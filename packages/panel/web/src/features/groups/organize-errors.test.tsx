import { describe, expect, it } from "vitest";
import { ApiRequestError, NETWORK_ERROR } from "../../api/errors.js";
import { leavesScreenStale, organizeErrorMessage } from "./organize-errors.js";

const error = (code: ConstructorParameters<typeof ApiRequestError>[0], details = {}) =>
  new ApiRequestError(code, "server text that must not show", 409, details);

describe("messages for failed writes", () => {
  it("Given each error code of the server, When translated, Then the owner reads a product sentence and never the code or the server text", () => {
    const cases = [
      error("locked", { targetKind: "subject", targetId: "s1" }),
      error("version_conflict", {
        targetKind: "subject",
        targetId: "s1",
        expectedVersion: 1,
        currentVersion: 2,
      }),
      error("rate_limited", { limit: 60, windowSec: 3600, retryAfterSec: 10 }),
      error("invalid_input"),
      error("undo_blocked", { blockedBy: [] }),
      error("not_found"),
      error("forbidden"),
      error("internal"),
      error(NETWORK_ERROR),
      error("rule_violation", { rule: "group_not_empty" }),
      error("rule_violation", { rule: "something_new" }),
      new Error("boom"),
    ];

    for (const failure of cases) {
      const message = organizeErrorMessage(failure);
      expect(message).not.toMatch(
        /locked|version_conflict|rate_limited|rule_violation|group_not_empty|server text|boom/,
      );
      expect(message.endsWith(".")).toBe(true);
    }
  });

  it("Given rule violations, When translated, Then each rule has its own sentence and an unknown rule gets the general one", () => {
    expect(organizeErrorMessage(error("rule_violation", { rule: "group_not_empty" }))).toContain(
      "ainda tem assuntos",
    );
    expect(organizeErrorMessage(error("rule_violation", { rule: "group_archived" }))).toContain("arquivada");
    expect(organizeErrorMessage(error("rule_violation", { rule: "no_change" }))).toContain("Nada mudou");
    expect(organizeErrorMessage(error("rule_violation", { rule: "something_new" }))).toBe(
      "Esta alteração não é permitida agora.",
    );
  });

  it("Given the codes that mean the screen is out of date, When checked, Then the screen is told to read again", () => {
    expect(leavesScreenStale(error("version_conflict"))).toBe(true);
    expect(leavesScreenStale(error("undo_blocked"))).toBe(true);
    expect(leavesScreenStale(error("internal"))).toBe(false);
    expect(leavesScreenStale(new Error("x"))).toBe(false);
  });
});
