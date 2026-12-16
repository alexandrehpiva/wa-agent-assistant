import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  agentEventBodySchema,
  apiErrorSchema,
  askBodySchema,
  eventFilterSchema,
  eventResponseSchema,
  eventSchema,
  eventsResponseSchema,
  healthResponseSchema,
  outgoingSchema,
  panelErrorSchema,
  panelEventSchema,
  panelHealthSchema,
  panelSubjectSchema,
  panelViewSchema,
  subjectPatchSchema,
  subjectResponseSchema,
  subjectSchema,
  subjectsResponseSchema,
  viewBodySchema,
  viewPublishResponseSchema,
  viewResponseSchema,
  viewSchema,
  viewUpdateSchema,
  wireContextSchema,
  wireMessageSchema,
  wireNewMessagesSchema,
  wirePageSchema,
  wireSimulateSchema,
  wireStatusSchema,
  wireTopicSchema,
} from "../src/index.js";
import { event, outgoing, subject, view, wireMessage } from "./fixtures.js";

/** Parses and returns the value; a JSON round trip proves nothing is lost on the wire. */
function roundTrip<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const wire: unknown = JSON.parse(JSON.stringify(value));
  return schema.parse(wire);
}

// The list route leaves the body out, and the assistant does not read who wrote a view.
const { body: _body, createdBy: _createdBy, ...viewWithoutBody } = view;

const cases: ReadonlyArray<readonly [string, z.ZodType, unknown]> = [
  ["subjectSchema", subjectSchema, subject],
  ["eventSchema", eventSchema, event],
  ["viewSchema", viewSchema, view],
  ["outgoingSchema", outgoingSchema, outgoing],
  ["apiErrorSchema", apiErrorSchema, { error: { code: "not_found", message: "no such subject" } }],
  ["panelErrorSchema", panelErrorSchema, { error: { code: "anything", message: "text" } }],
  [
    "healthResponseSchema",
    healthResponseSchema,
    {
      ok: true,
      version: "0.4.0",
      contractVersion: "0.4.0",
      daemon: { reachable: true, state: "ready" },
      ingest: { lastSeq: 41, lastBatchAt: 1_700_000_000_000, lastError: null, backfilled: true },
    },
  ],
  ["panelHealthSchema", panelHealthSchema, { ok: true }],
  ["eventFilterSchema", eventFilterSchema, "pending_open"],
  ["subjectPatchSchema", subjectPatchSchema, { title: "New title", state: "closed" }],
  [
    "askBodySchema",
    askBodySchema,
    { text: "Status?", subjectId: null, pendingRefs: [{ eventId: "event-1" }] },
  ],
  [
    "agentEventBodySchema",
    agentEventBodySchema,
    {
      newSubjectTitle: "Trip",
      kind: "note",
      summary: "Booked.",
      sessions: [{ code: "c1", name: null }],
      pendingTitle: "Pay",
    },
  ],
  ["viewBodySchema", viewBodySchema, { subjectId: null, title: "T", format: "html", body: "<p>x</p>" }],
  ["viewUpdateSchema", viewUpdateSchema, { title: "T2" }],
  ["panelSubjectSchema", panelSubjectSchema, subject],
  ["panelEventSchema", panelEventSchema, event],
  ["panelViewSchema", panelViewSchema, viewWithoutBody],
  ["subjectsResponseSchema", subjectsResponseSchema, { subjects: [subject] }],
  ["subjectResponseSchema", subjectResponseSchema, { subject }],
  ["eventsResponseSchema", eventsResponseSchema, { events: [event] }],
  ["eventResponseSchema", eventResponseSchema, { event }],
  ["viewPublishResponseSchema", viewPublishResponseSchema, { view: viewWithoutBody, event }],
  ["viewResponseSchema", viewResponseSchema, { view: viewWithoutBody }],
  ["wireMessageSchema", wireMessageSchema, wireMessage],
  ["wireStatusSchema", wireStatusSchema, { state: "ready", accountPhone: null, latestSeq: 41 }],
  ["wirePageSchema", wirePageSchema, { items: [wireMessage], nextCursor: null }],
  ["wireNewMessagesSchema", wireNewMessagesSchema, { items: [wireMessage], cursor: 41, notice: "n" }],
  ["wireContextSchema", wireContextSchema, [wireMessage]],
  ["wireTopicSchema", wireTopicSchema, { id: "t1", title: "Topic", status: "open" }],
  ["wireSimulateSchema", wireSimulateSchema, { decision: { trigger: false, reason: "paused" }, runId: null }],
];

describe("contract schemas: round trip", () => {
  it.each(cases)(
    "Given a valid %s value, When it crosses JSON, Then it parses to the same value",
    (_n, schema, value) => {
      expect(roundTrip(schema, value)).toEqual(value);
    },
  );

  it("Given an agent event body without optional fields, When parsed, Then the defaults apply", () => {
    const parsed = agentEventBodySchema.parse({ subjectId: "s1", summary: "x" });
    expect(parsed).toEqual({ subjectId: "s1", kind: "note", summary: "x", sessions: [] });
  });
});

describe("contract schemas: strict records refuse what they do not know", () => {
  it.each([
    ["subjectSchema", subjectSchema, subject],
    ["eventSchema", eventSchema, event],
    ["viewSchema", viewSchema, view],
    ["outgoingSchema", outgoingSchema, outgoing],
  ] as const)("Given %s with an extra field, When parsed, Then it is refused", (_n, schema, value) => {
    expect(schema.safeParse({ ...value, extra: 1 }).success).toBe(false);
  });

  it("Given a subject title over the limit, When parsed, Then it is refused", () => {
    expect(subjectSchema.safeParse({ ...subject, title: "x".repeat(121) }).success).toBe(false);
  });

  it("Given an agent event body with both a subject id and a new title, When parsed, Then it is refused", () => {
    expect(
      agentEventBodySchema.safeParse({ subjectId: "s", newSubjectTitle: "t", summary: "x" }).success,
    ).toBe(false);
  });

  it("Given an empty patch, When parsed, Then it is refused", () => {
    expect(subjectPatchSchema.safeParse({}).success).toBe(false);
  });
});

describe("contract schemas: pending references", () => {
  it("Given an outgoing message stored before pendingRefs existed, When read, Then it has no references", () => {
    const { pendingRefs: _refs, ...old } = outgoing;
    expect(outgoingSchema.parse(old).pendingRefs).toEqual([]);
  });

  it("Given an ask body without references, When parsed, Then they default to none", () => {
    expect(askBodySchema.parse({ text: "Status?" }).pendingRefs).toEqual([]);
  });

  it("Given an ask body with a title in a reference, When parsed, Then it is refused (the title comes from the panel)", () => {
    const body = { text: "x", pendingRefs: [{ eventId: "e1", title: "Forged" }] };
    expect(askBodySchema.safeParse(body).success).toBe(false);
  });

  it("Given more than five references, When parsed, Then the ask body and the outgoing record are refused", () => {
    const six = Array.from({ length: 6 }, (_, index) => ({ eventId: `e${index}` }));
    expect(askBodySchema.safeParse({ text: "x", pendingRefs: six }).success).toBe(false);
    const stored = six.map((ref) => ({ ...ref, title: "t" }));
    expect(outgoingSchema.safeParse({ ...outgoing, pendingRefs: stored }).success).toBe(false);
  });

  it("Given a pending item linked to messages, When it crosses JSON, Then the strict and the tolerant event keep the link", () => {
    const linked = {
      ...event,
      pending: { ...(event.pending as NonNullable<typeof event.pending>), linkedOutgoingIds: ["out-1"] },
    };
    expect(roundTrip(eventSchema, linked)).toEqual(linked);
    expect(roundTrip(panelEventSchema, linked).pending?.linkedOutgoingIds).toEqual(["out-1"]);
  });
});

describe("contract schemas: the assistant reads tolerantly", () => {
  it("Given a record with a field a newer panel added, When read, Then the field is dropped and the rest kept", () => {
    expect(panelSubjectSchema.parse({ ...subject, pinned: true })).toEqual(subject);
    expect(panelEventSchema.parse({ ...event, folderId: "f1" })).toEqual(event);
    expect(panelViewSchema.parse({ ...viewWithoutBody, size: 3 })).toEqual(viewWithoutBody);
  });

  it("Given an event kind and a title the strict record would refuse, When read, Then they are accepted", () => {
    const read = panelEventSchema.parse({ ...event, kind: "future_kind" });
    expect(read.kind).toBe("future_kind");
    expect(panelSubjectSchema.parse({ ...subject, title: "x".repeat(500) }).title).toHaveLength(500);
  });

  it("Given a health answer with more fields, When read, Then only ok is kept", () => {
    expect(panelHealthSchema.parse({ ok: true, version: "1", daemon: {} })).toEqual({ ok: true });
  });

  it("Given a subject with a missing required field, When read, Then it is refused", () => {
    const { title: _title, ...incomplete } = subject;
    expect(panelSubjectSchema.safeParse(incomplete).success).toBe(false);
  });
});
