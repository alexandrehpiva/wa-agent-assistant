/**
 * Secret screen for the credential vault (agent-vault). Sibling of `TotpSecretScreen`: the same rule of
 * "read the owner's message in the self chat BEFORE anything is stored", but the vault's 6-digit code cannot be
 * checked here (the seed belongs to the vault), so this screen only recognizes the FORMAT of a command and forwards it.
 *
 * It only exists while a vault request is open (or was closed a moment ago). Owner grammar (structured command
 * protocol, not free-text reading):
 *  - `123456` or `123 456` (and up to 4 words before, with no other code): approves the only open request;
 *  - `KQE 123456`: approves request KQE (required when more than one is open);
 *  - `deny`, alone or with the request code (`deny KQE`): denies.
 * The claimed message is never stored and is deleted from WhatsApp (`WaService` takes care of it); the code goes to
 * the `port` only in a local variable, with no log, no event and no database. Each claimed message becomes at most
 * one call.
 *
 * When a request from WhatsApp's own gate is pending, six digits without the request code belong to the gate
 * (`TotpSecretScreen`, next in the chain, checks them): this screen only claims what carries the request code.
 *
 * Site code: when the vault asks for the SMS, e-mail or app code of a site (`code_needed`), the bridge opens a
 * site-code request, separate from the approval. The reply is only 4 to 10 digits, with the request code before
 * (`KQE 123456`) or alone when there is only one site-code request and nothing else competes for the digits.
 * With an approval (or gate request) pending and six loose digits, it is ambiguous: the message is deleted, goes to
 * neither, and the owner is told in fixed text to resend it with the request code.
 * With no open request, loose digits are ordinary conversation.
 *
 * Accepted risk (for the owner to decide): a code hidden inside a long sentence is not claimed (the strong rule
 * would delete any message with 6 numbers and count a vault error for ordinary conversation).
 */
import type { Message } from "../core/types.js";
import { pureCandidate, pureDigits } from "./secret-screen.js";

export type VaultScreenMessage = Pick<
  Message,
  "chatJid" | "id" | "fromMe" | "kind" | "text" | "forwarded" | "timestamp"
>;

export interface VaultClaimedMessage {
  chatJid: string;
  id: string;
}

/** What the screen needs from the consumer (the vault bridge). Nothing here returns a secret. */
export interface VaultIntakePort {
  /** Short codes of the open approval requests, oldest to newest. */
  openCodes(now: number): readonly string[];
  /** Short codes closed a moment ago (expired, denied, approved): a late reply does not become conversation. */
  recentCodes(now: number): readonly string[];
  /** Short codes of the open site-code requests. */
  openSiteCodes(now: number): readonly string[];
  /** Short codes of site-code requests closed a moment ago. */
  recentSiteCodes(now: number): readonly string[];
  /**
   * Epoch ms at which the bridge opened the open request with this short code (`site`: site-code request), or
   * `null` if it is not open.
   */
  openedAt(shortCode: string, site: boolean): number | null;
  /** Is there a pending code request from WhatsApp's own gate? */
  gateRequestPending(now: number): boolean;
  /** Delivers the code to the vault. Receives the code only here; the implementer neither stores nor logs it. */
  submit(shortCode: string, code: string): void;
  /** Delivers the site code to the vault (`submit_site_code`). Same rule: local variable only. */
  submitSite(shortCode: string, code: string): void;
  /** The owner denied the request. */
  deny(shortCode: string): void;
  /** Claimed message that became neither an approval nor a denial; the consumer replies with fixed text. */
  note(note: VaultIntakeNote): void;
}

export type VaultIntakeNote =
  | { kind: "ambiguous"; openCodes: readonly string[] }
  | { kind: "site_ambiguous"; codes: readonly string[] }
  | { kind: "site_closed"; shortCode: string }
  | { kind: "closed"; shortCode: string };

export type VaultReply =
  | { type: "submit"; shortCode: string; code: string }
  | { type: "site_submit"; shortCode: string; code: string }
  | { type: "deny"; shortCode: string }
  | VaultIntakeNote;

export interface VaultSecretScreenOptions {
  port: VaultIntakePort;
  clock?: () => number;
}

/**
 * Clock margin: the message timestamp comes from the owner's phone, in seconds. It only counts as a reply to a
 * request if stamped at or after `opening - margin`; an earlier one is a loose code (it is not delivered).
 */
export const REQUEST_CLOCK_MARGIN_MS = 2_000;

/** Denial words (lowercase): the vault and the owner channel use the same list. */
export const DENY_WORDS: ReadonlySet<string> = new Set(["deny"]);
const EDGE_PUNCTUATION = /^[:;,.!?]+|[:;,.!?]+$/g;
/** Word that looks like a short request code (3 characters, uppercase and/or digits, at least one letter). */
export const SHORT_CODE_LOOKALIKE = /^(?=.*[A-Z])[A-Z0-9]{3}$/;

export function clean(token: string): string {
  return token.replace(EDGE_PUNCTUATION, "");
}

export function plainWord(token: string): string {
  return clean(token)
    .normalize("NFD")
    .replace(/[\u0300-\u036F]/g, "")
    .toLowerCase();
}

export interface VaultReplyState {
  open: readonly string[];
  recent: readonly string[];
  siteOpen?: readonly string[];
  siteRecent?: readonly string[];
  gatePending: boolean;
}

/** Length of the site code the vault accepts in `submit_site_code`. */
const SITE_CODE_MIN_DIGITS = 4;
const SITE_CODE_MAX_DIGITS = 10;

/**
 * Reads an owner message according to the grammar above. `null` = ordinary conversation. Pure: touches nothing
 * outside its arguments, and the code only exists in the returned value.
 */
export function parseVaultReply(text: string, state: VaultReplyState): VaultReply | null {
  const { open, recent, gatePending } = state;
  const siteOpen = state.siteOpen ?? [];
  const siteRecent = state.siteRecent ?? [];
  const siteKnown = siteOpen.length > 0 || siteRecent.length > 0;
  if (open.length === 0 && recent.length === 0 && !siteKnown) return null;
  const approvalCodes = [...open, ...recent];
  const siteCodes = [...siteOpen, ...siteRecent];
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const index = tokens.findIndex((token) => {
    const word = clean(token).toUpperCase();
    return approvalCodes.includes(word) || siteCodes.includes(word);
  });
  const explicit = index >= 0 ? clean(tokens[index] ?? "").toUpperCase() : null;
  const explicitIsSite = explicit !== null && !approvalCodes.includes(explicit);
  const rest = index >= 0 ? tokens.filter((_, i) => i !== index) : tokens;

  // Denial: the word alone, or the word with the request code (in any order). Only applies to approvals.
  if (rest.length === 1 && DENY_WORDS.has(plainWord(rest[0] ?? ""))) {
    if (explicit !== null) {
      if (explicitIsSite) return null;
      return open.includes(explicit) ? { type: "deny", shortCode: explicit } : closedNote(explicit);
    }
    if (gatePending || open.length === 0) return null;
    return open.length === 1
      ? { type: "deny", shortCode: open[0] as string }
      : { kind: "ambiguous", openCodes: open };
  }

  // Approval with the request code: `KQE 123456` (approval) or `KQE 4821` (site code).
  if (explicit !== null) {
    if (explicitIsSite) {
      const siteCode = pureDigits(rest.join(" "), SITE_CODE_MIN_DIGITS, SITE_CODE_MAX_DIGITS);
      if (siteCode !== null)
        return siteOpen.includes(explicit)
          ? { type: "site_submit", shortCode: explicit, code: siteCode }
          : { kind: "site_closed", shortCode: explicit };
    } else {
      const code = pureCandidate(rest.join(" "));
      if (code !== null)
        return open.includes(explicit) ? { type: "submit", shortCode: explicit, code } : closedNote(explicit);
    }
  }

  // Loose digits (the owner replied to the request without repeating its code).
  const sixDigits = pureCandidate(text);
  const siteDigits = siteKnown ? pureDigits(text, SITE_CODE_MIN_DIGITS, SITE_CODE_MAX_DIGITS) : null;
  if (sixDigits === null && siteDigits === null) return null;
  const lookalike = tokens.map(clean).find((token) => SHORT_CODE_LOOKALIKE.test(token));
  if (lookalike !== undefined) {
    return open.length === 0 && siteKnown
      ? { kind: "site_closed", shortCode: lookalike }
      : closedNote(lookalike);
  }
  if (siteOpen.length === 0) {
    // No open site-code request: only the approval competes for the digits. With no open request at all,
    // it is ordinary conversation.
    if (sixDigits === null || gatePending) return null;
    if (open.length === 1) return { type: "submit", shortCode: open[0] as string, code: sixDigits };
    return open.length > 1 ? { kind: "ambiguous", openCodes: open } : null;
  }
  // A site-code request is open. Six digits also fit the approval (or the gate): ambiguous.
  const competes = sixDigits !== null && (open.length > 0 || gatePending);
  if (competes) return { kind: "site_ambiguous", codes: [...siteOpen, ...open] };
  if (siteOpen.length === 1 && siteDigits !== null)
    return { type: "site_submit", shortCode: siteOpen[0] as string, code: siteDigits };
  return { kind: "site_ambiguous", codes: siteOpen };
}

function closedNote(shortCode: string): VaultIntakeNote {
  return { kind: "closed", shortCode };
}

export class VaultSecretScreen {
  private readonly port: VaultIntakePort;
  private readonly clock: () => number;

  constructor(options: VaultSecretScreenOptions) {
    this.port = options.port;
    this.clock = options.clock ?? Date.now;
  }

  partition<T extends VaultScreenMessage>(
    messages: readonly T[],
    selfJid: string | null,
  ): { pass: T[]; claimed: VaultClaimedMessage[] } {
    const pass: T[] = [];
    const claimed: VaultClaimedMessage[] = [];
    for (const message of messages) {
      const reply = this.eligible(message, selfJid)
        ? this.freshOnly(this.read(message.text as string), message.timestamp)
        : null;
      if (reply === null) {
        pass.push(message);
        continue;
      }
      claimed.push({ chatJid: message.chatJid, id: message.id });
      this.dispatch(reply);
    }
    return { pass, claimed };
  }

  /** Edit that becomes a vault code: claims without consuming (the edited code is never delivered). */
  claimsUpdate(update: { chatJid: string; id: string; text: string }, selfJid: string | null): boolean {
    if (selfJid === null || update.chatJid !== selfJid) return false;
    const reply = this.read(update.text);
    if (reply === null) return false;
    return !("type" in reply && reply.type === "deny");
  }

  private eligible(message: VaultScreenMessage, selfJid: string | null): boolean {
    return (
      selfJid !== null &&
      message.fromMe &&
      !message.forwarded &&
      message.kind === "text" &&
      message.chatJid === selfJid &&
      typeof message.text === "string"
    );
  }

  /**
   * Delivery (approval or site code) only counts if the message was stamped after the request opened.
   * An older one (phone queue, redelivery, history after a restart) is not claimed: it stays a loose code.
   */
  private freshOnly(reply: VaultReply | null, timestamp: number): VaultReply | null {
    if (reply === null || !("type" in reply)) return reply;
    if (reply.type !== "submit" && reply.type !== "site_submit") return reply;
    const openedAt = this.port.openedAt(reply.shortCode, reply.type === "site_submit");
    if (openedAt === null) return reply;
    return timestamp >= openedAt - REQUEST_CLOCK_MARGIN_MS ? reply : null;
  }

  private read(text: string): VaultReply | null {
    const now = this.clock();
    return parseVaultReply(text, {
      open: this.port.openCodes(now),
      recent: this.port.recentCodes(now),
      siteOpen: this.port.openSiteCodes(now),
      siteRecent: this.port.recentSiteCodes(now),
      gatePending: this.port.gateRequestPending(now),
    });
  }

  /** Outside the intake path (microtask) and protected: a consumer failure never reopens the message. */
  private dispatch(reply: VaultReply): void {
    const port = this.port;
    queueMicrotask(() => {
      try {
        if ("type" in reply) {
          if (reply.type === "submit") port.submit(reply.shortCode, reply.code);
          else if (reply.type === "site_submit") port.submitSite(reply.shortCode, reply.code);
          else port.deny(reply.shortCode);
        } else {
          port.note(reply);
        }
      } catch {
        // The consumer replies to the owner; its failure must not break the screen.
      }
    });
  }
}

/** Shape the message service expects (`InboundSecretScreen`), without importing it: `secrets` only depends on `core`. */
export interface ChainableScreen {
  partition(
    messages: readonly Omit<Message, "seq">[],
    selfJid: string | null,
  ): { pass: Omit<Message, "seq">[]; claimed: VaultClaimedMessage[] };
  claimsUpdate(update: { chatJid: string; id: string; text: string }, selfJid: string | null): boolean;
}

/** Chains screens: each receives only what the previous one let through; an edit counts if any screen claims it. */
export function chainSecretScreens(screens: readonly ChainableScreen[]): ChainableScreen {
  return {
    partition(messages, selfJid) {
      let pass: Omit<Message, "seq">[] = [...messages];
      const claimed: VaultClaimedMessage[] = [];
      for (const screen of screens) {
        const result = screen.partition(pass, selfJid);
        pass = result.pass;
        claimed.push(...result.claimed);
      }
      return { pass, claimed };
    },
    claimsUpdate(update, selfJid) {
      return screens.some((screen) => screen.claimsUpdate(update, selfJid));
    },
  };
}
