import { describe, expect, it } from "vitest";
import {
  assistantConfigGetOutputSchema,
  changesQuerySchema,
  groupViewSchema,
  pendingSchema,
  subjectSchema,
} from "../src/index.js";
import { event, subject } from "./fixtures.js";
import { group } from "./organize-fixtures.js";

const pendingOf = (record: typeof event) => {
  if (record.pending === null) throw new Error("the fixture event has no pending item");
  return record.pending;
};

describe("amendments to the frozen contract", () => {
  it("Given an assistant answer without readOnly, When parsed, Then it is accepted and readOnly stays absent", () => {
    const parsed = assistantConfigGetOutputSchema.parse({ version: "v1", values: {} });
    expect(parsed.readOnly).toBeUndefined();
  });

  it("Given an assistant answer with read-only items, When parsed, Then they are kept", () => {
    const parsed = assistantConfigGetOutputSchema.parse({
      version: "v1",
      values: {},
      readOnly: [{ id: "gate", value: true, details: { attempts: 3 } }],
    });
    expect(parsed.readOnly).toEqual([{ id: "gate", value: true, details: { attempts: 3 } }]);
  });

  it("Given a changes query with a change id, When parsed, Then the id is kept", () => {
    expect(changesQuerySchema.parse({ changeId: "c1" })).toEqual({ changeId: "c1" });
  });

  it("Given a title written by the assistant, When a subject, a folder and a pending item are parsed, Then titleBy is kept", () => {
    expect(subjectSchema.parse({ ...subject, titleBy: "assistant" }).titleBy).toBe("assistant");
    expect(groupViewSchema.parse({ ...group, titleBy: "session" }).titleBy).toBe("session");
    expect(pendingSchema.parse({ ...pendingOf(event), titleBy: "classifier" }).titleBy).toBe("classifier");
  });

  it("Given a record without titleBy, When parsed, Then it is accepted (the creator is the writer)", () => {
    expect(subjectSchema.parse(subject).titleBy).toBeUndefined();
  });
});
