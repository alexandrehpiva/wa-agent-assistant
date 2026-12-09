import { resolve } from "node:path";
import type { Command } from "commander";
import type { DraftInput, MediaKind, SendResult } from "../../core/api.js";
import { type Call, type CliContext, UsageError } from "../context.js";
import { inferMediaKind, MEDIA_KINDS, parseFloatStrict } from "../parse.js";
import { relativeTime, renderTable } from "../render.js";

const VISIBLE_NOTE =
  "\nThis is visible to other people and cannot be undone. It needs policy mode `send` (or `draft` + `wa draft confirm`),\nthe recipient in the allowlist, and respects rate limits. See `wa policy show`.";

interface KindSpec {
  kind: DraftInput["type"];
  usage: string;
  description: string;
  options: [flags: string, description: string][];
  examples: string[];
  build: (call: Call, ctx: CliContext) => Promise<DraftInput>;
}

async function readText(ctx: CliContext, raw: string): Promise<string> {
  if (raw !== "-") return raw;
  const text = (await ctx.deps.io.readStdin()).replace(/\n$/, "");
  if (!text) throw new UsageError("No text received on stdin.");
  return text;
}

const KINDS: KindSpec[] = [
  {
    kind: "text",
    usage: "<chat> <text>",
    description: "a text message (use - as <text> to read it from stdin)",
    options: [
      ["--reply-to <messageId>", "quote this message"],
      ["--mention <jid...>", "JIDs to @mention"],
    ],
    examples: ['wa send text Maria "Running 10 minutes late"', 'echo "Hello" | wa send text 5511999999999 -'],
    build: async (call, ctx) => ({
      type: "text",
      input: {
        chat: call.args[0] ?? "",
        text: await readText(ctx, call.args[1] ?? ""),
        ...(call.opts.replyTo ? { replyToMessageId: String(call.opts.replyTo) } : {}),
        ...(call.opts.mention ? { mentions: (call.opts.mention as string[]).map(String) } : {}),
      },
    }),
  },
  {
    kind: "media",
    usage: "<chat> <path>",
    description: "an image, video, audio, voice note, document or sticker from a local file",
    options: [
      ["--kind <kind>", `${MEDIA_KINDS.join("|")} (default: guessed from the extension)`],
      ["--caption <text>", "caption"],
      ["--file-name <name>", "file name shown to the recipient"],
      ["--reply-to <messageId>", "quote this message"],
    ],
    examples: [
      "wa send media Maria ./photo.jpg --caption 'Look!'",
      "wa send media Maria ./note.ogg --kind voice",
    ],
    build: async (call) => {
      const path = resolve(call.args[1] ?? "");
      const requested = call.opts.kind as string | undefined;
      if (requested && !MEDIA_KINDS.includes(requested as MediaKind)) {
        throw new UsageError(`--kind must be one of ${MEDIA_KINDS.join(", ")}`);
      }
      return {
        type: "media",
        input: {
          chat: call.args[0] ?? "",
          kind: (requested as MediaKind | undefined) ?? inferMediaKind(path),
          path,
          ...(call.opts.caption ? { caption: String(call.opts.caption) } : {}),
          ...(call.opts.fileName ? { fileName: String(call.opts.fileName) } : {}),
          ...(call.opts.replyTo ? { replyToMessageId: String(call.opts.replyTo) } : {}),
        },
      };
    },
  },
  {
    kind: "location",
    usage: "<chat> <latitude> <longitude>",
    description: "a map location",
    options: [
      ["--name <text>", "place name"],
      ["--address <text>", "place address"],
    ],
    examples: ['wa send location Maria -23.5505 -46.6333 --name "Office"'],
    build: async (call) => ({
      type: "location",
      input: {
        chat: call.args[0] ?? "",
        latitude: parseFloatStrict(call.args[1] ?? "", "latitude"),
        longitude: parseFloatStrict(call.args[2] ?? "", "longitude"),
        ...(call.opts.name ? { name: String(call.opts.name) } : {}),
        ...(call.opts.address ? { address: String(call.opts.address) } : {}),
      },
    }),
  },
  {
    kind: "contact",
    usage: "<chat> <displayName> <phone>",
    description: "a contact card",
    options: [],
    examples: ['wa send contact Maria "Alice Smith" +5511900000000'],
    build: async (call) => ({
      type: "contact",
      input: {
        chat: call.args[0] ?? "",
        contacts: [{ displayName: call.args[1] ?? "", phone: call.args[2] ?? "" }],
      },
    }),
  },
  {
    kind: "poll",
    usage: "<chat> <question> <options...>",
    description: "a poll with 2 to 12 options",
    options: [["--multiple", "allow choosing more than one option"]],
    examples: ['wa send poll Family "Dinner?" Pizza Sushi Burger'],
    build: async (call) => ({
      type: "poll",
      input: {
        chat: call.args[0] ?? "",
        question: call.args[1] ?? "",
        options: call.args.slice(2),
        ...(call.opts.multiple ? { multipleAnswers: true } : {}),
      },
    }),
  },
];

function renderSend(result: SendResult): string {
  return result.outcome === "dry_run"
    ? `Dry run: validated and audited, NOT sent (to ${result.chatJid}).`
    : `Sent to ${result.chatJid}. message id: ${result.messageId ?? "unknown"}`;
}

/** Creates `<parent> <kind>` for each kind, handing the ready payload to `run`. */
function defineKinds(
  parent: Command,
  ctx: CliContext,
  run: (call: Call, payload: DraftInput) => Promise<void>,
): void {
  for (const spec of KINDS) {
    const cmd = parent
      .command(`${spec.kind} ${spec.usage}`)
      .description(`${parent.name() === "send" ? "Send" : "Draft"} ${spec.description}`);
    for (const [flags, description] of spec.options) cmd.option(flags, description);
    cmd.addHelpText(
      "after",
      `${VISIBLE_NOTE}\n\nExamples:\n${spec.examples.map((e) => `  $ ${e}`).join("\n")}`,
    );
    ctx.action(cmd, async (call) => run(call, await spec.build(call, ctx)));
  }
}

export function registerSend(program: Command, ctx: CliContext): void {
  const send = program.command("send").description("Send a message (text, media, location, contact, poll)");
  defineKinds(send, ctx, async (call, payload) => {
    const api = await ctx.api();
    const result = await (async () => {
      switch (payload.type) {
        case "text":
          return api.sendText(payload.input);
        case "media":
          return api.sendMedia(payload.input);
        case "location":
          return api.sendLocation(payload.input);
        case "contact":
          return api.sendContact(payload.input);
        case "poll":
          return api.sendPoll(payload.input);
      }
    })();
    await ctx.emit(call, result, () => renderSend(result));
  });

  ctx.action(
    program
      .command("reply")
      .description("Reply to (quote) a message")
      .argument("<chat>", "JID, phone number or name")
      .argument("<messageId>", "message to quote")
      .argument("<text>", "reply text (- reads stdin)")
      .addHelpText("after", `${VISIBLE_NOTE}\n\nExample:\n  $ wa reply Maria 3EB0A1B2C3 "Sounds good"`),
    async (call) => {
      const [chat = "", messageId = "", text = ""] = call.args;
      const result = await (await ctx.api()).sendText({
        chat,
        text: await readText(ctx, text),
        replyToMessageId: messageId,
      });
      await ctx.emit(call, result, () => renderSend(result));
    },
  );

  ctx.action(
    program
      .command("forward")
      .description("Forward a message to another chat")
      .argument("<chat>", "chat that has the message")
      .argument("<messageId>", "message id")
      .argument("<toChat>", "destination chat")
      .addHelpText("after", `${VISIBLE_NOTE}\n\nExample:\n  $ wa forward Maria 3EB0A1B2C3 Family`),
    async (call) => {
      const [chat = "", messageId = "", toChat = ""] = call.args;
      const result = await (await ctx.api()).forwardMessage({ chat, messageId, toChat });
      await ctx.emit(call, result, () => renderSend(result));
    },
  );

  ctx.action(
    program
      .command("edit")
      .description("Edit the text of a message you sent")
      .argument("<chat>", "JID, phone number or name")
      .argument("<messageId>", "your message id")
      .argument("<text>", "new text (- reads stdin)")
      .addHelpText(
        "after",
        `${VISIBLE_NOTE}\n\nExample:\n  $ wa edit Maria 3EB0A1B2C3 "Running 15 minutes late"`,
      ),
    async (call) => {
      const [chat = "", messageId = "", text = ""] = call.args;
      const result = await (await ctx.api()).editMessage({
        chat,
        messageId,
        text: await readText(ctx, text),
      });
      await ctx.emit(call, result, () => "Message edited.");
    },
  );

  ctx.action(
    program
      .command("delete")
      .description("Delete a message (only for you by default; --everyone revokes it for all)")
      .argument("<chat>", "JID, phone number or name")
      .argument("<messageId>", "message id")
      .option("--everyone", "delete for everyone, visible to the other participants")
      .option("-y, --yes", "skip the confirmation prompt")
      .addHelpText("after", `${VISIBLE_NOTE}\n\nExample:\n  $ wa delete Maria 3EB0A1B2C3 --everyone --yes`),
    async (call) => {
      const [chat = "", messageId = ""] = call.args;
      const forEveryone = Boolean(call.opts.everyone);
      await ctx.confirmDestructive(
        call,
        `Delete message ${messageId} ${forEveryone ? "for EVERYONE" : "for you only"}?`,
      );
      const result = await (await ctx.api()).deleteMessage({ chat, messageId, forEveryone });
      await ctx.emit(call, result, () =>
        forEveryone ? "Message deleted for everyone." : "Message deleted for you.",
      );
    },
  );

  const draft = program
    .command("draft")
    .description("Prepare messages for human confirmation instead of sending them");
  draft.addHelpText(
    "after",
    `
In policy mode \`draft\` this is the only way to send: create a draft, review it, then confirm it.

Examples:
  $ wa draft create text Maria "See you at 7"
  $ wa draft list
  $ wa draft confirm <draftId>
  $ wa draft discard <draftId>`,
  );
  const create = draft.command("create").description("Create a draft without sending it");
  defineKinds(create, ctx, async (call, payload) => {
    const created = await (await ctx.api()).createDraft(payload);
    await ctx.emit(
      call,
      created,
      () =>
        `Draft ${created.id} created for ${created.chatJid}. Preview: ${created.preview}\nSend it with: wa draft confirm ${created.id}`,
    );
  });

  ctx.action(draft.command("list").description("List drafts"), async (call) => {
    const drafts = await (await ctx.api()).listDrafts();
    await ctx.emit(call, drafts, () =>
      renderTable(drafts, [
        { header: "id", value: (d) => d.id, max: 36 },
        { header: "status", value: (d) => d.status },
        { header: "kind", value: (d) => d.kind },
        { header: "chat", value: (d) => d.chatJid, max: 32 },
        { header: "expires", value: (d) => relativeTime(d.expiresAt, ctx.now()) },
        { header: "preview", value: (d) => d.preview, max: 40 },
      ]),
    );
  });

  ctx.action(
    draft
      .command("confirm")
      .description("Send a pending draft")
      .argument("<draftId>", "draft id")
      .option("-y, --yes", "skip the confirmation prompt"),
    async (call) => {
      await ctx.confirmDestructive(call, `Send draft ${call.args[0]} now? It cannot be undone.`);
      const result = await (await ctx.api()).confirmDraft({ draftId: call.args[0] ?? "" });
      await ctx.emit(call, result, () => renderSend(result));
    },
  );

  ctx.action(
    draft.command("discard").description("Discard a pending draft").argument("<draftId>", "draft id"),
    async (call) => {
      const result = await (await ctx.api()).discardDraft({ draftId: call.args[0] ?? "" });
      await ctx.emit(call, result, () => "Draft discarded.");
    },
  );
}
