import type { Command } from "commander";
import { loadState } from "../../config/index.js";
import { composeArguments, composeEnvironment } from "../compose-command.js";
import type { CliDeps } from "../deps.js";

export function registerDb(program: Command, deps: CliDeps): void {
  const db = program.command("db").description("Manage the MongoDB container of the panel");

  async function compose(args: string[], failure: string): Promise<void> {
    const state = loadState(deps.environment);
    const code = await deps.runner(
      "docker",
      composeArguments(deps.composeFile, ...args),
      composeEnvironment(state),
    );
    if (code !== 0) throw new Error(`${failure} (docker exited with code ${code}).`);
  }

  db.command("up")
    .description("Start MongoDB (127.0.0.1 only) and wait until it is healthy")
    .action(async () => {
      await compose(["up", "-d", "--wait"], "Could not start MongoDB");
      deps.io.out("MongoDB is running.");
    });

  db.command("down")
    .description("Stop MongoDB; the data volume is kept")
    .action(async () => {
      await compose(["down"], "Could not stop MongoDB");
      deps.io.out("MongoDB is stopped. The data volume was kept.");
    });

  db.command("status")
    .description("Show the MongoDB container")
    .action(async () => {
      await compose(["ps"], "Could not read the container state");
    });
}
