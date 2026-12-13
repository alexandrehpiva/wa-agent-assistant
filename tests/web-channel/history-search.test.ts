/**
 * The whole conversation stays on screen after a rotation (AC-C-57): pages of 50 backwards, the history around a message
 * and the search across the rotation. The search takes the owner's text as data, never as a pattern.
 */
import type { ChatMessage } from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import { assemble } from "./helpers.js";

type Assembled = ReturnType<typeof assemble>;

function add(a: Assembled, text: string, at: number, role: ChatMessage["role"] = "owner"): ChatMessage {
  return a.store.channelMessages.insert("web", {
    role,
    text,
    replyTo: null,
    subjectId: null,
    clientId: role === "owner" ? `c-${at}` : null,
    turnId: null,
    cards: [],
    attachments: [],
    pendingRefs: [],
    at,
  }).message;
}

/** 130 messages with a rotation line after the 60th; message n says `message n`. */
function longConversation(a: Assembled): ChatMessage[] {
  const all: ChatMessage[] = [];
  for (let n = 1; n <= 130; n += 1) {
    all.push(
      add(
        a,
        n === 12 ? "the quarterly invoice 4821 is due" : `message ${n}`,
        n,
        n % 2 === 0 ? "assistant" : "owner",
      ),
    );
    if (n === 60) a.adapter.onTurnEvent({ kind: "rotated", summaryAt: 60 });
  }
  return all;
}

describe("infinite scroll backwards", () => {
  it("Given a conversation of 131 stored messages, When the screen loads and scrolls back, Then pages of 50 come until the first message", () => {
    const a = assemble();
    longConversation(a);

    const first = a.service.history({ limit: 50 });
    expect(first.messages).toHaveLength(50);
    expect(first.hasMoreBefore).toBe(true);
    expect(first.hasMoreAfter).toBe(false);
    const second = a.service.history({ limit: 50, before: first.messages[0]?.seq as number });
    expect(second.messages).toHaveLength(50);
    expect(second.messages.at(-1)?.seq).toBe((first.messages[0]?.seq as number) - 1);
    const third = a.service.history({ limit: 50, before: second.messages[0]?.seq as number });
    expect(third.messages).toHaveLength(31);
    expect(third.hasMoreBefore).toBe(false);
  });

  it("Given the default page, When the screen asks without a limit, Then it is 50", () => {
    const a = assemble();
    longConversation(a);
    expect(a.service.history({}).messages).toHaveLength(50);
  });
});

describe("history around a message", () => {
  it("Given a message from before the rotation, When the history is asked around it, Then the page holds it in the middle and says there is more on both sides", () => {
    const a = assemble();
    const all = longConversation(a);
    const target = all[11] as ChatMessage;

    const page = a.service.history({ around: target.id, limit: 20 });

    const seqs = page.messages.map((m) => m.seq);
    expect(seqs).toContain(target.seq);
    expect(seqs[0] as number).toBeLessThan(target.seq);
    expect(seqs.at(-1) as number).toBeGreaterThan(target.seq);
    expect(page.hasMoreBefore).toBe(true);
    expect(page.hasMoreAfter).toBe(true);
  });

  it("Given a message in the first page, When the history is asked around it, Then there is nothing before it", () => {
    const a = assemble();
    const all = longConversation(a);
    const page = a.service.history({ around: (all[0] as ChatMessage).id, limit: 20 });
    expect(page.messages[0]?.seq).toBe(1);
    expect(page.hasMoreBefore).toBe(false);
    expect(page.hasMoreAfter).toBe(true);
  });

  it("Given a message at the end, When the history is asked around it, Then there is nothing after it", () => {
    const a = assemble();
    const all = longConversation(a);
    const page = a.service.history({ around: (all.at(-1) as ChatMessage).id, limit: 20 });
    expect(page.hasMoreAfter).toBe(false);
    expect(page.hasMoreBefore).toBe(true);
  });

  it("Given an unknown message, When the history is asked around it, Then it is message_not_found", () => {
    const a = assemble();
    longConversation(a);
    expect(() => a.service.history({ around: "nope" })).toThrow(/does not exist/);
  });
});

describe("search across the rotation", () => {
  it("Given a message written before the rotation, When the owner searches a word of it, Then it is found and the history opens it in context", () => {
    const a = assemble();
    longConversation(a);

    const { results } = a.service.search({ q: "invoice 4821" });

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ role: "assistant" });
    expect(results[0]?.excerpt).toContain("invoice 4821");
    const opened = a.service.history({ around: results[0]?.messageId as string, limit: 20 });
    expect(opened.messages.some((m) => m.id === results[0]?.messageId)).toBe(true);
  });

  it("Given a search, When the text holds characters a pattern would read, Then it is looked for as written", () => {
    const a = assemble();
    add(a, "100% sure, a_b and [x]", 1);
    add(a, "100 percent", 2);
    expect(a.service.search({ q: "100%" }).results).toHaveLength(1);
    expect(a.service.search({ q: "a_b" }).results).toHaveLength(1);
    expect(a.service.search({ q: "%" }).results).toHaveLength(1);
    expect(a.service.search({ q: "[x]" }).results).toHaveLength(1);
    expect(a.service.search({ q: "\\" }).results).toEqual([]);
  });

  it("Given accents and capitals, When the owner searches without them, Then the message is found", () => {
    const a = assemble();
    add(a, "Reunião de AÇÃO com o fornecedor", 1);
    expect(a.service.search({ q: "acao" }).results).toHaveLength(1);
    expect(a.service.search({ q: "reuniao" }).results).toHaveLength(1);
    expect(a.service.search({ q: "REUNIÃO" }).results).toHaveLength(1);
  });

  it("Given more matches than the limit, When searching, Then the newest come first and the limit holds", () => {
    const a = assemble();
    for (let n = 1; n <= 30; n += 1) add(a, `budget note ${n}`, n);
    const { results } = a.service.search({ q: "budget", limit: 20 });
    expect(results).toHaveLength(20);
    expect(results[0]?.excerpt).toContain("budget note 30");
  });

  it("Given the rotation lines, When searching, Then a quiet line is never a result", () => {
    const a = assemble();
    a.adapter.onTurnEvent({ kind: "rotated", summaryAt: 5 });
    add(a, "context", 6);
    expect(a.service.search({ q: "context" }).results).toHaveLength(1);
  });
});
