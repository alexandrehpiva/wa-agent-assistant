import type { Command } from "commander";
import { t } from "../../i18n/index.js";
import type { CliContext } from "../context.js";
import { UsageError } from "../context.js";
import { parseDuration } from "../parse.js";

const TYPING_STATES = ["composing", "recording", "paused"] as const;

export function registerActions(program: Command, ctx: CliContext): void {
  ctx.action(
    program
      .command("read")
      .description(t("cliData.actions.readDescription"))
      .argument("<chat>", t("cliData.actions.chatArg"))
      .argument("[messageIds...]", t("cliData.actions.readMessageIds"))
      .addHelpText("after", t("cliData.actions.readHelp")),
    async (call) => {
      const [chat = "", ...messageIds] = call.args;
      const result = await (await ctx.api()).markRead({ chat, ...(messageIds.length ? { messageIds } : {}) });
      await ctx.emit(call, result, () => t("cliData.actions.readDone"));
    },
  );

  ctx.action(
    program
      .command("react")
      .description(t("cliData.actions.reactDescription"))
      .argument("<chat>", t("cliData.actions.chatArg"))
      .argument("<messageId>", t("cliData.actions.messageId"))
      .argument("<emoji>", t("cliData.actions.reactEmojiArg"))
      .addHelpText("after", t("cliData.actions.reactHelp")),
    async (call) => {
      const [chat = "", messageId = "", emoji = ""] = call.args;
      const result = await (await ctx.api()).react({ chat, messageId, emoji });
      await ctx.emit(call, result, () =>
        emoji ? t("cliData.actions.reacted", { emoji }) : t("cliData.actions.reactionRemoved"),
      );
    },
  );

  ctx.action(
    program
      .command("star")
      .description(t("cliData.actions.starDescription"))
      .argument("<chat>", t("cliData.actions.chatArg"))
      .argument("<messageId>", t("cliData.actions.messageId"))
      .option("--off", t("cliData.actions.unstarOption")),
    async (call) => {
      const [chat = "", messageId = ""] = call.args;
      const result = await (await ctx.api()).star({ chat, messageId, starred: !call.opts.off });
      await ctx.emit(call, result, () =>
        call.opts.off ? t("cliData.actions.unstarred") : t("cliData.actions.starred"),
      );
    },
  );

  ctx.action(
    program
      .command("pin")
      .description(t("cliData.actions.pinDescription"))
      .argument("<chat>", t("cliData.actions.chatArg"))
      .option("--off", t("cliData.actions.unpinOption")),
    async (call) => {
      const result = await (await ctx.api()).pinChat({ chat: call.args[0] ?? "", pinned: !call.opts.off });
      await ctx.emit(call, result, () =>
        call.opts.off ? t("cliData.actions.unpinned") : t("cliData.actions.pinned"),
      );
    },
  );

  ctx.action(
    program
      .command("mute")
      .description(t("cliData.actions.muteDescription"))
      .argument("<chat>", t("cliData.actions.chatArg"))
      .option("--for <duration>", t("cliData.actions.muteForOption"), "8h")
      .option("--off", t("cliData.actions.unmuteOption"))
      .addHelpText("after", t("cliData.actions.muteHelp")),
    async (call) => {
      const durationMs = call.opts.off ? null : parseDuration(String(call.opts.for), "--for");
      const result = await (await ctx.api()).muteChat({ chat: call.args[0] ?? "", durationMs });
      await ctx.emit(call, result, () =>
        durationMs === null
          ? t("cliData.actions.unmuted")
          : t("cliData.actions.muted", { duration: String(call.opts.for) }),
      );
    },
  );

  ctx.action(
    program
      .command("archive")
      .description(t("cliData.actions.archiveDescription"))
      .argument("<chat>", t("cliData.actions.chatArg"))
      .option("--off", t("cliData.actions.unarchiveOption")),
    async (call) => {
      const result = await (await ctx.api()).archiveChat({
        chat: call.args[0] ?? "",
        archived: !call.opts.off,
      });
      await ctx.emit(call, result, () =>
        call.opts.off ? t("cliData.actions.unarchived") : t("cliData.actions.archived"),
      );
    },
  );

  ctx.action(
    program
      .command("typing")
      .description(t("cliData.actions.typingDescription"))
      .argument("<chat>", t("cliData.actions.chatArg"))
      .argument("[state]", `${TYPING_STATES.join(" | ")}`, "composing"),
    async (call) => {
      const state = call.args[1] ?? "composing";
      if (!TYPING_STATES.includes(state as (typeof TYPING_STATES)[number])) {
        throw new UsageError(t("cliData.actions.typingStateInvalid", { states: TYPING_STATES.join(", ") }));
      }
      const result = await (await ctx.api()).setTyping({
        chat: call.args[0] ?? "",
        state: state as (typeof TYPING_STATES)[number],
      });
      await ctx.emit(call, result, () => t("cliData.actions.typingState", { state }));
    },
  );
}
