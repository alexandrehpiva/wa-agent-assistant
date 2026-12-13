import { describe, expect, it } from "vitest";
import {
  agentEventBodySchema,
  chatMessagesPostBodySchema,
  chatPendingRefSchema,
  chatSendInputSchema,
  eventSchema,
  organizeToolInputSchemas,
  PANEL_LIMITS,
  panelEventSchema,
  pendingContextResponseSchema,
  pendingSchema,
  pendingStatusResponseSchema,
  stepInputSchemas,
} from "../src/index.js";
import { event } from "./fixtures.js";
import { roundTrip } from "./round-trip.js";

const pendingOf = (record: typeof event) => {
  if (record.pending === null) throw new Error("the fixture event has no pending item");
  return record.pending;
};

const dossier = {
  status: "open",
  openedAt: 1_700_000_000_000,
  doneAt: null,
  doneBy: null,
  subject: { id: "s1", title: "Trip", titleVerified: true },
  detail: { text: "Suggested reply: yes, on Friday.", by: "assistant", verified: false },
  origin: {
    type: "whatsapp",
    at: 1_700_000_000_000,
    summary: "Ana asks to confirm",
    summaryVerified: false,
    messageText: "Can you confirm?",
    messageTextVerified: false,
  },
  history: [
    {
      type: "event",
      id: "e2",
      at: 1_700_000_100_000,
      kind: "note",
      summary: "Ana wrote again",
      by: "classifier",
      verified: false,
    },
    { type: "message", id: "o1", at: 1_700_000_200_000, text: "Ask her for the date", status: "accepted" },
    {
      type: "change",
      id: "c1",
      at: 1_700_000_300_000,
      op: "pending_rename",
      by: "assistant",
      fields: ["pendingTitle"],
      text: "Confirm Friday",
      verified: false,
    },
  ],
  historyTruncated: false,
  chatLinks: 2,
} as const;

describe("pending detail (additive contract)", () => {
  it("Given a pending item with a detail and its author, When round-tripped, Then both are kept", () => {
    const stored = { ...pendingOf(event), detail: "Reply with the price list.", detailBy: "assistant" };
    expect(roundTrip(pendingSchema, stored)).toEqual(stored);
  });

  it("Given a dossier from a panel that did not mark the detail or the source message, When read, Then both count as unverified", () => {
    const { messageTextVerified: _m, ...origin } = dossier.origin;
    const older = {
      eventId: "e1",
      title: "Confirm",
      titleVerified: false,
      ...dossier,
      detail: { text: "Why" },
      origin,
    };
    const parsed = pendingContextResponseSchema.parse({ context: older }).context;
    expect(parsed.detail?.verified).not.toBe(true);
    expect(parsed.origin.messageTextVerified).not.toBe(true);
  });

  it("Given a pending item stored before the detail existed, When read, Then it is valid and has no detail", () => {
    const parsed = pendingSchema.parse(pendingOf(event));
    expect(parsed.detail).toBeUndefined();
    expect(parsed.detailBy).toBeUndefined();
    expect(eventSchema.parse(event).pending?.detail).toBeUndefined();
  });

  it("Given a detail over the limit or empty, When parsed, Then it is refused", () => {
    const base = pendingOf(event);
    expect(
      pendingSchema.safeParse({ ...base, detail: "x".repeat(PANEL_LIMITS.pendingDetail + 1) }).success,
    ).toBe(false);
    expect(pendingSchema.safeParse({ ...base, detail: "" }).success).toBe(false);
  });

  it("Given an assistant that reads an event with a detail, When parsed tolerantly, Then the detail is kept", () => {
    const served = { ...event, pending: { ...pendingOf(event), detail: "Why", detailBy: "session" } };
    expect(panelEventSchema.parse(JSON.parse(JSON.stringify(served))).pending?.detail).toBe("Why");
    const older = panelEventSchema.parse(JSON.parse(JSON.stringify(event)));
    expect(older.pending?.detail).toBeUndefined();
  });

  it("Given a post with a pending detail, When parsed, Then it needs the pending title and respects the limit", () => {
    const base = { subjectId: "s1", summary: "Asked", sessions: [] };
    expect(
      agentEventBodySchema.safeParse({ ...base, pendingTitle: "Reply", pendingDetail: "Because" }).success,
    ).toBe(true);
    expect(agentEventBodySchema.safeParse({ ...base, pendingDetail: "Because" }).success).toBe(false);
    expect(
      agentEventBodySchema.safeParse({
        ...base,
        pendingTitle: "Reply",
        pendingDetail: "x".repeat(PANEL_LIMITS.pendingDetail + 1),
      }).success,
    ).toBe(false);
    expect(agentEventBodySchema.safeParse({ ...base, pendingTitle: "Reply" }).success).toBe(true);
  });

  it("Given the pending_rename step, When called with a title only, a detail only, null, both or neither, Then only neither is refused", () => {
    const schema = organizeToolInputSchemas.pending_rename;
    const base = { eventId: "e1", reason: "clearer" };
    expect(schema.safeParse({ ...base, title: "New" }).success).toBe(true);
    expect(schema.safeParse({ ...base, detail: "More" }).success).toBe(true);
    expect(schema.safeParse({ ...base, detail: null }).success).toBe(true);
    expect(schema.safeParse({ ...base, title: "New", detail: "More" }).success).toBe(true);
    expect(schema.safeParse(base).success).toBe(false);
    expect(schema.safeParse({ ...base, detail: "x".repeat(PANEL_LIMITS.pendingDetail + 1) }).success).toBe(
      false,
    );
    expect(stepInputSchemas.pending_rename.safeParse({ eventId: "e1", detail: "More" }).success).toBe(true);
  });

  it("Given the answer of resolve, When parsed with and without the change id, Then the id is kept or null", () => {
    const served = JSON.parse(JSON.stringify({ event }));
    expect(pendingStatusResponseSchema.parse({ ...served, changeId: "c9" }).changeId).toBe("c9");
    expect(pendingStatusResponseSchema.parse(served).changeId).toBeNull();
  });
});

describe("pending context and the dossier of a chat reference", () => {
  it("Given the record the panel serves for a pending item, When round-tripped, Then nothing is lost", () => {
    const context = { eventId: "e1", title: "Confirm", titleVerified: false, ...dossier };
    expect(roundTrip(pendingContextResponseSchema, { context })).toEqual({ context });
  });

  it("Given a reference with a dossier forwarded to the assistant, When parsed as a send, Then the dossier is kept", () => {
    const body = {
      clientId: "c1",
      text: "Let's handle it",
      pendingRefs: [{ eventId: "e1", title: "Confirm", titleVerified: false, dossier }],
    };
    expect(roundTrip(chatSendInputSchema, body).pendingRefs?.[0]?.dossier).toEqual(dossier);
  });

  it("Given a reference with a dossier from a browser, When the post body is parsed, Then the dossier is dropped", () => {
    const parsed = chatMessagesPostBodySchema.parse({
      clientId: "c1",
      text: "x",
      pendingRefs: [{ eventId: "e1", title: "Confirm", dossier }],
    });
    expect(parsed.pendingRefs?.[0]).not.toHaveProperty("dossier");
  });

  it("Given a stored reference, When parsed, Then it never carries the dossier (history stays small)", () => {
    expect(chatPendingRefSchema.parse({ eventId: "e1", title: "Confirm", dossier })).not.toHaveProperty(
      "dossier",
    );
  });

  it("Given a dossier with more entries than the limit, When parsed, Then it is refused", () => {
    const history = Array.from({ length: PANEL_LIMITS.pendingContextEntries + 1 }, (_, i) => ({
      type: "message",
      id: `o${i}`,
      at: i,
      text: "t",
      status: "accepted",
    }));
    expect(
      pendingContextResponseSchema.safeParse({
        context: { eventId: "e", title: "t", titleVerified: true, ...dossier, history },
      }).success,
    ).toBe(false);
  });
});
