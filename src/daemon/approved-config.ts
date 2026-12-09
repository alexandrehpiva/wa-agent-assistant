/**
 * Snapshot of the last approved configuration (`<state>/config.approved.json`, 0600). The daemon compares every
 * candidate configuration (startup, reload, `policyUpdate`) against it: if anything became looser, the human
 * gate asks for the dialog. It lives outside `agent.sqlite` because the assistant may be disabled.
 *
 * Trust on first start: with no snapshot and no assistant enabled, the current configuration becomes the
 * baseline. Missing with the assistant already enabled, or corrupt, fails closed.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { EffectiveConfig } from "../agent/human-gate/config-diff.js";
import { parseAssistantConfig, parsePolicyConfig } from "../policy/index.js";

export function approvedConfigPath(stateDir: string): string {
  return join(stateDir, "config.approved.json");
}

/** Result of reading the snapshot: missing and corrupt are distinct cases. */
export type ApprovedConfigLoad =
  | { status: "ok"; config: EffectiveConfig; legacy: boolean }
  | { status: "missing" }
  | { status: "corrupt" };

/** Integrity marker: sha256 of the canonical content. Detects hand edits and truncation, not an attacker with the same uid. */
function digestOf(policy: unknown, assistant: unknown): string {
  return createHash("sha256").update(JSON.stringify({ policy, assistant })).digest("hex");
}

/**
 * Reads the snapshot. Missing file = `missing`; unreadable, invalid or with a non-matching integrity marker =
 * `corrupt`. A snapshot without a marker (written by an older version) is accepted once and rewritten.
 */
export async function loadApprovedConfig(path: string, stateDir: string): Promise<ApprovedConfigLoad> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { status: "missing" } : { status: "corrupt" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { status: "corrupt" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { status: "corrupt" };
  const obj = raw as Record<string, unknown>;
  const legacy = obj.integrity === undefined;
  if (!legacy && obj.integrity !== digestOf(obj.policy, obj.assistant)) return { status: "corrupt" };
  try {
    return {
      status: "ok",
      legacy,
      config: {
        policy: parsePolicyConfig(obj.policy ?? {}, { stateDir }),
        assistant: parseAssistantConfig(obj.assistant),
      },
    };
  } catch {
    return { status: "corrupt" };
  }
}

/** Writes the snapshot atomically with 0600, including the integrity marker. */
export async function saveApprovedConfig(path: string, config: EffectiveConfig): Promise<void> {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  // Reserialize so the digest covers exactly the bytes written (key order included).
  const policy: unknown = JSON.parse(JSON.stringify(config.policy));
  const assistant: unknown = JSON.parse(JSON.stringify(config.assistant));
  const body = { version: 1, policy, assistant, integrity: digestOf(policy, assistant) };
  try {
    await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}
