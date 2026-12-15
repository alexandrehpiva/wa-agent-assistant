import { describe, expect, it } from "vitest";
import { message } from "./chat-fixtures.js";
import { actionsFor, filesOf, MessageAction, quoteOf } from "./message-actions.js";

const file = (id: string, available = true) => ({
  id,
  hash: null,
  name: `${id}.pdf`,
  mime: "application/pdf",
  size: 10,
  kind: "document" as const,
  origin: "owner" as const,
  available,
});

const approval = {
  kind: "approval" as const,
  approvalId: "a1",
  summary: "Enviar",
  destination: null,
  expiresAt: 1,
  state: "pending" as const,
  via: null,
};
const gate = {
  kind: "gate" as const,
  gateId: "g1",
  reason: "settings",
  attemptsLeft: 3,
  expiresAt: 1,
  state: "pending" as const,
};

describe("the actions of a message (AC-C-49, AC-C-50, AC-C-51)", () => {
  it("Given a plain message, Then it offers reply, both copies, pin and flags, and not the other two", () => {
    expect(actionsFor(message({ id: "m1", seq: 1, text: "Oi" }))).toEqual([
      MessageAction.Reply,
      MessageAction.CopyText,
      MessageAction.CopyMarkdown,
      MessageAction.Pin,
      MessageAction.Flags,
    ]);
  });

  it("Given a message with an available file, Then it offers the download; an unavailable one does not", () => {
    expect(actionsFor(message({ id: "m1", seq: 1, attachments: [file("f1")] }))).toContain(
      MessageAction.Download,
    );
    expect(actionsFor(message({ id: "m1", seq: 1, attachments: [file("f1", false)] }))).not.toContain(
      MessageAction.Download,
    );
    const card = message({ id: "m2", seq: 2, cards: [{ kind: "file", file: file("f2") }] });
    expect(actionsFor(card)).toContain(MessageAction.Download);
  });

  it("Given a message tied to a subject, Then it offers Ver no assunto", () => {
    expect(actionsFor(message({ id: "m1", seq: 1, text: "x", subjectId: "s1" }))).toContain(
      MessageAction.ViewSubject,
    );
    expect(actionsFor(message({ id: "m1", seq: 1, text: "x" }))).not.toContain(MessageAction.ViewSubject);
  });

  it("Given a pinned message, Then the pin action becomes unpin", () => {
    const actions = actionsFor(message({ id: "m1", seq: 1, text: "x", pinnedAt: 5 }));
    expect(actions).toContain(MessageAction.Unpin);
    expect(actions).not.toContain(MessageAction.Pin);
  });

  it("Given an approval or a gate card, Then there is no Reply", () => {
    expect(actionsFor(message({ id: "m1", seq: 1, cards: [approval] }))).not.toContain(MessageAction.Reply);
    expect(actionsFor(message({ id: "m1", seq: 1, cards: [gate] }))).not.toContain(MessageAction.Reply);
  });

  it("Given a message of the owner or of the assistant, Then it offers the flags; a system line does not", () => {
    expect(actionsFor(message({ id: "m1", seq: 1, role: "owner", text: "x" }))).toContain(
      MessageAction.Flags,
    );
    expect(actionsFor(message({ id: "m2", seq: 2, role: "assistant", text: "x" }))).toContain(
      MessageAction.Flags,
    );
    expect(actionsFor(message({ id: "m3", seq: 3, role: "system", text: "x" }))).not.toContain(
      MessageAction.Flags,
    );
  });

  it("Given a system line, Then there is nothing to do", () => {
    expect(actionsFor(message({ id: "m1", seq: 1, role: "system", text: "x" }))).toEqual([]);
  });

  it("filesOf lists the attachments and the file cards once each", () => {
    const both = message({
      id: "m1",
      seq: 1,
      attachments: [file("f1")],
      cards: [
        { kind: "file", file: file("f1") },
        { kind: "file", file: file("f2") },
      ],
    });
    expect(filesOf(both).map((one) => one.id)).toEqual(["f1", "f2"]);
  });

  it("quoteOf takes the text on one line, cut at 300 characters, or the file name without text", () => {
    expect(quoteOf(message({ id: "m1", seq: 1, role: "owner", text: "um\n  dois" }))).toEqual({
      id: "m1",
      role: "owner",
      excerpt: "um dois",
    });
    expect(quoteOf(message({ id: "m1", seq: 1, text: "a".repeat(400) }))?.excerpt).toHaveLength(301);
    expect(quoteOf(message({ id: "m1", seq: 1, attachments: [file("f1")] }))?.excerpt).toBe("f1.pdf");
    expect(quoteOf(message({ id: "m1", seq: 1, role: "system", text: "x" }))).toBeNull();
  });
});
