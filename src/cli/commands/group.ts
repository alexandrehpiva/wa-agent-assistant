import type { Command } from "commander";
import type { GroupParticipantAction } from "../../core/api.js";
import { t } from "../../i18n/index.js";
import type { CliContext } from "../context.js";
import { renderGroup } from "../render.js";

const adminNote = (): string => t("cliCore.group.adminNote");

export function registerGroup(program: Command, ctx: CliContext): void {
  const group = program.command("group").description(t("cliCore.group.groupDesc"));
  group.addHelpText("after", t("cliCore.group.helpWithExamples", { note: adminNote() }));

  ctx.action(
    group.command("info <chat>", { isDefault: true }).description(t("cliCore.group.infoDesc")),
    async (call) => {
      const info = await (await ctx.api()).getGroupInfo(call.args[0] ?? "");
      await ctx.emit(call, info, () => renderGroup(info));
    },
  );

  ctx.action(
    group
      .command("create")
      .description(t("cliCore.group.createDesc"))
      .argument("<subject>", t("cliCore.group.subjectArg"))
      .argument("<participants...>", t("cliCore.group.participantsArg"))
      .addHelpText("after", adminNote()),
    async (call) => {
      const [subject = "", ...participants] = call.args;
      const info = await (await ctx.api()).createGroup({ subject, participants });
      await ctx.emit(call, info, () => t("cliCore.group.created", { group: renderGroup(info) }));
    },
  );

  const participantAction = (
    action: GroupParticipantAction,
    description: string,
    done: (count: number) => string,
    destructive: boolean,
  ) => {
    const cmd = group
      .command(`${action} <chat> <participants...>`)
      .description(description)
      .addHelpText("after", adminNote());
    if (destructive) cmd.option("-y, --yes", t("cliCore.group.skipConfirmOpt"));
    ctx.action(cmd, async (call) => {
      const [chat = "", ...participants] = call.args;
      if (destructive)
        await ctx.confirmDestructive(
          call,
          t("cliCore.group.removeConfirm", { count: participants.length, chat }),
        );
      const result = await (await ctx.api()).updateGroupParticipants({ chat, participants, action });
      await ctx.emit(call, result, () => done(participants.length));
    });
  };
  participantAction(
    "add",
    t("cliCore.group.addDesc"),
    (n) => t("cliCore.group.addedParticipants", { count: n }),
    false,
  );
  participantAction(
    "remove",
    t("cliCore.group.removeDesc"),
    (n) => t("cliCore.group.removedParticipants", { count: n }),
    true,
  );
  participantAction(
    "promote",
    t("cliCore.group.promoteDesc"),
    (n) => t("cliCore.group.promotedParticipants", { count: n }),
    false,
  );
  participantAction(
    "demote",
    t("cliCore.group.demoteDesc"),
    (n) => t("cliCore.group.demotedParticipants", { count: n }),
    false,
  );

  ctx.action(
    group
      .command("rename")
      .description(t("cliCore.group.renameDesc"))
      .argument("<chat>", t("cliCore.group.chatArg"))
      .argument("<subject>", t("cliCore.group.newSubjectArg"))
      .addHelpText("after", adminNote()),
    async (call) => {
      const [chat = "", subject = ""] = call.args;
      const result = await (await ctx.api()).updateGroup({ chat, subject });
      await ctx.emit(call, result, () => t("cliCore.group.renamed"));
    },
  );

  ctx.action(
    group
      .command("describe")
      .description(t("cliCore.group.describeDesc"))
      .argument("<chat>", t("cliCore.group.chatArg"))
      .argument("<description>", t("cliCore.group.newDescriptionArg"))
      .addHelpText("after", adminNote()),
    async (call) => {
      const [chat = "", description = ""] = call.args;
      const result = await (await ctx.api()).updateGroup({ chat, description });
      await ctx.emit(call, result, () => t("cliCore.group.described"));
    },
  );

  ctx.action(
    group
      .command("leave")
      .description(t("cliCore.group.leaveDesc"))
      .argument("<chat>", t("cliCore.group.chatArg"))
      .option("-y, --yes", t("cliCore.group.skipConfirmOpt"))
      .addHelpText("after", adminNote()),
    async (call) => {
      const chat = call.args[0] ?? "";
      await ctx.confirmDestructive(call, t("cliCore.group.leaveConfirm", { chat }));
      const result = await (await ctx.api()).leaveGroup({ chat });
      await ctx.emit(call, result, () => t("cliCore.group.left"));
    },
  );

  ctx.action(
    group
      .command("invite")
      .description(t("cliCore.group.inviteDesc"))
      .argument("<chat>", t("cliCore.group.chatArg")),
    async (call) => {
      const result = await (await ctx.api()).getGroupInviteLink({ chat: call.args[0] ?? "" });
      await ctx.emit(call, result, () => result.url);
    },
  );
}
