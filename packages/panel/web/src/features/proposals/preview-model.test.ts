import { describe, expect, it } from "vitest";
import { previewOf, reorganizeSteps } from "./fixtures.js";
import { alignPreview, verdictOf } from "./preview-model.js";

describe("lining the preview up with the steps", () => {
  it("Given a preview that lists every step, When aligned, Then each step is found by its own position", () => {
    const preview = previewOf(
      reorganizeSteps,
      { 2: "refused" },
      { 2: { code: "rule_violation", details: {} } },
    );

    const aligned = alignPreview(preview, reorganizeSteps.length, new Set());

    expect(aligned.get(2)?.status).toBe("refused");
    expect(aligned.get(0)?.status).toBe("would_apply");
  });

  it("Given a preview that lists only the steps that stayed in, When aligned, Then its entries go back to the positions of those steps", () => {
    const stayed = reorganizeSteps.slice(1);
    const preview = previewOf(stayed, { 0: "refused" }, { 0: { code: "rule_violation", details: {} } });

    const aligned = alignPreview(preview, reorganizeSteps.length, new Set([0]));

    expect(aligned.get(1)?.status).toBe("refused");
    expect(aligned.has(0)).toBe(false);
  });
});

describe("what a step of the preview means", () => {
  const refused = (code: string) =>
    previewOf(reorganizeSteps, { 0: "refused" }, { 0: { code, details: {} } }).steps[0];
  const skipped = previewOf(reorganizeSteps, { 0: "skipped" }).steps[0];

  it("Given a refusal for a lock, When read, Then it is only a mark", () => {
    expect(verdictOf(refused("locked"), false)).toEqual({ invalid: null, lockMark: true });
  });

  it("Given any other refusal, When read, Then the step is invalid", () => {
    expect(verdictOf(refused("rule_violation"), true).invalid).not.toBeNull();
  });

  it("Given a skipped step, When read, Then it is invalid only in a preview made just now", () => {
    expect(verdictOf(skipped, true).invalid).not.toBeNull();
    expect(verdictOf(skipped, false).invalid).toBeNull();
  });

  it("Given a step the preview does not mention, When read, Then it is fine", () => {
    expect(verdictOf(undefined, true)).toEqual({ invalid: null, lockMark: false });
  });
});
