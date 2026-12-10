import { resolve } from "node:path";
import type { Command } from "commander";
import type { DraftInput, MediaKind, SendResult } from "../../core/api.js";
import { t } from "../../i18n/index.js";
import { type Call, type CliContext, UsageError } from "../context.js";
import { inferMediaKind, MEDIA_KINDS, parseFloatStrict } from "../parse.js";
import { relativeTime, renderTable } from "../render.js";

/** Lazy: the language is known only when the command is built, so no `t()` at module load. */
const visibleNote = () => t("cliData.send.visibleNote");

/** Each kind has a send and a draft description and option texts that are read when the command is built. */
interface KindSpec {
  kind: DraftInput["type"];
  usage: string;
  description: { send: () => string; draft: () => string };
  options: [flags: string, description: () => string][];
  examples: string[];
  build: (call: Call, ctx: CliContext) => Promise<DraftInput>;
}

async function readText(ctx: CliContext, raw: string): Promise<string> {
  if (raw !== "-") return raw;
  const text = (await ctx.deps.io.readStdin()).replace(/\n$/, "");
  if (!text) throw new UsageError(t("cliData.send.noStdinText"));
  return text;
}

const KINDS: KindSpec[] = [
  {
    kind: "text",
    usage: "<chat> <text>",
    description: {
      send: () => t("cliData.send.textSendDescription"),
      draft: () => t("cliData.send.textDraftDescription"),
    },
    options: [
      ["--reply-to <messageId>", () => t("cliData.send.quoteMessage")],
      ["--mention <jid...>", () => t("cliData.send.mentionOption")],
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
    description: {
      send: () => t("cliData.send.mediaSendDescription"),
      draft: () => t("cliData.send.mediaDraftDescription"),
    },
    options: [
      ["--kind <kind>", () => t("cliData.send.mediaKindOption", { kinds: MEDIA_KINDS.join("|") })],
      ["--caption <text>", () => t("cliData.send.captionOption")],
      ["--file-name <name>", () => t("cliData.send.fileNameOption")],
      ["--reply-to <messageId>", () => t("cliData.send.quoteMessage")],
    ],
    examples: [
      "wa send media Maria ./photo.jpg --caption 'Look!'",
      "wa send media Maria ./note.ogg --kind voice",
    ],
    build: async (call) => {
      const path = resolve(call.args[1] ?? "");
      const requested = call.opts.kind as string | undefined;
      if (requested && !MEDIA_KINDS.includes(requested as MediaKind)) {
        throw new UsageError(t("cliData.send.kindMustBeOneOf", { kinds: MEDIA_KINDS.join(", ") }));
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
    description: {
      send: () => t("cliData.send.locationSendDescription"),
      draft: () => t("cliData.send.locationDraftDescription"),
    },
    options: [
      ["--name <text>", () => t("cliData.send.placeNameOption")],
      ["--address <text>", () => t("cliData.send.placeAddressOption")],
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
    description: {
      send: () => t("cliData.send.contactSendDescription"),
      draft: () => t("cliData.send.contactDraftDescription"),
    },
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
    description: {
      send: () => t("cliData.send.pollSendDescription"),
      draft: () => t("cliData.send.pollDraftDescription"),
    },
    options: [["--multiple", () => t("cliData.send.multipleOption")]],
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
    ? t("cliData.send.sentDryRun", { chat: result.chatJid })
    : t("cliData.send.sent", {
        chat: result.chatJid,
        id: result.messageId ?? t("cliData.send.unknownId"),
      });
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
      .description(parent.name() === "send" ? spec.description.send() : spec.description.draft());
    for (const [flags, description] of spec.options) cmd.option(flags, description());
    cmd.addHelpText(
      "after",
      t("cliData.send.examplesHelp", {
        note: visibleNote(),
        commands: spec.examples.map((e) => `  $ ${e}`).join("\n"),
      }),
    );
    ctx.action(cmd, async (call) => run(call, await spec.build(call, ctx)));
  }
}

export function registerSend(program: Command, ctx: CliContext): void {
  const send = program.command("send").description(t("cliData.send.sendDescription"));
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
      .description(t("cliData.send.replyDescription"))
      .argument("<chat>", t("cliData.send.chatArg"))
      .argument("<messageId>", t("cliData.send.replyMessageArg"))
      .argument("<text>", t("cliData.send.replyTextArg"))
      .addHelpText(
        "after",
        t("cliData.send.exampleHelp", {
          note: visibleNote(),
          command: 'wa reply Maria 3EB0A1B2C3 "Sounds good"',
        }),
      ),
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
      .description(t("cliData.send.forwardDescription"))
      .argument("<chat>", t("cliData.send.forwardChatArg"))
      .argument("<messageId>", t("cliData.send.messageId"))
      .argument("<toChat>", t("cliData.send.forwardToChatArg"))
      .addHelpText(
        "after",
        t("cliData.send.exampleHelp", {
          note: visibleNote(),
          command: "wa forward Maria 3EB0A1B2C3 Family",
        }),
      ),
    async (call) => {
      const [chat = "", messageId = "", toChat = ""] = call.args;
      const result = await (await ctx.api()).forwardMessage({ chat, messageId, toChat });
      await ctx.emit(call, result, () => renderSend(result));
    },
  );

  ctx.action(
    program
      .command("edit")
      .description(t("cliData.send.editDescription"))
      .argument("<chat>", t("cliData.send.chatArg"))
      .argument("<messageId>", t("cliData.send.yourMessageIdArg"))
      .argument("<text>", t("cliData.send.newTextArg"))
      .addHelpText(
        "after",
        t("cliData.send.exampleHelp", {
          note: visibleNote(),
          command: 'wa edit Maria 3EB0A1B2C3 "Running 15 minutes late"',
        }),
      ),
    async (call) => {
      const [chat = "", messageId = "", text = ""] = call.args;
      const result = await (await ctx.api()).editMessage({
        chat,
        messageId,
        text: await readText(ctx, text),
      });
      await ctx.emit(call, result, () => t("cliData.send.edited"));
    },
  );

  ctx.action(
    program
      .command("delete")
      .description(t("cliData.send.deleteDescription"))
      .argument("<chat>", t("cliData.send.chatArg"))
      .argument("<messageId>", t("cliData.send.messageId"))
      .option("--everyone", t("cliData.send.everyoneOption"))
      .option("-y, --yes", t("cliData.send.skipConfirmation"))
      .addHelpText(
        "after",
        t("cliData.send.exampleHelp", {
          note: visibleNote(),
          command: "wa delete Maria 3EB0A1B2C3 --everyone --yes",
        }),
      ),
    async (call) => {
      const [chat = "", messageId = ""] = call.args;
      const forEveryone = Boolean(call.opts.everyone);
      await ctx.confirmDestructive(
        call,
        forEveryone
          ? t("cliData.send.deleteForEveryoneQuestion", { id: messageId })
          : t("cliData.send.deleteForMeQuestion", { id: messageId }),
      );
      const result = await (await ctx.api()).deleteMessage({ chat, messageId, forEveryone });
      await ctx.emit(call, result, () =>
        forEveryone ? t("cliData.send.deletedForEveryone") : t("cliData.send.deletedForMe"),
      );
    },
  );

  const draft = program.command("draft").description(t("cliData.send.draftDescription"));
  draft.addHelpText("after", t("cliData.send.draftHelp"));
  const create = draft.command("create").description(t("cliData.send.draftCreateDescription"));
  defineKinds(create, ctx, async (call, payload) => {
    const created = await (await ctx.api()).createDraft(payload);
    await ctx.emit(call, created, () =>
      t("cliData.send.draftCreated", { id: created.id, chat: created.chatJid, preview: created.preview }),
    );
  });

  ctx.action(draft.command("list").description(t("cliData.send.draftListDescription")), async (call) => {
    const drafts = await (await ctx.api()).listDrafts();
    await ctx.emit(call, drafts, () =>
      renderTable(drafts, [
        { header: t("cliData.send.draftHeaderId"), value: (d) => d.id, max: 36 },
        { header: t("cliData.send.draftHeaderStatus"), value: (d) => d.status },
        { header: t("cliData.send.draftHeaderKind"), value: (d) => d.kind },
        { header: t("cliData.send.draftHeaderChat"), value: (d) => d.chatJid, max: 32 },
        { header: t("cliData.send.draftHeaderExpires"), value: (d) => relativeTime(d.expiresAt, ctx.now()) },
        { header: t("cliData.send.draftHeaderPreview"), value: (d) => d.preview, max: 40 },
      ]),
    );
  });

  ctx.action(
    draft
      .command("confirm")
      .description(t("cliData.send.draftConfirmDescription"))
      .argument("<draftId>", t("cliData.send.draftIdArg"))
      .option("-y, --yes", t("cliData.send.skipConfirmation")),
    async (call) => {
      await ctx.confirmDestructive(call, t("cliData.send.draftConfirmQuestion", { id: call.args[0] ?? "" }));
      const result = await (await ctx.api()).confirmDraft({ draftId: call.args[0] ?? "" });
      await ctx.emit(call, result, () => renderSend(result));
    },
  );

  ctx.action(
    draft
      .command("discard")
      .description(t("cliData.send.draftDiscardDescription"))
      .argument("<draftId>", t("cliData.send.draftIdArg")),
    async (call) => {
      const result = await (await ctx.api()).discardDraft({ draftId: call.args[0] ?? "" });
      await ctx.emit(call, result, () => t("cliData.send.draftDiscarded"));
    },
  );
}
