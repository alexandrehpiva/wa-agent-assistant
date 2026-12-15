import { describe, expect, it } from "vitest";
import {
  agentEventBodySchema,
  attentionSchema,
  chatMessageSchema,
  PANEL_LIMITS,
  pendingSchema,
} from "../src/index.js";
import { assistantMessage } from "./chat-fixtures.js";
import { event } from "./fixtures.js";

const pendingOf = () => {
  if (event.pending === null) throw new Error("the fixture event has no pending item");
  return event.pending;
};

describe("attention declared by the assistant", () => {
  it("Given a message stored before the field existed, When parsed, Then it is valid and has no attention", () => {
    const parsed = chatMessageSchema.parse(JSON.parse(JSON.stringify(assistantMessage)));

    expect(parsed.attention).toBeUndefined();
  });

  it("Given a message with an attention reason, When parsed, Then the reason is kept", () => {
    const parsed = chatMessageSchema.parse({
      ...assistantMessage,
      attention: { reason: "Only you can decide" },
    });

    expect(parsed.attention).toEqual({ reason: "Only you can decide" });
  });

  it("Given an empty or too long reason, When parsed, Then it is refused", () => {
    expect(attentionSchema.safeParse({ reason: "  " }).success).toBe(false);
    expect(attentionSchema.safeParse({ reason: "x".repeat(PANEL_LIMITS.attentionReason + 1) }).success).toBe(
      false,
    );
  });

  it("Given a pending item with and without attention, When parsed, Then both are valid", () => {
    expect(pendingSchema.parse(pendingOf()).attention).toBeUndefined();
    expect(
      pendingSchema.parse({ ...pendingOf(), attention: { reason: "Deadline today" } }).attention,
    ).toEqual({
      reason: "Deadline today",
    });
  });

  it("Given a post with an attention reason, When parsed, Then it needs the pending title", () => {
    const base = { subjectId: "s1", summary: "Asked", sessions: [] };

    expect(
      agentEventBodySchema.safeParse({ ...base, pendingTitle: "Reply", pendingAttention: "Deadline" })
        .success,
    ).toBe(true);
    expect(agentEventBodySchema.safeParse({ ...base, pendingAttention: "Deadline" }).success).toBe(false);
  });
});
