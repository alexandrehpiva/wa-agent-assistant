/**
 * The communication language in `config.json` (top-level `language` key). Reading never throws on a missing or
 * unreadable file; writing keeps every other key and never touches `config.approved.json`: the language is not
 * part of the approved configuration, so changing it does not go through the human gate.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { EnvKey, readEnv } from "../core/env.js";
import { WaError } from "../core/types.js";
import { pickLocale, setLocale } from "../i18n/index.js";
import { type Locale, SUPPORTED_LOCALES } from "../i18n/locales.js";
import type { DaemonPaths } from "./paths.js";

type ConfigFile = Pick<DaemonPaths, "configPath">;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function languageOf(text: string): string | undefined {
  try {
    const raw: unknown = JSON.parse(text);
    return isPlainObject(raw) && typeof raw.language === "string" ? raw.language : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The raw `language` string of the file (not validated: `pickLocale` reports an unsupported value), or
 * `undefined` when the file or the key is missing or the file is not valid JSON.
 */
export async function readLanguage(paths: ConfigFile): Promise<string | undefined> {
  try {
    return languageOf(await readFile(paths.configPath, "utf8"));
  } catch {
    return undefined;
  }
}

/** Same as `readLanguage`, synchronous: the CLI needs it before the commands (and their help texts) are built. */
export function readLanguageSync(paths: ConfigFile): string | undefined {
  try {
    return languageOf(readFileSync(paths.configPath, "utf8"));
  } catch {
    return undefined;
  }
}

/** Writes `language` atomically (temporary file + rename, 0600), keeping every other key. */
export async function saveLanguage(paths: ConfigFile, locale: Locale): Promise<void> {
  if (!(SUPPORTED_LOCALES as readonly string[]).includes(locale)) {
    throw new WaError(
      "INVALID_INPUT",
      `Unsupported language "${locale}". Supported: ${SUPPORTED_LOCALES.join(", ")}.`,
    );
  }
  let raw: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(paths.configPath, "utf8"));
    if (!isPlainObject(parsed)) {
      throw new WaError("INVALID_INPUT", `${paths.configPath} must contain a JSON object.`);
    }
    raw = parsed;
  } catch (error) {
    if (error instanceof WaError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new WaError(
        "INVALID_INPUT",
        `${paths.configPath} could not be read as JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const temp = `${paths.configPath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify({ ...raw, language: locale }, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, paths.configPath);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Where the active language came from, and values that were ignored because they are not supported. */
export type LanguagePick = ReturnType<typeof pickLocale>;

/** The language now in force: `WA_AGENT_LANG`, then the file value `config`, then the default. Does not set it. */
export function currentLanguage(config: string | undefined): LanguagePick {
  return pickLocale({ env: readEnv(EnvKey.AgentLang), config });
}

/** Picks the language (see `currentLanguage`) and makes it the process language. Used at boot and on every reload. */
export function applyLanguage(config: string | undefined): LanguagePick {
  const picked = currentLanguage(config);
  setLocale(picked.locale);
  return picked;
}
