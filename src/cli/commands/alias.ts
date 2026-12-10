import type { Command } from "commander";
import { t } from "../../i18n/index.js";
import type { CliContext } from "../context.js";
import { formatClock, renderTable } from "../render.js";

const aliasNote = (): string => t("cliCore.alias.aliasNote");

export function registerAlias(program: Command, ctx: CliContext): void {
  const alias = program.command("alias").description(t("cliCore.alias.aliasDesc"));
  alias.addHelpText("after", t("cliCore.alias.helpWithExamples", { note: aliasNote() }));

  ctx.action(
    alias
      .command("set")
      .description(t("cliCore.alias.setDesc"))
      .argument("<name>", t("cliCore.alias.nicknameArg"))
      .argument("<chat>", t("cliCore.alias.chatArg"))
      .addHelpText("after", aliasNote()),
    async (call) => {
      const created = await (await ctx.api()).setAlias({
        alias: call.args[0] ?? "",
        chat: call.args[1] ?? "",
      });
      await ctx.emit(call, created, () =>
        t("cliCore.alias.aliasNow", { alias: created.alias, jid: created.jid }),
      );
    },
  );

  ctx.action(
    alias.command("rm").description(t("cliCore.alias.rmDesc")).argument("<name>", t("cliCore.alias.rmArg")),
    async (call) => {
      const name = call.args[0] ?? "";
      const result = await (await ctx.api()).removeAlias({ alias: name });
      await ctx.emit(call, result, () => t("cliCore.alias.removed", { alias: name }));
    },
  );

  ctx.action(alias.command("list").description(t("cliCore.alias.listDesc")), async (call) => {
    const items = await (await ctx.api()).listAliases();
    const timeZone = await ctx.timeZone();
    await ctx.emit(call, items, () =>
      renderTable(items, [
        { header: t("cliCore.alias.aliasHeader"), value: (a) => a.alias },
        { header: t("cliCore.alias.jidHeader"), value: (a) => a.jid, max: 40 },
        { header: t("cliCore.alias.createdHeader"), value: (a) => formatClock(a.createdAt, timeZone) },
      ]),
    );
  });
}
