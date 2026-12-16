import { describe, expect, it } from "vitest";
import { findHashTrigger, removeHashTrigger } from "./hash-trigger.js";

describe("findHashTrigger", () => {
  it.each([
    ["#", 1, { start: 0, end: 1, term: "" }],
    ["#ban", 4, { start: 0, end: 4, term: "ban" }],
    ["decida #ban", 11, { start: 7, end: 11, term: "ban" }],
    ["linha um\n#ba", 12, { start: 9, end: 12, term: "ba" }],
    ["#ban para hoje", 4, { start: 0, end: 4, term: "ban" }],
  ])(
    "Given %j with the caret at %i, When the word is read, Then the trigger is %j",
    (text, caret, expected) => {
      expect(findHashTrigger(text, caret)).toEqual(expected);
    },
  );

  it.each([
    ["sem marca", 9],
    ["abc#def", 7],
    ["decida # ban", 12],
    ["#ban ", 5],
    ["", 0],
  ])("Given %j with the caret at %i, When the word is read, Then there is no trigger", (text, caret) => {
    expect(findHashTrigger(text, caret)).toBeNull();
  });

  it("Given a caret outside the text, When read, Then there is no trigger", () => {
    expect(findHashTrigger("#a", 9)).toBeNull();
    expect(findHashTrigger("#a", -1)).toBeNull();
  });
});

describe("removeHashTrigger", () => {
  it("Given a word in the middle, When removed, Then one space is kept and the caret sits where the word was", () => {
    const text = "decida #ban agora";
    const trigger = findHashTrigger(text, 11);
    expect(trigger && removeHashTrigger(text, trigger)).toEqual({ text: "decida agora", caret: 7 });
  });

  it("Given a word at the end, When removed, Then the text before stays", () => {
    const text = "decida #ban";
    const trigger = findHashTrigger(text, 11);
    expect(trigger && removeHashTrigger(text, trigger)).toEqual({ text: "decida ", caret: 7 });
  });

  it("Given a word at the start, When removed, Then the rest stays", () => {
    const text = "#ban agora";
    const trigger = findHashTrigger(text, 4);
    expect(trigger && removeHashTrigger(text, trigger)).toEqual({ text: "agora", caret: 0 });
  });
});
