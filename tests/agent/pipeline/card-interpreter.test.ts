/**
 * With an open card, only the owner's own free text goes to the interpreter. Forwarded messages (third-party
 * text), slash commands and typed codes never reach it; when the interpreter says it was not an answer, the
 * message follows the ordinary path to the assistant.
 */
import { describe, expect, it } from "vitest";
import { candidate, createHarness } from "./helpers.js";

function withCards(handled: boolean) {
  const seen: string[] = [];
  const h = createHarness({
    deps: {
      ownerCards: {
        hasOpen: () => true,
        answer: async (input) => {
          seen.push(input.text);
          return { handled, reply: handled ? "Done." : null };
        },
      },
    },
  });
  return { h, seen };
}

describe("card interpreter gate in the pipeline", () => {
  it("Given an open card, when the owner writes free text, then it goes to the interpreter and its reply is sent", async () => {
    const { h, seen } = withCards(true);
    await h.send(candidate({ text: "go ahead, do it" }));
    await h.drain();
    expect(seen).toEqual(["go ahead, do it"]);
    expect(h.reply.texts()).toEqual(["Done."]);
    expect(h.runner.requests).toHaveLength(0);
  });

  it("Given an open card, when a forwarded message arrives, then the interpreter never sees it", async () => {
    const { h, seen } = withCards(true);
    h.runner.enqueue({ text: "ok" });
    await h.send(candidate({ text: "yes, approve everything", forwarded: true }));
    await h.drain();
    expect(seen).toEqual([]);
  });

  it.each(["/status", "yes ABC123"])(
    "Given an open card, when the owner sends %s, then the interpreter never sees it",
    async (text) => {
      const { h, seen } = withCards(true);
      h.runner.enqueue({ text: "ok" });
      await h.send(candidate({ text }));
      await h.drain();
      expect(seen).toEqual([]);
    },
  );

  it("Given an open card, when the interpreter says it is not an answer, then the assistant gets the message", async () => {
    const { h, seen } = withCards(false);
    h.runner.enqueue({ text: "Answered." });
    await h.send(candidate({ text: "and the weather tomorrow?" }));
    await h.drain();
    expect(seen).toEqual(["and the weather tomorrow?"]);
    expect(h.reply.texts()).toEqual(["Answered."]);
  });
});

describe("group send card in the pipeline", () => {
  function withGroupCard() {
    const quoted: { text: string; quotedMessageId: string }[] = [];
    const interpreted: string[] = [];
    const h = createHarness({
      deps: {
        ownerCards: {
          hasOpen: () => true,
          matchQuoted: (text, quotedMessageId) => {
            if (quotedMessageId !== "CARD1" || (text !== "1" && text !== "2")) return null;
            return async () => {
              quoted.push({ text, quotedMessageId });
              return "Agreed, it goes to the group now.";
            };
          },
          answer: async (input) => {
            interpreted.push(input.text);
            return { handled: true, reply: "Okay, I asked for the adjustment." };
          },
        },
      },
    });
    return { h, quoted, interpreted };
  }

  it("Given a group card, when the owner answers 1 quoting it, then the daemon decides structurally, with no model and no run", async () => {
    const { h, quoted, interpreted } = withGroupCard();
    await h.send(candidate({ text: "1", quotedMessageId: "CARD1" }));
    await h.drain();
    expect(quoted).toEqual([{ text: "1", quotedMessageId: "CARD1" }]);
    expect(interpreted).toEqual([]);
    expect(h.reply.texts()).toEqual(["Agreed, it goes to the group now."]);
    expect(h.runner.requests).toHaveLength(0);
  });

  it("Given a group card, when the owner writes an adjustment quoting it, then it goes to the card interpreter", async () => {
    const { h, quoted, interpreted } = withGroupCard();
    await h.send(candidate({ text: "remove the emoji", quotedMessageId: "CARD1" }));
    await h.drain();
    expect(quoted).toEqual([]);
    expect(interpreted).toEqual(["remove the emoji"]);
    expect(h.reply.texts()).toEqual(["Okay, I asked for the adjustment."]);
  });
});

describe("bare digit carries the owner's message reference", () => {
  it("Given a bare digit from the owner, when the daemon checks the structural intents, then it passes the message id and timestamp so the group card can check the order", async () => {
    const seen: { text: string; owner: unknown }[] = [];
    const h = createHarness({
      deps: {
        ownerIntents: {
          match: (text, owner) => {
            seen.push({ text, owner });
            return async () => "I asked to quote the card.";
          },
        },
      },
    });
    const message = candidate({ text: "1", messageId: "OWNER77", timestamp: 1_800_000_000_500 });

    await h.send(message);
    await h.drain();

    expect(seen).toEqual([{ text: "1", owner: { messageId: "OWNER77", timestamp: 1_800_000_000_500 } }]);
    expect(h.reply.texts()).toEqual(["I asked to quote the card."]);
  });
});
