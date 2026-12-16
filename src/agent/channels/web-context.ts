/**
 * What a request typed in the panel chat adds to the turn prompt, built by the daemon from the structure of the request:
 * the message the owner quoted, the subject open on the screen and the pending items he pointed at. Nothing here reads
 * words to find out what the owner means; the model does that. Text a person wrote reaches the prompt neutralized, inside
 * a labeled block, and what someone other than the owner wrote is marked as data.
 */
import type { ChatSendPendingRef, FileRef, PendingDossier, QuotedText } from "@wa-agent/contracts";
import type { OwnerRequestTurnRef } from "../../core/channel-ports.js";
import { clipWithMarker } from "../../core/text.js";
import { t, tn } from "../../i18n/index.js";
import { neutralize } from "../prompt.js";
import { buildOwnerRequestBlock } from "./web-owner-request.js";

/** How long a file name or a pending title may be in the prompt. */
const LABEL_CHARS = 160;

/** What all the dossiers of one request may take in the prompt, shared among the items; the oldest history goes first. */
const DOSSIER_TOTAL_CHARS = 12_000;
/** Newest entries of an item's history that are shown, and how long each text, the detail and the source message may be. */
const DOSSIER_ENTRIES = 12;
const DOSSIER_TEXT_CHARS = 240;
const DOSSIER_DETAIL_CHARS = 1200;
const DOSSIER_ORIGIN_CHARS = 600;

/** One line, neutralized, cut at `max` characters. */
function oneLine(text: string, max: number): string {
  const chars = [...neutralize(text).replace(/\s+/g, " ").trim()];
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 3).join("")}...`;
}

/**
 * The `<quoted_message>` block for a message of the panel chat that enters whole. An assistant message carries the trust
 * mark of the turn that wrote it (`tainted`: that turn read third-party text); an owner message enters as the owner's
 * own text. A quoted file carries its name and id so the assistant can open it again. A text is never cut: one that does
 * not fit enters as a reference (`buildQuotedRefBlock`) instead.
 */
export function buildQuotedTextBlock(quoted: QuotedText): string {
  const fromOwner = quoted.role === "owner";
  const intro = fromOwner
    ? t("agentRuntime.webTurn.quote.ownerReply")
    : quoted.tainted
      ? t("agentChat.quote.replyTainted")
      : t("agentChat.quote.replyClean");
  const source = fromOwner
    ? t("agentRuntime.webTurn.quote.sourceOwner")
    : t("agentRuntime.webTurn.quote.sourceAssistant");
  const flat = neutralize(quoted.text).replace(/\s+\n/g, "\n").trim();
  const lines = ["<quoted_message>", intro, source, `text: ${flat.replace(/\n/g, "\n  ")}`];
  if (quoted.files.length > 0) {
    const list = quoted.files.map((file) => `${oneLine(file.name, LABEL_CHARS)} (${file.id})`).join("; ");
    lines.push(t("agentRuntime.webTurn.quote.files", { list }));
  }
  lines.push("</quoted_message>");
  return lines.join("\n");
}

/** The longest text that enters the prompt whole, and what all the whole texts of one request may take together. */
export const WEB_QUOTE_ITEM_CHARS = 8_000;
export const WEB_QUOTE_TOTAL_CHARS = 24_000;

/** Whether a quoted message is an answer of the assistant whose turn read third-party text (or whose origin is unknown). */
export function isTaintedQuote(quoted: QuotedText): boolean {
  return quoted.role !== "owner" && quoted.tainted;
}

/**
 * Which quotes enter the prompt whole, in the same order as `lengths`. Only what the owner chose can (`cascade` false),
 * and only up to `WEB_QUOTE_ITEM_CHARS` each and `WEB_QUOTE_TOTAL_CHARS` together, the shortest first so the most items
 * stay readable. Everything else enters as a reference: no text, not even an excerpt, because a model that is given a
 * piece of a text tends to answer from the piece and skip the lookup.
 */
export function planQuoteInclusion(items: readonly { chars: number; cascade: boolean }[]): boolean[] {
  const whole = items.map(() => false);
  let budget = WEB_QUOTE_TOTAL_CHARS;
  const order = items
    .map((item, index) => ({ ...item, index }))
    .filter((item) => !item.cascade && item.chars <= WEB_QUOTE_ITEM_CHARS)
    .sort((a, b) => a.chars - b.chars || a.index - b.index);
  for (const item of order) {
    if (item.chars > budget) break;
    whole[item.index] = true;
    budget -= item.chars;
  }
  return whole;
}

/**
 * The reference that stands for a quoted message whose text is not in the prompt: its number, id, author and trust
 * mark, its size, who cites it and the exact call that reads it. No text of the message, so there is nothing to
 * answer from without reading it.
 */
function buildQuotedRefBlock(
  quote: QuotedText,
  index: number,
  numberOf: ReadonlyMap<string, number>,
): string {
  const fromOwner = quote.role === "owner";
  const attrs = [
    `n="${index + 1}"`,
    `message_id="${quote.messageId}"`,
    `author="${fromOwner ? "owner" : "assistant"}"`,
    `chars="${[...quote.text].length}"`,
  ];
  if (quote.depth !== undefined) {
    const citedBy = (quote.citedBy ?? [])
      .map((id) => numberOf.get(id))
      .filter((n): n is number => n !== undefined)
      .join(",");
    attrs.push(`cascade_depth="${quote.depth}"`, `cited_by="${citedBy}"`);
  }
  const lines = [
    `<quoted_message_ref ${attrs.join(" ")}>`,
    fromOwner
      ? t("agentRuntime.webTurn.quote.trustOwner")
      : quote.tainted
        ? t("agentRuntime.webTurn.quote.trustTainted")
        : t("agentRuntime.webTurn.quote.trustClean"),
    t("agentRuntime.webTurn.quote.refNotIncluded", { id: quote.messageId }),
  ];
  if (quote.files.length > 0) {
    const list = quote.files.map((file) => `${oneLine(file.name, LABEL_CHARS)} (${file.id})`).join("; ");
    lines.push(t("agentRuntime.webTurn.quote.files", { list }));
  }
  lines.push("</quoted_message_ref>");
  return lines.join("\n");
}

/**
 * The block for the quotes of a request: nothing for none, the `<quoted_message>` block for one that fits whole, and
 * otherwise a `<quoted_messages>` block with every item numbered in the order the owner chose, each one either whole
 * (`<quoted_message>`: author, trust mark, full text, files) or a reference (`<quoted_message_ref>`). No text is ever cut:
 * what does not fit, and everything the owner did not choose himself (the cascade), enters as a reference that names the
 * tool that reads it, so the prompt stays small however long the chain of quotes grows.
 */
export function buildQuotedTextBlocks(quotes: readonly QuotedText[]): string | null {
  const [only, ...others] = quotes;
  if (only === undefined) return null;
  const flats = quotes.map((quote) => neutralize(quote.text).replace(/\s+\n/g, "\n").trim());
  const whole = planQuoteInclusion(
    quotes.map((quote, index) => ({
      chars: [...(flats[index] ?? "")].length,
      cascade: quote.depth !== undefined,
    })),
  );
  if (others.length === 0 && whole[0] === true) return buildQuotedTextBlock(only);
  const numberOf = new Map(quotes.map((quote, index) => [quote.messageId, index + 1]));
  const cascade = quotes.filter((quote) => quote.depth !== undefined).length;
  const references = whole.filter((isWhole) => !isWhole).length;
  const lines = [
    "<quoted_messages>",
    t("agentRuntime.webTurn.quote.multiIntro", { count: quotes.length - cascade }),
  ];
  if (cascade > 0) lines.push(t("agentRuntime.webTurn.quote.cascadeIntro", { count: cascade }));
  if (references > 0) lines.push(t("agentRuntime.webTurn.quote.refIntro", { count: references }));
  quotes.forEach((quote, index) => {
    if (whole[index] !== true) {
      lines.push(buildQuotedRefBlock(quote, index, numberOf));
      return;
    }
    const fromOwner = quote.role === "owner";
    lines.push(
      `<quoted_message n="${index + 1}" message_id="${quote.messageId}">`,
      fromOwner
        ? t("agentRuntime.webTurn.quote.sourceOwner")
        : t("agentRuntime.webTurn.quote.sourceAssistant"),
      fromOwner
        ? t("agentRuntime.webTurn.quote.trustOwner")
        : quote.tainted
          ? t("agentRuntime.webTurn.quote.trustTainted")
          : t("agentRuntime.webTurn.quote.trustClean"),
      `text: ${(flats[index] ?? "").replace(/\n/g, "\n  ")}`,
    );
    if (quote.files.length > 0) {
      const list = quote.files.map((file) => `${oneLine(file.name, LABEL_CHARS)} (${file.id})`).join("; ");
      lines.push(t("agentRuntime.webTurn.quote.files", { list }));
    }
    lines.push("</quoted_message>");
  });
  lines.push("</quoted_messages>");
  return lines.join("\n");
}

/**
 * What the pipeline needs to run a request of the panel chat as a turn, beyond the candidate: the id its events carry,
 * the quoted messages already read from the chat history, the subject open on the screen and the pending items pointed at.
 */
export interface WebTurnInput {
  turnId: string;
  subjectId: string | null;
  /** The quoted messages in the order the owner chose (empty when none). */
  quotes: readonly QuotedText[];
  pendingRefs: readonly ChatSendPendingRef[];
  /** The request of the daemon the owner is adjusting with the assistant, with the hub's record of it. */
  ownerRequest?: OwnerRequestTurnRef;
  /** Files the owner attached (not audio: a recording becomes the request text), with where the store keeps them. */
  files: readonly WebTurnFile[];
}

/**
 * Whether a whole batch of the panel chat is the owner's typed text: every request is text (not a recording). Only such
 * a turn takes the `web_owner` trigger. A file the owner attached, a pending item or a quoted message does not change
 * that (the typed words are still the owner's, and what goes to a session is that stored text, never the model's);
 * a dossier or a quoted answer that read third-party text makes the run tainted instead.
 */
/** A request of the batch points at pending items: their dossiers hold third-party text. */
export function webBatchHasDossiers(batch: readonly { web?: WebTurnInput }[]): boolean {
  return batch.some(({ web }) => (web?.pendingRefs.length ?? 0) > 0);
}

export function isTypedOwnerWebBatch(
  batch: readonly { candidate: { source: string; kind: string; media: unknown }; web?: WebTurnInput }[],
): boolean {
  return (
    batch.length > 0 &&
    batch.every(({ candidate, web }) => {
      if (candidate.source !== "web" || candidate.kind !== "text" || candidate.media !== null) return false;
      return web !== undefined;
    })
  );
}

/** A file attached to a chat request, resolved by the turn port from the file store. */
export interface WebTurnFile {
  id: string;
  name: string;
  kind: FileRef["kind"];
  mime: string;
  size: number;
  /** Where the store keeps the bytes; read only for photos, which go to the model like WhatsApp photos. */
  path: string;
}

export interface WebContext {
  /** The subject open on the screen, or `null`. */
  subjectId: string | null;
  pendingRefs: readonly ChatSendPendingRef[];
  /** The requests of the daemon the owner is adjusting in this turn (one per request of the batch that names one, once each). */
  ownerRequests?: readonly OwnerRequestTurnRef[];
  /** Files attached to the requests of the turn. */
  files?: readonly WebTurnFile[];
}

export interface WebContextBlocks {
  /** `<screen_subject>` and `<referenced_pending>`, in this order; `null` when the request carries neither. */
  text: string | null;
  /** A pending title was not written by the owner (or the sender did not say): the turn saw unverified text. */
  includesUnverified: boolean;
}

const iso = (at: number): string => new Date(at).toISOString();

interface RenderedDossier {
  /** The lines before the history (state, subject, detail, origin) and after it (links); never dropped. */
  head: string[];
  /** One line per history entry, oldest first, so the oldest can be dropped to fit the budget. */
  history: string[];
  tail: string[];
  /** The panel has older history than the entries listed (cut here or by the panel). */
  olderCut: boolean;
  includesUnverified: boolean;
}

/**
 * The lines the panel's record of an item adds under its line. Every text is flattened to one line and neutralized (a
 * line break or a tag in it cannot forge a line or a block), and what someone other than the owner wrote carries the
 * unverified mark, chosen only by the author fields the panel sent. The detail an assistant attached is always marked.
 */
function renderDossier(dossier: PendingDossier): RenderedDossier {
  const mark = t("agentRuntime.webTurn.context.dossier.unverified");
  let includesUnverified = false;
  const marked = (text: string, verified: boolean, max: number): string => {
    if (!verified) includesUnverified = true;
    return `${oneLine(text, max)}${verified ? "" : ` ${mark}`}`;
  };
  const head: string[] = [
    t(
      dossier.status === "open"
        ? "agentRuntime.webTurn.context.dossier.stateOpen"
        : "agentRuntime.webTurn.context.dossier.stateDone",
      { openedAt: iso(dossier.openedAt) },
    ),
  ];
  if (dossier.subject !== null) {
    head.push(
      t("agentRuntime.webTurn.context.dossier.subject", {
        id: oneLine(dossier.subject.id, LABEL_CHARS),
        title: marked(dossier.subject.title, dossier.subject.titleVerified, LABEL_CHARS),
      }),
    );
  }
  if (dossier.detail !== null) {
    includesUnverified = true;
    head.push(
      t("agentRuntime.webTurn.context.dossier.detail", {
        author: oneLine(dossier.detail.by ?? "?", LABEL_CHARS),
        text: oneLine(dossier.detail.text, DOSSIER_DETAIL_CHARS),
      }),
    );
  }
  const { origin } = dossier;
  head.push(
    t("agentRuntime.webTurn.context.dossier.origin", {
      type: oneLine(origin.type, LABEL_CHARS),
      at: iso(origin.at),
      text: marked(origin.summary, origin.summaryVerified, DOSSIER_TEXT_CHARS),
    }),
  );
  if (origin.messageText !== null) {
    includesUnverified = true;
    head.push(
      t("agentRuntime.webTurn.context.dossier.originMessage", {
        text: oneLine(origin.messageText, DOSSIER_ORIGIN_CHARS),
      }),
    );
  }
  const shown = dossier.history.slice(-DOSSIER_ENTRIES);
  const history = shown.map((entry) => {
    if (entry.type === "event") {
      return t("agentRuntime.webTurn.context.dossier.entryEvent", {
        at: iso(entry.at),
        kind: oneLine(entry.kind, LABEL_CHARS),
        by: oneLine(entry.by, LABEL_CHARS),
        text: marked(entry.summary, entry.verified, DOSSIER_TEXT_CHARS),
      });
    }
    if (entry.type === "message") {
      return t("agentRuntime.webTurn.context.dossier.entryMessage", {
        at: iso(entry.at),
        status: oneLine(entry.status, LABEL_CHARS),
        text: oneLine(entry.text, DOSSIER_TEXT_CHARS),
      });
    }
    return t(
      entry.text === undefined
        ? "agentRuntime.webTurn.context.dossier.entryChange"
        : "agentRuntime.webTurn.context.dossier.entryChangeTitle",
      {
        at: iso(entry.at),
        op: oneLine(entry.op, LABEL_CHARS),
        by: oneLine(entry.by, LABEL_CHARS),
        text: entry.text === undefined ? "" : marked(entry.text, entry.verified === true, DOSSIER_TEXT_CHARS),
      },
    );
  });
  const tail: string[] = [];
  const olderCut = dossier.history.length > shown.length || dossier.historyTruncated;
  if (dossier.chatLinks > 0) {
    tail.push(tn("agentRuntime.webTurn.context.dossier.chatLinks", dossier.chatLinks));
  }
  return { head, history, tail, olderCut, includesUnverified };
}

/** The dossier lines that fit `budget` characters: the oldest history entries are dropped first, then the whole is cut. */
function fitDossier(rendered: RenderedDossier, budget: number): string[] {
  const history = [...rendered.history];
  const size = () => [...rendered.head, ...history, ...rendered.tail].join("\n").length;
  let dropped = rendered.olderCut;
  while (history.length > 0 && size() > budget) {
    history.shift();
    dropped = true;
  }
  const header = history.length > 0 ? [t("agentRuntime.webTurn.context.dossier.historyHeading")] : [];
  const note = dropped ? [t("agentRuntime.webTurn.context.dossier.olderHidden")] : [];
  const lines = [...rendered.head, ...header, ...note, ...history, ...rendered.tail];
  const joined = lines.join("\n");
  if ([...joined].length <= budget) return lines;
  return clipWithMarker(joined, budget, t("agentRuntime.webTurn.context.dossier.readRest")).split("\n");
}

/**
 * The context the panel sent with the request. The ids are structural. A pending item whose title is not marked verified
 * enters as data of third parties and marks the turn the way an unverified memory does, so the turn records no directive.
 */
export function buildWebContextBlocks(context: WebContext): WebContextBlocks {
  const parts: string[] = [];
  if (context.subjectId !== null) {
    parts.push(
      [
        "<screen_subject>",
        t("agentRuntime.webTurn.context.subjectRule"),
        t("agentRuntime.webTurn.context.subjectLine", { id: neutralize(context.subjectId) }),
        "</screen_subject>",
      ].join("\n"),
    );
  }
  let includesUnverified = false;
  if (context.pendingRefs.length > 0) {
    const budget = Math.floor(DOSSIER_TOTAL_CHARS / context.pendingRefs.length);
    const lines = context.pendingRefs.flatMap((ref) => {
      const verified = ref.titleVerified === true;
      if (!verified) includesUnverified = true;
      const params = { id: neutralize(ref.eventId), title: oneLine(ref.title, LABEL_CHARS) };
      const line = verified
        ? t("agentRuntime.webTurn.context.pendingVerified", params)
        : t("agentRuntime.webTurn.context.pendingUnverified", params);
      if (ref.dossier === undefined) return [line];
      const rendered = renderDossier(ref.dossier);
      if (rendered.includesUnverified) includesUnverified = true;
      return [line, ...fitDossier(rendered, budget).map((extra) => `  ${extra}`)];
    });
    const hasDossier = context.pendingRefs.some((ref) => ref.dossier !== undefined);
    parts.push(
      [
        "<referenced_pending>",
        t("agentRuntime.webTurn.context.pendingRule"),
        ...(hasDossier ? [t("agentRuntime.webTurn.context.dossier.rule")] : []),
        ...lines,
        "</referenced_pending>",
      ].join("\n"),
    );
  }
  for (const ref of context.ownerRequests ?? []) {
    parts.push(buildOwnerRequestBlock(ref));
    // What the requester wrote is third-party text, and the request may come from a session: the turn saw unverified text.
    if (ref.detail.tainted || ref.detail.content?.untrusted === true) includesUnverified = true;
  }
  const files = context.files ?? [];
  if (files.length > 0) {
    parts.push(
      [
        "<attached_files>",
        t("agentRuntime.webTurn.attached.rule"),
        ...files.map((file) =>
          t("agentRuntime.webTurn.attached.line", {
            name: oneLine(file.name, LABEL_CHARS),
            id: neutralize(file.id),
            kind: file.kind,
            size: file.size,
          }),
        ),
        "</attached_files>",
      ].join("\n"),
    );
  }
  return { text: parts.length > 0 ? parts.join("\n\n") : null, includesUnverified };
}
