/**
 * Secret screen for the owner channel (contract in `docs/OWNER-CHANNEL.md`, section 7). Sibling of the vault screen:
 * it reads the owner's message in the self chat BEFORE anything is stored and, if it is the reply to a code request
 * opened by a local program of the owner, claims it (the message is deleted from WhatsApp and never stored) and hands
 * the code to the broker, which forwards it only to the provider that asked. This screen does NOT check the code:
 * the seed belongs to the provider.
 *
 * Structured command grammar, not free-text reading:
 *  - `TMS 123456`: delivers the code to request TMS (open); if it closed in the last 10 min, an "already closed" note;
 *  - `deny TMS` or `TMS deny` (the vault's denial word): denies request TMS;
 *  - only the 6 digits, or only the denial word: they apply to the channel request ONLY when exactly one channel
 *    request is open and no vault request is open. With channel and vault both open (or more than one channel
 *    request), the message is claimed, deleted, goes to NOBODY, and the owner receives the fixed ambiguity text with
 *    the open short codes. With a WhatsApp-gate request pending, loose digits and a loose denial word PASS (they
 *    belong to the gate, as in the vault) and the channel only accepts the short code in front;
 *  - vault short code: the reply belongs to the vault and passes. If the same short code is open in the channel and
 *    in the vault, it is ambiguous (goes to nobody); if the channel one already closed, it passes to the vault;
 *  - the 6 digits with an uppercase short code that belongs to nobody (`TSM 123456` typed wrong): claims without
 *    delivering and says there is no open request with that code (same rule as the vault); with a gate request
 *    pending, it passes to the gate;
 *
 * Accepted risk, same as the vault: a code with extra text after it (`TMS 123456 thanks`) is not claimed.
 * A message stamped before the request opened (minus a 2 s clock margin) is not delivered. A forwarded message or
 * one from another chat does not count. The code only exists in the value returned by `parseOwnerChannelReply` and in
 * the arguments of `submit`, with no log, no event and no database; each claimed message becomes at most one call,
 * in a microtask.
 *
 * This screen runs BEFORE the vault's and the gate's.
 */
import { NoteKind, type OwnerChannelNote, ReplyType } from "../core/owner-channel.js";
import { pureCandidate } from "./secret-screen.js";
import {
  clean,
  DENY_WORDS,
  plainWord,
  REQUEST_CLOCK_MARGIN_MS,
  SHORT_CODE_LOOKALIKE,
  type VaultClaimedMessage,
  type VaultScreenMessage,
} from "./vault-code-screen.js";

/** What the screen needs from the consumer (the channel broker). Nothing here returns a secret. */
export interface OwnerChannelIntakePort {
  /** Short codes of the open channel requests, oldest to newest. */
  openCodes(now: number): readonly string[];
  /** Short codes closed a moment ago: a late reply does not become conversation. */
  recentCodes(now: number): readonly string[];
  /** Epoch ms at which the open request with this short code was opened, or `null` if it is not open. */
  openedAt(shortCode: string): number | null;
  /** Does WhatsApp's own code gate have a pending request? */
  gateRequestPending(now: number): boolean;
  /** Short codes open in the vault (approval and site code). */
  vaultOpenCodes(now: number): readonly string[];
  /** Short codes closed a moment ago in the vault. */
  vaultRecentCodes(now: number): readonly string[];
  /** Delivers the code to the request. Receives the code only here; the implementer neither stores nor logs it. */
  submit(shortCode: string, code: string): void;
  /** The owner denied the request. */
  deny(shortCode: string): void;
  /** Claimed message that became neither a delivery nor a denial; the consumer replies with fixed text. */
  note(note: OwnerChannelNote): void;
}

export type OwnerChannelReply =
  | { type: ReplyType.Submit; shortCode: string; code: string }
  | { type: ReplyType.Deny; shortCode: string }
  | Extract<OwnerChannelNote, { kind: NoteKind.Ambiguous | NoteKind.Closed }>;

export interface OwnerChannelReplyState {
  open: readonly string[];
  recent: readonly string[];
  /** Vault short codes (open and recently closed): a reply carrying one belongs to the vault, not to us. */
  vaultCodes: readonly string[];
  /** Open vault short codes: they compete for loose digits. */
  vaultOpen: readonly string[];
  gatePending: boolean;
}

/**
 * Reads an owner message according to the grammar above. `null` = let it pass. Pure: touches nothing outside its
 * arguments, and the code only exists in the returned value.
 */
export function parseOwnerChannelReply(
  text: string,
  state: OwnerChannelReplyState,
): OwnerChannelReply | null {
  const { open, recent, vaultCodes, vaultOpen, gatePending } = state;
  if (open.length === 0 && recent.length === 0) return null;
  const known = [...open, ...recent];
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const index = tokens.findIndex((token) => known.includes(clean(token).toUpperCase()));
  const explicit = index >= 0 ? clean(tokens[index] ?? "").toUpperCase() : null;
  const rest = index >= 0 ? tokens.filter((_, i) => i !== index) : tokens;
  const denyWord = rest.length === 1 && DENY_WORDS.has(plainWord(rest[0] ?? ""));

  if (explicit !== null) {
    if (vaultCodes.includes(explicit)) {
      // The vault generates its codes without knowing the channel's. If the channel request with this code already
      // closed, the reply can only belong to the vault: let it pass. If both are alive, it is ambiguous and goes to nobody.
      if (!open.includes(explicit)) return null;
      return { kind: NoteKind.Ambiguous, codes: [...new Set([...open, ...vaultOpen, explicit])] };
    }
    if (denyWord) {
      return open.includes(explicit)
        ? { type: ReplyType.Deny, shortCode: explicit }
        : { kind: NoteKind.Closed, shortCode: explicit };
    }
    const code = pureCandidate(rest.join(" "));
    if (code === null) return null;
    return open.includes(explicit)
      ? { type: ReplyType.Submit, shortCode: explicit, code }
      : { kind: NoteKind.Closed, shortCode: explicit };
  }

  // Without the request code: only valid with an open channel request.
  if (open.length === 0) return null;
  const bare = pureCandidate(text);
  if (!denyWord && bare === null) return null;
  // With a WhatsApp-gate request pending, loose digits and a loose denial word belong to the gate (as in the vault).
  if (gatePending) return null;
  // A vault short code says the reply belongs to the vault: let it pass.
  if (tokens.some((token) => vaultCodes.includes(clean(token).toUpperCase()))) return null;
  // The 6 digits with a short code that belongs to nobody (typo, request that is gone): same rule as the vault,
  // claims without delivering and says the request is not open. Only a token ALREADY in uppercase counts
  // ("here you go 123456" is not a short code). A denial with an unknown code carries no secret: let it pass.
  const lookalike = tokens
    .map(clean)
    .find((token) => SHORT_CODE_LOOKALIKE.test(token) && !open.includes(token));
  if (lookalike !== undefined) {
    return bare === null ? null : { kind: NoteKind.Closed, shortCode: lookalike };
  }
  if (open.length === 1 && vaultOpen.length === 0) {
    const only = open[0] as string;
    if (denyWord) return { type: ReplyType.Deny, shortCode: only };
    return { type: ReplyType.Submit, shortCode: only, code: bare as string };
  }
  return { kind: NoteKind.Ambiguous, codes: [...open, ...vaultOpen] };
}

export interface OwnerChannelScreenOptions {
  port: OwnerChannelIntakePort;
  clock?: () => number;
}

export class OwnerChannelSecretScreen {
  private readonly port: OwnerChannelIntakePort;
  private readonly clock: () => number;

  constructor(options: OwnerChannelScreenOptions) {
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

  /** Edit that becomes a channel code: claims without consuming (the edited code is never delivered). */
  claimsUpdate(update: { chatJid: string; id: string; text: string }, selfJid: string | null): boolean {
    if (selfJid === null || update.chatJid !== selfJid) return false;
    const reply = this.read(update.text);
    if (reply === null) return false;
    return !("type" in reply && reply.type === ReplyType.Deny);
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

  /** Delivery only counts if the message was stamped after the request opened (minus the margin). */
  private freshOnly(reply: OwnerChannelReply | null, timestamp: number): OwnerChannelReply | null {
    if (reply === null || !("type" in reply) || reply.type !== ReplyType.Submit) return reply;
    const openedAt = this.port.openedAt(reply.shortCode);
    if (openedAt === null) return reply;
    return timestamp >= openedAt - REQUEST_CLOCK_MARGIN_MS ? reply : null;
  }

  private read(text: string): OwnerChannelReply | null {
    const now = this.clock();
    const vaultOpen = this.port.vaultOpenCodes(now);
    return parseOwnerChannelReply(text, {
      open: this.port.openCodes(now),
      recent: this.port.recentCodes(now),
      vaultOpen,
      vaultCodes: [...vaultOpen, ...this.port.vaultRecentCodes(now)],
      gatePending: this.port.gateRequestPending(now),
    });
  }

  /** Outside the intake path (microtask) and protected: a consumer failure never reopens the message. */
  private dispatch(reply: OwnerChannelReply): void {
    const port = this.port;
    queueMicrotask(() => {
      try {
        if ("type" in reply) {
          if (reply.type === ReplyType.Submit) port.submit(reply.shortCode, reply.code);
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
