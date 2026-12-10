import type { Command } from "commander";
import { t } from "../../i18n/index.js";
import type { CliContext } from "../context.js";
import { parsePositiveInt } from "../parse.js";

export function registerDaemon(program: Command, ctx: CliContext): void {
  const daemon = program.command("daemon").description(t("cliCore.daemon.daemonDesc"));
  daemon.addHelpText("after", t("cliCore.daemon.daemonHelp"));

  ctx.action(daemon.command("start").description(t("cliCore.daemon.startDesc")), async (call) => {
    const result = await ctx.deps.daemon.start();
    await ctx.emit(call, result, () =>
      result.alreadyRunning
        ? t("cliCore.daemon.alreadyRunning", { pid: result.pid ?? "?" })
        : t("cliCore.daemon.started", { pid: result.pid ?? "?" }),
    );
  });

  ctx.action(daemon.command("stop").description(t("cliCore.daemon.stopDesc")), async (call) => {
    const result = await ctx.deps.daemon.stop();
    await ctx.emit(call, result, () =>
      result.wasRunning ? t("cliCore.daemon.stopped") : t("cliCore.daemon.wasNotRunning"),
    );
  });

  ctx.action(daemon.command("restart").description(t("cliCore.daemon.restartDesc")), async (call) => {
    await ctx.deps.daemon.stop();
    const result = await ctx.deps.daemon.start();
    await ctx.emit(call, result, () => t("cliCore.daemon.restarted", { pid: result.pid ?? "?" }));
  });

  ctx.action(daemon.command("status").description(t("cliCore.daemon.statusDesc")), async (call) => {
    const state = await ctx.deps.daemon.status();
    await ctx.emit(call, state, () =>
      state.running
        ? t("cliCore.daemon.running", { pid: state.pid ?? "?", version: state.version ?? "?" })
        : t("cliCore.daemon.notRunning"),
    );
  });

  ctx.action(
    daemon
      .command("logs")
      .description(t("cliCore.daemon.logsDesc"))
      .option("-n, --lines <count>", t("cliCore.daemon.logsLinesOpt"), "50"),
    async (call) => {
      const lines = parsePositiveInt(String(call.opts.lines), "--lines");
      ctx.print((await ctx.deps.daemon.logs(lines)).trimEnd() || t("cliCore.daemon.logEmpty"));
    },
  );

  // Internal entry used by auto-start: runs the daemon in this process, in the foreground.
  const run = daemon.command("run", { hidden: true }).description(t("cliCore.daemon.runDesc"));
  run.action(async () => {
    await ctx.deps.daemon.run();
  });
}
