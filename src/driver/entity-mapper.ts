/**
 * Maps Baileys v7 chats, contacts and groups to the core types.
 */
import type {
  Chat as BaileysChat,
  Contact as BaileysContact,
  GroupParticipant as BaileysGroupParticipant,
  ChatUpdate,
  GroupMetadata,
} from "baileys";
import { jidKind, jidToPhone } from "../core/jid.js";
import type { Chat, Contact, GroupInfo, GroupParticipant } from "../core/types.js";
import { isSafeJid } from "../core/untrusted.js";
import type { JidResolver } from "./jid-resolver.js";
import { secondsToMillis, toNumber } from "./message-mapper.js";

export type ChatPatch = Partial<Chat> & { jid: string };

/** Below this the mute value is in seconds (heuristic; current ms values exceed 1e12). */
const SECONDS_THRESHOLD = 1e11;

function muteToMillis(value: number): number | null {
  if (value === 0) return null;
  if (value < 0) return Number.MAX_SAFE_INTEGER; // -1 = muted forever
  return value < SECONDS_THRESHOLD ? value * 1000 : value;
}

/** Conversation chat (history/upsert) or partial update; only fills in what came in the object. */
export function mapChat(chat: BaileysChat | ChatUpdate, resolver: JidResolver): ChatPatch | null {
  if (!chat.id) return null;
  const jid = resolver.canonical(chat.id, chat.pnJid ?? chat.lidJid ?? null);
  if (!isSafeJid(jid)) return null;
  const kind = jidKind(jid);
  if (kind === "status" || kind === "broadcast") return null;

  const patch: ChatPatch = { jid, kind };
  const name = chat.name ?? chat.displayName ?? chat.username;
  if (name) patch.name = name;
  if (typeof chat.unreadCount === "number")
    patch.unreadCount = Math.max(chat.unreadCount === -1 ? 1 : chat.unreadCount, 0);
  const timestamp = toNumber(chat.conversationTimestamp ?? null);
  if (timestamp !== null && timestamp > 0) patch.lastMessageAt = secondsToMillis(timestamp, 0);
  if (chat.archived !== undefined) patch.archived = chat.archived === true;
  if (chat.pinned !== undefined) patch.pinned = (chat.pinned ?? 0) > 0;
  if (chat.muteEndTime !== undefined) {
    const muted = toNumber(chat.muteEndTime ?? null);
    patch.mutedUntil = muted === null ? null : muteToMillis(muted);
  }
  return patch;
}

/**
 * Baileys contact (history/upsert/update). Prefers the phone number as the canonical JID.
 * Baileys fields: `name` = name saved in the address book, `notify` = pushName, `verifiedName` = business account.
 */
export function mapContact(contact: BaileysContact, resolver: JidResolver): Contact | null {
  if (!contact.id) return null;
  const alt = contact.phoneNumber ?? contact.lid ?? null;
  const jid = resolver.canonical(contact.id, alt);
  if (!isSafeJid(jid)) return null;
  if (jidKind(jid) !== "user" && jidKind(jid) !== "lid") return null;
  return {
    jid,
    phone: jidToPhone(jid),
    name: contact.name || null,
    pushName: contact.notify || null,
    ...(contact.verifiedName ? { verifiedName: contact.verifiedName } : {}),
    isBusiness: !!contact.verifiedName,
  };
}

/**
 * Merges a received contact over the already known one. Never replaces a non-null value with null/empty
 * (partial events and history batches carrying only a pushName do not erase the saved name).
 */
export function mergeContact(previous: Contact | undefined, incoming: Contact): Contact {
  if (!previous) return incoming;
  const verifiedName = incoming.verifiedName ?? previous.verifiedName ?? null;
  return {
    jid: incoming.jid,
    phone: incoming.phone ?? previous.phone,
    name: incoming.name ?? previous.name,
    pushName: incoming.pushName ?? previous.pushName,
    ...(verifiedName ? { verifiedName } : {}),
    isBusiness: incoming.isBusiness || previous.isBusiness,
  };
}

function participantRole(p: {
  admin?: string | null;
  isAdmin?: boolean;
  isSuperAdmin?: boolean;
}): GroupParticipant["role"] {
  if (p.admin === "superadmin" || p.isSuperAdmin) return "superadmin";
  if (p.admin === "admin" || p.isAdmin) return "admin";
  return "member";
}

function mapParticipants(list: BaileysGroupParticipant[], resolver: JidResolver): GroupParticipant[] {
  return list
    .map((p) => ({
      jid: resolver.canonical(p.id, p.phoneNumber ?? p.lid ?? null),
      role: participantRole(p),
    }))
    .filter((p) => isSafeJid(p.jid));
}

/** Group metadata -> `GroupInfo`. LID participants use the phone number when provided. */
export function mapGroup(group: GroupMetadata, resolver: JidResolver): GroupInfo {
  const participants = mapParticipants(group.participants, resolver);
  const owner = group.ownerPn ?? group.owner;
  return {
    jid: group.id,
    subject: group.subject,
    description: group.desc ?? null,
    ownerJid: owner ? resolver.canonical(owner, group.ownerPn ?? null) : null,
    createdAt: group.creation ? group.creation * 1000 : null,
    announce: group.announce === true,
    restrict: group.restrict === true,
    participants,
  };
}

/** Applies `groups.update` (partial) over the known group. */
export function mergeGroup(
  previous: GroupInfo,
  update: Partial<GroupMetadata>,
  resolver: JidResolver,
): GroupInfo {
  const next: GroupInfo = { ...previous };
  if (update.subject !== undefined) next.subject = update.subject;
  if (update.desc !== undefined) next.description = update.desc ?? null;
  if (update.announce !== undefined) next.announce = update.announce === true;
  if (update.restrict !== undefined) next.restrict = update.restrict === true;
  if (update.participants) next.participants = mapParticipants(update.participants, resolver);
  return next;
}

/** Chat patch for a group (ensures name and kind on the matching chat). */
export function mapNamedGroupChat(group: GroupInfo): ChatPatch {
  return { jid: group.jid, kind: "group", name: group.subject };
}
