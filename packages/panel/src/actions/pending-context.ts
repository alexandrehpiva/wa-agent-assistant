/**
 * Everything the panel holds about one pending item, in one record (`PendingContext`): who wrote what, the detail an
 * assistant attached, where the item came from and what happened around it. The sheet of the item shows it and the
 * chat hands it to the assistant (as a dossier) when the owner points at the item, so a conversation about the item
 * starts with the facts and the owner does not have to explain them.
 *
 * What is tied to the item, and nothing else:
 * - the event that holds it (its origin, with the source message read on demand when it came from WhatsApp);
 * - the other events of the same subject from the moment the item was opened (an item outside any subject has none:
 *   there is nothing to say which events are about it);
 * - the messages the owner sent from the panel that referenced it (`linkedOutgoingIds`); a link to a chat message
 *   is only counted, because the chat text lives in the assistant, not here;
 * - the changes recorded on its event (rename, detail, resolve, reopen), without the ones an undo took back.
 *
 * Text that someone other than the owner wrote is marked `verified: false`; the detail never has the mark. Nothing
 * here reads words: it is all author fields and structure. The list is capped (newest kept) and the source message
 * is cut, so one item cannot take over a prompt.
 */
import type { PendingContext, PendingDossier } from "@wa-agent/contracts";
import { OrganizeActor, LIMITS as PANEL_LIMITS, PendingStatus } from "../contracts/domain.js";
import { ActionError } from "../contracts/errors.js";
import type { OrganizeStore } from "../contracts/organize.js";
import type { DaemonPort, Repositories } from "../contracts/ports.js";
import { titleAuthorOf } from "../organize/guards.js";
import { clip } from "./catalog.js";
import { notFound } from "./errors.js";

/** Prefix of the id that links a pending item to a chat message in `pending.linkedOutgoingIds`. */
export const CHAT_LINK_PREFIX = "chat:";

/** How many events of the subject are read before the newest are kept. */
const EVENTS_READ = 60;
const CHANGES_READ = 60;
/** The text of an owner message in the history is cut here (the owner's full text stays in the chat). */
const MESSAGE_CHARS = 600;
/** Ops of the changes recorded on the event of a pending item. */
const PENDING_OPS: ReadonlySet<string> = new Set(["pending_rename", "pending_resolve", "pending_reopen"]);

export interface PendingContextDeps {
  repos: Repositories;
  organize: OrganizeStore;
  /** Only `status` and `messageContext`: the source message is read on demand and never stored. */
  daemon: Pick<DaemonPort, "status" | "messageContext">;
}

type Entry = PendingContext["history"][number];

/** The WhatsApp message the event points at, cut; `null` when the assistant cannot give it now (never a failure). */
async function sourceText(deps: PendingContextDeps, messageId: string): Promise<string | null> {
  try {
    const status = await deps.daemon.status();
    if (!status.reachable || status.selfChat === null) return null;
    const messages = await deps.daemon.messageContext({
      selfChat: status.selfChat,
      messageId,
      before: 0,
      after: 0,
    });
    const own = messages.find((message) => message.messageId === messageId);
    return own?.text == null ? null : clip(own.text, PANEL_LIMITS.pendingContextOrigin);
  } catch {
    return null;
  }
}

export async function loadPendingContext(deps: PendingContextDeps, eventId: string): Promise<PendingContext> {
  const { repos, organize } = deps;
  const event = await repos.events.get(eventId);
  if (event === null) throw notFound("event", eventId);
  const pending = event.pending;
  if (pending === null) throw new ActionError("invalid_input", `event ${eventId} has no pending item`);

  const subject = event.subjectId === null ? null : await repos.subjects.get(event.subjectId);
  const links = pending.linkedOutgoingIds ?? [];
  const chatLinks = links.filter((id) => id.startsWith(CHAT_LINK_PREFIX)).length;
  const panelLinks = links.filter((id) => !id.startsWith(CHAT_LINK_PREFIX));

  const [siblings, messages, changes, messageText] = await Promise.all([
    event.subjectId === null
      ? Promise.resolve([])
      : organize.read.events.list({
          subjectId: event.subjectId,
          filter: "all",
          from: pending.openedAt,
          limit: EVENTS_READ,
        }),
    repos.outgoing.getMany(panelLinks),
    organize.read.changes.list({ eventId, includeUndone: false, limit: CHANGES_READ }),
    event.source.type === "whatsapp" ? sourceText(deps, event.source.messageId) : Promise.resolve(null),
  ]);

  const entries: Entry[] = [];
  for (const sibling of siblings) {
    if (sibling.id === event.id) continue;
    entries.push({
      type: "event",
      id: sibling.id,
      at: sibling.at,
      kind: sibling.kind,
      summary: sibling.summary,
      by: sibling.createdBy,
      verified: sibling.createdBy === "owner",
    });
  }
  for (const message of messages) {
    entries.push({
      type: "message",
      id: message.id,
      at: message.createdAt,
      text: clip(message.text, MESSAGE_CHARS),
      status: message.status,
    });
  }
  for (const change of changes) {
    if (!PENDING_OPS.has(change.op)) continue;
    const title = change.fields.includes("pendingTitle") ? change.after.pendingTitle : undefined;
    entries.push({
      type: "change",
      id: change.id,
      at: change.at,
      op: change.op,
      by: change.actor,
      fields: change.fields,
      ...(typeof title === "string"
        ? { text: clip(title, PANEL_LIMITS.pendingTitle), verified: change.actor === OrganizeActor.Owner }
        : {}),
    });
  }
  entries.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const cap = PANEL_LIMITS.pendingContextEntries;
  const history = entries.length > cap ? entries.slice(entries.length - cap) : entries;

  return {
    eventId: event.id,
    title: pending.title,
    titleVerified: titleAuthorOf({ ...pending, createdBy: event.createdBy }) === OrganizeActor.Owner,
    status: pending.status === PendingStatus.Open ? "open" : "done",
    openedAt: pending.openedAt,
    doneAt: pending.doneAt,
    doneBy: pending.doneBy,
    subject:
      subject === null
        ? null
        : {
            id: subject.id,
            title: subject.title,
            titleVerified: titleAuthorOf(subject) === OrganizeActor.Owner,
          },
    detail:
      pending.detail === undefined
        ? null
        : {
            text: pending.detail,
            verified: false,
            ...(pending.detailBy === undefined ? {} : { by: pending.detailBy }),
          },
    origin: {
      type: event.source.type,
      at: event.at,
      summary: event.summary,
      summaryVerified: event.createdBy === "owner",
      messageText,
      messageTextVerified: false,
    },
    history,
    historyTruncated: entries.length > cap,
    chatLinks,
  };
}

/**
 * The dossier of an item as a message to the assistant carries it: the record without its identity. It enriches the
 * message and is never a reason to refuse it, so a read that fails leaves the dossier out.
 */
export async function dossierOf(
  deps: PendingContextDeps,
  eventId: string,
): Promise<PendingDossier | undefined> {
  try {
    const {
      eventId: _id,
      title: _title,
      titleVerified: _verified,
      ...dossier
    } = await loadPendingContext(deps, eventId);
    return dossier;
  } catch {
    return undefined;
  }
}
