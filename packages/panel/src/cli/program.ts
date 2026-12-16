import { Command } from "commander";
import { registerDb } from "./commands/db.js";
import { registerOpen } from "./commands/open.js";
import { registerRemote } from "./commands/remote.js";
import { registerServe } from "./commands/serve.js";
import { registerService } from "./commands/service.js";
import { registerSetup } from "./commands/setup.js";
import { registerStatus } from "./commands/status.js";
import type { CliDeps } from "./deps.js";

export function buildProgram(deps: CliDeps): Command {
  const program = new Command("wa-panel")
    .description("Local panel that organises the assistant's self chat into subjects")
    .exitOverride()
    .configureOutput({
      writeOut: (text) => deps.io.out(text.trimEnd()),
      writeErr: (text) => deps.io.err(text.trimEnd()),
    });
  registerSetup(program, deps);
  registerDb(program, deps);
  registerServe(program, deps);
  registerOpen(program, deps);
  registerRemote(program, deps);
  registerStatus(program, deps);
  registerService(program, deps);
  return program;
}
