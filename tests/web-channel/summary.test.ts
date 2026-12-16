/**
 * The summary routes of the chat and the quiet line of a rotation (ADR 0006, AC-C-52, AC-C-55, AC-C-57): the owner reads,
 * corrects and deletes the summary; the screens are told; a rotation leaves a stored line where it happened.
 */
import type { ChatMessage } from "@wa-agent/contracts";
import { describe, expect, it } from "vitest";
import { WaError } from "../../src/core/types.js";
import { assemble, collector } from "./helpers.js";

async function refusal(call: () => unknown): Promise<WaError> {
  try {
    await call();
  } catch (error) {
    if (error instanceof WaError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

function seed(a: ReturnType<typeof assemble>, text: string, at: number, role: ChatMessage["role"] = "owner") {
  return a.store.channelMessages.insert("web", {
    role,
    text,
    replyTo: null,
    subjectId: null,
    clientId: role === "owner" ? `seed-${at}` : null,
    turnId: null,
    cards: [],
    attachments: [],
    pendingRefs: [],
    at,
  }).message;
}

describe("the summary routes", () => {
  it("Given no summary, When the owner reads it, Then the answer is null", () => {
    const a = assemble();
    expect(a.service.summaryGet()).toEqual({ summary: null });
    expect(a.turns.calls).toContain("summary");
  });

  it("Given a summary, When the owner reads it, Then the text, the date and the edited mark come as the contract says", () => {
    const a = assemble();
    a.turns.summaryValue = { text: "Pay the invoice.", at: 77, edited: false };
    expect(a.service.summaryGet()).toEqual({ summary: { text: "Pay the invoice.", at: 77, edited: false } });
  });

  it("Given a correction, When the owner saves it, Then the pipeline stores it and the screens are told", () => {
    const a = assemble();
    const seen = collector();
    a.journal.subscribe(null, seen.push);

    const answer = a.service.summarySet({ text: "Corrected text" });

    expect(answer.summary).toMatchObject({ text: "Corrected text", edited: true });
    expect(a.turns.calls).toContain("setSummary");
    expect(seen.lines).toMatchObject([{ type: "summary.updated" }]);
  });

  it("Given a deletion, When the owner deletes the summary, Then the pipeline clears it and the screens are told", () => {
    const a = assemble();
    const seen = collector();
    a.journal.subscribe(null, seen.push);

    expect(a.service.summaryClear()).toEqual({ summary: null });

    expect(a.turns.calls).toContain("clearSummary");
    expect(seen.lines).toMatchObject([{ type: "summary.updated" }]);
  });

  it("Given a refusal of the pipeline, When the owner saves, Then nothing is announced", async () => {
    const a = assemble();
    a.turns.setSummary = () => {
      throw new WaError("INVALID_INPUT", "too long", { reason: "invalid_input" });
    };
    const seen = collector();
    a.journal.subscribe(null, seen.push);

    const error = await refusal(() => a.service.summarySet({ text: "x" }));

    expect(error.details).toMatchObject({ reason: "invalid_input" });
    expect(seen.lines).toEqual([]);
  });
});

describe("the line of a rotation", () => {
  it("Given a rotation that wrote a summary, When the adapter is told, Then a system message names it, summary.updated comes first and the rotation carries the time", () => {
    const a = assemble();
    const seen = collector();
    a.journal.subscribe(null, seen.push);

    a.adapter.onTurnEvent({ kind: "rotated", summaryAt: 5 });

    expect(seen.lines.map((line) => line.type)).toEqual(["summary.updated", "context.rotated"]);
    expect(seen.lines[1]).toMatchObject({ summaryAt: 5 });
    expect(a.store.channelMessages.page("web", { limit: 5 }).messages).toMatchObject([
      { role: "system", text: "", cards: [{ kind: "notice", code: "context_summarized", text: "" }] },
    ]);
  });

  it("Given a rotation with no summary, When the adapter is told, Then the line is the plain one and no summary event comes", () => {
    const a = assemble();
    const seen = collector();
    a.journal.subscribe(null, seen.push);

    a.adapter.onTurnEvent({ kind: "rotated", summaryAt: null });

    expect(seen.lines.map((line) => line.type)).toEqual(["context.rotated"]);
    expect(a.store.channelMessages.page("web", { limit: 5 }).messages).toMatchObject([
      { role: "system", cards: [{ code: "context_rotated" }] },
    ]);
  });

  it("Given the line stored among messages, When the history is read after the rotation, Then it sits between the messages it separates", () => {
    const a = assemble();
    seed(a, "before", 1);
    a.adapter.onTurnEvent({ kind: "rotated", summaryAt: 2 });
    seed(a, "after", 3);

    const { messages } = a.service.history({});

    expect(messages.map((m) => [m.role, m.text])).toEqual([
      ["owner", "before"],
      ["system", ""],
      ["owner", "after"],
    ]);
  });
});
