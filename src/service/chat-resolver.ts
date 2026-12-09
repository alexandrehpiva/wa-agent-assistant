/**
 * Resolves the `chat` parameter (JID | phone | name) to a canonical JID.
 */

import type { WaDriver } from "../core/driver.js";
import {
  brazilPhoneVariants,
  isJid,
  looksLikePhone,
  phoneDigits,
  phoneToJid,
  stripDevice,
} from "../core/jid.js";
import type { Store } from "../core/store.js";
import { normalizeSearchText } from "../core/text.js";
import { type Chat, type Contact, WaError } from "../core/types.js";

const MAX_CANDIDATES = 5;

export interface ResolvedChat {
  jid: string;
  /** Locally known name (may be null). */
  name: string | null;
}

/** Display name of a contact: saved > verified > pushName. */
function contactDisplayName(contact: Contact | null): string | null {
  return contact?.name ?? contact?.verifiedName ?? contact?.pushName ?? null;
}

export class ChatResolver {
  constructor(
    private readonly store: Store,
    private readonly driver: WaDriver,
  ) {}

  /**
   * `aliases: false` ignores the owner's aliases (used when creating an alias, which cannot point to another one).
   */
  async resolve(input: string, options: { aliases?: boolean } = {}): Promise<ResolvedChat> {
    const text = input.trim();
    if (text === "")
      throw new WaError("INVALID_INPUT", "`chat` is empty. Pass a JID, a phone number or a chat name.");
    if (isJid(text)) {
      const jid = stripDevice(text);
      return { jid, name: this.store.getChat(jid)?.name ?? null };
    }
    if (looksLikePhone(text)) return this.resolvePhone(phoneDigits(text));
    return this.resolveName(text, options.aliases !== false);
  }

  private async resolvePhone(digits: string): Promise<ResolvedChat> {
    const variants = brazilPhoneVariants(digits);
    for (const variant of variants) {
      const jid = phoneToJid(variant);
      const chat = this.store.getChat(jid);
      const known = this.store.getContact(jid);
      if (chat || known) return { jid, name: chat?.name ?? contactDisplayName(known) };
    }
    // The same contact may be registered under an @lid: look for the phone among the contacts.
    for (const variant of variants) {
      const mapped = this.store
        .searchContacts(variant, 5)
        .find((c) => c.phone !== null && variants.includes(c.phone));
      if (mapped) {
        return { jid: mapped.jid, name: this.store.getChat(mapped.jid)?.name ?? contactDisplayName(mapped) };
      }
    }
    const results = await this.driver.onWhatsApp(variants);
    const found = results.find((r) => r.exists && r.jid);
    if (found?.jid) return { jid: stripDevice(found.jid), name: null };
    throw new WaError(
      "NOT_FOUND",
      `No WhatsApp account found for phone ${digits}. Check the country code and number (tried: ${variants.join(", ")}).`,
      { tried: variants },
    );
  }

  /** Normalized names of a candidate: from the chat and the contact (saved, verified and pushName). */
  private namesOf(candidate: Chat): string[] {
    const contact = this.store.getContact(candidate.jid);
    return [candidate.name, contact?.name, contact?.verifiedName, contact?.pushName]
      .filter((n): n is string => !!n)
      .map(normalizeSearchText);
  }

  private resolveName(text: string, useAliases: boolean): ResolvedChat {
    // An exact owner alias wins over any name match.
    const aliased = useAliases ? this.store.resolveAlias(text) : null;
    if (aliased) {
      const known =
        this.store.getChat(aliased.jid)?.name ?? contactDisplayName(this.store.getContact(aliased.jid));
      return { jid: aliased.jid, name: known ?? aliased.alias };
    }
    const candidates = this.store.findChatCandidates(text, MAX_CANDIDATES + 1, { aliases: useAliases });
    if (candidates.length === 0) {
      throw new WaError(
        "NOT_FOUND",
        `No chat matches "${text}". Use a JID or a phone number with country code, or search with the chat/contact listing tools.`,
      );
    }
    const first = candidates[0];
    if (candidates.length === 1 && first) return { jid: first.jid, name: first.name };
    const wanted = normalizeSearchText(text);
    const exact = candidates.filter((c) => this.namesOf(c).includes(wanted));
    const onlyExact = exact[0];
    if (exact.length === 1 && onlyExact) return { jid: onlyExact.jid, name: onlyExact.name };
    const listed = candidates.slice(0, MAX_CANDIDATES).map((c) => ({ jid: c.jid, name: c.name }));
    throw new WaError(
      "AMBIGUOUS_CHAT",
      `"${text}" matches several chats: ${listed.map((c) => `${c.name ?? "(no name)"} <${c.jid}>`).join("; ")}${candidates.length > MAX_CANDIDATES ? "; ..." : ""}. Retry with the exact JID.`,
      { candidates: listed },
    );
  }
}
