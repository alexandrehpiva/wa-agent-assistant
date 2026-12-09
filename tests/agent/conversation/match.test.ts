import { describe, expect, it } from "vitest";
import {
  literalMentions,
  matchSessions,
  partialMention,
  pickOptionDigit,
  type SessionRef,
  unnamedSessionName,
} from "../../../src/agent/conversation/session-match.js";
import {
  containsPhrase,
  containsWordsInOrder,
  isPlainAlias,
  normalizeText,
} from "../../../src/agent/conversation/text.js";

// Name resolution and literal mention without phonetics or language word lists.

const ACME: SessionRef = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Acme project documentation review",
};
const MCP: SessionRef = { id: "22222222-2222-4222-8222-222222222222", name: "MCP for WhatsApp Web" };
const TEST_SESSION: SessionRef = { id: "33333333-3333-4333-8333-333333333333", name: "Sessão de teste" };
const ALL = [MCP, ACME, TEST_SESSION];

describe("normalization (characters only)", () => {
  it("Given accents, case and punctuation, when normalized, then only letters and digits remain", () => {
    expect(normalizeText("Sessão  de TESTE!")).toBe("sessao de teste");
  });

  it("Given a phrase, when looked up, then it must appear as whole words", () => {
    expect(containsPhrase("rode os testes", "teste")).toBe(false);
    expect(containsPhrase("send it to the sessao de teste now", "sessao de teste")).toBe(true);
  });

  it("Given candidate nicknames, when checked, then only the shape counts (length and word count), never the words", () => {
    expect(isPlainAlias("zap")).toBe(true);
    expect(isPlainAlias("confirmo")).toBe(true);
    expect(isPlainAlias("a")).toBe(false);
    expect(isPlainAlias("one two three four five")).toBe(false);
  });
});

describe("matchSessions (names the model passes)", () => {
  it("Given the exact name in any case or accent, when resolved, then it is found", () => {
    expect(matchSessions("mcp for whatsapp web", ALL)).toMatchObject({ status: "found", id: MCP.id });
    expect(matchSessions("sessao de teste", ALL)).toMatchObject({ status: "found", id: TEST_SESSION.id });
  });

  it("Given the full id or an 8-character prefix, when resolved, then it is found", () => {
    expect(matchSessions(MCP.id, ALL)).toMatchObject({ status: "found", id: MCP.id });
    expect(matchSessions("11111111", ALL)).toMatchObject({ status: "found", id: ACME.id });
  });

  it("Given a fragment only one name contains, when resolved, then it is found; a fragment of two names is ambiguous", () => {
    expect(matchSessions("acme", ALL)).toMatchObject({ status: "found", id: ACME.id });
    const two = [MCP, { id: "44444444-4444-4444-8444-444444444444", name: "Wa MCP server" }];
    expect(matchSessions("mcp", two)).toMatchObject({ status: "ambiguous" });
  });

  it("Given a voice spelling (Akme), when resolved, then nothing is guessed (the model passes the right name)", () => {
    expect(matchSessions("Akme", ALL)).toEqual({ status: "none" });
  });

  it("Given a nickname, when resolved, then it is found through the alias lookup", () => {
    expect(matchSessions("zap", ALL, (a) => (a === "zap" ? [MCP.id] : []))).toMatchObject({ id: MCP.id });
  });
});

describe("literalMentions (what the owner wrote)", () => {
  it("Given the full name inside a long message, when scanned, then only that session is mentioned", () => {
    const text =
      "I looked at everything and there is a problem. Send all of this to the MCP for WhatsApp Web, please";
    expect(literalMentions(text, ALL)).toEqual([MCP]);
  });

  it("Given a message with words but no session name, when scanned, then nothing is mentioned (no stray-word match)", () => {
    expect(literalMentions("Not just the last one. No, ask her to run the tests", ALL)).toEqual([]);
  });

  it("Given two names written, when scanned, then both are mentioned", () => {
    expect(
      literalMentions("I did it in the sessão de teste, now send it to MCP for WhatsApp Web", ALL),
    ).toEqual([MCP, TEST_SESSION]);
  });

  it("Given the id prefix or a nickname, when scanned, then the session is mentioned", () => {
    expect(literalMentions("look at 22222222 there", ALL)).toEqual([MCP]);
    expect(literalMentions("send it to zap", ALL, (id) => (id === MCP.id ? ["zap"] : []))).toEqual([MCP]);
  });
});

describe("partial names written by the owner", () => {
  it("Given a run of at least two whole words and ten characters of one name only, when scanned, then that session is mentioned", () => {
    expect(partialMention("session mcp for WhatsApp", ALL)).toEqual(MCP);
    expect(literalMentions("send it to session MCP for whatsapp, please", ALL)).toEqual([MCP]);
    expect(literalMentions("review the project documentation again", ALL)).toEqual([ACME]);
  });

  it("Given a fragment shorter than the minimum, a single word or a piece of a word, when scanned, then nothing counts", () => {
    expect(partialMention("send it to session mcp for", ALL)).toBeNull(); // "mcp for" has 7 characters
    expect(partialMention("send it to acme", ALL)).toBeNull(); // a single word
    expect(partialMention("send it to mcp for whatsappweb", ALL)).toBeNull(); // a piece of a word
  });

  it("Given the fragment is also inside the name of another active session, or two sessions have fragments, when scanned, then nothing counts (the daemon asks with the card)", () => {
    const cli: SessionRef = { id: "44444444-4444-4444-8444-444444444444", name: "MCP for WhatsApp CLI" };
    expect(partialMention("session mcp for whatsapp", [MCP, cli])).toBeNull();
    expect(literalMentions("session mcp for whatsapp", [MCP, cli, ACME])).toEqual([]);
    const both = "mcp for whatsapp and project documentation";
    expect(partialMention(both, ALL)).toBeNull();
  });

  it('Given the word "session" in the owner\'s text, when a session has no title, then its name carries the id prefix and never matches the word', () => {
    const untitled: SessionRef = {
      id: "66666666-6666-4666-8666-666666666666",
      name: unnamedSessionName("66666666-6666-4666-8666-666666666666"),
    };
    expect(untitled.name).toBe("unnamed (66666666)");
    expect(literalMentions("session mcp for WhatsApp", [untitled, MCP, ACME])).toEqual([MCP]);
  });
});

// A transcribed voice note. Synthetic catalog with the names shown on the card and a fifth session that also has
// "WhatsApp Web" in its name.
const MULTI_MAC: SessionRef = {
  id: "a1111111-1111-4111-8111-111111111111",
  name: "Multi-Mac sync infrastructure study",
};
const AGENDA: SessionRef = { id: "a2222222-2222-4222-8222-222222222222", name: "Personal calendar agent" };
const ACME_ARCH: SessionRef = {
  id: "a3333333-3333-4333-8333-333333333333",
  name: "Project architecture Acme",
};
const PASTA_WA: SessionRef = {
  id: "a5555555-5555-4555-8555-555555555555",
  name: "Folder analysis WhatsApp Web",
};
const CARD = [MULTI_MAC, AGENDA, ACME_ARCH, MCP];
const CATALOG = [...CARD, PASTA_WA];
const VOICE =
  "Send this message now to the MCP, for the WhatsApp Web. Since we can now wake the sessions up, " +
  "could we update the watches? ... Send this to the session MCP for the WhatsApp Web.";

describe("words in order with a gap", () => {
  it("Given a phrase, when the text has its words in order with at most one other word between two of them, then it is found", () => {
    expect(containsWordsInOrder("session mcp for the whatsapp web", "mcp for whatsapp web", 1)).toBe(true);
    expect(containsWordsInOrder("mcp for whatsapp web", "mcp for whatsapp web", 1)).toBe(true);
  });

  it("Given two words in between, words out of order or a piece of a word, when looked up, then it is not found", () => {
    expect(containsWordsInOrder("mcp for the new whatsapp web", "mcp for whatsapp web", 1)).toBe(false);
    expect(containsWordsInOrder("for mcp whatsapp web", "mcp for whatsapp web", 1)).toBe(false);
    expect(containsWordsInOrder("mcp for the whatsappweb", "mcp for whatsapp web", 1)).toBe(false);
  });

  it("Given a repeated word whose first occurrence leads nowhere, when looked up, then the later one is tried", () => {
    expect(containsWordsInOrder("a b b x c", "a b c", 1)).toBe(true);
    expect(containsWordsInOrder("a x b y z c", "a b c", 1)).toBe(false);
  });

  it("Given a gap of zero, when looked up, then it is the same as a contiguous phrase", () => {
    expect(containsWordsInOrder("mcp for the whatsapp web", "mcp for whatsapp web", 0)).toBe(false);
    expect(containsWordsInOrder("send it to mcp for whatsapp web", "mcp for whatsapp web", 0)).toBe(true);
  });
});

describe("full name with one word in between, transcribed voice", () => {
  it('Given a voice note and a second session with "WhatsApp Web", when scanned, then only "MCP for WhatsApp Web" is mentioned', () => {
    // Without the gap allowance this was []: "whatsapp web" is in two sessions and "for the" broke "mcp for whatsapp".
    expect(literalMentions(VOICE, CATALOG)).toEqual([MCP]);
  });

  it.each([
    "send it to session MCP: for the WhatsApp Web",
    "send it to session MCP, for the WhatsApp Web.",
    "send this to the MCP. For the WhatsApp Web!",
    "Send this to the session MCP for the WhatsApp, Web.",
    "send it to MCP for WhatsApp-Web: now",
  ])(
    "Given punctuation inside or around the name (%j), when scanned, then the session is mentioned",
    (text) => {
      expect(literalMentions(text, CATALOG)).toEqual([MCP]);
    },
  );

  it('Given the card catalog only, when the owner wrote "WhatsApp Web", then that exclusive run of two words already names the session', () => {
    expect(literalMentions("send it to WhatsApp Web", CARD)).toEqual([MCP]);
    expect(literalMentions("send it to WhatsApp Web", CATALOG)).toEqual([]);
  });

  it("Given another session whose name holds the same name with the same gap, when scanned, then neither is taken from the spaced form", () => {
    const review: SessionRef = {
      id: "a6666666-6666-4666-8666-666666666666",
      name: "Review MCP for WhatsApp Web",
    };
    expect(literalMentions(VOICE, [...CATALOG, review])).toEqual([]);
  });

  it("Given two words between the name's words, or the name's words out of order, when scanned, then nothing is mentioned", () => {
    expect(literalMentions("send it to MCP for the new WhatsApp Web", CATALOG)).toEqual([]);
    expect(literalMentions("send the WhatsApp Web to the MCP", CATALOG)).toEqual([]);
  });

  it("Given a name shorter than ten characters or a session with no name, when the owner writes its words spaced, then nothing is mentioned", () => {
    const short: SessionRef = { id: "a7777777-7777-4777-8777-777777777777", name: "Bug fix" };
    const untitled: SessionRef = {
      id: "a8888888-8888-4888-8888-888888888888",
      name: unnamedSessionName("a8888888-8888-4888-8888-888888888888"),
    };
    expect(literalMentions("fix the bug of the fix", [short, ...CATALOG])).toEqual([]);
    expect(literalMentions("send it to the session without a name", [untitled, ...CATALOG])).toEqual([]);
  });
});

describe("pickOptionDigit (card answers)", () => {
  it.each([
    ["2", ACME],
    [" 1. ", MCP],
  ])("Given %j, when picked, then the option is chosen", (text, expected) => {
    expect(pickOptionDigit(text, [MCP, ACME])).toEqual(expected);
  });

  it.each(["yes", "a 2", "option 2", "the second", "9", "2 and 3"])(
    "Given %j, when picked, then nothing is chosen",
    (text) => {
      expect(pickOptionDigit(text, [MCP, ACME])).toBeNull();
    },
  );
});
