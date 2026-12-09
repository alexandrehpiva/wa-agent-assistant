import type { Command } from "commander";
import type { CliContext } from "../context.js";
import { UsageError } from "../context.js";
import { parseDuration } from "../parse.js";

const TYPING_STATES = ["composing", "recording", "paused"] as const;

export function registerActions(program: Command, ctx: CliContext): void {
  ctx.action(
    program
      .command("read")
      .description("Mark a chat (or specific messages) as read; the sender may see blue ticks")
      .argument("<chat>", "JID, phone number or name")
      .argument("[messageIds...]", "specific message ids; omit to mark the latest incoming ones")
      .addHelpText("after", "\nNeeds policy mode interact or higher.\n\nExample:\n  $ wa read Maria"),
    async (call) => {
      const [chat = "", ...messageIds] = call.args;
      const result = await (await ctx.api()).markRead({ chat, ...(messageIds.length ? { messageIds } : {}) });
      await ctx.emit(call, result, () => "Marked as read.");
    },
  );

  ctx.action(
    program
      .command("react")
      .description("React to a message with an emoji (empty string removes your reaction)")
      .argument("<chat>", "JID, phone number or name")
      .argument("<messageId>", "message id")
      .argument("<emoji>", 'emoji, or "" to remove')
      .addHelpText(
        "after",
        '\nNeeds policy mode interact or higher.\n\nExamples:\n  $ wa react Maria 3EB0A1B2C3 "👍"\n  $ wa react Maria 3EB0A1B2C3 ""',
      ),
    async (call) => {
      const [chat = "", messageId = "", emoji = ""] = call.args;
      const result = await (await ctx.api()).react({ chat, messageId, emoji });
      await ctx.emit(call, result, () => (emoji ? `Reacted ${emoji}.` : "Reaction removed."));
    },
  );

  ctx.action(
    program
      .command("star")
      .description("Star a message (use --off to unstar)")
      .argument("<chat>", "JID, phone number or name")
      .argument("<messageId>", "message id")
      .option("--off", "unstar instead"),
    async (call) => {
      const [chat = "", messageId = ""] = call.args;
      const result = await (await ctx.api()).star({ chat, messageId, starred: !call.opts.off });
      await ctx.emit(call, result, () => (call.opts.off ? "Unstarred." : "Starred."));
    },
  );

  ctx.action(
    program
      .command("pin")
      .description("Pin a chat to the top (use --off to unpin)")
      .argument("<chat>", "JID, phone number or name")
      .option("--off", "unpin instead"),
    async (call) => {
      const result = await (await ctx.api()).pinChat({ chat: call.args[0] ?? "", pinned: !call.opts.off });
      await ctx.emit(call, result, () => (call.opts.off ? "Unpinned." : "Pinned."));
    },
  );

  ctx.action(
    program
      .command("mute")
      .description("Mute a chat for a duration, or unmute it with --off")
      .argument("<chat>", "JID, phone number or name")
      .option("--for <duration>", '30m, 8h, 1d, 1w or "forever"', "8h")
      .option("--off", "unmute instead")
      .addHelpText("after", "\nExamples:\n  $ wa mute Family --for 1d\n  $ wa mute Family --off"),
    async (call) => {
      const durationMs = call.opts.off ? null : parseDuration(String(call.opts.for), "--for");
      const result = await (await ctx.api()).muteChat({ chat: call.args[0] ?? "", durationMs });
      await ctx.emit(call, result, () =>
        durationMs === null ? "Unmuted." : `Muted for ${String(call.opts.for)}.`,
      );
    },
  );

  ctx.action(
    program
      .command("archive")
      .description("Archive a chat (use --off to unarchive)")
      .argument("<chat>", "JID, phone number or name")
      .option("--off", "unarchive instead"),
    async (call) => {
      const result = await (await ctx.api()).archiveChat({
        chat: call.args[0] ?? "",
        archived: !call.opts.off,
      });
      await ctx.emit(call, result, () => (call.opts.off ? "Unarchived." : "Archived."));
    },
  );

  ctx.action(
    program
      .command("typing")
      .description('Show "typing..." (or "recording...") in a chat; the other person sees it')
      .argument("<chat>", "JID, phone number or name")
      .argument("[state]", `${TYPING_STATES.join(" | ")}`, "composing"),
    async (call) => {
      const state = call.args[1] ?? "composing";
      if (!TYPING_STATES.includes(state as (typeof TYPING_STATES)[number])) {
        throw new UsageError(`state must be one of ${TYPING_STATES.join(", ")}`);
      }
      const result = await (await ctx.api()).setTyping({
        chat: call.args[0] ?? "",
        state: state as (typeof TYPING_STATES)[number],
      });
      await ctx.emit(call, result, () => `Typing state: ${state}.`);
    },
  );
}
