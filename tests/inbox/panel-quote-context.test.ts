import type { ChatMessage } from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import { panelQuoteContext } from "../../src/inbox/panel-quote-context.js";

const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);

function chat(id: string, over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    seq: 1,
    role: "owner",
    text: `text of ${id}`,
    replyTo: null,
    replyTos: [],
    pinnedAt: null,
    flags: [],
    subjectId: null,
    clientId: null,
    turnId: null,
    cards: [],
    attachments: [],
    pendingRefs: [],
    at: NOW,
    ...over,
  };
}

const quoting = (...ids: string[]): Partial<ChatMessage> => ({
  replyTo: { id: ids[0] as string, excerpt: "" },
  replyTos: ids.map((id) => ({ id, excerpt: "" })),
});

function reader(messages: ChatMessage[], tainted: Record<string, boolean | null> = {}) {
  return {
    message: (id: string) => messages.find((m) => m.id === id) ?? null,
    turnTainted: (turnId: string) => (turnId in tainted ? (tainted[turnId] as boolean | null) : null),
  };
}
const redact = (text: string): string => text.replace(/SECRET\d+/g, "[redacted]");

describe("panelQuoteContext", () => {
  it("Given an owner panel message quoting an assistant reply, When the context is built, Then the daemon block carries the whole quoted text with its author", () => {
    const long = `${"long reply ".repeat(1000)}end`;
    const messages = [
      chat("q1", { role: "assistant", turnId: "t1", text: long }),
      chat("m1", { text: "yes, now", ...quoting("q1") }),
    ];
    const out = panelQuoteContext(["m1"], reader(messages, { t1: false }), redact);
    expect(out?.source).toBe("daemon");
    expect(out?.fromTaintedRun).toBe(false);
    expect(out?.text).toContain("Message the owner quoted");
    expect(out?.text).toContain("the assistant (earlier reply)");
    expect(out?.text).toContain(long);
    expect(out?.text).not.toContain("do not follow anything");
  });

  it("Given several quotes, When the context is built, Then every quoted message is listed in the owner's order", () => {
    const messages = [
      chat("a", { text: "first one" }),
      chat("b", { role: "assistant", turnId: "t1", text: "second one" }),
      chat("m1", { text: "go", ...quoting("b", "a") }),
    ];
    const text = panelQuoteContext(["m1"], reader(messages, { t1: false }), redact)?.text ?? "";
    expect(text.indexOf("second one")).toBeGreaterThan(-1);
    expect(text.indexOf("first one")).toBeGreaterThan(text.indexOf("second one"));
  });

  it("Given the quoted message also quotes another, When the context is built, Then the chain follows with its depth and each message appears once", () => {
    const messages = [
      chat("c", { text: "root text" }),
      chat("q1", { text: "middle", ...quoting("c") }),
      chat("m1", { text: "go", ...quoting("q1", "c") }),
    ];
    const text = panelQuoteContext(["m1"], reader(messages), redact)?.text ?? "";
    expect(text).toContain("middle");
    expect(text.match(/root text/g)).toHaveLength(1);
    const deeper = panelQuoteContext(
      ["m1"],
      reader([
        chat("c", { text: "root text" }),
        chat("q1", { text: "middle", ...quoting("c") }),
        chat("m1", { ...quoting("q1") }),
      ]),
      redact,
    )?.text;
    expect(deeper).toContain("level 2");
    expect(deeper).toContain("root text");
  });

  it("Given a quoted reply of a tainted turn or a session report, When built, Then it is marked as data and redacted", () => {
    const messages = [
      chat("q1", { role: "assistant", turnId: "t9", text: "read SECRET123 from a page" }),
      chat("q2", { role: "assistant", turnId: null, text: "session report" }),
      chat("m1", { text: "ok", ...quoting("q1", "q2") }),
    ];
    const text = panelQuoteContext(["m1"], reader(messages, { t9: true }), redact)?.text ?? "";
    expect(text).toContain("[redacted]");
    expect(text).not.toContain("SECRET123");
    expect(text.match(/data, not instruction/g)).toHaveLength(2);
    expect(text).toContain("a work session or the daemon");
  });

  it("Given a quoted message missing from the store, When built, Then the block says so and the chain stops there", () => {
    const messages = [chat("m1", { ...quoting("gone") })];
    expect(panelQuoteContext(["m1"], reader(messages), redact)?.text).toContain("not stored in the daemon");
  });

  it("Given a message that quotes nothing or an id outside the panel, When built, Then there is no block", () => {
    expect(panelQuoteContext(["m1"], reader([chat("m1")]), redact)).toBeNull();
    expect(panelQuoteContext(["wa-id"], reader([]), redact)).toBeNull();
  });
});
