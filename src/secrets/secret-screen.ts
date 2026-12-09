/**
 * Inbound secret screen. Implements the structural shape of `InboundSecretScreen` (`service/wa-service.ts`)
 * without importing it: `secrets` only depends on `core`.
 *
 * Rule: it only exists while a pending, valid code request exists. Without a request everything is ordinary
 * conversation and the seed is never even read. With a request, every owner message in the self chat is examined
 * BEFORE anything is stored:
 *  1. every isolated group of 6 digits (`483920`, `483 920`, `48 39 20`) is tested against the code window;
 *     if any is valid, the WHOLE message is claimed (even inside a long sentence) and the code goes to the
 *     gate, in memory;
 *  2. six digits that are not valid inside a sentence are ordinary conversation and do not count as an error;
 *  3. a message that is only a candidate (the 6 digits, with at most one short phrase before) is claimed and
 *     counts as an attempt, valid or not;
 *  4. if the Keychain cannot be read, the screen fails closed: every message with a group of 6 digits is
 *     claimed (better to delete a conversation than to store a code).
 * The code is never stored, logged or put in a serializable object; the result delivered to the consumer only
 * carries ids, the outcome and counts.
 */
import type { Message } from "../core/types.js";
import type { GateOutcome, GateResult, TotpGate } from "./totp-gate.js";

/** Minimal message shape the screen reads. The service's `Omit<Message, "seq">` satisfies it. */
export type ScreenMessage = Pick<Message, "chatJid" | "id" | "fromMe" | "kind" | "text"> &
  Partial<Pick<Message, "forwarded">>;

export interface ClaimedMessage {
  chatJid: string;
  id: string;
}

/** Outcome of a claimed message, for the module that owns the request to reply (never carries the code). */
export interface CodeIntakeEvent {
  requestId: string | null;
  outcome: GateOutcome;
  chatJid: string;
  messageId: string;
  failedCount?: number;
  attemptsLeft?: number;
  lockedUntil?: number | null;
  justLocked?: boolean;
}

export interface TotpSecretScreenOptions {
  gate: Pick<TotpGate, "pendingRequest" | "windowMatch" | "submitSync">;
  /** Epoch ms. */
  clock?: () => number;
  /** Delivers the outcome; called outside the intake path (microtask) and protected against exceptions. */
  onResult?: (event: CodeIntakeEvent) => void;
}

/**
 * Separators the screens accept between the digit groups of a code: space, non-breaking space (and the thin and
 * figure variants that authenticators copy), hyphen and dashes, and dot. The code is always normalized to digits
 * only before its length is counted.
 */
const CODE_SEPARATOR_CLASS = "[ \\u00a0\\u2007\\u2009\\u202f.\\u2010-\\u2013-]";
const SEPARATOR = new RegExp(`^${CODE_SEPARATOR_CLASS}$`, "u");
/** How many consecutive separators (e.g. ` - `) still count as the same code. */
const MAX_SEPARATORS_BETWEEN_DIGITS = 3;
const PURE_DIGITS_PATTERN = new RegExp(
  `^([^\\d]*)(\\d(?:${CODE_SEPARATOR_CLASS}{0,${MAX_SEPARATORS_BETWEEN_DIGITS}}\\d)*)([^\\d]*)$`,
  "u",
);
/** Short phrase before the digits: up to 4 words and 30 characters, no digits. */
const GATE_CODE_LENGTH = 6;
const FILLER_MAX_WORDS = 4;
const FILLER_MAX_CHARS = 30;
const TRAILING_PUNCTUATION = /^\s*[.!?]?\s*$/;

interface DigitRun {
  digits: string;
  start: number;
  end: number;
}

function digitRuns(text: string): DigitRun[] {
  const runs: DigitRun[] = [];
  for (const match of text.matchAll(/\d+/g)) {
    runs.push({ digits: match[0], start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }
  return runs;
}

/**
 * Every isolated group of 6 digits: one block of exactly 6, or two 3+3 blocks, or three 2+2+2 blocks joined by a
 * single separator (space, non-breaking space or hyphen). Larger blocks (7+ digits) are not candidates.
 */
export function extractCodeCandidates(text: string): string[] {
  const runs = digitRuns(text);
  const out = new Set<string>();
  const joined = (a: DigitRun, b: DigitRun): boolean =>
    b.start - a.end === 1 && SEPARATOR.test(text.charAt(a.end));
  for (let i = 0; i < runs.length; i++) {
    const a = runs[i] as DigitRun;
    if (a.digits.length === 6) out.add(a.digits);
    const b = runs[i + 1];
    if (a.digits.length === 3 && b && b.digits.length === 3 && joined(a, b)) out.add(a.digits + b.digits);
    const c = runs[i + 2];
    if (
      a.digits.length === 2 &&
      b &&
      c &&
      b.digits.length === 2 &&
      c.digits.length === 2 &&
      joined(a, b) &&
      joined(b, c)
    )
      out.add(a.digits + b.digits + c.digits);
  }
  return [...out];
}

/** The message is only a candidate: 6 digits (with simple separators), at most one short phrase before. */
export function pureCandidate(text: string): string | null {
  return pureDigits(text, GATE_CODE_LENGTH, GATE_CODE_LENGTH);
}

/** Same rule as `pureCandidate` for a code of `min` to `max` digits (the vault's site code). */
export function pureDigits(text: string, min: number, max: number): string | null {
  const match = PURE_DIGITS_PATTERN.exec(text.trim());
  if (!match) return null;
  const [, filler = "", digits = "", tail = ""] = match;
  const compact = digits.replace(/\D/g, "");
  if (compact.length < min || compact.length > max) return null;
  const words = filler.split(/\s+/).filter((w) => w.length > 0);
  if (words.length > FILLER_MAX_WORDS || filler.trim().length > FILLER_MAX_CHARS) return null;
  if (!TRAILING_PUNCTUATION.test(tail)) return null;
  return compact;
}

/**
 * Messages with a group of 6 digits that is NOT a valid code nor a code-only message, per request:
 * the first ones are ordinary conversation (an order number, a phone number); after that each one counts as a
 * wrong attempt at the gate. Without this cap, whoever controls the owner's account could probe the TOTP window
 * at no cost.
 */
export const FREE_NON_PURE_CANDIDATE_MESSAGES = 3;

export class TotpSecretScreen {
  private probes: { requestId: string; count: number } | null = null;
  private readonly gate: TotpSecretScreenOptions["gate"];
  private readonly clock: () => number;
  private readonly onResult: ((event: CodeIntakeEvent) => void) | undefined;

  constructor(options: TotpSecretScreenOptions) {
    this.gate = options.gate;
    this.clock = options.clock ?? Date.now;
    this.onResult = options.onResult;
  }

  partition<T extends ScreenMessage>(
    messages: readonly T[],
    selfJid: string | null,
  ): { pass: T[]; claimed: ClaimedMessage[] } {
    const pass: T[] = [];
    const claimed: ClaimedMessage[] = [];
    for (const message of messages) {
      const code = this.eligible(message, selfJid)
        ? this.decide(message.text as string, message.forwarded === true)
        : null;
      if (code === null) {
        pass.push(message);
        continue;
      }
      claimed.push({ chatJid: message.chatJid, id: message.id });
      this.dispatch(message, code);
    }
    return { pass, claimed };
  }

  /** Edit that becomes a code: claims only if valid (or if the Keychain cannot decide). Does not consume the code. */
  claimsUpdate(update: { chatJid: string; id: string; text: string }, selfJid: string | null): boolean {
    if (selfJid === null || update.chatJid !== selfJid) return false;
    const now = this.clock();
    if (!this.gate.pendingRequest(now)) return false;
    for (const candidate of extractCodeCandidates(update.text)) {
      if (this.gate.windowMatch(candidate, now) !== "invalid") return true;
    }
    return false;
  }

  private eligible(message: ScreenMessage, selfJid: string | null): boolean {
    return (
      selfJid !== null &&
      message.fromMe &&
      message.kind === "text" &&
      message.chatJid === selfJid &&
      typeof message.text === "string"
    );
  }

  /** The code to submit, or `null` if the message is ordinary conversation. */
  private decide(text: string, forwarded = false): string | null {
    const now = this.clock();
    const pending = this.gate.pendingRequest(now);
    if (!pending) return null;
    const candidates = extractCodeCandidates(text);
    const pure = pureCandidate(text);
    let firstUnavailable: string | null = null;
    for (const candidate of candidates) {
      const verdict = this.gate.windowMatch(candidate, now);
      if (verdict === "valid") return candidate;
      if (verdict === "unavailable") firstUnavailable ??= candidate;
    }
    if (firstUnavailable !== null) return firstUnavailable;
    // A forwarded message that is not valid is ordinary conversation (as in the vault screen): it does not count as a
    // wrong attempt. If it is valid, it is still accepted.
    if (forwarded) return null;
    if (pure !== null) return pure;
    // Invalid candidate(s) inside an ordinary sentence: conversation the first times, a wrong attempt afterwards.
    const first = candidates[0];
    if (first === undefined) return null;
    if (this.probes?.requestId !== pending.id) this.probes = { requestId: pending.id, count: 0 };
    this.probes.count++;
    return this.probes.count > FREE_NON_PURE_CANDIDATE_MESSAGES ? first : null;
  }

  private dispatch(message: ScreenMessage, code: string): void {
    const result: GateResult = this.gate.submitSync({ proposalId: null, code, at: this.clock() });
    const event: CodeIntakeEvent = {
      requestId: result.requestId,
      outcome: result.outcome,
      chatJid: message.chatJid,
      messageId: message.id,
      ...(result.failedCount !== undefined ? { failedCount: result.failedCount } : {}),
      ...(result.attemptsLeft !== undefined ? { attemptsLeft: result.attemptsLeft } : {}),
      ...(result.lockedUntil !== undefined ? { lockedUntil: result.lockedUntil } : {}),
      ...(result.justLocked !== undefined ? { justLocked: result.justLocked } : {}),
    };
    const sink = this.onResult;
    if (!sink) return;
    queueMicrotask(() => {
      try {
        sink(event);
      } catch {
        // The consumer replies to the owner; its failure must not break or reopen the screen.
      }
    });
  }
}

/** Short vault request code: 3 characters, letters and digits, at least one letter. */
const LONE_CODE_SHORT_CODE = /^(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{3}$/;
const LONE_CODE_MIN_DIGITS = 4;
const LONE_CODE_MAX_DIGITS = 10;

/**
 * The message is ONLY a security code: 4 to 10 digits, with or without separators, and at most one 3-character
 * short request code before it (`KQE 123456`, `KQE: 250 936`). Any other word disqualifies it.
 * Used when no request is open, so the message never reaches the model.
 */
export function isLoneCode(text: string): boolean {
  const trimmed = text.trim();
  const lead = /^([^\s:;,]+)[\s:;,]+(.+)$/su.exec(trimmed);
  const body = lead !== null && LONE_CODE_SHORT_CODE.test(lead[1] ?? "") ? (lead[2] ?? "") : trimmed;
  const match = PURE_DIGITS_PATTERN.exec(body);
  if (!match || (match[1] ?? "") !== "") return false;
  if (!/^[\s.!?]*$/u.test(match[3] ?? "")) return false;
  const count = (match[2] ?? "").replace(/\D/g, "").length;
  return count >= LONE_CODE_MIN_DIGITS && count <= LONE_CODE_MAX_DIGITS;
}
