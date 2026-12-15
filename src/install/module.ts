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
import { installWritingStyle, planWritingStyle, uninstallWritingStyle } from "./writing-style.js";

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
      .description(t("installOps.installModule.installDescription"))
      .option("--with-assistant", t("installOps.installModule.withAssistantOption"))
      .option("--language <locale>", t("lang.cli.installOption"))
      .option("--no-mcp", t("installOps.installModule.noMcpInstallOption"))
      .option("--label <label>", t("installOps.installModule.labelOption"), DEFAULT_LABEL)
      .option("--dry-run", t("installOps.installModule.dryRunOption"));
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
        const steps = [
          ...planInstall(env, options),
          ...(env.writingStyle ? planWritingStyle({ ...env.writingStyle, nodePath: env.nodePath }) : []),
        ];
        await ctx.emit(call, { dryRun: true, steps }, () =>
          [
            t("installOps.installModule.planHeader"),
            ...steps.map(
              (s, i) => `  ${i + 1}. ${s.description}${s.command ? `\n       $ ${s.command}` : ""}`,
            ),
          ].join("\n"),
        );
        return;
      }
      const report = await runInstall(env, options);
      if (env.writingStyle) {
        const style = await installWritingStyle({ ...env.writingStyle, nodePath: env.nodePath });
        report.actions.push(...style.actions);
        report.warnings.push(...style.warnings);
      }
      await ctx.emit(call, report, () =>
        [
          ...report.actions.map((a) => `- ${a}`),
          ...report.warnings.map((w) => `warning: ${w}`),
          t("installOps.installModule.runDoctorHint"),
        ].join("\n"),
      );
    });

    ctx.action(
      install.command("status").description(t("installOps.installModule.statusDescription")),
      async (call) => {
        const env = await resolveEnv(ctx);
        const status = await installStatus(env, String(call.opts.label ?? DEFAULT_LABEL));
        await ctx.emit(call, status, () =>
          [
            t("installOps.installModule.statusPlist", {
              state: status.plistPresent
                ? t(
                    status.plistUpToDate
                      ? "installOps.installModule.plistPresentUpToDate"
                      : "installOps.installModule.plistPresentDiffers",
                  )
                : t("installOps.installModule.plistNotInstalled"),
              path: status.plistPath,
            }),
            t("installOps.installModule.statusLaunchd", {
              state: status.launchd.loaded
                ? `${t("installOps.installModule.loaded")}${status.launchd.state ? ` (${status.launchd.state})` : ""}${status.launchd.pid ? `, pid ${status.launchd.pid}` : ""}`
                : t("installOps.installModule.notLoaded"),
            }),
            t("installOps.installModule.statusDaemon", {
              state: t(
                status.daemonHealthy
                  ? "installOps.installModule.running"
                  : "installOps.installModule.notRunning",
              ),
            }),
            t("installOps.installModule.statusMcp", {
              state:
                status.mcp === "unknown"
                  ? t("installOps.installModule.mcpUnknown")
                  : status.mcp.registered
                    ? t(
                        status.mcp.upToDate
                          ? "installOps.installModule.mcpRegistered"
                          : "installOps.installModule.mcpDifferentCommand",
                      )
                    : t("installOps.installModule.mcpNotRegistered"),
            }),
            t("installOps.installModule.statusAssistant", {
              state:
                status.assistantEnabled === "unknown"
                  ? t("installOps.installModule.unknown")
                  : t(
                      status.assistantEnabled
                        ? "installOps.installModule.enabled"
                        : "installOps.installModule.disabled",
                    ),
            }),
          ].join("\n"),
        );
      },
    );

    const uninstall = program
      .command("uninstall")
      .description(t("installOps.installModule.uninstallDescription"))
      .option("--purge-config", t("installOps.installModule.purgeConfigOption"))
      .option("--no-mcp", t("installOps.installModule.noMcpUninstallOption"))
      .option("--label <label>", t("installOps.installModule.labelOption"), DEFAULT_LABEL)
      .option("--yes", t("installOps.installModule.yesOption"));
    ctx.action(uninstall, async (call) => {
      if (call.opts.purgeConfig)
        await ctx.confirmDestructive(call, t("installOps.installModule.confirmDeleteConfig"));
      const env = await resolveEnv(ctx);
      const report = await runUninstall(env, {
        label: String(call.opts.label ?? DEFAULT_LABEL),
        purgeConfig: Boolean(call.opts.purgeConfig),
        registerMcp: call.opts.mcp !== false,
      });
      if (env.writingStyle) {
        const removed = await uninstallWritingStyle(env.writingStyle);
        if (
          removed.length > 0 &&
          report.actions.length === 1 &&
          report.actions[0] === t("installOps.installer.nothingToUninstall")
        )
          report.actions.length = 0;
        report.actions.push(...removed);
      }
      await ctx.emit(call, report, () => report.actions.map((a) => `- ${a}`).join("\n"));
    });
  };

  return { name: "install", rpcRoutes: {}, mcpTools: [], cliCommands: [register] };
}

export const installModule = createInstallModule(realEnv);
