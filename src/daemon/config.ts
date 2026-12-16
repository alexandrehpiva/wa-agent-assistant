/**
 * `config.json` (0600): `policy`, `assistant` and `language` keys. Unknown keys are rejected with a helpful message.
 * Atomic writes (temporary file + rename).
 */
import { randomBytes } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { settingConfigValue, settingEntry } from "@wa-agent/contracts";
import type { PolicyConfig } from "../core/types.js";
import { WaError } from "../core/types.js";
import { type Locale, resolveLocale, SUPPORTED_LOCALES } from "../i18n/locales.js";
import {
  type AssistantConfig,
  canonicalizeMediaRoots,
  defaultPolicyConfig,
  parseAssistantConfig,
  parsePolicyConfig,
} from "../policy/index.js";
import type { DaemonPaths } from "./paths.js";

const ALLOWED_TOP_LEVEL_KEYS = ["policy", "assistant", "language"] as const;

export type PolicyPatch = {
  [K in keyof PolicyConfig]?: PolicyConfig[K] extends object
    ? PolicyConfig[K] extends unknown[]
      ? PolicyConfig[K]
      : Partial<PolicyConfig[K]>
    : PolicyConfig[K];
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates the top-level `language` key (any spelling `resolveLocale` knows). `undefined` = not set.
 * Not part of the approved-configuration snapshot: it never loosens the human gate.
 */
export function parseLanguage(raw: unknown, configPath: string): Locale | undefined {
  if (raw === undefined) return undefined;
  const locale = typeof raw === "string" ? resolveLocale(raw) : null;
  if (locale === null) {
    throw new WaError(
      "INVALID_INPUT",
      `"language" in ${configPath} must be one of: ${SUPPORTED_LOCALES.join(", ")}.`,
    );
  }
  return locale;
}

/** Full daemon configuration: policy and assistant (each key validated by its strict schema) and the language. */
export interface DaemonConfig {
  policy: PolicyConfig;
  assistant: AssistantConfig;
  /** Communication language from `config.json`; `undefined` when the key is absent. */
  language: Locale | undefined;
}

/**
 * Reads `config.json`; a missing file = safe defaults (assistant disabled). Errors say what to fix.
 * An invalid `assistant` key is also an error (fail closed), including an unknown key inside it.
 */
export async function loadDaemonConfig(paths: DaemonPaths): Promise<DaemonConfig> {
  let text: string;
  try {
    text = await readFile(paths.configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        policy: defaultPolicyConfig(paths.stateDir),
        assistant: parseAssistantConfig(undefined),
        language: undefined,
      };
    }
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new WaError(
      "INVALID_INPUT",
      `${paths.configPath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isPlainObject(raw)) {
    throw new WaError(
      "INVALID_INPUT",
      `${paths.configPath} must contain a JSON object like {"policy": {...}}.`,
    );
  }
  const unknownKeys = Object.keys(raw).filter(
    (key) => !(ALLOWED_TOP_LEVEL_KEYS as readonly string[]).includes(key),
  );
  if (unknownKeys.length > 0) {
    throw new WaError(
      "INVALID_INPUT",
      `Unknown key(s) in ${paths.configPath}: ${unknownKeys.join(", ")}. Allowed top-level keys: ${ALLOWED_TOP_LEVEL_KEYS.join(", ")}.`,
      { unknownKeys },
    );
  }
  const parsed = parsePolicyConfig(raw.policy ?? {}, { stateDir: paths.stateDir });
  return {
    policy: { ...parsed, mediaRoots: await canonicalizeMediaRoots(parsed.mediaRoots, paths.stateDir) },
    assistant: parseAssistantConfig(raw.assistant),
    language: parseLanguage(raw.language, paths.configPath),
  };
}

/** Policy only (kept for existing callers); validates the whole file. */
export async function loadPolicyConfig(paths: DaemonPaths): Promise<PolicyConfig> {
  return (await loadDaemonConfig(paths)).policy;
}

/** Assistant configuration only. */
export async function loadAssistantConfig(paths: DaemonPaths): Promise<AssistantConfig> {
  return (await loadDaemonConfig(paths)).assistant;
}

/** The raw `assistant` and `language` keys of the current file, so writing the policy does not erase them. */
async function readPreservedKeys(paths: DaemonPaths): Promise<{ assistant?: unknown; language?: unknown }> {
  try {
    const raw: unknown = JSON.parse(await readFile(paths.configPath, "utf8"));
    if (!isPlainObject(raw)) return {};
    return {
      ...(raw.assistant === undefined ? {} : { assistant: raw.assistant }),
      ...(raw.language === undefined ? {} : { language: raw.language }),
    };
  } catch {
    return {};
  }
}

/** Writes the policy atomically with 0600. */
export async function savePolicyConfig(paths: DaemonPaths, policy: PolicyConfig): Promise<void> {
  const validated = parsePolicyConfig(policy);
  const preserved = await readPreservedKeys(paths);
  const temp = `${paths.configPath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const content = { policy: validated, ...preserved };
    await writeFile(temp, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, paths.configPath);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Applies a partial patch over the current policy (merging `rateLimits`), validates and canonicalizes. Does not write. */
export async function mergePolicyPatch(
  current: PolicyConfig,
  partial: PolicyPatch,
  stateDir: string,
): Promise<PolicyConfig> {
  const parsed = parsePolicyConfig({
    ...current,
    ...partial,
    rateLimits: { ...current.rateLimits, ...(partial.rateLimits ?? {}) },
  });
  return { ...parsed, mediaRoots: await canonicalizeMediaRoots(parsed.mediaRoots, stateDir) };
}

/** Applies a partial patch (merging `rateLimits`), validates and writes. Returns the resulting policy. */
export async function updatePolicyConfig(paths: DaemonPaths, partial: PolicyPatch): Promise<PolicyConfig> {
  const current = await loadPolicyConfig(paths);
  const merged = await mergePolicyPatch(current, partial, paths.stateDir);
  await savePolicyConfig(paths, merged);
  return merged;
}

/**
 * Turns `assistant.enabled` on or off in the file, preserving the rest (policy and other assistant keys).
 * The resulting `assistant` key is validated by the strict schema before writing.
 */
export async function saveAssistantEnabled(paths: DaemonPaths, enabled: boolean): Promise<void> {
  await saveAssistantPatch(paths, (current) => ({ ...current, enabled }));
}

/**
 * Writes only `assistant.inbox.openSessions`, preserving the rest of the file. The change already went through the
 * human gate in the caller; here it only validates and writes atomically.
 */
export async function saveAssistantInboxOpenSessions(
  paths: DaemonPaths,
  openSessions: string[],
): Promise<void> {
  await saveAssistantPatch(paths, (current) => {
    const inbox = isPlainObject(current.inbox) ? current.inbox : {};
    return { ...current, inbox: { ...inbox, openSessions } };
  });
}

/**
 * Writes only `assistant.groups`, preserving the rest of the file. The change already went through the human gate
 * in the caller; here it only validates (strict schema) and writes atomically.
 */
export async function saveAssistantGroups(paths: DaemonPaths, groups: unknown[]): Promise<void> {
  await saveAssistantPatch(paths, (current) => ({ ...current, groups }));
}

/** Writes only `assistant.webChannel.enabled`, preserving the rest. The change already went through the human gate. */
export async function saveAssistantWebChannel(paths: DaemonPaths, enabled: boolean): Promise<void> {
  await saveAssistantPatch(paths, (current) => ({
    ...current,
    webChannel: { ...(isPlainObject(current.webChannel) ? current.webChannel : {}), enabled },
  }));
}

/** Writes only `assistant.doctor.acceptedWarnings` (doctor display), preserving the rest of the file. */
export async function saveAssistantAcceptedWarnings(
  paths: DaemonPaths,
  acceptedWarnings: unknown[],
): Promise<void> {
  await saveAssistantPatch(paths, (current) => ({
    ...current,
    doctor: { ...(isPlainObject(current.doctor) ? current.doctor : {}), acceptedWarnings },
  }));
}

/**
 * Writes the given adjustable limits (dotted path under `assistant`, number or `null`) into the file, creating the
 * section of a key when the file lacks it and preserving the rest. The change already went through the Settings
 * service (and, for a loosening, the code gate); here it only validates the whole `assistant` key with the strict
 * schema and writes atomically.
 */
export async function saveAssistantSettings(
  paths: DaemonPaths,
  values: Readonly<Record<string, number | null>>,
): Promise<void> {
  await saveAssistantPatch(paths, (current) => {
    const next = structuredClone(current);
    for (const [key, value] of Object.entries(values)) {
      const parts = key.split(".").slice(1);
      const last = parts.pop();
      if (last === undefined) throw new Error(`"${key}" is not a path under assistant`);
      let node: Record<string, unknown> = next;
      for (const part of parts) {
        const child = node[part];
        if (isPlainObject(child)) {
          node = child;
        } else {
          const created: Record<string, unknown> = {};
          node[part] = created;
          node = created;
        }
      }
      const entry = settingEntry(key);
      // A switch is the number 1 or 0 on the routes and a boolean in the file.
      node[last] = entry === undefined ? value : settingConfigValue(entry, value);
    }
    return next;
  });
}

async function saveAssistantPatch(
  paths: DaemonPaths,
  patch: (current: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  let raw: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(paths.configPath, "utf8"));
    if (isPlainObject(parsed)) raw = parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const current = isPlainObject(raw.assistant) ? raw.assistant : {};
  const assistant = patch(current);
  parseAssistantConfig(assistant);
  const temp = `${paths.configPath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify({ ...raw, assistant }, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, paths.configPath);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}
