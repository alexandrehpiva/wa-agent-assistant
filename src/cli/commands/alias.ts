import type { Command } from "commander";
import type { CliContext } from "../context.js";
import { formatClock, renderTable } from "../render.js";

const ALIAS_NOTE =
  "\nAliases are local to this machine and only you can change them (agents are denied). They fix names the phone's address book never shares with linked devices.";

export function registerAlias(program: Command, ctx: CliContext): void {
  const alias = program
    .command("alias")
    .description("Give local nicknames to chats and contacts (so `wa send text Beto ...` works)");
  alias.addHelpText(
    "after",
    `${ALIAS_NOTE}

Examples:
  $ wa alias set Beto 5511999999999
  $ wa alias set Mom "Maria Souza"
  $ wa alias list
  $ wa alias rm Beto`,
  );

  ctx.action(
    alias
      .command("set")
      .description("Create or replace an alias (case- and accent-insensitive)")
      .argument("<name>", "the nickname")
      .argument("<chat>", "JID, phone number or an existing chat/contact name (not another alias)")
      .addHelpText("after", ALIAS_NOTE),
    async (call) => {
      const created = await (await ctx.api()).setAlias({
        alias: call.args[0] ?? "",
        chat: call.args[1] ?? "",
      });
      await ctx.emit(call, created, () => `Alias "${created.alias}" now points to ${created.jid}.`);
    },
  );

  ctx.action(
    alias.command("rm").description("Remove an alias").argument("<name>", "the nickname to remove"),
    async (call) => {
      const name = call.args[0] ?? "";
      const result = await (await ctx.api()).removeAlias({ alias: name });
      await ctx.emit(call, result, () => `Alias "${name}" removed.`);
    },
  );

  ctx.action(alias.command("list").description("List aliases"), async (call) => {
    const items = await (await ctx.api()).listAliases();
    const timeZone = await ctx.timeZone();
    await ctx.emit(call, items, () =>
      renderTable(items, [
        { header: "alias", value: (a) => a.alias },
        { header: "jid", value: (a) => a.jid, max: 40 },
        { header: "created", value: (a) => formatClock(a.createdAt, timeZone) },
      ]),
    );
  });
}
