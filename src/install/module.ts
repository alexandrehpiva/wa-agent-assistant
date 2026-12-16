/**
 * Descriptor of the install module (`installModule`): commands `wa install [--dry-run]`,
 * `wa install status` and `wa uninstall`. No RPC routes or MCP tools: everything runs locally in the CLI, through
 * the `InstallEnv` ports. `--dry-run` only prints the plan (it calls no side-effect port).
 */
import type { Command } from "commander";
import { type CliContext, UsageError } from "../cli/context.js";
import type { AssistantModuleDescriptor } from "../core/agent-ports.js";
import { ServiceManager } from "../core/systemd.js";
import { t } from "../i18n/index.js";
import { resolveLocale, SUPPORTED_LOCALES } from "../i18n/locales.js";
import {
  defaultInstallOptions,
  defaultQueue,
  type InstallStatus,
  installStatus,
  type LoginKind,
  planInstall,
  queueLoginKind,
  runInstall,
  runUninstall,
} from "./installer.js";
import { DEFAULT_LABEL, type InstallEnv } from "./ports.js";
import { createRealInstallEnv } from "./real.js";

type CliRegistrar = (program: Command, ctx: CliContext) => void;
type EnvResolver = (ctx: CliContext) => Promise<InstallEnv>;

const realEnv: EnvResolver = (ctx) =>
  createRealInstallEnv({
    home: ctx.deps.mcp.home,
    daemonRunning: async () => (await ctx.deps.daemon.status()).running,
  });

/** The service lines of `wa install status`: the launchd ones as they always were, or the systemd user unit. */
function serviceStatusLines(status: InstallStatus): string[] {
  if (status.serviceManager === ServiceManager.Systemd) {
    return [
      t("installSystemd.status.unit", {
        state: status.plistPresent
          ? t(status.plistUpToDate ? "installSystemd.status.upToDate" : "installSystemd.status.differs")
          : t("installOps.installModule.plistNotInstalled"),
        path: status.plistPath,
      }),
      t("installSystemd.status.service", {
        state: status.launchd.loaded
          ? `${t("installSystemd.status.enabled")}${status.launchd.state ? ` (${status.launchd.state})` : ""}${status.launchd.pid ? `, pid ${status.launchd.pid}` : ""}`
          : t("installSystemd.status.notEnabled"),
      }),
    ];
  }
  return [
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
  ];
}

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
        const steps = planInstall(env, options);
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
      // The daily dollar limit of a NEW configuration depends on how Claude Code is billed. When that cannot be
      // determined with certainty, a terminal gets asked (the safe answer, "no", keeps the limit at 5); without a
      // terminal the installer keeps 5.
      let loginKind: LoginKind | undefined;
      if ((await env.fs.readText(env.configPath)) === null) {
        loginKind = await queueLoginKind(env, defaultQueue());
        if (loginKind === "unknown" && ctx.deps.io.interactive) {
          loginKind = (await ctx.deps.io.confirm(t("settings.install.loginQuestion")))
            ? "subscription"
            : "api-key";
        }
      }
      const report = await runInstall(env, { ...options, ...(loginKind ? { loginKind } : {}) });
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
            ...serviceStatusLines(status),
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
      await ctx.emit(call, report, () => report.actions.map((a) => `- ${a}`).join("\n"));
    });
  };

  return { name: "install", rpcRoutes: {}, mcpTools: [], cliCommands: [register] };
}

export const installModule = createInstallModule(realEnv);
