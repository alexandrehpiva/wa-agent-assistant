/**
 * Descriptor of the install module (`installModule`): commands `wa install [--dry-run]`,
 * `wa install status` and `wa uninstall`. No RPC routes or MCP tools: everything runs locally in the CLI, through
 * the `InstallEnv` ports. `--dry-run` only prints the plan (it calls no side-effect port).
 */
import type { Command } from "commander";
import { type CliContext, UsageError } from "../cli/context.js";
import type { AssistantModuleDescriptor } from "../core/agent-ports.js";
import { t } from "../i18n/index.js";
import { resolveLocale, SUPPORTED_LOCALES } from "../i18n/locales.js";
import { defaultInstallOptions, installStatus, planInstall, runInstall, runUninstall } from "./installer.js";
import { DEFAULT_LABEL, type InstallEnv } from "./ports.js";
import { createRealInstallEnv } from "./real.js";

type CliRegistrar = (program: Command, ctx: CliContext) => void;
type EnvResolver = (ctx: CliContext) => Promise<InstallEnv>;

const realEnv: EnvResolver = (ctx) =>
  createRealInstallEnv({
    home: ctx.deps.mcp.home,
    daemonRunning: async () => (await ctx.deps.daemon.status()).running,
  });

/** Creates the descriptor with an environment resolver (tests inject the fake). */
export function createInstallModule(resolveEnv: EnvResolver): AssistantModuleDescriptor<CliRegistrar> {
  const register: CliRegistrar = (program, ctx) => {
    const install = program
      .command("install")
      .description("install the daemon as a LaunchAgent (login + KeepAlive) and register the MCP server")
      .option("--with-assistant", "enable the assistant in config.json")
      .option("--language <locale>", t("lang.cli.installOption"))
      .option("--no-mcp", "do not register the MCP server in Claude Code")
      .option("--label <label>", "launchd label", DEFAULT_LABEL)
      .option("--dry-run", "print the plan without changing anything");
    ctx.action(install, async (call) => {
      const wantedLanguage = call.opts.language === undefined ? null : String(call.opts.language);
      const language = wantedLanguage === null ? null : resolveLocale(wantedLanguage);
      if (wantedLanguage !== null && language === null) {
        throw new UsageError(
          t("lang.cli.unknown", { value: wantedLanguage, list: SUPPORTED_LOCALES.join(", ") }),
        );
      }
      const env = await resolveEnv(ctx);
      const options = defaultInstallOptions({
        ...(language ? { language } : {}),
        withAssistant: Boolean(call.opts.withAssistant),
        registerMcp: call.opts.mcp !== false,
        label: String(call.opts.label ?? DEFAULT_LABEL),
      });
      if (call.opts.dryRun) {
        const steps = planInstall(env, options);
        await ctx.emit(call, { dryRun: true, steps }, () =>
          [
            "Plan (dry run, nothing was changed):",
            ...steps.map(
              (s, i) => `  ${i + 1}. ${s.description}${s.command ? `\n       $ ${s.command}` : ""}`,
            ),
          ].join("\n"),
        );
        return;
      }
      const report = await runInstall(env, options);
      await ctx.emit(call, report, () =>
        [
          ...report.actions.map((a) => `- ${a}`),
          ...report.warnings.map((w) => `warning: ${w}`),
          "Run `wa doctor` to verify the setup.",
        ].join("\n"),
      );
    });

    ctx.action(
      install
        .command("status")
        .description("show the LaunchAgent, daemon, MCP registration and assistant state"),
      async (call) => {
        const env = await resolveEnv(ctx);
        const status = await installStatus(env, String(call.opts.label ?? DEFAULT_LABEL));
        await ctx.emit(call, status, () =>
          [
            `LaunchAgent plist: ${status.plistPresent ? (status.plistUpToDate ? "present, up to date" : "present, DIFFERS from expected") : "not installed"} (${status.plistPath})`,
            `launchd: ${status.launchd.loaded ? `loaded${status.launchd.state ? ` (${status.launchd.state})` : ""}${status.launchd.pid ? `, pid ${status.launchd.pid}` : ""}` : "not loaded"}`,
            `daemon: ${status.daemonHealthy ? "running" : "not running"}`,
            `MCP: ${status.mcp === "unknown" ? "unknown (claude not found)" : status.mcp.registered ? (status.mcp.upToDate ? "registered" : "registered, DIFFERENT command") : "not registered"}`,
            `assistant: ${status.assistantEnabled === "unknown" ? "unknown" : status.assistantEnabled ? "enabled" : "disabled"}`,
          ].join("\n"),
        );
      },
    );

    const uninstall = program
      .command("uninstall")
      .description("remove the LaunchAgent and the MCP registration (the WhatsApp session is kept)")
      .option("--purge-config", "also delete config.json")
      .option("--no-mcp", "leave the MCP registration alone")
      .option("--label <label>", "launchd label", DEFAULT_LABEL)
      .option("--yes", "do not ask for confirmation");
    ctx.action(uninstall, async (call) => {
      if (call.opts.purgeConfig)
        await ctx.confirmDestructive(call, "Delete config.json (policy and assistant settings)?");
      const env = await resolveEnv(ctx);
      const report = await runUninstall(env, {
        label: String(call.opts.label ?? DEFAULT_LABEL),
        purgeConfig: Boolean(call.opts.purgeConfig),
        registerMcp: call.opts.mcp !== false,
      });
      await ctx.emit(call, report, () => report.actions.map((a) => `- ${a}`).join("\n"));
    });
  };

  return { name: "install", rpcRoutes: {}, mcpTools: [], cliCommands: [register] };
}

export const installModule = createInstallModule(realEnv);
