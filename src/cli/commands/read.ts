import type { Command } from "commander";
import type { NewMessagesInput } from "../../core/api.js";
import type { Message, MessageKind } from "../../core/types.js";
import { t } from "../../i18n/index.js";
import { type Call, type CliContext, UsageError } from "../context.js";
import { parsePositiveInt, parseTime } from "../parse.js";
import { formatBytes, renderChatTable, renderMessages, renderTable } from "../render.js";

const MESSAGE_KINDS: MessageKind[] = [
  "text",
  "image",
  "video",
  "audio",
  "voice",
  "document",
  "sticker",
  "location",
  "contact",
  "poll",
  "reaction",
  "system",
  "other",
];

function optionalInt(call: Call, key: string, flag: string): number | undefined {
  const value = call.opts[key];
  return value === undefined ? undefined : parsePositiveInt(String(value), flag);
}

function newMessagesInput(call: Call): NewMessagesInput {
  const sinceSeq = call.opts.sinceSeq === undefined ? undefined : Number(call.opts.sinceSeq);
  if (sinceSeq !== undefined && (!Number.isInteger(sinceSeq) || sinceSeq < 0)) {
    throw new UsageError(t("cliData.read.sinceSeqInvalid"));
  }
  return {
    ...(sinceSeq !== undefined ? { sinceSeq } : {}),
    ...(call.opts.chat ? { chat: String(call.opts.chat) } : {}),
    ...(call.opts.includeMine ? { includeFromMe: true } : {}),
    ...(call.opts.limit !== undefined ? { limit: optionalInt(call, "limit", "--limit") } : {}),
  };
}

function renderNew(items: Message[], cursor: number, timeZone: string | null, notice?: string): string {
  const messages = renderMessages(items, timeZone);
  return notice
    ? t("cliData.read.cursorLineWithNote", { messages, cursor: String(cursor), notice })
    : t("cliData.read.cursorLine", { messages, cursor: String(cursor) });
}

export function registerRead(program: Command, ctx: CliContext): void {
  ctx.action(
    program
      .command("chats")
      .description(t("cliData.read.chatsDescription"))
      .option("-n, --limit <count>", t("cliData.read.limitChats"))
      .option("--unread", t("cliData.read.unreadOption"))
      .option("--kind <kind>", t("cliData.read.kindChatsOption"))
      .option("-q, --query <text>", t("cliData.read.queryOption"))
      .option("--cursor <cursor>", t("cliData.read.cursorOption"))
      .addHelpText("after", t("cliData.read.chatsHelp")),
    async (call) => {
      const kind = call.opts.kind as string | undefined;
      if (kind && !["user", "group", "all"].includes(kind))
        throw new UsageError(t("cliData.read.chatsKindInvalid"));
      const api = await ctx.api();
      const page = await api.listChats({
        ...(call.opts.limit !== undefined ? { limit: optionalInt(call, "limit", "--limit") } : {}),
        ...(call.opts.unread ? { unreadOnly: true } : {}),
        ...(kind ? { kind: kind as "user" | "group" | "all" } : {}),
        ...(call.opts.query ? { query: String(call.opts.query) } : {}),
        ...(call.opts.cursor ? { cursor: String(call.opts.cursor) } : {}),
      });
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, page, () => {
        const table = renderChatTable(page.items, ctx.now(), timeZone);
        return page.nextCursor ? t("cliData.read.chatsMore", { table, cursor: page.nextCursor }) : table;
      });
    },
  );

  ctx.action(
    program
      .command("chat")
      .description(t("cliData.read.chatDescription"))
      .argument("<chat>", t("cliData.read.chatArg")),
    async (call) => {
      const chat = await (await ctx.api()).getChat(call.args[0] ?? "");
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, chat, () => renderChatTable([chat], ctx.now(), timeZone));
    },
  );

  ctx.action(
    program
      .command("messages")
      .description(t("cliData.read.messagesDescription"))
      .argument("<chat>", t("cliData.read.chatArg"))
      .option("-n, --limit <count>", t("cliData.read.limitMessages"), "30")
      .option("--before <time>", t("cliData.read.beforeOption"))
      .option("--cursor <cursor>", t("cliData.read.cursorMessagesOption"))
      .option("--after <time>", t("cliData.read.afterOption"))
      .option("--from-me", t("cliData.read.fromMeOption"))
      .option("--from-others", t("cliData.read.fromOthersOption"))
      .option("--kind <kind>", t("cliData.read.kindOption", { kinds: MESSAGE_KINDS.join("|") }))
      .addHelpText("after", t("cliData.read.messagesHelp")),
    async (call) => {
      if (call.opts.fromMe && call.opts.fromOthers) throw new UsageError(t("cliData.read.fromFlagsConflict"));
      const kind = call.opts.kind as string | undefined;
      if (kind && !MESSAGE_KINDS.includes(kind as MessageKind))
        throw new UsageError(t("cliData.read.kindMustBeOneOf", { kinds: MESSAGE_KINDS.join(", ") }));
      const now = ctx.now();
      const page = await (await ctx.api()).listMessages({
        chat: call.args[0] ?? "",
        limit: parsePositiveInt(String(call.opts.limit), "--limit"),
        ...(call.opts.cursor ? { cursor: String(call.opts.cursor) } : {}),
        ...(call.opts.before ? { before: parseTime(String(call.opts.before), now, "--before") } : {}),
        ...(call.opts.after ? { after: parseTime(String(call.opts.after), now, "--after") } : {}),
        ...(call.opts.fromMe ? { fromMe: true } : {}),
        ...(call.opts.fromOthers ? { fromMe: false } : {}),
        ...(kind ? { kind } : {}),
      });
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, page, () => {
        const messages = renderMessages(page.items, timeZone);
        return page.nextCursor
          ? t("cliData.read.messagesOlder", {
              messages,
              chat: call.args[0] ?? "",
              cursor: page.nextCursor,
            })
          : messages;
      });
    },
  );

  ctx.action(
    program
      .command("search")
      .description(t("cliData.read.searchDescription"))
      .argument("<query>", t("cliData.read.queryWords"))
      .option("--chat <chat>", t("cliData.read.chatLimitOption"))
      .option("-n, --limit <count>", t("cliData.read.maxResults")),
    async (call) => {
      const items = await (await ctx.api()).searchMessages({
        query: call.args[0] ?? "",
        ...(call.opts.chat ? { chat: String(call.opts.chat) } : {}),
        ...(call.opts.limit !== undefined ? { limit: optionalInt(call, "limit", "--limit") } : {}),
      });
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, items, () => renderMessages(items, timeZone));
    },
  );

  ctx.action(
    program
      .command("contacts")
      .description(t("cliData.read.contactsDescription"))
      .argument("<query>", t("cliData.read.contactQuery"))
      .option("-n, --limit <count>", t("cliData.read.maxResults")),
    async (call) => {
      const items = await (await ctx.api()).searchContacts({
        query: call.args[0] ?? "",
        ...(call.opts.limit !== undefined ? { limit: optionalInt(call, "limit", "--limit") } : {}),
      });
      await ctx.emit(call, items, () =>
        renderTable(items, [
          {
            header: t("cliData.read.headerName"),
            value: (c) => c.name ?? c.verifiedName ?? c.pushName ?? "",
          },
          { header: t("cliData.read.headerProfile"), value: (c) => c.pushName ?? "" },
          { header: t("cliData.read.headerPhone"), value: (c) => c.phone ?? "" },
          { header: t("cliData.read.headerJid"), value: (c) => c.jid, max: 40 },
          {
            header: t("cliData.read.headerBusiness"),
            value: (c) => (c.isBusiness ? t("cliData.read.yes") : ""),
          },
        ]),
      );
    },
  );

  ctx.action(
    program
      .command("groups")
      .description(t("cliData.read.groupsDescription"))
      .argument("[query]", t("cliData.read.groupQuery"))
      .option("-n, --limit <count>", t("cliData.read.maxResults")),
    async (call) => {
      const items = await (await ctx.api()).listGroups({
        ...(call.args[0] ? { query: call.args[0] } : {}),
        ...(call.opts.limit !== undefined ? { limit: optionalInt(call, "limit", "--limit") } : {}),
      });
      await ctx.emit(call, items, () =>
        renderTable(items, [
          { header: t("cliData.read.headerGroup"), value: (g) => g.subject, max: 36 },
          { header: t("cliData.read.headerJid"), value: (g) => g.jid, max: 36 },
          {
            header: t("cliData.read.headerMembers"),
            value: (g) => String(g.participants.length),
            align: "right",
          },
        ]),
      );
    },
  );

  ctx.action(
    program
      .command("new")
      .description(t("cliData.read.newDescription"))
      .option("--since-seq <seq>", t("cliData.read.sinceSeqOption"))
      .option("--chat <chat>", t("cliData.read.onlyThisChat"))
      .option("--include-mine", t("cliData.read.includeMine"))
      .option("-n, --limit <count>", t("cliData.read.maxMessages"))
      .addHelpText("after", t("cliData.read.newHelp")),
    async (call) => {
      const result = await (await ctx.api()).getNewMessages(newMessagesInput(call));
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, result, () => renderNew(result.items, result.cursor, timeZone, result.notice));
    },
  );

  ctx.action(
    program
      .command("wait")
      .description(t("cliData.read.waitDescription"))
      .option("--since-seq <seq>", t("cliData.read.waitSinceSeqOption"))
      .option("--chat <chat>", t("cliData.read.onlyThisChat"))
      .option("--include-mine", t("cliData.read.includeMine"))
      .option("-n, --limit <count>", t("cliData.read.maxMessages"))
      .option("--timeout <seconds>", t("cliData.read.timeoutOption"), "30")
      .addHelpText("after", t("cliData.read.waitHelp")),
    async (call) => {
      const seconds = parsePositiveInt(String(call.opts.timeout), "--timeout");
      if (seconds > 55) throw new UsageError(t("cliData.read.timeoutTooLong"));
      const result = await (await ctx.api()).waitForMessages({
        ...newMessagesInput(call),
        timeoutMs: seconds * 1000,
      });
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, result, () => renderNew(result.items, result.cursor, timeZone, result.notice));
    },
  );

  const media = program.command("media").description(t("cliData.read.mediaDescription"));
  ctx.action(
    media
      .command("download")
      .description(t("cliData.read.mediaDownloadDescription"))
      .argument("<chat>", t("cliData.read.chatArg"))
      .argument("<messageId>", t("cliData.read.messageIdArg"))
      .addHelpText("after", t("cliData.read.mediaDownloadHelp")),
    async (call) => {
      const result = await (await ctx.api()).downloadMedia({
        chat: call.args[0] ?? "",
        messageId: call.args[1] ?? "",
      });
      await ctx.emit(call, result, () =>
        t("cliData.read.mediaSaved", {
          size: formatBytes(result.sizeBytes),
          type: result.mimetype ?? t("cliData.read.unknownType"),
          path: result.path,
        }),
      );
    },
  );

  ctx.action(
    program
      .command("check")
      .description(t("cliData.read.checkDescription"))
      .argument("<phones...>", t("cliData.read.phoneArgs"))
      .addHelpText("after", t("cliData.read.checkHelp")),
    async (call) => {
      const items = await (await ctx.api()).checkNumbers(call.args);
      await ctx.emit(call, items, () =>
        renderTable(items, [
          { header: t("cliData.read.headerPhone"), value: (i) => i.phone },
          {
            header: t("cliData.read.headerWhatsapp"),
            value: (i) => (i.exists ? t("cliData.read.yes") : t("cliData.read.no")),
          },
          { header: t("cliData.read.headerJid"), value: (i) => i.jid ?? "", max: 40 },
        ]),
      );
    },
  );
}
