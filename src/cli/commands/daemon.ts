import type { Command } from "commander";
import type { CliContext } from "../context.js";
import { parsePositiveInt } from "../parse.js";

export function registerDaemon(program: Command, ctx: CliContext): void {
  const daemon = program
    .command("daemon")
    .description("Manage the local wa daemon that owns the WhatsApp session");
  daemon.addHelpText(
    "after",
    `
The daemon starts automatically when a command needs it. Use these commands to control it explicitly.

Examples:
  $ wa daemon start
  $ wa daemon status --json
  $ wa daemon logs -n 100
  $ wa daemon stop`,
  );

  ctx.action(daemon.command("start").description("Start the daemon in the background"), async (call) => {
    const result = await ctx.deps.daemon.start();
    await ctx.emit(call, result, () =>
      result.alreadyRunning
        ? `Daemon already running (pid ${result.pid ?? "?"}).`
        : `Daemon started (pid ${result.pid ?? "?"}).`,
    );
  });

  ctx.action(
    daemon.command("stop").description("Stop the daemon (the WhatsApp session stays linked)"),
    async (call) => {
      const result = await ctx.deps.daemon.stop();
      await ctx.emit(call, result, () => (result.wasRunning ? "Daemon stopped." : "Daemon was not running."));
    },
  );

  ctx.action(daemon.command("restart").description("Stop and start the daemon"), async (call) => {
    await ctx.deps.daemon.stop();
    const result = await ctx.deps.daemon.start();
    await ctx.emit(call, result, () => `Daemon restarted (pid ${result.pid ?? "?"}).`);
  });

  ctx.action(daemon.command("status").description("Show whether the daemon is running"), async (call) => {
    const state = await ctx.deps.daemon.status();
    await ctx.emit(call, state, () =>
      state.running
        ? `Daemon running (pid ${state.pid ?? "?"}, version ${state.version ?? "?"}).`
        : "Daemon not running. Start it with `wa daemon start`.",
    );
  });

  ctx.action(
    daemon
      .command("logs")
      .description("Print the last lines of daemon.log")
      .option("-n, --lines <count>", "number of lines", "50"),
    async (call) => {
      const lines = parsePositiveInt(String(call.opts.lines), "--lines");
      ctx.print((await ctx.deps.daemon.logs(lines)).trimEnd() || "(log is empty)");
    },
  );

  // Internal entry used by auto-start: runs the daemon in this process, in the foreground.
  const run = daemon
    .command("run", { hidden: true })
    .description("Run the daemon in the foreground (internal)");
  run.action(async () => {
    await ctx.deps.daemon.run();
  });
}
