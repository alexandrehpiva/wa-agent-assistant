import { describe, expect, it } from "vitest";
import { overlapAndGap } from "../../src/organize/activity.js";
import { jaccard, titleTokens } from "../../src/organize/tokens.js";

describe("titleTokens", () => {
  it("Given a title with accents, case and punctuation, When tokenized, Then it is lower case, plain, split and short tokens are dropped", () => {
    expect([...titleTokens("Chamados de Produção - Atlas (v2)")].sort()).toEqual([
      "atlas",
      "chamados",
      "producao",
    ]);
  });

  it("Given an empty or all-short title, When tokenized, Then no tokens", () => {
    expect(titleTokens("de o a").size).toBe(0);
    expect(titleTokens("").size).toBe(0);
  });
});

describe("jaccard", () => {
  it("Given overlapping sets, When compared, Then shared over union", () => {
    expect(jaccard(new Set(["a", "b"]), new Set(["b", "c"]))).toBeCloseTo(1 / 3, 10);
    expect(jaccard(new Set(["a"]), new Set(["a"]))).toBe(1);
    expect(jaccard(new Set(), new Set())).toBe(0);
    expect(jaccard(new Set(["a"]), new Set(["b"]))).toBe(0);
  });
});

describe("overlapAndGap", () => {
  it("Given overlapping, touching and disjoint periods, When measured, Then overlap and gap are 0 where they must be", () => {
    expect(overlapAndGap({ first: 100, last: 300 }, { first: 250, last: 400 })).toEqual({
      activityOverlapMs: 50,
      gapMs: 0,
    });
    expect(overlapAndGap({ first: 100, last: 200 }, { first: 200, last: 300 })).toEqual({
      activityOverlapMs: 0,
      gapMs: 0,
    });
    expect(overlapAndGap({ first: 100, last: 200 }, { first: 500, last: 600 })).toEqual({
      activityOverlapMs: 0,
      gapMs: 300,
    });
  });
});
