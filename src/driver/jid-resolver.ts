/**
 * LID <-> phone number (PN) resolution. In Baileys v7 WhatsApp may address chats and participants as
 * `<id>@lid`; the phone number appears in alternate fields (`remoteJidAlt`, `participantAlt`, `pnJid`,
 * `phoneNumber`) or in the Signal mapping (`lidMapping`). This resolver keeps the mapping in memory
 * (fed by events and by async lookups made by the driver) so that message mapping stays synchronous.
 * Rule: the canonical JID prefers the phone number when known; otherwise it stays the LID.
 */
import { LID_SERVER, stripDevice, USER_SERVER } from "../core/jid.js";
import { LruMap } from "./lru.js";

const MAX_MAPPINGS = 50_000;

function isLid(jid: string): boolean {
  return jid.endsWith(`@${LID_SERVER}`);
}

function isPn(jid: string): boolean {
  return jid.endsWith(`@${USER_SERVER}`);
}

export class JidResolver {
  private readonly lidToPn = new LruMap<string, string>(MAX_MAPPINGS);

  /** Registers a LID/phone pair. Ignores pairs that do not have the expected format. */
  learn(lid: string | null | undefined, pn: string | null | undefined): void {
    if (!lid || !pn) return;
    const lidJid = stripDevice(lid);
    const pnJid = stripDevice(pn);
    if (isLid(lidJid) && isPn(pnJid)) this.lidToPn.set(lidJid, pnJid);
  }

  /** Known phone number for a LID, or null. */
  pnFor(lid: string): string | null {
    return this.lidToPn.get(stripDevice(lid)) ?? null;
  }

  /**
   * Canonical JID: without device suffix and, for a LID with a known phone number, the phone number.
   * `alt` is the alternate JID reported by Baileys (if it is the other kind of the pair, the mapping is learned).
   */
  canonical(jid: string, alt?: string | null): string {
    const base = stripDevice(jid);
    if (alt) {
      const altBase = stripDevice(alt);
      if (isLid(base) && isPn(altBase)) this.learn(base, altBase);
      else if (isPn(base) && isLid(altBase)) this.learn(altBase, base);
    }
    if (isLid(base)) return this.lidToPn.get(base) ?? base;
    return base;
  }

  /** Subset of `jids` that are LIDs without a known phone number (candidates for the async lookup). */
  unknownLids(jids: Iterable<string | null | undefined>): string[] {
    const out = new Set<string>();
    for (const jid of jids) {
      if (!jid) continue;
      const base = stripDevice(jid);
      if (isLid(base) && !this.lidToPn.has(base)) out.add(base);
    }
    return [...out];
  }
}
