/**
 * The instruction pack of the web channel (spec 1.8): the section of the fixed instructions that is active only in the
 * `web` conversation. The texts live in the assistant's catalog (`webChannel.instructions.*`, en-US and pt-BR) and are
 * read when the pack is built, so the language is the one in effect.
 *
 * The pack does not restate the panel duty. The persona every channel gets already holds its rules (what the panel is,
 * when to update it, the method, the error branches); the pack only says how that duty reads in the chat. A session
 * started with one pack must not go on under another, so the pack has a hash: the conversation stores it
 * (`instructions_hash`) and a different hash starts a new session, as a persona change does.
 */
import { createHash } from "node:crypto";
import { t } from "../i18n/index.js";

export interface WebChannelInstructions {
  /** The text appended to the fixed instructions of a web turn. */
  text: string;
  /** Hex sha256 of `text`: it changes when the words change or when the language does. */
  hash: string;
}

/** The sections of the pack, in the order the model reads them. `outboxDir` is where the assistant writes files it delivers. */
export function webChannelInstructions(options: { outboxDir: string }): WebChannelInstructions {
  const text = [
    t("webChannel.instructions.scope"),
    t("webChannel.instructions.format"),
    t("webChannel.instructions.length"),
    t("webChannel.instructions.subject"),
    t("webChannel.instructions.pending"),
    t("webChannel.instructions.approvals"),
    t("webChannel.instructions.files", { outbox: options.outboxDir }),
    t("webChannel.instructions.quotes"),
    t("webChannel.instructions.ownerRequests"),
    t("webChannel.instructions.panelDuty"),
  ].join("\n");
  return { text, hash: createHash("sha256").update(text).digest("hex") };
}
