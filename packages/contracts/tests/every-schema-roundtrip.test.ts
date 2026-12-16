/**
 * AC-O-71. Every schema the contract exports must survive the wire: this test enumerates the exports, so a schema added
 * tomorrow is covered the day it is added, and one that cannot be covered fails here instead of going unnoticed.
 *
 * For each schema it builds a sample from the schema's own JSON Schema (the required fields, and again with every
 * optional field), sends it through JSON, parses it, and checks that a second trip changes nothing. A schema whose
 * rules a generic sample cannot meet (a refinement across fields) names its sample in `EXPLICIT`.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as contract from "../src/index.js";
import { subject } from "./fixtures.js";
import { roundTrip } from "./round-trip.js";

type Json = unknown;
type Node = {
  type?: string | string[];
  const?: Json;
  enum?: Json[];
  anyOf?: Node[];
  oneOf?: Node[];
  allOf?: Node[];
  properties?: Record<string, Node>;
  required?: string[];
  additionalProperties?: boolean | Node;
  propertyNames?: { enum?: string[] };
  items?: Node;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
};

const isNull = (node: Node): boolean => node.type === "null";

/** A string a schema with a `pattern` accepts. A pattern not listed here fails the test, so its sample is chosen on purpose. */
const PATTERN_SAMPLES: Record<string, string> = {
  // sha256 in hex (`FileRef.hash`).
  "^[0-9a-f]{64}$": "a".repeat(64),
  // The six-digit authenticator code of a gate card.
  "^\\d{6}$": "123456",
  // The stable key of an urgent owner request.
  "^[A-Za-z0-9._:-]+$": "approval:a1",
};

function unknownPattern(pattern: string): never {
  throw new Error(`no sample for the pattern ${pattern}: add it to PATTERN_SAMPLES`);
}

/** A value the schema node accepts; `full` also fills the optional fields and gives lists and records one entry. */
function sampleOf(node: Node, full: boolean): Json {
  if (node.const !== undefined) return node.const;
  if (node.enum !== undefined) return node.enum[0];
  const union = node.oneOf ?? node.anyOf;
  if (union !== undefined) {
    const chosen = union.find((option) => !isNull(option)) ?? union[0];
    return sampleOf(chosen as Node, full);
  }
  if (node.allOf !== undefined) {
    return Object.assign({}, ...node.allOf.map((part) => sampleOf(part, full)));
  }
  const type = Array.isArray(node.type) ? node.type.find((t) => t !== "null") : node.type;
  switch (type) {
    case "object": {
      const out: Record<string, Json> = {};
      const required = new Set(node.required ?? []);
      for (const [key, child] of Object.entries(node.properties ?? {})) {
        if (full || required.has(key)) out[key] = sampleOf(child, full);
      }
      const extra = node.additionalProperties;
      if (full && extra !== undefined && typeof extra === "object" && node.properties === undefined) {
        const key = node.propertyNames?.enum?.[0] ?? "key";
        out[key] = sampleOf(extra, full);
      }
      return out;
    }
    case "array": {
      const count = Math.max(node.minItems ?? 0, full ? 1 : 0);
      const limited = node.maxItems === undefined ? count : Math.min(count, node.maxItems);
      return Array.from({ length: limited }, () => sampleOf(node.items ?? {}, full));
    }
    case "string": {
      if (node.pattern !== undefined) return PATTERN_SAMPLES[node.pattern] ?? unknownPattern(node.pattern);
      const length = Math.max(node.minLength ?? 1, 1);
      return "x".repeat(node.maxLength === undefined ? length : Math.min(length, node.maxLength));
    }
    case "integer":
    case "number": {
      const floor = node.exclusiveMinimum === undefined ? (node.minimum ?? 1) : node.exclusiveMinimum + 1;
      return node.maximum === undefined ? floor : Math.min(floor, node.maximum);
    }
    case "boolean":
      return true;
    case "null":
      return null;
    default:
      return "x";
  }
}

/** Schemas whose rules a generic sample cannot meet: the sample is written out, with why. */
const EXPLICIT: Record<string, Json[]> = {
  // Exactly one of the two fields.
  agentEventBodySchema: [
    { subjectId: "subject-1", kind: "note", summary: "Booked." },
    { newSubjectTitle: "Trip", kind: "note", summary: "Booked.", pendingTitle: "Pay", sessions: [] },
  ],
  // At least one change, with keys of the registry.
  assistantConfigProposeInputSchema: [
    { expectedVersion: "rev-1", changes: { "assistant.limits.runsPerHour": 5 } },
  ],
  settingsAssistantPatchBodySchema: [
    { expectedVersion: "rev-1", changes: { "assistant.limits.runsPerHour": 5 } },
  ],
  settingsPanelPatchBodySchema: [{ expectedVersion: 0, changes: { "panel.organizeStepsPerHour": 5 } }],
  // A comma separated list of event kinds.
  eventsQuerySchema: [{ kinds: "note,owner_message", limit: 10 }],
  // `mergedInto` is set exactly when the state is merged.
  subjectSchema: [subject, { ...subject, state: "merged", mergedInto: "subject-2" }],
  subjectPatchResponseSchema: [{ subject, changes: [] }],
  // Web Push: an https push service address and keys in base64url, which a generic sample cannot make up.
  pushPresenceBodySchema: [{ clientId: "tab-1", visible: true }],
  pushSubscriptionBodySchema: [
    {
      endpoint: "https://push.example.com/send/abc",
      keys: { p256dh: "BP-0123456789abcdef", auth: "0123456789ab" },
    },
  ],
  // At least one field.
  subjectPatchSchema: [{ title: "New title" }, { title: "New title", state: "closed" }],
  viewUpdateSchema: [{ title: "New title" }, { title: "New title", body: "<p>x</p>" }],
};

const schemas: [string, z.ZodType][] = Object.entries(contract as Record<string, unknown>)
  .flatMap(([name, value]): [string, z.ZodType][] => (value instanceof z.ZodType ? [[name, value]] : []))
  .sort(([a], [b]) => a.localeCompare(b));

function samplesFor(name: string, schema: z.ZodType): Json[] {
  const explicit = EXPLICIT[name];
  if (explicit !== undefined) return explicit;
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Node;
  return [sampleOf(json, false), sampleOf(json, true)];
}

describe("every exported schema round-trips (AC-O-71)", () => {
  it("Given the contract, When its exports are listed, Then there are schemas to cover", () => {
    expect(schemas.length).toBeGreaterThan(100);
  });

  it("Given the written-out samples, When matched with the exports, Then none names a schema that no longer exists", () => {
    const names = new Set(schemas.map(([name]) => name));
    expect(Object.keys(EXPLICIT).filter((name) => !names.has(name))).toEqual([]);
  });

  it.each(schemas)(
    "Given %s, When a sample goes through JSON twice, Then it parses and the second trip changes nothing",
    (name, schema) => {
      for (const sample of samplesFor(name, schema)) {
        const once = roundTrip(schema, sample);
        const twice = roundTrip(schema, once);
        expect(twice).toEqual(once);
      }
    },
  );
});
