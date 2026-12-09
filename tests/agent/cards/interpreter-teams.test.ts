/**
 * Teams reply card in the card interpreter: yes, no or adjust (with the owner's whole text, when he wrote one), and
 * the prompt for WhatsApp cards without any new line.
 */
import { describe, expect, it } from "vitest";
import { buildCardPrompt, type CardBrief, parseCardVerdict } from "../../../src/agent/cards/interpreter.js";

const TEAMS: CardBrief = { id: "t1a2b3c4d", kind: "teams_reply" };
const GROUP_SEND: CardBrief = { id: "g-1", kind: "group_send" };
const APPROVAL: CardBrief = { id: "ap-1", kind: "approval" };

describe("teams_reply card in the card interpreter", () => {
  it.each([
    ['{"card":"t1a2b3c4d","choice":"yes"}', { kind: "yes" }],
    ['{"card":"t1a2b3c4d","choice":"no"}', { kind: "no" }],
    ['{"card":"t1a2b3c4d","choice":"adjust"}', { kind: "adjust" }],
    [
      '{"card":"t1a2b3c4d","choice":"adjust","text":"Hi, confirmed."}',
      { kind: "adjust", text: "Hi, confirmed." },
    ],
    ['{"card":"t1a2b3c4d","choice":"adjust","text":"  "}', { kind: "adjust" }],
  ])("given an open Teams card, when the model answers %s, then that is the verdict", (raw, choice) => {
    expect(parseCardVerdict(raw, [TEAMS])).toEqual({ kind: "answer", card: TEAMS, choice });
  });

  it("given a Teams card, when the model answers picks, then nothing is decided", () => {
    expect(parseCardVerdict('{"card":"t1a2b3c4d","choice":"picks","picks":[1]}', [TEAMS])).toEqual({
      kind: "none",
    });
  });

  it("given a group send card, when the model adds a text to adjust, then the group verdict stays as before (no text)", () => {
    expect(parseCardVerdict('{"card":"g-1","choice":"adjust","text":"x"}', [GROUP_SEND])).toEqual({
      kind: "answer",
      card: GROUP_SEND,
      choice: { kind: "adjust" },
    });
  });

  it("given a Teams card open, when the prompt is built, then it explains adjust and the copied text, and never carries the draft", () => {
    const prompt = buildCardPrompt("change 10am to 11am", [TEAMS]);
    expect(prompt).toContain('card "t1a2b3c4d"');
    expect(prompt).toContain("Microsoft Teams");
    expect(prompt).toContain('"choice":"adjust","text"');
  });

  it("given a Teams card open, when the prompt is built, then no line limits adjust to group_send cards", () => {
    const prompt = buildCardPrompt("change 10am to 11am", [TEAMS]);
    expect(prompt).not.toContain("(only for a group_send card)");
    expect(prompt).toContain("(only for a group_send or teams_reply card)");
  });

  it("given only WhatsApp cards, when the prompt is built, then it has no Teams line", () => {
    const prompt = buildCardPrompt("ok", [APPROVAL, GROUP_SEND]);
    expect(prompt).not.toContain("teams_reply");
    expect(prompt).not.toContain("Teams");
    expect(prompt).toContain('{"card":"<card id>","choice":"adjust"} (only for a group_send card)');
  });
});
