/**
 * Assembly of the `wa` program (commander) with injected dependencies, and execution that maps
 * errors to exit codes: 0 ok, 1 error, 2 usage, 3 denied by policy, 4 not connected.
 */
import { Command, CommanderError } from "commander";
import type { AssistantModuleDescriptor } from "../core/agent-ports.js";
import { registerActions } from "./commands/actions.js";
import { registerAdmin } from "./commands/admin.js";
import { registerAlias } from "./commands/alias.js";
import { registerDaemon } from "./commands/daemon.js";
import { registerGroup } from "./commands/group.js";
import { registerLang } from "./commands/lang.js";
import { registerRead } from "./commands/read.js";
import { registerSend } from "./commands/send.js";
import { registerSession } from "./commands/session.js";
import { CliContext, type CliDeps, classifyFailure, EXIT } from "./context.js";

/** Command registrar that an assistant module exports in `cliCommands`. */
export type CliRegistrar = (program: Command, ctx: CliContext) => void;

export function buildProgram(
  deps: CliDeps,
  modules: readonly AssistantModuleDescriptor<CliRegistrar>[] = [],
): Command {
  const ctx = new CliContext(deps);
  const program = new Command("wa");
  // Commander's stdout and stderr go through the injected `io`; `exitOverride` avoids process.exit.
  program.configureOutput({
    writeOut: (text) => deps.io.out(text),
    writeErr: (text) => deps.io.err(text),
  });
  program.exitOverride();
  program
    .description("Give AI agents (and yourself) safe, auditable access to WhatsApp Web from the terminal")
    .version(deps.version, "-V, --version")
    .option("--json", "machine-readable JSON output")
    .option("--home <dir>", "state directory (default: $WA_AGENT_HOME or ~/.wa-agent)")
    .showHelpAfterError("(run with --help for usage)")
    .showSuggestionAfterError()
    .addHelpText(
      "after",
      `
Getting started:
  $ wa login                  link your phone (scan the QR code)
  $ wa chats --unread         see what is waiting
  $ wa messages Maria         read a conversation
  $ wa mcp                    config to plug this into Claude Code / Desktop / Cursor

Safe by default: only reading is allowed until you change the policy (wa policy show).
Exit codes: 0 ok, 1 error, 2 usage, 3 denied by policy, 4 not connected / daemon down.`,
    );

  registerSession(program, ctx);
  registerRead(program, ctx);
  registerActions(program, ctx);
  registerSend(program, ctx);
  registerGroup(program, ctx);
  registerAlias(program, ctx);
  registerAdmin(program, ctx);
  registerDaemon(program, ctx);
  registerLang(program, ctx);
  // Assistant modules: only their descriptors are iterated; no new command is defined here.
  for (const module of modules) for (const register of module.cliCommands) register(program, ctx);
  return program;
}

/** Runs the program and returns the exit code; never calls `process.exit`. */
export async function runProgram(program: Command, deps: CliDeps, argv: string[]): Promise<number> {
  const wantsJson = argv.includes("--json");
  try {
    await program.parseAsync(argv, { from: "user" });
    return EXIT.ok;
  } catch (error) {
    if (error instanceof CommanderError) {
      if (
        error.code === "commander.helpDisplayed" ||
        error.code === "commander.version" ||
        error.code === "commander.help"
      ) {
        // `commander.help` = called without a subcommand: help was already shown, but it is a usage error.
        return error.code === "commander.help" ? EXIT.usage : EXIT.ok;
      }
      return EXIT.usage;
    }
    const failure = classifyFailure(error);
    if (wantsJson) {
      deps.io.err(
        `${JSON.stringify({ error: { code: failure.code, message: failure.message, hint: failure.hint } })}\n`,
      );
    } else {
      deps.io.err(`error: ${failure.message}\n${failure.hint ? `hint: ${failure.hint}\n` : ""}`);
    }
    return failure.exitCode;
  }
}
