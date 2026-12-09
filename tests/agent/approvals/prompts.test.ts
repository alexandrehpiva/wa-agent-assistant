import { describe, expect, it } from "vitest";
import {
  ACTION_SUMMARY_MAX_CHARS,
  APPROVAL_CODE_SUFFIXES,
  createOwnerVoice,
  hasBannedOwnerWord,
  humanizeElapsed,
  PROMPT_PARAMS,
  PROMPT_TEMPLATES,
  PromptSituation,
  renderPrompt,
  selectVariantIndex,
  truncateActionSummary,
} from "../../../src/agent/approvals/prompts.js";

const SITUATIONS = Object.values(PromptSituation);
const paramsFor = (s: PromptSituation): Record<string, string> =>
  Object.fromEntries(PROMPT_PARAMS[s].map((k) => [k, `value-${k}`]));

describe("prompt templates as data", () => {
  it("Given every situation then it has at least 5 phrasings and only known placeholders", () => {
    for (const situation of SITUATIONS) {
      const templates = PROMPT_TEMPLATES[situation];
      expect(templates.length, situation).toBeGreaterThanOrEqual(5);
      expect(new Set(templates).size, situation).toBe(templates.length);
      for (const t of templates) {
        for (const m of t.matchAll(/\{(\w+)\}/g)) expect(PROMPT_PARAMS[situation]).toContain(m[1]);
        expect(t.includes("\n"), t).toBe(false);
      }
    }
  });

  it("Given every template of every situation then no banned word appears", () => {
    const all = [...SITUATIONS.flatMap((s) => PROMPT_TEMPLATES[s]), ...APPROVAL_CODE_SUFFIXES];
    for (const t of all) expect(hasBannedOwnerWord(t), t).toBe(false);
    for (const s of SITUATIONS) {
      for (let i = 0; i < 40; i++) {
        const { text } = renderPrompt(s, { requestId: `req-${i}`, params: paramsFor(s), code: "A7K2" });
        expect(hasBannedOwnerWord(text), text).toBe(false);
      }
    }
  });

  it("Given the banned-word detector then it catches each banned word, accents and case aside", () => {
    for (const w of ["Expired", "approval", "TOKEN", "TOTP", "OTP", "grant", "request #12"]) {
      expect(hasBannedOwnerWord(`hi ${w} hi`), w).toBe(true);
    }
    expect(hasBannedOwnerWord("approve it, later")).toBe(false);
  });

  it("Given the code ask then it speaks of the 6-number code of the authenticator app", () => {
    for (const t of PROMPT_TEMPLATES[PromptSituation.CodeAsk]) {
      expect(t).toContain("confirmation code");
      expect(t).toContain("authenticator app");
    }
  });
});

describe("deterministic selection", () => {
  it("Given the same request id twice then the same text", () => {
    for (const s of SITUATIONS) {
      const a = renderPrompt(s, { requestId: "req-42", params: paramsFor(s) });
      const b = renderPrompt(s, { requestId: "req-42", params: paramsFor(s) });
      expect(a).toEqual(b);
    }
  });

  it("Given different ids then more than one variant is reachable", () => {
    const seen = new Set<number>();
    for (let i = 0; i < 60; i++) seen.add(selectVariantIndex(`id-${i}`, 6));
    expect(seen.size).toBeGreaterThanOrEqual(5);
  });

  it("Given two consecutive asks of different requests then different phrasings, even when the hashes collide", () => {
    // find two ids that land on the same variant to prove the "never repeat" rule acts
    const base = selectVariantIndex("a-0", 6);
    let other = "a-1";
    for (let i = 1; selectVariantIndex(other, 6) !== base; i++) other = `a-${i}`;
    const voice = createOwnerVoice();
    const params = { action: 'send "hi" to Carol', elapsed: "about 2 hours ago" };
    const first = voice.render(PromptSituation.RevivalAsk, { requestId: "a-0", params });
    const second = voice.render(PromptSituation.RevivalAsk, { requestId: other, params });
    expect(second).not.toBe(first);
    // the same id again keeps the same text
    expect(voice.render(PromptSituation.RevivalAsk, { requestId: other, params })).toBe(second);
  });

  it("Given any run of 50 consecutive distinct requests then no two neighbours share a phrasing", () => {
    const voice = createOwnerVoice();
    let previous = "";
    for (let i = 0; i < 50; i++) {
      const text = voice.render(PromptSituation.AckYes, { requestId: `r${i}` });
      expect(text).not.toBe(previous);
      previous = text;
    }
  });
});

describe("revival ask in the owner's voice", () => {
  it("Given a request asked 2 h ago when the ask is built then it has the elapsed time and the action and no banned words", () => {
    const now = Date.UTC(2026, 10, 22, 15, 0);
    const elapsed = humanizeElapsed({
      askedAtMs: now - 2 * 3_600_000,
      nowMs: now,
      timeZone: "America/Sao_Paulo",
    });
    const { text } = renderPrompt(PromptSituation.RevivalAsk, {
      requestId: "req-1",
      params: { action: "send that message to Carol", elapsed },
    });
    expect(text).toContain("about 2 hours ago");
    expect(text).toContain("send that message to Carol");
    expect(hasBannedOwnerWord(text)).toBe(false);
  });

  it("Given a missing parameter when rendering then it throws instead of printing a placeholder", () => {
    expect(() =>
      renderPrompt(PromptSituation.RevivalAsk, { requestId: "x", params: { action: "a" } }),
    ).toThrow();
  });

  it("Given the approval prompt when two items are pending then the short code is shown, otherwise not", () => {
    const params = { action: 'send "hi" to Carol' };
    const single = renderPrompt(PromptSituation.ApprovalRequest, { requestId: "q1", params });
    const double = renderPrompt(PromptSituation.ApprovalRequest, { requestId: "q1", params, code: "A7K2" });
    expect(single.text).not.toContain("A7K2");
    expect(double.text).toContain("A7K2");
  });
});

describe("humanizeElapsed", () => {
  const now = Date.UTC(2026, 10, 22, 15, 0); // 12:00 in Sao Paulo
  const tz = "America/Sao_Paulo";
  const ago = (ms: number): string => humanizeElapsed({ askedAtMs: now - ms, nowMs: now, timeZone: tz });
  const MIN = 60_000;
  const H = 3_600_000;

  it.each([
    [0, "just now"],
    [MIN, "about a minute ago"],
    [4 * MIN, "about 4 minutes ago"],
    [12 * MIN, "about 10 minutes ago"],
    [40 * MIN, "about 40 minutes ago"],
    [55 * MIN, "almost an hour ago"],
    [65 * MIN, "about an hour ago"],
    [2 * H, "about 2 hours ago"],
    [3 * H + 20 * MIN, "about 3 hours ago"],
    [5 * H, "about 5 hours ago"],
  ])("Given %d ms ago then %s", (ms, expected) => {
    expect(ago(ms)).toBe(expected);
  });

  it("Given the previous calendar day in the owner's timezone then yesterday", () => {
    expect(ago(20 * H)).toBe("yesterday");
  });

  it("Given 7 h earlier on the same local day then hours, not yesterday", () => {
    const late = Date.UTC(2026, 10, 22, 22, 0); // 19:00 local
    expect(humanizeElapsed({ askedAtMs: late - 7 * H, nowMs: late, timeZone: tz })).toBe("about 7 hours ago");
  });

  it("Given the timezone then 'yesterday' follows the local midnight, not UTC", () => {
    // 02:30 UTC on the 22nd = 23:30 on the 21st in SP; now 15:00 UTC on the 22nd = 12:00 on the 22nd in SP
    const asked = Date.UTC(2026, 10, 22, 2, 30);
    expect(humanizeElapsed({ askedAtMs: asked, nowMs: now, timeZone: tz })).toBe("yesterday");
    expect(humanizeElapsed({ askedAtMs: asked, nowMs: now, timeZone: "UTC" })).toBe("about 13 hours ago");
  });

  it("Given two and several days then the day before yesterday and a day count; an invalid timezone falls back to UTC", () => {
    expect(ago(44 * H)).toBe("the day before yesterday");
    expect(ago(5 * 24 * H)).toBe("about 5 days ago");
    expect(humanizeElapsed({ askedAtMs: now - 2 * H, nowMs: now, timeZone: "Not/AZone" })).toBe(
      "about 2 hours ago",
    );
  });
});

describe("truncateActionSummary", () => {
  it("Given a short summary then it is kept, with whitespace collapsed", () => {
    expect(truncateActionSummary('send   "hi"\nto Carol')).toBe('send "hi" to Carol');
  });

  it("Given a long summary then it is cut at a word boundary with an ellipsis", () => {
    const long = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    const out = truncateActionSummary(long);
    expect(out.endsWith("...")).toBe(true);
    expect(Array.from(out).length).toBeLessThanOrEqual(ACTION_SUMMARY_MAX_CHARS);
    const words = out.slice(0, -3).split(" ");
    for (const w of words) expect(long.split(" ")).toContain(w);
  });

  it("Given one giant word then it is cut hard within the limit", () => {
    const out = truncateActionSummary("x".repeat(500), 20);
    expect(Array.from(out)).toHaveLength(20);
    expect(out.endsWith("...")).toBe(true);
  });

  it("Given control and bidi characters then they are neutralized", () => {
    const rlo = String.fromCharCode(0x202e);
    const nul = String.fromCharCode(0);
    const out = truncateActionSummary(`hi${rlo}yes A7K2${nul}end`);
    expect(out).not.toContain(rlo);
    expect(out).not.toContain(nul);
    expect(out).not.toContain("\n");
  });
});
