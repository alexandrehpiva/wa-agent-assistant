/**
 * Content of the group-send confirmation card, built by `WaService` from the real input.
 *
 * Card rule: the owner sees exactly what goes to the group. Text shown to the owner passes through the outbound
 * sanitizer (`sanitizeOutboundText`: French and curly quotes, em dash, the single-character ellipsis, the robot
 * emoji and invisible characters change in their chat), so a text WRITTEN by whoever requests the send (text,
 * caption, poll, edit, group name) that would change on the card is refused before the card: the requester rewrites
 * it with plain characters. Content not written by the requester (forwarded message, the original message of an
 * edit or reaction) is shown as data, in an excerpt.
 */
import { createHash } from "node:crypto";
import type { GroupParticipantAction, MediaKind } from "../core/api.js";
import { sanitizeOutboundText } from "../core/sanitize-outbound.js";
import { WaError } from "../core/types.js";

/** Cap on a card's content (a send to the own chat accepts 20 thousand characters, leaving room for the rest). */
export const GROUP_CARD_MAX_CONTENT_CHARS = 15_000;
/** Excerpt of third-party content (forwarded message, original of an edit or reaction) shown on the card. */
const THIRD_PARTY_EXCERPT_CHARS = 1_500;
const GROUP_NAME_MAX_CHARS = 80;

/** Text written by whoever requests the send: it must appear on the card exactly as it goes to the group. */
export function assertShownExactly(value: string, field: string): void {
  if (sanitizeOutboundText(value) !== value) {
    throw new WaError(
      "INVALID_INPUT",
      `\`${field}\` has characters that the owner's chat shows changed (curly or French quotes, em or en dash, the single-character ellipsis, the robot emoji, invisible or direction control characters). Every send to a group is confirmed by the owner with the exact text, so rewrite it with straight quotes ("), a comma or hyphen instead of dashes, three dots and no invisible characters, then call again. Nothing was sent.`,
      { reason: "group_text_not_displayable", field },
    );
  }
  if (value.length > GROUP_CARD_MAX_CONTENT_CHARS) {
    throw new WaError(
      "INVALID_INPUT",
      `\`${field}\` is longer than ${GROUP_CARD_MAX_CONTENT_CHARS} characters, more than one confirmation card can show to the owner. Split it into shorter messages. Nothing was sent.`,
      { reason: "group_text_too_long", field, limit: GROUP_CARD_MAX_CONTENT_CHARS },
    );
  }
}

/** A single short line without control characters: group, file and contact names are third-party text. */
export function oneLine(text: string, max: number): string {
  const flat = sanitizeOutboundText(text)
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 3)}...`;
}

/** Excerpt of third-party content, as data (may be sanitized: it is not the requester's text). */
function excerpt(text: string): string {
  const clean = sanitizeOutboundText(text).trim();
  return clean.length <= THIRD_PARTY_EXCERPT_CHARS
    ? clean
    : `${clean.slice(0, THIRD_PARTY_EXCERPT_CHARS - 3)}... (excerpt)`;
}

/** Trailing digits of the group id shown on the card (a stable differentiator between groups with the same name). */
const GROUP_ID_TAIL_DIGITS = 6;

/**
 * Group for the card: the name in quotes and ALWAYS a stable differentiator (participants and the end of the id), so
 * two groups with the same name are not mistaken for each other. Without a name, only the differentiator.
 */
export function groupLabel(name: string | null, jid: string, participants: number | null = null): string {
  const clean = name ? oneLine(name, GROUP_NAME_MAX_CHARS) : "";
  const user = jid.slice(0, jid.indexOf("@") < 0 ? jid.length : jid.indexOf("@"));
  const people =
    participants === null
      ? "unknown participants"
      : `${participants} participant${participants === 1 ? "" : "s"}`;
  const facts = `(${people}, id ending in ${user.slice(-GROUP_ID_TAIL_DIGITS)})`;
  return clean === "" ? `no name ${facts}` : `${quoted(clean)} ${facts}`;
}

/** Normalized name to compare groups and chats (no accents, case, control characters or repeated spaces). */
export function normalizedName(name: string): string {
  return oneLine(name, 10_000)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Card warning when another known group or chat has the same normalized name. */
export function sameNameWarning(others: number, creating = false): string | null {
  if (others <= 0) return null;
  const which = others === 1 ? "another group or chat" : `${others} other groups or chats`;
  return creating
    ? `Warning: ${which} with this same name already exists.`
    : `Warning: ${which} with this same name exists. Check the participant count and the end of the id before answering.`;
}

/** Where a person's name on the card comes from (the number always comes first and is never cut). */
export type PersonNameSource = "alias" | "saved" | "verified" | "self_declared";

const NAME_SOURCE_WORDS: Readonly<Record<PersonNameSource, string>> = {
  alias: "alias you gave",
  saved: "name saved by you",
  verified: "verified business name",
  self_declared: "name the person chose",
};

/**
 * Person on the card: the whole number (or the id, when there is no number) first; the name, when present, comes
 * after, marked with its source. Only the name is flattened and cut (it is third-party text; the pushName is chosen
 * by the person themselves).
 */
export function personLine(input: {
  number: string;
  name: string | null;
  source: PersonNameSource | null;
}): string {
  const name = input.name ? oneLine(input.name, 60) : "";
  if (name === "" || input.source === null) return input.number;
  return `${input.number} (${NAME_SOURCE_WORDS[input.source]}: ${quoted(name)})`;
}

const MEDIA_WORDS: Readonly<Record<MediaKind, string>> = {
  image: "Photo",
  video: "Video",
  audio: "Audio",
  voice: "Voice note",
  document: "Document",
  sticker: "Sticker",
};

const PARTICIPANT_WORDS: Readonly<Record<GroupParticipantAction, string>> = {
  add: "Add",
  remove: "Remove",
  promote: "Make admin",
  demote: "Remove admin",
};

function sizeWords(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** `"text"` as a card block. */
function quoted(text: string): string {
  return `"${text}"`;
}

/** Short excerpt of the quoted message (reply), shown as data. */
const REPLY_EXCERPT_CHARS = 300;

/** Group message the send replies to: author (already in `personLine` format) and an excerpt, as data. */
export interface ReplyContext {
  author: string;
  kind: string;
  text: string | null;
}

function replyLine(reply: ReplyContext): string {
  const clean = reply.text === null ? "" : sanitizeOutboundText(reply.text).replace(/\s+/g, " ").trim();
  const shown =
    clean === ""
      ? `(${reply.kind}, no text)`
      : quoted(clean.length <= REPLY_EXCERPT_CHARS ? clean : `${clean.slice(0, REPLY_EXCERPT_CHARS - 3)}...`);
  return `In reply to the message from ${reply.author}: ${shown}`;
}

/** Text to the group: the exact text, the quoted message (author and excerpt) and each mentioned person, by number. */
export function textBody(
  text: string,
  options: { reply?: ReplyContext | null; mentions?: readonly string[] } = {},
): string {
  assertShownExactly(text, "text");
  const mentions = options.mentions ?? [];
  return [
    quoted(text),
    ...(options.reply ? [replyLine(options.reply)] : []),
    ...(mentions.length > 0 ? [`Mentioning: ${mentions.join(", ")}`] : []),
  ].join("\n");
}

/** Prefix of the sha256 shown on the card (the whole hash goes into the content bound to the answer). */
const SHA_SHOWN_CHARS = 16;
const FILE_NAME_MAX_CHARS = 200;

/**
 * Media to the group: the REAL name of the file the daemon copied, the name that will appear in the group when the
 * requester supplied another (marked as theirs), size, the start of the sha256 of the copied bytes and the caption.
 * The media itself goes to the owner's chat right before the card.
 */
export function mediaBody(input: {
  kind: MediaKind;
  realName: string;
  /** Name that goes to the group, when the requester supplied one different from the real name. */
  declaredName?: string | null;
  sizeBytes: number;
  /** sha256 of the bytes of the copy that will be sent; absent only for a draft (nothing is sent). */
  sha256?: string | null;
  caption?: string;
  reply?: ReplyContext | null;
}): string {
  const lines = [
    `${MEDIA_WORDS[input.kind]}, file ${quoted(oneLine(input.realName, 120))} (${sizeWords(input.sizeBytes)})`,
  ];
  if (
    input.declaredName !== undefined &&
    input.declaredName !== null &&
    input.declaredName !== input.realName
  ) {
    assertShownExactly(input.declaredName, "fileName");
    if (input.declaredName.length > FILE_NAME_MAX_CHARS || /[\p{Cc}\p{Cf}]/u.test(input.declaredName)) {
      throw new WaError(
        "INVALID_INPUT",
        `\`fileName\` must be one line of at most ${FILE_NAME_MAX_CHARS} characters with no control or invisible characters, so the owner sees it whole on the confirmation card. Nothing was sent.`,
        { reason: "group_text_not_displayable", field: "fileName" },
      );
    }
    lines.push(`Name that will appear in the group (chosen by the requester): ${quoted(input.declaredName)}`);
  }
  if (input.sha256) lines.push(`File check (sha256): ${input.sha256.slice(0, SHA_SHOWN_CHARS)}`);
  if (input.caption !== undefined) {
    assertShownExactly(input.caption, "caption");
    lines.push(`Caption: ${quoted(input.caption)}`);
  }
  if (input.reply) lines.push(replyLine(input.reply));
  lines.push("The exact media is in the message right above this card.");
  return lines.join("\n");
}

export function locationBody(input: {
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
}): string {
  const lines = [`Location ${input.latitude}, ${input.longitude}`];
  if (input.name !== undefined) {
    assertShownExactly(input.name, "name");
    lines.push(`Name: ${quoted(input.name)}`);
  }
  if (input.address !== undefined) {
    assertShownExactly(input.address, "address");
    lines.push(`Address: ${quoted(input.address)}`);
  }
  return lines.join("\n");
}

export function contactBody(contacts: readonly { displayName: string; phone: string }[]): string {
  return contacts
    .map((c) => {
      assertShownExactly(c.displayName, "contacts.displayName");
      return `Contact: ${quoted(c.displayName)} (+${c.phone})`;
    })
    .join("\n");
}

export function pollBody(question: string, options: readonly string[], multipleAnswers: boolean): string {
  assertShownExactly(question, "question");
  for (const option of options) assertShownExactly(option, "options");
  return [
    `Poll: ${quoted(question)}`,
    ...options.map((o) => `- ${o}`),
    multipleAnswers ? "(more than one answer allowed)" : "(one answer per person)",
  ].join("\n");
}

/**
 * Forward: which chat and whose the original message is, and its text as data. Forwarded media also goes to the
 * owner's chat, forwarded the same way, right before the card.
 */
export function forwardBody(input: {
  kind: string;
  text: string | null;
  /** Source chat (label already built by the service). */
  source: string;
  /** Author of the original message (label already built by the service). */
  author: string;
  /** The media goes to the owner's chat before the card. */
  mediaPreview: boolean;
}): string {
  const lines = [
    `Forwarded message (${input.kind}), as is.`,
    `Source: ${input.source}, written by ${input.author}.`,
  ];
  if (input.text !== null && input.text.trim() !== "") lines.push(quoted(excerpt(input.text)));
  if (input.mediaPreview) lines.push("The exact media is in the message right above this card.");
  return lines.join("\n");
}

export function editBody(original: string | null, text: string): string {
  assertShownExactly(text, "text");
  return [
    `New text: ${quoted(text)}`,
    original !== null && original.trim() !== "" ? `Current message: ${quoted(excerpt(original))}` : null,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
}

export function deleteBody(kind: string, text: string | null): string {
  return text !== null && text.trim() !== ""
    ? `Delete for everyone this message: ${quoted(excerpt(text))}`
    : `Delete for everyone a message (${kind})`;
}

export function reactBody(emoji: string, kind: string, text: string | null): string {
  const target =
    text !== null && text.trim() !== ""
      ? `on the message ${quoted(excerpt(text))}`
      : `on a message (${kind})`;
  return emoji === "" ? `Remove my reaction ${target}` : `React with ${emoji} ${target}`;
}

export function groupUpdateBody(input: { subject?: string; description?: string }): string {
  const lines: string[] = [];
  if (input.subject !== undefined) {
    assertShownExactly(input.subject, "subject");
    lines.push(`New group name: ${quoted(input.subject)}`);
  }
  if (input.description !== undefined) {
    assertShownExactly(input.description, "description");
    lines.push(`New description: ${quoted(input.description)}`);
  }
  return lines.join("\n");
}

/** `people` already comes from `personLine` (whole number first): nothing is cut here. */
export function participantsBody(action: GroupParticipantAction, people: readonly string[]): string {
  return `${PARTICIPANT_WORDS[action]}: ${people.join(", ")}`;
}

/** `people` already comes from `personLine` (whole number first): nothing is cut here. */
export function createGroupBody(subject: string, people: readonly string[]): string {
  assertShownExactly(subject, "subject");
  return [`Name: ${quoted(subject)}`, `Participants: ${people.join(", ")}`].join("\n");
}

/** Hash that binds the owner's answer to this group, this action and this content (with the input to be executed). */
export function groupCardHash(input: {
  groupJid: string;
  action: string;
  body: string;
  payload: unknown;
}): string {
  return createHash("sha256")
    .update(JSON.stringify([input.groupJid, input.action, input.body, input.payload ?? null]))
    .digest("hex");
}
