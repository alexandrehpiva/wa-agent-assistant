import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const APPROVALS_DIR = join(__dirname, "../../../src/agent/approvals");
const GATE_DIR = join(__dirname, "../../../src/agent/human-gate");

function sources(dir: string): { file: string; text: string }[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".ts"))
    .map((file) => ({ file, text: readFileSync(join(dir, file), "utf8") }));
}

/** Only the `import`/`export ... from` lines (comments may mention the gate to explain the boundary). */
function moduleSpecifiers(text: string): string[] {
  return [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1] ?? "");
}

describe("approvals and the human gate are separate (threat model section 5, E)", () => {
  it("Given the approvals sources, when listing imports, then none reaches human-gate", () => {
    for (const { file, text } of sources(APPROVALS_DIR)) {
      for (const spec of moduleSpecifiers(text)) {
        expect(spec, `${file} imports ${spec}`).not.toMatch(/human-gate/);
      }
      expect(text, `${file} uses the HumanGate type`).not.toMatch(
        /\bHumanGate\b|\bHumanPresencePort\b|\bGateAction\b/,
      );
    }
  });

  it("Given the human-gate sources, when listing imports, then none reaches approvals", () => {
    for (const { file, text } of sources(GATE_DIR)) {
      for (const spec of moduleSpecifiers(text)) {
        expect(spec, `${file} imports ${spec}`).not.toMatch(/approvals/);
      }
    }
  });

  it("Given the tier table, when reading the gate actions, then the control-plane tools are T3 for the assistant", async () => {
    const { TIER_TABLE } = await import("../../../src/agent/approvals/index.js");
    for (const name of [
      "wa_logout",
      "wa_set_alias",
      "wa_remove_alias",
      "wa_confirm_draft",
      "wa_memory_revert",
      "wa_login",
    ]) {
      expect(TIER_TABLE[name]?.tier, name).toBe("T3");
    }
  });
});
