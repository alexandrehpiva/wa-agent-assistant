/**
 * `wa 9router key set|status|remove`: the local 9router API key lives only in the Keychain; it is read from the configuration without being echoed.
 */
import type { Command } from "commander";
import { t } from "../../i18n/index.js";
import type { NineRouterKeyStore } from "../../secrets/ninerouter-keychain.js";
import { type CliContext, UsageError } from "../context.js";
import { renderKeyValues } from "../render.js";
import { readHidden } from "../terminal-input.js";

export interface NineRouterCliDeps {
  keychain: NineRouterKeyStore;
  /** Warning to show after the key is written (`null` on the Keychain). */
  storageNotice?: () => string | null;
}

export function createNineRouterRegistrar(
  deps: NineRouterCliDeps,
): (program: Command, ctx: CliContext) => void {
  const fileBacked = (): boolean => (deps.storageNotice?.() ?? null) !== null;
  return (program, ctx) => {
    const nine = program.command("9router").description(t("cliCore.ninerouter.nineDesc"));

    const key = nine.command("key").description(t("cliCore.ninerouter.keyDesc"));

    ctx.action(
      key
        .command("set")
        .description(t("cliCore.ninerouter.setDesc"))
        .addHelpText("after", t("cliCore.ninerouter.setHelp")),
      async () => {
        if (!ctx.deps.io.interactive) {
          throw new UsageError(
            t("cliCore.ninerouter.setNeedsTerminal"),
            t("cliCore.ninerouter.setRunYourself"),
          );
        }
        const value = await readHidden(t("cliCore.ninerouter.pasteKey"));
        if (value === null || value.length === 0) throw new UsageError(t("cliCore.ninerouter.noKeyEntered"));
        deps.keychain.write(value);
        const notice = deps.storageNotice?.();
        if (notice) ctx.warn(notice);
        ctx.print(t(fileBacked() ? "cliCore.ninerouter.keySavedFile" : "cliCore.ninerouter.keySaved"));
      },
    );

    ctx.action(key.command("status").description(t("cliCore.ninerouter.statusDesc")), async () => {
      ctx.print(
        renderKeyValues([
          [
            t("cliCore.ninerouter.storedLabel"),
            deps.keychain.exists() ? t("cliCore.ninerouter.yes") : t("cliCore.ninerouter.no"),
          ],
          ["keyRef", "keychain:9router"],
        ]),
      );
    });

    ctx.action(key.command("remove").description(t("cliCore.ninerouter.removeDesc")), async () => {
      if (!deps.keychain.exists()) {
        ctx.print(t("cliCore.ninerouter.noKeyStored"));
        return;
      }
      if (
        ctx.deps.io.interactive &&
        !(await ctx.deps.io.confirm(
          fileBacked() ? t("cliCore.ninerouter.removeConfirmFile") : t("cliCore.ninerouter.removeConfirm"),
        ))
      )
        throw new UsageError(t("cliCore.ninerouter.aborted"));
      deps.keychain.remove();
      ctx.print(fileBacked() ? t("cliCore.ninerouter.keyRemovedFile") : t("cliCore.ninerouter.keyRemoved"));
    });
  };
}
