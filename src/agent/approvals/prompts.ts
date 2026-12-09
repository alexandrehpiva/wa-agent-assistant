/**
 * Owner-facing texts. Everything here is DATA: sets of phrasings picked deterministically by request id. No text
 * comes from the model (a model could omit the exact action or smuggle content), so the security decision stays
 * deterministic. Tone: a person talking, casual, short, a single message.
 *
 * Words the owner never reads (tested through `BANNED_OWNER_WORDS`): expired, approval, token, TOTP, OTP, grant,
 * "request #". The confirmation code is always asked for as "the confirmation code from your authenticator app,
 * the 6-digit one".
 */
import { createHash } from "node:crypto";
import { displayTimeZone } from "../../core/text.js";

export enum PromptSituation {
  ApprovalRequest = "approval_request",
  SessionQuestionRelay = "session_question_relay",
  RevivalAsk = "revival_ask",
  RevivalSensitive = "revival_sensitive",
  AckYes = "ack_yes",
  AckNo = "ack_no",
  SessionAnswerAck = "session_answer_ack",
  AmbiguousTargetQuestion = "ambiguous_target_question",
  NothingToConfirm = "nothing_to_confirm",
  UnreadReply = "unread_reply",
  CodeBelongsElsewhere = "code_belongs_elsewhere",
  NeedsQuote = "needs_quote",
  TooLateToAnswer = "too_late_to_answer",
  CodeAsk = "code_ask",
  CodeAccepted = "code_accepted",
  CodeAcceptedDeleteFailed = "code_accepted_delete_failed",
  CodeWrong = "code_wrong",
  CodeWindowPassed = "code_window_passed",
  CodeLockedOut = "code_locked_out",
  CodeReplayed = "code_replayed",
}

/** Parameters accepted per situation (the `{name}` placeholders of the templates). */
export const PROMPT_PARAMS: Readonly<Record<PromptSituation, readonly string[]>> = {
  [PromptSituation.ApprovalRequest]: ["action"],
  [PromptSituation.SessionQuestionRelay]: ["session", "question"],
  [PromptSituation.RevivalAsk]: ["action", "elapsed"],
  [PromptSituation.RevivalSensitive]: [],
  [PromptSituation.AckYes]: [],
  [PromptSituation.AckNo]: [],
  [PromptSituation.SessionAnswerAck]: ["session"],
  [PromptSituation.AmbiguousTargetQuestion]: ["first", "second"],
  [PromptSituation.NothingToConfirm]: [],
  [PromptSituation.UnreadReply]: [],
  [PromptSituation.CodeBelongsElsewhere]: [],
  [PromptSituation.NeedsQuote]: [],
  [PromptSituation.TooLateToAnswer]: [],
  [PromptSituation.CodeAsk]: ["unlocks"],
  [PromptSituation.CodeAccepted]: ["unlocks"],
  [PromptSituation.CodeAcceptedDeleteFailed]: ["unlocks"],
  [PromptSituation.CodeWrong]: [],
  [PromptSituation.CodeWindowPassed]: [],
  [PromptSituation.CodeLockedOut]: [],
  [PromptSituation.CodeReplayed]: [],
};

/** Templates per situation. `{action}` is a bare verb phrase ("send "hi" to Paula"); `{elapsed}` goes inside parentheses. */
export const PROMPT_TEMPLATES: Readonly<Record<PromptSituation, readonly string[]>> = {
  [PromptSituation.ApprovalRequest]: [
    "Can I {action}? You can answer right here.",
    "Do you want me to do this: {action}? Let me know.",
    "Quick one: can I {action}?",
    "I'm about to {action}. Should I go ahead?",
    "Before I go on: can I {action}? Just reply.",
    "Can I really {action}? Reply here and I'll do it.",
  ],
  [PromptSituation.SessionQuestionRelay]: [
    "Session {session} is asking: {question} Answer by quoting this message.",
    "Heads up, session {session} wants to know: {question} Quote this message to answer.",
    "Question from session {session}: {question} Answer me by quoting this one.",
    "{session} needs an answer: {question} Answer by quoting this message.",
    "A question came in from session {session}: {question} Quote this message and tell me.",
  ],
  [PromptSituation.RevivalAsk]: [
    "Wow, it has been a while since you asked me to {action} ({elapsed}). Are you sure you still want that?",
    "Hey, you asked me to {action} and it sat idle ({elapsed}). Do you still want me to do it now?",
    "Do you still want to {action}? You asked for this a while back ({elapsed}) and I want to be sure.",
    "Hmm, quite some time has passed since you asked me to {action} ({elapsed}). Are you sure you want that now?",
    "Hold on, this one is old: you asked me to {action} ({elapsed}). Do you really want me to do it now?",
    "Just confirming: it has been a while since you asked me to {action} ({elapsed}). Is that still what you want?",
  ],
  [PromptSituation.RevivalSensitive]: [
    "That one is sensitive and too much time has passed, so I won't redo it on my own. If you still want it, ask me again.",
    "Since this is sensitive and sat idle for a long time, I'd rather not resume it on my own. Ask me again if you still want it.",
    "That one is delicate and has gone cold, so I won't redo it by myself. If you still want it, just ask me again.",
    "Because it is a sensitive and old matter, I won't resume it on my own. Ask me again if it still makes sense.",
    "This is sensitive and already left behind, so I won't do it unless you ask again. Go ahead and ask if you still want it.",
  ],
  [PromptSituation.AckYes]: [
    "Great, doing it now.",
    "Done deal, I'm on it.",
    "Agreed, going ahead.",
    "Okay, doing it now.",
    "Okay, leave it to me.",
  ],
  [PromptSituation.AckNo]: [
    "Alright, I dropped it.",
    "Okay, I won't do it then.",
    "Done, forget about it.",
    "Okay, I set it aside.",
    "No problem, I won't do it.",
  ],
  [PromptSituation.SessionAnswerAck]: [
    "Sent it to {session}.",
    "Done, I passed your answer on to {session}.",
    "I let {session} know.",
    "Answer delivered to {session}.",
    "Done, {session} has received it.",
  ],
  [PromptSituation.AmbiguousTargetQuestion]: [
    "Is it {first} or {second}? Answer by quoting the right message.",
    "I have two waiting: {first} and {second}. Quote the message of the one you mean.",
    "I'm unsure here: is it {first} or {second}? Quote the message so I know.",
    "Which one? {first} or {second}. Answer by quoting the message.",
    "Help me out: do you mean {first} or {second}? Quote the right message.",
  ],
  [PromptSituation.NothingToConfirm]: [
    "Nothing is waiting for an answer right now.",
    "At the moment I'm not waiting on anything from you.",
    "Nothing pending here.",
    "I have nothing for you to confirm right now.",
    "Everything is up to date, nothing waiting for an answer.",
  ],
  [PromptSituation.UnreadReply]: [
    "I did not understand that as a yes or a no, so I left things as they were.",
    "I could not tell whether that was a yes or a no, so I changed nothing.",
    "I'm not sure whether that was a yes or a no. I left everything as it was.",
    "That did not look like a yes or a no, so I did nothing.",
    "It wasn't clear, yes or no? For now I changed nothing.",
  ],
  [PromptSituation.CodeBelongsElsewhere]: [
    "That code is for something else, not for the message you quoted.",
    "That code does not match the quoted message, it belongs to another matter.",
    "The code you sent is for something else. I did nothing.",
    "That code belongs to another matter, so I left things as they were.",
    "Hey, that code is not for this message. I changed nothing.",
  ],
  [PromptSituation.NeedsQuote]: [
    "For this one I need you to answer by quoting my message, a loose yes is not enough.",
    "This one is more delicate: answer by quoting its message, then I'll go ahead.",
    "This time quote my message when you answer, so I'm sure which one it is.",
    "A loose yes does not count for this one. Answer by quoting the message I sent you.",
    "I want to be sure which one it is: answer me by quoting the message of this request.",
  ],
  [PromptSituation.TooLateToAnswer]: [
    "That one is past its deadline, so I did nothing. Ask me again if you still want it.",
    "It arrived too late for that one, I did not run anything. If you still want it, ask me again.",
    "That one is already past its deadline and I did nothing. Just ask me again.",
    "It was already too late for that one, so it stayed on hold. Ask me again if you want.",
    "That one is past its time, I ran nothing. You can ask me again.",
  ],
  [PromptSituation.CodeAsk]: [
    "To unlock {unlocks} I need the confirmation code from your authenticator app, the 6-digit one. Can you tell me?",
    "For {unlocks}, can you send me the confirmation code from your authenticator app, the 6-digit one?",
    "I need the confirmation code from your authenticator app, the 6-digit one, to unlock {unlocks}. Can you send it here?",
    "For me to unlock {unlocks}, what is the confirmation code from your authenticator app? The 6-digit one.",
    "Tell me the confirmation code from the authenticator app, the 6-digit one, and I'll unlock {unlocks}.",
  ],
  [PromptSituation.CodeAccepted]: [
    "Thanks, I deleted your message. {unlocks} is unlocked.",
    "Nice, I deleted the code from the chat and unlocked {unlocks}.",
    "Done, I deleted your message and unlocked {unlocks}.",
    "Thank you! I deleted the code and {unlocks} is already unlocked.",
    "All good: I deleted your message and unlocked {unlocks}.",
  ],
  [PromptSituation.CodeAcceptedDeleteFailed]: [
    "Thanks, I unlocked {unlocks}, but I could not delete your message, so the digits are still in the chat. They only work once, though.",
    "I unlocked {unlocks}. I just could not delete your message: the digits are still there, but they are valid only once.",
    "Done, {unlocks} is unlocked. I could not delete the code from the chat, delete it yourself if you can; either way it won't work again.",
    "{unlocks} is unlocked, but the message with the code stayed in the chat because I could not delete it. It only works once.",
    "I unlocked {unlocks}. Heads up: I could not delete your message, the digits are still there, but they are no longer valid.",
  ],
  [PromptSituation.CodeWrong]: [
    "That code did not match. Check the app and send it again.",
    "Hmm, that code did not work. Look at the app again and send it to me.",
    "It was not that one, the code did not match. Check the app and try again.",
    "That code did not go through. Take a look at the app and send it again.",
    "It did not match here. Check the code in the app and send it again.",
  ],
  [PromptSituation.CodeWindowPassed]: [
    "That code is out of date, the app changes it from time to time. Send me the new one that shows up there.",
    "That arrived late: the code already changed in the app. Send me the one showing now.",
    "The app already showed another code after that one. Send me the new one.",
    "That code got stale, the app already renewed it. Send the current one.",
    "That code ran out of time, the app changes it by itself. Send me the new one.",
  ],
  [PromptSituation.CodeLockedOut]: [
    "That was a few wrong tries in a row, so I'll pause for a bit for safety. Try again shortly.",
    "There were several wrong codes, I'll take a pause for safety. Try later.",
    "To protect you, I stopped accepting codes for a while after so many mistakes. Try again shortly.",
    "Too many errors in a row, so I paused for safety. Try again in a little while.",
    "I'll hold off for a bit for safety, there were several wrong tries. Try again later.",
  ],
  [PromptSituation.CodeReplayed]: [
    "I already used that code. Wait for the app to show a new one and send it to me.",
    "That one was already used. When the app changes it, send me the new one.",
    "I already used that code before, it only works once. Send me the next one from the app.",
    "That code was already spent. Wait for the app to change and send me another.",
    "I already received that one. Get the next code from the app and send it to me.",
  ],
};

/** Words the owner must never read (compared without accents or case; `otp` and `grant` only as whole words). */
export const BANNED_OWNER_WORDS: readonly RegExp[] = [
  /expired/i,
  /approval/i,
  /token/i,
  /totp/i,
  /\botp\b/i,
  /\bgrants?\b/i,
  /request\s*#/i,
];

/** Does the text contain a banned word? (accent- and case-insensitive). */
export function hasBannedOwnerWord(text: string): boolean {
  const plain = text.normalize("NFD").replace(/\p{M}+/gu, "");
  return BANNED_OWNER_WORDS.some((re) => re.test(plain));
}

/** Optional suffix with the short code, only when 2 or more items are pending (same index as the template). */
export const APPROVAL_CODE_SUFFIXES: readonly string[] = [
  " (if you need it, the code is {code})",
  " (code {code})",
  " (this one's code is {code})",
  " (to type: {code})",
  " (code: {code})",
  " (this is {code})",
];

/** Deterministic index derived from the id (sha256), avoiding the last used index when `avoid` is given. */
export function selectVariantIndex(requestId: string, count: number, avoid?: number): number {
  const digest = createHash("sha256").update(requestId).digest();
  const index = digest.readUInt32BE(0) % count;
  return avoid !== undefined && count > 1 && index === avoid ? (index + 1) % count : index;
}

export type PromptParams = Readonly<Record<string, string>>;

function fill(template: string, params: PromptParams): string {
  return template.replace(/\{(\w+)\}/g, (_match, key: string) => {
    const value = params[key];
    if (value === undefined) throw new Error(`prompt parameter missing: ${key}`);
    return value;
  });
}

export interface RenderOptions {
  requestId: string;
  params?: PromptParams;
  /** Only for `ApprovalRequest`: the short code, shown when 2 or more items are pending. */
  code?: string;
  /** Index used in the previous message of the same situation (never the same variant twice in a row). */
  avoidIndex?: number;
  /** Index already chosen before (the voice with memory reuses it for the same id). */
  forceIndex?: number;
}

export interface RenderedPrompt {
  text: string;
  variantIndex: number;
}

/** Pure rendering: the same id, parameters and `avoidIndex` always give the same text. */
export function renderPrompt(situation: PromptSituation, options: RenderOptions): RenderedPrompt {
  const templates = PROMPT_TEMPLATES[situation];
  const variantIndex =
    options.forceIndex ?? selectVariantIndex(options.requestId, templates.length, options.avoidIndex);
  const params = options.params ?? {};
  let text = fill(templates[variantIndex] as string, params);
  if (situation === PromptSituation.ApprovalRequest && options.code !== undefined) {
    const suffixes = APPROVAL_CODE_SUFFIXES;
    text += fill(suffixes[variantIndex % suffixes.length] as string, { code: options.code });
  }
  return { text, variantIndex };
}

/**
 * Voice with memory: per situation it keeps the last id and variant. The same id again gives the same text; a new
 * id never repeats the variant of the previous message of the same situation.
 */
export interface OwnerVoice {
  render(situation: PromptSituation, options: Omit<RenderOptions, "avoidIndex" | "forceIndex">): string;
}

export function createOwnerVoice(): OwnerVoice {
  const last = new Map<PromptSituation, { requestId: string; index: number }>();
  return {
    render(situation, options) {
      const previous = last.get(situation);
      const sameRequest = previous?.requestId === options.requestId;
      const rendered = renderPrompt(situation, {
        ...options,
        ...(previous && sameRequest ? { forceIndex: previous.index } : {}),
        ...(previous && !sameRequest ? { avoidIndex: previous.index } : {}),
      });
      last.set(situation, { requestId: options.requestId, index: rendered.variantIndex });
      return rendered.text;
    },
  };
}

// ---- humanized elapsed time ----------------------------------------------------------------------

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

function localDayNumber(ms: number, timeZone: string): number {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(ms));
  } catch {
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(ms));
  }
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return Math.floor(Date.UTC(get("year"), get("month") - 1, get("day")) / 86_400_000);
}

export interface ElapsedInput {
  askedAtMs: number;
  /** Clock injected by the caller (`clock.now()`). */
  nowMs: number;
  /** Owner time zone (IANA); `null` or absent = the computer's time zone. */
  timeZone?: string | null;
}

/**
 * "about 40 minutes ago", "almost an hour ago", "about 3 hours ago", "yesterday", "the day before yesterday",
 * "about 4 days ago". Meant to go inside parentheses. "Yesterday" uses the calendar day in the owner's time zone
 * and only applies from 6 h on.
 */
export function humanizeElapsed(input: ElapsedInput): string {
  const timeZone = displayTimeZone(input.timeZone);
  const elapsed = Math.max(0, input.nowMs - input.askedAtMs);
  const minutes = Math.floor(elapsed / MINUTE_MS);
  if (minutes < 1) return "just now";
  if (minutes === 1) return "about a minute ago";
  if (minutes < 10) return `about ${minutes} minutes ago`;
  if (minutes < 50) return `about ${Math.round(minutes / 5) * 5} minutes ago`;
  if (minutes < 60) return "almost an hour ago";
  if (minutes < 90) return "about an hour ago";
  if (elapsed >= 6 * HOUR_MS) {
    const days = localDayNumber(input.nowMs, timeZone) - localDayNumber(input.askedAtMs, timeZone);
    if (days === 1) return "yesterday";
    if (days === 2) return "the day before yesterday";
    if (days >= 3) return `about ${days} days ago`;
  }
  return `about ${Math.round(elapsed / HOUR_MS)} hours ago`;
}

// ---- safe truncation of the action summary -----------------------------------------------------------

/** C0/C1 controls, line separators and bidi marks (they can hide or reverse content). */
function isControlOrBidi(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069)
  );
}

export const ACTION_SUMMARY_MAX_CHARS = 90;

/**
 * One-line summary to embed in a sentence: neutralizes controls and bidi, collapses whitespace and cuts at the
 * limit without splitting a word (ellipsis at the end). It only receives text already built and sanitized by the
 * daemon, never the raw tool input.
 */
export function truncateActionSummary(summary: string, maxChars: number = ACTION_SUMMARY_MAX_CHARS): string {
  const flat = Array.from(summary, (ch) => (isControlOrBidi(ch.codePointAt(0) ?? 0) ? " " : ch))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(flat);
  if (chars.length <= maxChars) return flat;
  const budget = Math.max(1, maxChars - 3);
  const slice = chars.slice(0, budget).join("");
  // if the cut fell in the middle of a word, step back to the last space; a single giant word is cut hard
  const atBoundary = /\s/.test(chars[budget] ?? "");
  const lastSpace = slice.lastIndexOf(" ");
  const cut = atBoundary || lastSpace <= 0 ? slice : slice.slice(0, lastSpace);
  return `${cut.replace(/[\s.,;:!?-]+$/u, "")}...`;
}

/** When the revived run could not be started (the pre-authorization is invalidated). Human voice, five phrasings. */
export const REVIVAL_LAUNCH_FAILED_TEXTS: readonly string[] = [
  "I could not resume that right now. If you still want it, ask me again.",
  "I tried, but I could not start it right now. Ask me again if you still want it.",
  "I could not go through with it this time, so I did nothing. Just ask me again.",
  "Something went wrong resuming it, and I did nothing. Ask me again when you can.",
  "It did not move on my side, nothing was done. Ask me again if it still makes sense.",
];
