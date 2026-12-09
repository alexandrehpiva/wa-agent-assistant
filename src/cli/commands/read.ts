import type { Command } from "commander";
import type { NewMessagesInput } from "../../core/api.js";
import type { Message, MessageKind } from "../../core/types.js";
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
    throw new UsageError("--since-seq must be a non-negative integer");
  }
  return {
    ...(sinceSeq !== undefined ? { sinceSeq } : {}),
    ...(call.opts.chat ? { chat: String(call.opts.chat) } : {}),
    ...(call.opts.includeMine ? { includeFromMe: true } : {}),
    ...(call.opts.limit !== undefined ? { limit: optionalInt(call, "limit", "--limit") } : {}),
  };
}

function renderNew(items: Message[], cursor: number, timeZone: string | null, notice?: string): string {
  const note = notice ? `\n\nnote: ${notice}` : "";
  return `${renderMessages(items, timeZone)}\n\ncursor: ${cursor}  (pass it as --since-seq next time)${note}`;
}

export function registerRead(program: Command, ctx: CliContext): void {
  ctx.action(
    program
      .command("chats")
      .description("List chats, most recent first")
      .option("-n, --limit <count>", "how many chats (max 200)")
      .option("--unread", "only chats with unread messages")
      .option("--kind <kind>", "user | group | all")
      .option("-q, --query <text>", "filter by name")
      .option("--cursor <cursor>", "continue from a previous page")
      .addHelpText("after", "\nExamples:\n  $ wa chats --unread\n  $ wa chats -q family -n 5 --json"),
    async (call) => {
      const kind = call.opts.kind as string | undefined;
      if (kind && !["user", "group", "all"].includes(kind))
        throw new UsageError("--kind must be user, group or all");
      const api = await ctx.api();
      const page = await api.listChats({
        ...(call.opts.limit !== undefined ? { limit: optionalInt(call, "limit", "--limit") } : {}),
        ...(call.opts.unread ? { unreadOnly: true } : {}),
        ...(kind ? { kind: kind as "user" | "group" | "all" } : {}),
        ...(call.opts.query ? { query: String(call.opts.query) } : {}),
        ...(call.opts.cursor ? { cursor: String(call.opts.cursor) } : {}),
      });
      const timeZone = await ctx.timeZone();
      await ctx.emit(
        call,
        page,
        () =>
          `${renderChatTable(page.items, ctx.now(), timeZone)}${page.nextCursor ? `\n\nMore: wa chats --cursor ${page.nextCursor}` : ""}`,
      );
    },
  );

  ctx.action(
    program.command("chat").description("Show one chat").argument("<chat>", "JID, phone number or name"),
    async (call) => {
      const chat = await (await ctx.api()).getChat(call.args[0] ?? "");
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, chat, () => renderChatTable([chat], ctx.now(), timeZone));
    },
  );

  ctx.action(
    program
      .command("messages")
      .description("Read the messages of a chat (shown oldest to newest)")
      .argument("<chat>", "JID, phone number or name")
      .option("-n, --limit <count>", "how many messages (max 200)", "30")
      .option("--before <time>", 'only older than: ISO date, epoch ms, or relative ("2h", "3d")')
      .option("--cursor <cursor>", "continue from a previous page (never skips messages sharing a timestamp)")
      .option("--after <time>", "only newer than")
      .option("--from-me", "only messages you sent")
      .option("--from-others", "only messages you received")
      .option("--kind <kind>", `only this kind (${MESSAGE_KINDS.join("|")})`)
      .addHelpText(
        "after",
        "\nExamples:\n  $ wa messages Maria -n 20\n  $ wa messages 5511999999999 --after 2h\n  $ wa messages 120363000000000000@g.us --from-others --json",
      ),
    async (call) => {
      if (call.opts.fromMe && call.opts.fromOthers)
        throw new UsageError("Use only one of --from-me and --from-others");
      const kind = call.opts.kind as string | undefined;
      if (kind && !MESSAGE_KINDS.includes(kind as MessageKind))
        throw new UsageError(`--kind must be one of ${MESSAGE_KINDS.join(", ")}`);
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
      await ctx.emit(
        call,
        page,
        () =>
          `${renderMessages(page.items, timeZone)}${page.nextCursor ? `\n\nOlder: wa messages ${call.args[0] ?? ""} --cursor ${page.nextCursor}` : ""}`,
      );
    },
  );

  ctx.action(
    program
      .command("search")
      .description("Full-text search over stored messages")
      .argument("<query>", "words to look for")
      .option("--chat <chat>", "limit to one chat")
      .option("-n, --limit <count>", "max results"),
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
      .description("Search contacts by name or phone")
      .argument("<query>", "name or phone fragment")
      .option("-n, --limit <count>", "max results"),
    async (call) => {
      const items = await (await ctx.api()).searchContacts({
        query: call.args[0] ?? "",
        ...(call.opts.limit !== undefined ? { limit: optionalInt(call, "limit", "--limit") } : {}),
      });
      await ctx.emit(call, items, () =>
        renderTable(items, [
          { header: "name", value: (c) => c.name ?? c.verifiedName ?? c.pushName ?? "" },
          { header: "profile", value: (c) => c.pushName ?? "" },
          { header: "phone", value: (c) => c.phone ?? "" },
          { header: "jid", value: (c) => c.jid, max: 40 },
          { header: "business", value: (c) => (c.isBusiness ? "yes" : "") },
        ]),
      );
    },
  );

  ctx.action(
    program
      .command("groups")
      .description("List the groups you belong to")
      .argument("[query]", "filter by group name")
      .option("-n, --limit <count>", "max results"),
    async (call) => {
      const items = await (await ctx.api()).listGroups({
        ...(call.args[0] ? { query: call.args[0] } : {}),
        ...(call.opts.limit !== undefined ? { limit: optionalInt(call, "limit", "--limit") } : {}),
      });
      await ctx.emit(call, items, () =>
        renderTable(items, [
          { header: "group", value: (g) => g.subject, max: 36 },
          { header: "jid", value: (g) => g.jid, max: 36 },
          { header: "members", value: (g) => String(g.participants.length), align: "right" },
        ]),
      );
    },
  );

  ctx.action(
    program
      .command("new")
      .description("List messages received since a cursor (without waiting)")
      .option("--since-seq <seq>", "cursor from the previous call; omit to just get the current cursor")
      .option("--chat <chat>", "only this chat")
      .option("--include-mine", "include messages you sent")
      .option("-n, --limit <count>", "max messages")
      .addHelpText(
        "after",
        "\nExample:\n  $ wa new                   # prints the current cursor\n  $ wa new --since-seq 120   # messages after seq 120",
      ),
    async (call) => {
      const result = await (await ctx.api()).getNewMessages(newMessagesInput(call));
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, result, () => renderNew(result.items, result.cursor, timeZone, result.notice));
    },
  );

  ctx.action(
    program
      .command("wait")
      .description("Wait until a new message arrives (or the timeout passes)")
      .option("--since-seq <seq>", "cursor from the previous call")
      .option("--chat <chat>", "only this chat")
      .option("--include-mine", "include messages you sent")
      .option("-n, --limit <count>", "max messages")
      .option("--timeout <seconds>", "how long to wait (max 55)", "30")
      .addHelpText("after", "\nExample:\n  $ wa wait --chat Maria --timeout 45"),
    async (call) => {
      const seconds = parsePositiveInt(String(call.opts.timeout), "--timeout");
      if (seconds > 55) throw new UsageError("--timeout cannot exceed 55 seconds");
      const result = await (await ctx.api()).waitForMessages({
        ...newMessagesInput(call),
        timeoutMs: seconds * 1000,
      });
      const timeZone = await ctx.timeZone();
      await ctx.emit(call, result, () => renderNew(result.items, result.cursor, timeZone, result.notice));
    },
  );

  const media = program.command("media").description("Work with message media");
  ctx.action(
    media
      .command("download")
      .description("Download the media of a message to the local media folder")
      .argument("<chat>", "JID, phone number or name")
      .argument("<messageId>", "message id (shown as #id by `wa messages`)")
      .addHelpText("after", "\nExample:\n  $ wa media download Maria 3EB0A1B2C3"),
    async (call) => {
      const result = await (await ctx.api()).downloadMedia({
        chat: call.args[0] ?? "",
        messageId: call.args[1] ?? "",
      });
      await ctx.emit(
        call,
        result,
        () =>
          `Saved ${formatBytes(result.sizeBytes)} (${result.mimetype ?? "unknown type"}) to ${result.path}`,
      );
    },
  );

  ctx.action(
    program
      .command("check")
      .description("Check which phone numbers have a WhatsApp account")
      .argument("<phones...>", "phone numbers with country code")
      .addHelpText("after", "\nExample:\n  $ wa check +55\\ 11\\ 99999-9999 5511988887777"),
    async (call) => {
      const items = await (await ctx.api()).checkNumbers(call.args);
      await ctx.emit(call, items, () =>
        renderTable(items, [
          { header: "phone", value: (i) => i.phone },
          { header: "whatsapp", value: (i) => (i.exists ? "yes" : "no") },
          { header: "jid", value: (i) => i.jid ?? "", max: 40 },
        ]),
      );
    },
  );
}
