import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as contract from "../src/index.js";
import {
  ASK_REFUSAL_CODES,
  CHANGE_OPS,
  CONTRACT_VERSION,
  PANEL_ERROR_CODES,
  PANEL_EVENT_KINDS,
  PANEL_GROUP_COLORS,
  RULE_CODES,
  STEP_NAMES,
  SUBJECT_STATES,
} from "../src/index.js";

const ROOT = join(import.meta.dirname, "..", "..", "..");

describe("contract version", () => {
  it("Given the repository version, When compared with CONTRACT_VERSION, Then they are the same semver string", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
    expect(CONTRACT_VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
    expect(CONTRACT_VERSION).toBe(pkg.version);
  });

  it("Given the contracts package, When its version is read, Then it matches CONTRACT_VERSION", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as {
      version: string;
    };
    expect(pkg.version).toBe(CONTRACT_VERSION);
  });
});

describe("contract enumerations", () => {
  it("Given the code lists, When read, Then they have no duplicates", () => {
    for (const list of [
      PANEL_EVENT_KINDS,
      PANEL_ERROR_CODES,
      ASK_REFUSAL_CODES,
      CHANGE_OPS,
      STEP_NAMES,
      RULE_CODES,
      SUBJECT_STATES,
      PANEL_GROUP_COLORS,
    ]) {
      expect(new Set(list).size).toBe(list.length);
    }
  });
});

/**
 * The snapshot is the JSON Schema of every exported zod schema. A change that is not backward compatible (a field
 * removed, renamed or made stricter) shows up as a diff against `snapshots/schemas.json`; rewriting that file is the
 * deliberate act of changing the contract: `UPDATE_CONTRACT_SNAPSHOT=1 pnpm --filter @wa-agent/contracts test`,
 * then format it with `pnpm format` (the comparison reads the parsed JSON, so formatting does not matter).
 */
const SNAPSHOT = join(import.meta.dirname, "snapshots", "schemas.json");

function currentSchemas(): Record<string, unknown> {
  const schemas: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(contract).sort(([a], [b]) => a.localeCompare(b))) {
    if (value instanceof z.ZodType)
      schemas[name] = z.toJSONSchema(value, { io: "input", unrepresentable: "any" });
  }
  return schemas;
}

describe("contract snapshot", () => {
  it("Given every exported schema, When converted to JSON Schema, Then it matches the committed snapshot", () => {
    const schemas = currentSchemas();
    if (process.env.UPDATE_CONTRACT_SNAPSHOT === "1") {
      mkdirSync(dirname(SNAPSHOT), { recursive: true });
      writeFileSync(SNAPSHOT, `${JSON.stringify(schemas, null, 2)}\n`);
    }
    expect(schemas).toEqual(JSON.parse(readFileSync(SNAPSHOT, "utf8")));
  });
});
