/**
 * Port for the texts that ask the owner for the confirmation code and reply to it.
 * The real texts live in `prompts.ts`; this file only holds the port and a PROVISIONAL set of 5 phrasings per
 * situation, in plain human-sounding English: they never say TOTP, token, grant or OTP. The phrasing is chosen
 * deterministically from the request id (the same request always reads the same) and a new phrasing never repeats
 * the last one of the same situation. The text is data, never model output.
 */
import { createHash } from "node:crypto";
import { t } from "../i18n/index.js";
import type { CodeIntakeEvent } from "./secret-screen.js";

export const CODE_TEXT_SITUATIONS = [
  "ask",
  "granted",
  "wrong",
  "expired",
  "locked",
  "replayed",
  "revoke_failed",
  "not_enrolled",
  "unavailable",
] as const;
export type CodeTextSituation = (typeof CODE_TEXT_SITUATIONS)[number];

export interface CodeTextContext {
  /** Request id: picks the phrasing deterministically. */
  requestId: string;
  /** What the code authorizes, in plain words. */
  action?: string;
  /** Attempts still left (`wrong` situation). */
  attemptsLeft?: number;
  /** Minutes until the lock ends (`locked` situation). */
  lockMinutes?: number;
}

export interface CodeTexts {
  render(situation: CodeTextSituation, context: CodeTextContext): string;
}

/** Situation that describes the outcome of a claimed message; `null` = nothing to say. */
export function situationFor(
  event: Pick<CodeIntakeEvent, "outcome" | "justLocked">,
): CodeTextSituation | null {
  switch (event.outcome) {
    case "accepted":
      return "granted";
    case "wrong":
      return event.justLocked ? "locked" : "wrong";
    case "malformed":
      return "wrong";
    case "locked":
      return "locked";
    case "replayed":
      return "replayed";
    case "expired":
    case "no_request":
      return "expired";
    case "not_enrolled":
      return "not_enrolled";
    case "unavailable":
      return "unavailable";
    default:
      return null;
  }
}

const action = (context: CodeTextContext): string =>
  context.action ?? t("unlockSecrets.codeTexts.fallbackAction");
const attempts = (context: CodeTextContext): number => context.attemptsLeft ?? 0;
const lockMinutes = (context: CodeTextContext): number => context.lockMinutes ?? 15;

type Phrase = (context: CodeTextContext) => string;

const PHRASES: Record<CodeTextSituation, readonly Phrase[]> = {
  ask: [
    (c) => t("unlockSecrets.codeTexts.ask.variant1", { action: action(c) }),
    (c) => t("unlockSecrets.codeTexts.ask.variant2", { action: action(c) }),
    (c) => t("unlockSecrets.codeTexts.ask.variant3", { action: action(c) }),
    (c) => t("unlockSecrets.codeTexts.ask.variant4", { action: action(c) }),
    (c) => t("unlockSecrets.codeTexts.ask.variant5", { action: action(c) }),
  ],
  granted: [
    (c) => t("unlockSecrets.codeTexts.granted.variant1", { action: action(c) }),
    (c) => t("unlockSecrets.codeTexts.granted.variant2", { action: action(c) }),
    (c) => t("unlockSecrets.codeTexts.granted.variant3", { action: action(c) }),
    (c) => t("unlockSecrets.codeTexts.granted.variant4", { action: action(c) }),
    (c) => t("unlockSecrets.codeTexts.granted.variant5", { action: action(c) }),
  ],
  wrong: [
    (c) => t("unlockSecrets.codeTexts.wrong.variant1", { attemptsLeft: attempts(c) }),
    (c) => t("unlockSecrets.codeTexts.wrong.variant2", { attemptsLeft: attempts(c) }),
    (c) => t("unlockSecrets.codeTexts.wrong.variant3", { attemptsLeft: attempts(c) }),
    (c) => t("unlockSecrets.codeTexts.wrong.variant4", { attemptsLeft: attempts(c) }),
    (c) => t("unlockSecrets.codeTexts.wrong.variant5", { attemptsLeft: attempts(c) }),
  ],
  expired: [
    () => t("unlockSecrets.codeTexts.expired.variant1"),
    () => t("unlockSecrets.codeTexts.expired.variant2"),
    () => t("unlockSecrets.codeTexts.expired.variant3"),
    () => t("unlockSecrets.codeTexts.expired.variant4"),
    () => t("unlockSecrets.codeTexts.expired.variant5"),
  ],
  locked: [
    (c) => t("unlockSecrets.codeTexts.locked.variant1", { lockMinutes: lockMinutes(c) }),
    (c) => t("unlockSecrets.codeTexts.locked.variant2", { lockMinutes: lockMinutes(c) }),
    (c) => t("unlockSecrets.codeTexts.locked.variant3", { lockMinutes: lockMinutes(c) }),
    (c) => t("unlockSecrets.codeTexts.locked.variant4", { lockMinutes: lockMinutes(c) }),
    (c) => t("unlockSecrets.codeTexts.locked.variant5", { lockMinutes: lockMinutes(c) }),
  ],
  replayed: [
    () => t("unlockSecrets.codeTexts.replayed.variant1"),
    () => t("unlockSecrets.codeTexts.replayed.variant2"),
    () => t("unlockSecrets.codeTexts.replayed.variant3"),
    () => t("unlockSecrets.codeTexts.replayed.variant4"),
    () => t("unlockSecrets.codeTexts.replayed.variant5"),
  ],
  revoke_failed: [
    () => t("unlockSecrets.codeTexts.revokeFailed.variant1"),
    () => t("unlockSecrets.codeTexts.revokeFailed.variant2"),
    () => t("unlockSecrets.codeTexts.revokeFailed.variant3"),
    () => t("unlockSecrets.codeTexts.revokeFailed.variant4"),
    () => t("unlockSecrets.codeTexts.revokeFailed.variant5"),
  ],
  not_enrolled: [
    () => t("unlockSecrets.codeTexts.notEnrolled.variant1"),
    () => t("unlockSecrets.codeTexts.notEnrolled.variant2"),
    () => t("unlockSecrets.codeTexts.notEnrolled.variant3"),
    () => t("unlockSecrets.codeTexts.notEnrolled.variant4"),
    () => t("unlockSecrets.codeTexts.notEnrolled.variant5"),
  ],
  unavailable: [
    () => t("unlockSecrets.codeTexts.unavailable.variant1"),
    () => t("unlockSecrets.codeTexts.unavailable.variant2"),
    () => t("unlockSecrets.codeTexts.unavailable.variant3"),
    () => t("unlockSecrets.codeTexts.unavailable.variant4"),
    () => t("unlockSecrets.codeTexts.unavailable.variant5"),
  ],
};

/** Provisional set: `prompts.ts` replaces it without changing the port. */
export class PlaceholderCodeTexts implements CodeTexts {
  private readonly chosen = new Map<string, number>();
  private readonly lastBySituation = new Map<CodeTextSituation, number>();

  render(situation: CodeTextSituation, context: CodeTextContext): string {
    const phrases = PHRASES[situation];
    const key = `${situation}|${context.requestId}`;
    let index = this.chosen.get(key);
    if (index === undefined) {
      const digest = createHash("sha256").update(key).digest();
      index = digest.readUInt32BE(0) % phrases.length;
      if (index === this.lastBySituation.get(situation)) index = (index + 1) % phrases.length;
      this.chosen.set(key, index);
      this.lastBySituation.set(situation, index);
    }
    return (phrases[index] as Phrase)(context);
  }
}
