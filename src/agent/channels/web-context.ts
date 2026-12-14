/**
 * What a request typed in the panel chat adds to the turn prompt, built by the daemon from the structure of the request:
 * the message the owner quoted, the subject open on the screen and the pending items he pointed at. Nothing here reads
 * words to find out what the owner means; the model does that. Text a person wrote reaches the prompt neutralized, inside
 * a labeled block, and what someone other than the owner wrote is marked as data.
 */
import type { ChatSendPendingRef, FileRef, PendingDossier, QuotedText } from "@wa-agent/contracts";
import { clipWithMarker } from "../../core/text.js";
import { t, tn } from "../../i18n/index.js";
import { QUOTED_CHARS } from "../conversation/service.js";
import { neutralize } from "../prompt.js";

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
 * The `<quoted_message>` block for a message of the panel chat. An assistant message carries the trust mark of the turn
 * that wrote it (`tainted`: that turn read third-party text); an owner message enters as the owner's own text. A quoted
 * file carries its name and id so the assistant can open it again.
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
  const lines = [
    "<quoted_message>",
    intro,
    source,
    `text: ${clipWithMarker(flat, QUOTED_CHARS, t("agentRuntime.webTurn.quote.readRest")).replace(/\n/g, "\n  ")}`,
  ];
  if (quoted.files.length > 0) {
    const list = quoted.files.map((file) => `${oneLine(file.name, LABEL_CHARS)} (${file.id})`).join("; ");
    lines.push(t("agentRuntime.webTurn.quote.files", { list }));
  }
  lines.push("</quoted_message>");
  return lines.join("\n");
}

/**
 * What the pipeline needs to run a request of the panel chat as a turn, beyond the candidate: the id its events carry,
 * the quoted message already read from the chat history, the subject open on the screen and the pending items pointed at.
 */
export interface WebTurnInput {
  turnId: string;
  subjectId: string | null;
  quoted: QuotedText | null;
  pendingRefs: readonly ChatSendPendingRef[];
  /** Files the owner attached (not audio: a recording becomes the request text), with where the store keeps them. */
  files: readonly WebTurnFile[];
}

/**
 * Whether a whole batch of the panel chat is the owner's typed text and nothing else: every request is text (not a
 * recording), carries no file and no quote of an answer that
 * read third-party text. Only such a turn takes the `web_owner` trigger. A pending item the owner pointed at does
 * not change that (the typed words are still theirs); the dossier is third-party text, so the run is tainted instead.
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
      if (!web || web.files.length > 0) return false;
      return web.quoted === null || web.quoted.role === "owner" || !web.quoted.tainted;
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
