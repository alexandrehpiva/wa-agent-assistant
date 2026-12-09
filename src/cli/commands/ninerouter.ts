/**
 * `wa 9router key set|status|remove`: the local 9router API key lives only in the Keychain; it is read from the configuration without being echoed.
 */
import type { Command } from "commander";
import type { NineRouterKeyStore } from "../../secrets/ninerouter-keychain.js";
import { type CliContext, UsageError } from "../context.js";
import { renderKeyValues } from "../render.js";
import { readHidden } from "../terminal-input.js";

export interface NineRouterCliDeps {
  keychain: NineRouterKeyStore;
}

export function createNineRouterRegistrar(
  deps: NineRouterCliDeps,
): (program: Command, ctx: CliContext) => void {
  return (program, ctx) => {
    const nine = program
      .command("9router")
      .description("Manage the local 9router API key used by assistant.backends openai-http");

    const key = nine.command("key").description("API key stored only in the macOS Keychain");

    ctx.action(
      key
        .command("set")
        .description("Save the 9router API key (hidden typing; never stored in config.json)")
        .addHelpText(
          "after",
          `
Run in your own terminal. The key is read with hidden input and written to the Keychain only.

Example:
  $ wa 9router key set`,
        ),
      async () => {
        if (!ctx.deps.io.interactive) {
          throw new UsageError(
            "wa 9router key set needs an interactive terminal.",
            "Run it yourself so the key is never captured by an agent transcript or a log.",
          );
        }
        const value = await readHidden("Paste the 9router API key (input hidden): ");
        if (value === null || value.length === 0)
          throw new UsageError("No API key entered; nothing was saved.");
        deps.keychain.write(value);
        ctx.print("9router API key saved in the Keychain (wa-agent-assistant.9router).");
      },
    );

    ctx.action(
      key.command("status").description("Report whether a 9router API key is stored (never prints the key)"),
      async () => {
        ctx.print(
          renderKeyValues([
            ["stored", deps.keychain.exists() ? "yes" : "no"],
            ["keyRef", "keychain:9router"],
          ]),
        );
      },
    );

    ctx.action(
      key.command("remove").description("Remove the 9router API key from the Keychain"),
      async () => {
        if (!deps.keychain.exists()) {
          ctx.print("No 9router API key is stored.");
          return;
        }
        if (
          ctx.deps.io.interactive &&
          !(await ctx.deps.io.confirm("Remove the 9router API key from the Keychain?"))
        )
          throw new UsageError("Aborted: nothing was changed.");
        deps.keychain.remove();
        ctx.print("9router API key removed from the Keychain.");
      },
    );
  };
}
