import { describe, expect, it } from "vitest";
import { buildDialogBody } from "../../../src/agent/human-gate/dialog-text.js";

describe("gate dialog: time in the owner's time zone", () => {
  const at = new Date(Date.parse("2026-11-20T11:59:00Z"));

  it("Given a configured zone, When building the dialog, Then Time is the owner's local clock with offset", () => {
    const body = buildDialogBody("policy.update", {}, "unknown", at, "America/Sao_Paulo");

    expect(body).toContain("Time: 2026-11-20T08:59:00-03:00");
    expect(body).not.toContain("11:59");
  });
});
