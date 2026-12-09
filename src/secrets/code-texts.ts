/**
 * Port for the texts that ask the owner for the confirmation code and reply to it.
 * The real texts live in `prompts.ts`; this file only holds the port and a PROVISIONAL set of 5 phrasings per
 * situation, in plain human-sounding English: they never say TOTP, token, grant or OTP. The phrasing is chosen
 * deterministically from the request id (the same request always reads the same) and a new phrasing never repeats
 * the last one of the same situation. The text is data, never model output.
 */
import { createHash } from "node:crypto";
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

const PHRASES: Record<CodeTextSituation, readonly string[]> = {
  ask: [
    "To approve this ({action}) I need the confirmation code from your authenticator app, the 6-digit one. Can you send it?",
    "To approve this ({action}), send me the confirmation code shown in the authenticator app on your phone, the 6 digits.",
    "I need the confirmation code from your authenticator app to approve this ({action}). It's 6 digits, can you send it?",
    "Before I approve this ({action}), can you tell me the confirmation code from the authenticator app, the 6-digit one?",
    "Can you send me the confirmation code from your authenticator app? It's the 6 digits. It's to approve this: {action}.",
  ],
  granted: [
    "Thanks, I deleted your message. Approved: {action}.",
    "Done, I deleted your message and approved: {action}.",
    "Nice, correct code. I deleted your message and approved: {action}.",
    "All set, it worked. I deleted your message and this is now approved: {action}.",
    "Thank you! I deleted your message and approved: {action}.",
  ],
  wrong: [
    "That code didn't match. Can you check the app and send it again? You still have {attemptsLeft} attempts.",
    "Hmm, that code isn't right. Check the app and send it again ({attemptsLeft} attempts left).",
    "That wasn't what I expected. Try again with the code the app is showing right now? {attemptsLeft} left.",
    "That one didn't work. Take a look at the app and send the current code, you have {attemptsLeft} more chances.",
    "Wrong code, it happens. Send me what the app shows now; you can still try {attemptsLeft} more times.",
  ],
  expired: [
    "That request is no longer waiting for a code. If you still want it, just ask me again.",
    "That request timed out and nothing is waiting for a code anymore. Ask me again if you still want it.",
    "There is no request waiting for a code here anymore. If you want, ask me again.",
    "That request was left behind and no longer expects a code. Let me know if you want to redo it.",
    "Oops, that request has expired. If you still need it, ask me again.",
  ],
  locked: [
    "Too many wrong codes in a row, so I locked for {lockMinutes} minutes for safety. You can also unlock from the Mac.",
    "That was too many errors in a row. I will wait {lockMinutes} minutes before accepting another code, or you can unlock from the Mac.",
    "For safety I locked codes for {lockMinutes} minutes after the repeated errors. From the Mac you can unlock right away.",
    "Too many wrong codes in a row, so I paused for {lockMinutes} minutes. If it's urgent, unlock from the Mac.",
    "I stopped accepting codes for {lockMinutes} minutes because of the repeated errors. You can unlock again from the Mac.",
  ],
  replayed: [
    "That code was already used. Wait for the app to show a new one (it changes every 30 seconds) and send that.",
    "I already used that one. Wait for the next code to show up in the app and send it.",
    "Repeated code: each one works only once. Wait for the app to change and send the new one.",
    "I already used that code, it only works once. When the app shows another one, send it.",
    "That number was already used. Grab the next one the app shows, within 30 seconds.",
  ],
  revoke_failed: [
    "I couldn't delete your message with the code. The numbers are still in the chat, but they work only once and are already spent.",
    "I tried to delete the code you sent and couldn't. Can you delete it? It's no longer good for anything, it works only once.",
    "I couldn't delete your code message, the numbers are still in the chat. No risk: each code works only once.",
    "The code message stayed in the chat, I couldn't delete it. Delete it yourself if you can; it was already used and won't work again.",
    "Deleting the code you sent failed. It is still visible in the chat, but it was already used and is no longer valid.",
  ],
  not_enrolled: [
    "I don't have your authenticator app set up yet. On the Mac, run the code setup command and scan the QR.",
    "Your authenticator app hasn't been set up with me yet. Do the setup on the Mac, scanning the QR, and ask me again.",
    "I couldn't find any authenticator app set up. Just set it up on the Mac (takes about 2 minutes) and ask me again.",
    "The confirmation code still needs to be set up on the Mac. After that I will accept the 6 digits here.",
    "Without an authenticator app set up I can't check the code. Set it up on the Mac and call me again.",
  ],
  unavailable: [
    "I couldn't check the code right now, the Mac's password vault didn't respond. Try again in a little while.",
    "There was a problem reading what I need to check on the Mac. Try sending the code again in a little while.",
    "I couldn't verify right now because the Mac's password vault didn't open. Send me the code again in a moment.",
    "Something failed while checking the code on the Mac. Wait a bit and try again.",
    "I couldn't check the code this time (the Mac didn't allow access). Try again in a little while.",
  ],
};

function fill(template: string, context: CodeTextContext): string {
  return template
    .replace("{action}", context.action ?? "this")
    .replace("{attemptsLeft}", String(context.attemptsLeft ?? 0))
    .replace("{lockMinutes}", String(context.lockMinutes ?? 15));
}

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
    return fill(phrases[index] as string, context);
  }
}
