/**
 * Local state bootstrap: state directory and assistant workspace (0700) and `config.json` (0600).
 * The assistant stays disabled unless `--with-assistant` is given. Never deletes or reorders the user's keys.
 */
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
import { type Locale, SUPPORTED_LOCALES } from "../i18n/locales.js";
import { assistantWorkspaceDir, parseAssistantConfig } from "../policy/index.js";
import type { InstallEnv } from "./ports.js";

export interface BootstrapResult {
  actions: string[];
  assistantEnabled: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function ensureDir(env: InstallEnv, path: string, actions: string[]): Promise<void> {
  const info = await env.fs.stat(path);
  if (!info.exists) {
    await env.fs.mkdir(path, 0o700);
    actions.push(t("installOps.bootstrap.createdDir", { path }));
  } else if ((info.mode & 0o077) !== 0) {
    await env.fs.chmod(path, 0o700);
    actions.push(t("installOps.bootstrap.fixedDirPermissions", { path }));
  }
}

export async function bootstrapConfig(
  env: InstallEnv,
  options: {
    withAssistant: boolean;
    language?: Locale;
    /**
     * Daily dollar limit written into a NEW configuration (`null` = off, for a subscription login). A configuration
     * that already exists is never given the key: without it the schema keeps 5, so no installation loosens on its own.
     */
    dailyBudgetUsd?: number | null;
  },
): Promise<BootstrapResult> {
  const actions: string[] = [];
  await ensureDir(env, env.stateDir, actions);

  const existing = await env.fs.readText(env.configPath);
  let root: Record<string, unknown> = {};
  if (existing !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch (error) {
      throw new WaError(
        "INVALID_INPUT",
        `${env.configPath} is not valid JSON (${error instanceof Error ? error.message : String(error)}). Fix it before installing.`,
      );
    }
    if (!isPlainObject(parsed)) {
      throw new WaError("INVALID_INPUT", `${env.configPath} must contain a JSON object.`);
    }
    root = parsed;
  }

  if (root.assistant !== undefined && !isPlainObject(root.assistant)) {
    throw new WaError("INVALID_INPUT", `"assistant" in ${env.configPath} must be an object.`);
  }
  const currentAssistant = isPlainObject(root.assistant) ? root.assistant : {};
  const newLimits =
    existing === null && options.dailyBudgetUsd !== undefined
      ? { limits: { dailyBudgetUsd: options.dailyBudgetUsd } }
      : {};
  const nextAssistant = options.withAssistant
    ? { ...currentAssistant, ...newLimits, enabled: true }
    : existing === null
      ? { enabled: false, ...newLimits }
      : currentAssistant;
  // Fail closed: an invalid `assistant` key blocks the install instead of being overwritten.
  const assistant = parseAssistantConfig(nextAssistant);

  if (
    options.language !== undefined &&
    !(SUPPORTED_LOCALES as readonly string[]).includes(options.language)
  ) {
    throw new WaError(
      "INVALID_INPUT",
      `Unsupported language "${options.language}". Supported: ${SUPPORTED_LOCALES.join(", ")}.`,
    );
  }
  const languageChanged = options.language !== undefined && root.language !== options.language;
  const base = existing === null || options.withAssistant ? { ...root, assistant: nextAssistant } : root;
  const next = options.language === undefined ? base : { ...base, language: options.language };
  const text = `${JSON.stringify(next, null, 2)}\n`;
  if (existing === null) {
    await env.fs.writeText(env.configPath, text, 0o600);
    actions.push(
      options.language
        ? t("lang.install.createdWithLanguage", {
            path: env.configPath,
            state: t(
              assistant.enabled ? "installOps.bootstrap.stateEnabled" : "installOps.bootstrap.stateDisabled",
            ),
            language: options.language,
          })
        : t("installOps.bootstrap.createdConfig", {
            path: env.configPath,
            state: t(
              assistant.enabled ? "installOps.bootstrap.stateEnabled" : "installOps.bootstrap.stateDisabled",
            ),
          }),
    );
  } else {
    const assistantChanged =
      options.withAssistant && JSON.stringify(root.assistant) !== JSON.stringify(nextAssistant);
    if (assistantChanged || languageChanged) {
      await env.fs.writeText(env.configPath, text, 0o600);
      if (assistantChanged) actions.push(t("installOps.bootstrap.setAssistantEnabled"));
      if (languageChanged)
        actions.push(t("lang.install.setLanguage", { language: String(options.language) }));
    }
    const info = await env.fs.stat(env.configPath);
    if ((info.mode & 0o077) !== 0) {
      await env.fs.chmod(env.configPath, 0o600);
      actions.push(t("installOps.bootstrap.fixedConfigPermissions", { path: env.configPath }));
    }
  }

  if (existing === null && options.dailyBudgetUsd !== undefined) {
    actions.push(
      options.dailyBudgetUsd === null
        ? t("settings.install.dailyLimitOff")
        : t("settings.install.dailyLimitSet", { amount: `US$ ${options.dailyBudgetUsd}` }),
    );
  }
  const workspace = assistantWorkspaceDir(assistant, env.stateDir);
  await ensureDir(env, `${env.stateDir}/assistant`, actions);
  await ensureDir(env, workspace, actions);
  return { actions, assistantEnabled: assistant.enabled };
}
