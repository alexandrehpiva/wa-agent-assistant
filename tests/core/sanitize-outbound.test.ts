import { describe, expect, it } from "vitest";
import { placeholderNoticeTexts } from "../../src/agent/approvals/notice-texts.js";
import { PROMPT_TEMPLATES, REVIVAL_LAUNCH_FAILED_TEXTS } from "../../src/agent/approvals/prompts.js";
import { sanitizeOutboundText } from "../../src/core/sanitize-outbound.js";
import { RESTART_TEXT_SITUATIONS, renderRestartText } from "../../src/ops/daemon-restart.js";
import { CODE_TEXT_SITUATIONS, PlaceholderCodeTexts } from "../../src/secrets/code-texts.js";
import { OWNER_TEXTS } from "../../src/sessions/delegation-manager.js";
import { EMPTY_LIST_TEXTS, NOTHING_TO_REVOKE_TEXTS, OWN_TEXTS } from "../../src/unlock/chat-grant.js";
import { describeUnlockedThing } from "../../src/unlock/marker.js";

/** Characters banned from text addressed to the owner (robot, guillemets and curly quotes, dashes, invisibles). */
const BANNED_CHARS =
  // biome-ignore lint/suspicious/noMisleadingCharacterClass: the set includes variation selectors on purpose
  /[\u{1f916}«»“”„‘’—–…\u200B-\u200D\u2060\uFEFF\u202F\u00AD\uFE00-\uFE0F\u{e0000}-\u{e007f}]/u;

describe("sanitizeOutboundText", () => {
  it("Given robot, guillemets, curly quotes, dashes and ellipsis, when sanitizing, then plain characters come out", () => {
    expect(sanitizeOutboundText("\u{1f916} Hi, the session «radar» said “ok” — and done…")).toBe(
      'Hi, the session "radar" said "ok", and done...',
    );
    expect(sanitizeOutboundText("10–20 items, it’s")).toBe("10-20 items, it's");
  });

  it("Given invisible characters, when sanitizing, then they are removed or turned into a plain space", () => {
    expect(sanitizeOutboundText("a\u200Bb\u200C\u200D\u2060\uFEFFc\u00AD\uFE0F")).toBe("abc");
    expect(sanitizeOutboundText("1\u202F000")).toBe("1 000");
    expect(sanitizeOutboundText("x\u{e0041}y")).toBe("xy");
  });

  it("Given an already clean text, when sanitizing twice, then nothing changes (idempotent)", () => {
    const dirty = "\u{1f916} «x» — y… “z”";
    const once = sanitizeOutboundText(dirty);
    expect(sanitizeOutboundText(once)).toBe(once);
  });

  it("Given a fenced code block, when sanitizing, then the block is kept and the prose around it is cleaned", () => {
    const text = "see «this»:\n```\nconst a = “b”;\n```\nend…";
    expect(sanitizeOutboundText(text)).toBe('see "this":\n```\nconst a = “b”;\n```\nend...');
  });
});

describe("owner-facing template pools", () => {
  const codeTexts = new PlaceholderCodeTexts();
  const pools: [string, string[]][] = [
    ["PROMPT_TEMPLATES", Object.values(PROMPT_TEMPLATES).flat()],
    ["REVIVAL_LAUNCH_FAILED_TEXTS", [...REVIVAL_LAUNCH_FAILED_TEXTS]],
    ["OWN_TEXTS", Object.values(OWN_TEXTS).flat()],
    ["EMPTY_LIST_TEXTS", [...EMPTY_LIST_TEXTS]],
    ["NOTHING_TO_REVOKE_TEXTS", [...NOTHING_TO_REVOKE_TEXTS]],
    [
      "daemon restart",
      RESTART_TEXT_SITUATIONS.flatMap((s) =>
        Array.from({ length: 12 }, (_, i) => renderRestartText(s, `req-${i}`)),
      ),
    ],
    [
      "code texts",
      CODE_TEXT_SITUATIONS.flatMap((s) =>
        Array.from({ length: 12 }, (_, i) =>
          codeTexts.render(s, { requestId: `r${i}`, action: "liberar", attemptsLeft: 2, lockMinutes: 5 }),
        ),
      ),
    ],
    [
      "delegation OWNER_TEXTS",
      [
        OWNER_TEXTS.awaitingHandoff("my-project"),
        OWNER_TEXTS.liveOverrideRisk(),
        OWNER_TEXTS.headsUp("my-project"),
        OWNER_TEXTS.handBack("11111111-2222-3333-4444-555555555555"),
        OWNER_TEXTS.runOutput("my-project", 0.5, "11111111-2222-3333-4444-555555555555"),
        OWNER_TEXTS.failedBudget("my-project", 1, 1),
        OWNER_TEXTS.failedTurns("my-project", 10),
        OWNER_TEXTS.failedCancelled("my-project"),
        OWNER_TEXTS.failedGeneric("my-project", "x"),
        OWNER_TEXTS.lostHandoff("my-project"),
        OWNER_TEXTS.stuck("my-project", 12),
      ],
    ],
    [
      "unlock marker",
      ["session", "routine"].map(
        (kind) =>
          describeUnlockedThing({ kind: kind as "session", id: "abc12345", name: "my-project" }).plain,
      ),
    ],
  ];

  for (const [name, texts] of pools) {
    it(`Given the ${name} pool, when scanned, then no banned character appears and it is not empty`, () => {
      expect(texts.length).toBeGreaterThan(0);
      for (const text of texts) expect(BANNED_CHARS.test(text), text).toBe(false);
    });
  }

  it("Given the placeholder notices, when rendered, then no banned character appears", () => {
    const out = [
      placeholderNoticeTexts.lateReply({
        verb: "yes",
        end: "expired",
        elapsedMs: 3_600_000,
        summary: "x y z",
      }),
      placeholderNoticeTexts.lateReply({ verb: "no", end: "expired", elapsedMs: 0, summary: "" }),
    ];
    for (const text of out) expect(BANNED_CHARS.test(text), text).toBe(false);
  });
});

describe("sanitizeOutboundText: meaning is preserved (security review B)", () => {
  it("Given time and price ranges with an en dash, when sanitizing, then they stay ranges", () => {
    expect(sanitizeOutboundText("meeting 09:00 – 10:00")).toBe("meeting 09:00 - 10:00");
    expect(sanitizeOutboundText("costs $10 – 20")).toBe("costs $10 - 20");
    expect(sanitizeOutboundText("from 10–20 items")).toBe("from 10-20 items");
  });

  it("Given a dash between two words, when sanitizing, then it becomes a comma", () => {
    expect(sanitizeOutboundText("did it all — and done")).toBe("did it all, and done");
  });

  it("Given inline code and URLs, when sanitizing, then they are kept as they are", () => {
    const text = "run `a — b “c”` and open https://example.com/a–b?x=… now…";
    expect(sanitizeOutboundText(text)).toBe("run `a — b “c”` and open https://example.com/a–b?x=… now...");
  });

  it("Given valid emoji ZWJ sequences and keycaps, when sanitizing, then they survive", () => {
    const family = "\u{1f469}\u200D\u{1f4bb}";
    const heart = "❤\uFE0F";
    const keycap = "1\uFE0F\u20E3";
    expect(sanitizeOutboundText(`${family} ${heart} ${keycap}`)).toBe(`${family} ${heart} ${keycap}`);
  });

  it("Given stray ZWJ and variation selectors, when sanitizing, then they are removed", () => {
    expect(sanitizeOutboundText("a\u200Db\uFE0Fc 1\uFE0F")).toBe("abc 1");
  });

  it("Given bidi controls and tag characters, when sanitizing, then they go even inside code and URLs", () => {
    expect(sanitizeOutboundText("a\u202Eb\u2066c\u200Ed\u200F")).toBe("abcd");
    expect(sanitizeOutboundText("```\nx\u202Ey\n```")).toBe("```\nxy\n```");
    expect(sanitizeOutboundText("`x\u2067y` https://e.com/\u{e0041}z")).toBe("`xy` https://e.com/z");
  });

  it("Given the new rules, when sanitizing twice, then nothing changes", () => {
    const dirty = "09:00 – 10:00 — ok `x\u202E` \u{1f469}\u200D\u{1f4bb} a\u200Db";
    const once = sanitizeOutboundText(dirty);
    expect(sanitizeOutboundText(once)).toBe(once);
  });
});
