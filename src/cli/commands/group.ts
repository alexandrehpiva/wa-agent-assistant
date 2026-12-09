import type { Command } from "commander";
import type { GroupParticipantAction } from "../../core/api.js";
import type { CliContext } from "../context.js";
import { renderGroup } from "../render.js";

const ADMIN_NOTE =
  '\nGroup administration needs policy mode `send` and `allowGroups` on. With `groupSendConfirmation` "always" (default) each change waits for the owner\'s yes on WhatsApp; with "off" the group must be in the allowlist (`wa policy show`).';

export function registerGroup(program: Command, ctx: CliContext): void {
  const group = program
    .command("group")
    .description("Inspect and administer a group (list groups with `wa groups`)");
  group.addHelpText(
    "after",
    `${ADMIN_NOTE}

Examples:
  $ wa group Family                       # same as: wa group info Family
  $ wa group create "Trip" 5511999999999 5511988887777
  $ wa group add Trip 5511977776666
  $ wa group invite Trip`,
  );

  ctx.action(
    group
      .command("info <chat>", { isDefault: true })
      .description("Show a group's subject, settings and participants"),
    async (call) => {
      const info = await (await ctx.api()).getGroupInfo(call.args[0] ?? "");
      await ctx.emit(call, info, () => renderGroup(info));
    },
  );

  ctx.action(
    group
      .command("create")
      .description("Create a group (notifies every participant)")
      .argument("<subject>", "group name")
      .argument("<participants...>", "phone numbers or JIDs")
      .addHelpText("after", ADMIN_NOTE),
    async (call) => {
      const [subject = "", ...participants] = call.args;
      const info = await (await ctx.api()).createGroup({ subject, participants });
      await ctx.emit(call, info, () => `Group created.\n${renderGroup(info)}`);
    },
  );

  const participantAction = (
    action: GroupParticipantAction,
    description: string,
    past: string,
    destructive: boolean,
  ) => {
    const cmd = group
      .command(`${action} <chat> <participants...>`)
      .description(description)
      .addHelpText("after", ADMIN_NOTE);
    if (destructive) cmd.option("-y, --yes", "skip the confirmation prompt");
    ctx.action(cmd, async (call) => {
      const [chat = "", ...participants] = call.args;
      if (destructive)
        await ctx.confirmDestructive(call, `Remove ${participants.length} participant(s) from ${chat}?`);
      const result = await (await ctx.api()).updateGroupParticipants({ chat, participants, action });
      await ctx.emit(call, result, () => `${past} ${participants.length} participant(s).`);
    });
  };
  participantAction("add", "Add participants to a group", "Added", false);
  participantAction("remove", "Remove participants from a group", "Removed", true);
  participantAction("promote", "Make participants admins", "Promoted", false);
  participantAction("demote", "Remove admin rights from participants", "Demoted", false);

  ctx.action(
    group
      .command("rename")
      .description("Change the group subject")
      .argument("<chat>", "group JID or name")
      .argument("<subject>", "new group name")
      .addHelpText("after", ADMIN_NOTE),
    async (call) => {
      const [chat = "", subject = ""] = call.args;
      const result = await (await ctx.api()).updateGroup({ chat, subject });
      await ctx.emit(call, result, () => "Group renamed.");
    },
  );

  ctx.action(
    group
      .command("describe")
      .description("Change the group description")
      .argument("<chat>", "group JID or name")
      .argument("<description>", "new description")
      .addHelpText("after", ADMIN_NOTE),
    async (call) => {
      const [chat = "", description = ""] = call.args;
      const result = await (await ctx.api()).updateGroup({ chat, description });
      await ctx.emit(call, result, () => "Group description updated.");
    },
  );

  ctx.action(
    group
      .command("leave")
      .description("Leave a group (destructive: rejoining needs a new invite)")
      .argument("<chat>", "group JID or name")
      .option("-y, --yes", "skip the confirmation prompt")
      .addHelpText("after", ADMIN_NOTE),
    async (call) => {
      const chat = call.args[0] ?? "";
      await ctx.confirmDestructive(call, `Leave group ${chat}?`);
      const result = await (await ctx.api()).leaveGroup({ chat });
      await ctx.emit(call, result, () => "You left the group.");
    },
  );

  ctx.action(
    group
      .command("invite")
      .description("Print the group invite link (treat it as a secret)")
      .argument("<chat>", "group JID or name"),
    async (call) => {
      const result = await (await ctx.api()).getGroupInviteLink({ chat: call.args[0] ?? "" });
      await ctx.emit(call, result, () => result.url);
    },
  );
}
