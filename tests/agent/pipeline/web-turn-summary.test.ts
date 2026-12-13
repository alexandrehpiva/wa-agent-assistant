/**
 * The summary as the chat port keeps it (AC-C-55): the owner's correction is stored as written, marked as edited and
 * bounded by the same setting that cuts the generated text; a deletion leaves the conversation with none.
 */
import { describe, expect, it } from "vitest";
import { WebTurn } from "../../../src/agent/channels/index.js";
import { WaError } from "../../../src/core/types.js";
import { createHarness } from "./helpers.js";

function port(config: unknown = {}) {
  const h = createHarness({ config });
  const turn = new WebTurn({
    files: null,
    pipeline: h.pipeline,
    approvals: null,
    gate: null,
    conversations: h.store.conversations,
    clock: h.clock,
    config: () => h.config,
  });
  return { h, turn };
}

function refusalOf(call: () => unknown): WaError {
  try {
    call();
  } catch (error) {
    if (error instanceof WaError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("the summary of the web conversation", () => {
  it("Given no conversation yet, When reading the summary, Then there is none", () => {
    expect(port().turn.summary()).toBeNull();
  });

  it("Given a correction, When the owner saves it, Then it is stored as written, dated now and marked as edited", () => {
    const { h, turn } = port();

    const saved = turn.setSummary("Pay invoice 4812, not 4821.");

    expect(saved).toEqual({ text: "Pay invoice 4812, not 4821.", at: h.clock.now(), edited: true });
    expect(turn.summary()).toEqual(saved);
    expect(h.store.conversations.get("web")).toMatchObject({ summaryText: saved.text, summaryEdited: true });
  });

  it("Given a text longer than maxSummaryChars, When the owner saves it, Then it is refused with the limit", () => {
    const { turn } = port({ continuity: { maxSummaryChars: 1000 } });

    const error = refusalOf(() => turn.setSummary("x".repeat(1001)));

    expect(error.details).toMatchObject({ reason: "invalid_input", limit: 1000 });
    expect(turn.summary()).toBeNull();
    expect(() => turn.setSummary("x".repeat(1000))).not.toThrow();
  });

  it("Given a text of spaces, When the owner saves it, Then it is refused", () => {
    expect(refusalOf(() => port().turn.setSummary("   \n  ")).details).toMatchObject({
      reason: "invalid_input",
    });
  });

  it("Given a deletion, When the owner deletes the summary, Then the conversation has none and the edited mark is gone", () => {
    const { h, turn } = port();
    turn.setSummary("Something");

    turn.clearSummary();

    expect(turn.summary()).toBeNull();
    expect(h.store.conversations.get("web")).toMatchObject({
      summaryText: null,
      summaryAt: null,
      summaryEdited: false,
    });
  });

  it("Given a turn that reported the window, When the state of the chat is read, Then it carries the percentage", () => {
    const { h, turn } = port();
    h.store.conversations.ensure("web");
    h.store.conversations.patch("web", { contextPercent: 41.5 });

    expect(turn.state().contextPercent).toBe(41.5);
  });
});
