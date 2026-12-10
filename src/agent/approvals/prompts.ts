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
import { DEFAULT_LOCALE, getLocale, type MessageKey, rawTemplate, t } from "../../i18n/index.js";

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

/**
 * Templates per situation. `{action}` is a bare verb phrase ("send "hi" to Paula"); `{elapsed}` goes inside
 * parentheses. Read per access, so each text follows the owner's language.
 */
export const PROMPT_TEMPLATES: Readonly<Record<PromptSituation, readonly string[]>> = {
  get [PromptSituation.ApprovalRequest]() {
    return [
      tpl("approvalsCards.prompts.approvalRequest.variant1"),
      tpl("approvalsCards.prompts.approvalRequest.variant2"),
      tpl("approvalsCards.prompts.approvalRequest.variant3"),
      tpl("approvalsCards.prompts.approvalRequest.variant4"),
      tpl("approvalsCards.prompts.approvalRequest.variant5"),
      tpl("approvalsCards.prompts.approvalRequest.variant6"),
    ];
  },
  get [PromptSituation.SessionQuestionRelay]() {
    return [
      tpl("approvalsCards.prompts.sessionQuestionRelay.variant1"),
      tpl("approvalsCards.prompts.sessionQuestionRelay.variant2"),
      tpl("approvalsCards.prompts.sessionQuestionRelay.variant3"),
      tpl("approvalsCards.prompts.sessionQuestionRelay.variant4"),
      tpl("approvalsCards.prompts.sessionQuestionRelay.variant5"),
    ];
  },
  get [PromptSituation.RevivalAsk]() {
    return [
      tpl("approvalsCards.prompts.revivalAsk.variant1"),
      tpl("approvalsCards.prompts.revivalAsk.variant2"),
      tpl("approvalsCards.prompts.revivalAsk.variant3"),
      tpl("approvalsCards.prompts.revivalAsk.variant4"),
      tpl("approvalsCards.prompts.revivalAsk.variant5"),
      tpl("approvalsCards.prompts.revivalAsk.variant6"),
    ];
  },
  get [PromptSituation.RevivalSensitive]() {
    return [
      tpl("approvalsCards.prompts.revivalSensitive.variant1"),
      tpl("approvalsCards.prompts.revivalSensitive.variant2"),
      tpl("approvalsCards.prompts.revivalSensitive.variant3"),
      tpl("approvalsCards.prompts.revivalSensitive.variant4"),
      tpl("approvalsCards.prompts.revivalSensitive.variant5"),
    ];
  },
  get [PromptSituation.AckYes]() {
    return [
      tpl("approvalsCards.prompts.ackYes.variant1"),
      tpl("approvalsCards.prompts.ackYes.variant2"),
      tpl("approvalsCards.prompts.ackYes.variant3"),
      tpl("approvalsCards.prompts.ackYes.variant4"),
      tpl("approvalsCards.prompts.ackYes.variant5"),
    ];
  },
  get [PromptSituation.AckNo]() {
    return [
      tpl("approvalsCards.prompts.ackNo.variant1"),
      tpl("approvalsCards.prompts.ackNo.variant2"),
      tpl("approvalsCards.prompts.ackNo.variant3"),
      tpl("approvalsCards.prompts.ackNo.variant4"),
      tpl("approvalsCards.prompts.ackNo.variant5"),
    ];
  },
  get [PromptSituation.SessionAnswerAck]() {
    return [
      tpl("approvalsCards.prompts.sessionAnswerAck.variant1"),
      tpl("approvalsCards.prompts.sessionAnswerAck.variant2"),
      tpl("approvalsCards.prompts.sessionAnswerAck.variant3"),
      tpl("approvalsCards.prompts.sessionAnswerAck.variant4"),
      tpl("approvalsCards.prompts.sessionAnswerAck.variant5"),
    ];
  },
  get [PromptSituation.AmbiguousTargetQuestion]() {
    return [
      tpl("approvalsCards.prompts.ambiguousTargetQuestion.variant1"),
      tpl("approvalsCards.prompts.ambiguousTargetQuestion.variant2"),
      tpl("approvalsCards.prompts.ambiguousTargetQuestion.variant3"),
      tpl("approvalsCards.prompts.ambiguousTargetQuestion.variant4"),
      tpl("approvalsCards.prompts.ambiguousTargetQuestion.variant5"),
    ];
  },
  get [PromptSituation.NothingToConfirm]() {
    return [
      tpl("approvalsCards.prompts.nothingToConfirm.variant1"),
      tpl("approvalsCards.prompts.nothingToConfirm.variant2"),
      tpl("approvalsCards.prompts.nothingToConfirm.variant3"),
      tpl("approvalsCards.prompts.nothingToConfirm.variant4"),
      tpl("approvalsCards.prompts.nothingToConfirm.variant5"),
    ];
  },
  get [PromptSituation.UnreadReply]() {
    return [
      tpl("approvalsCards.prompts.unreadReply.variant1"),
      tpl("approvalsCards.prompts.unreadReply.variant2"),
      tpl("approvalsCards.prompts.unreadReply.variant3"),
      tpl("approvalsCards.prompts.unreadReply.variant4"),
      tpl("approvalsCards.prompts.unreadReply.variant5"),
    ];
  },
  get [PromptSituation.CodeBelongsElsewhere]() {
    return [
      tpl("approvalsCards.prompts.codeBelongsElsewhere.variant1"),
      tpl("approvalsCards.prompts.codeBelongsElsewhere.variant2"),
      tpl("approvalsCards.prompts.codeBelongsElsewhere.variant3"),
      tpl("approvalsCards.prompts.codeBelongsElsewhere.variant4"),
      tpl("approvalsCards.prompts.codeBelongsElsewhere.variant5"),
    ];
  },
  get [PromptSituation.NeedsQuote]() {
    return [
      tpl("approvalsCards.prompts.needsQuote.variant1"),
      tpl("approvalsCards.prompts.needsQuote.variant2"),
      tpl("approvalsCards.prompts.needsQuote.variant3"),
      tpl("approvalsCards.prompts.needsQuote.variant4"),
      tpl("approvalsCards.prompts.needsQuote.variant5"),
    ];
  },
  get [PromptSituation.TooLateToAnswer]() {
    return [
      tpl("approvalsCards.prompts.tooLateToAnswer.variant1"),
      tpl("approvalsCards.prompts.tooLateToAnswer.variant2"),
      tpl("approvalsCards.prompts.tooLateToAnswer.variant3"),
      tpl("approvalsCards.prompts.tooLateToAnswer.variant4"),
      tpl("approvalsCards.prompts.tooLateToAnswer.variant5"),
    ];
  },
  get [PromptSituation.CodeAsk]() {
    return [
      tpl("approvalsCards.prompts.codeAsk.variant1"),
      tpl("approvalsCards.prompts.codeAsk.variant2"),
      tpl("approvalsCards.prompts.codeAsk.variant3"),
      tpl("approvalsCards.prompts.codeAsk.variant4"),
      tpl("approvalsCards.prompts.codeAsk.variant5"),
    ];
  },
  get [PromptSituation.CodeAccepted]() {
    return [
      tpl("approvalsCards.prompts.codeAccepted.variant1"),
      tpl("approvalsCards.prompts.codeAccepted.variant2"),
      tpl("approvalsCards.prompts.codeAccepted.variant3"),
      tpl("approvalsCards.prompts.codeAccepted.variant4"),
      tpl("approvalsCards.prompts.codeAccepted.variant5"),
    ];
  },
  get [PromptSituation.CodeAcceptedDeleteFailed]() {
    return [
      tpl("approvalsCards.prompts.codeAcceptedDeleteFailed.variant1"),
      tpl("approvalsCards.prompts.codeAcceptedDeleteFailed.variant2"),
      tpl("approvalsCards.prompts.codeAcceptedDeleteFailed.variant3"),
      tpl("approvalsCards.prompts.codeAcceptedDeleteFailed.variant4"),
      tpl("approvalsCards.prompts.codeAcceptedDeleteFailed.variant5"),
    ];
  },
  get [PromptSituation.CodeWrong]() {
    return [
      tpl("approvalsCards.prompts.codeWrong.variant1"),
      tpl("approvalsCards.prompts.codeWrong.variant2"),
      tpl("approvalsCards.prompts.codeWrong.variant3"),
      tpl("approvalsCards.prompts.codeWrong.variant4"),
      tpl("approvalsCards.prompts.codeWrong.variant5"),
    ];
  },
  get [PromptSituation.CodeWindowPassed]() {
    return [
      tpl("approvalsCards.prompts.codeWindowPassed.variant1"),
      tpl("approvalsCards.prompts.codeWindowPassed.variant2"),
      tpl("approvalsCards.prompts.codeWindowPassed.variant3"),
      tpl("approvalsCards.prompts.codeWindowPassed.variant4"),
      tpl("approvalsCards.prompts.codeWindowPassed.variant5"),
    ];
  },
  get [PromptSituation.CodeLockedOut]() {
    return [
      tpl("approvalsCards.prompts.codeLockedOut.variant1"),
      tpl("approvalsCards.prompts.codeLockedOut.variant2"),
      tpl("approvalsCards.prompts.codeLockedOut.variant3"),
      tpl("approvalsCards.prompts.codeLockedOut.variant4"),
      tpl("approvalsCards.prompts.codeLockedOut.variant5"),
    ];
  },
  get [PromptSituation.CodeReplayed]() {
    return [
      tpl("approvalsCards.prompts.codeReplayed.variant1"),
      tpl("approvalsCards.prompts.codeReplayed.variant2"),
      tpl("approvalsCards.prompts.codeReplayed.variant3"),
      tpl("approvalsCards.prompts.codeReplayed.variant4"),
      tpl("approvalsCards.prompts.codeReplayed.variant5"),
    ];
  },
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
export const APPROVAL_CODE_SUFFIXES: readonly string[] = lazyArray(() => [
  tpl("approvalsCards.prompts.codeSuffix.variant1"),
  tpl("approvalsCards.prompts.codeSuffix.variant2"),
  tpl("approvalsCards.prompts.codeSuffix.variant3"),
  tpl("approvalsCards.prompts.codeSuffix.variant4"),
  tpl("approvalsCards.prompts.codeSuffix.variant5"),
  tpl("approvalsCards.prompts.codeSuffix.variant6"),
]);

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
  if (minutes < 1) return t("approvalsCards.prompts.elapsed.justNow");
  if (minutes === 1) return t("approvalsCards.prompts.elapsed.aboutAMinuteAgo");
  if (minutes < 10) return t("approvalsCards.prompts.elapsed.aboutMinutesAgo", { minutes });
  if (minutes < 50)
    return t("approvalsCards.prompts.elapsed.aboutMinutesAgo", { minutes: Math.round(minutes / 5) * 5 });
  if (minutes < 60) return t("approvalsCards.prompts.elapsed.almostAnHourAgo");
  if (minutes < 90) return t("approvalsCards.prompts.elapsed.anHourAgo");
  if (elapsed >= 6 * HOUR_MS) {
    const days = localDayNumber(input.nowMs, timeZone) - localDayNumber(input.askedAtMs, timeZone);
    if (days === 1) return t("approvalsCards.prompts.elapsed.yesterday");
    if (days === 2) return t("approvalsCards.prompts.elapsed.dayBeforeYesterday");
    if (days >= 3) return t("approvalsCards.prompts.elapsed.aboutDaysAgo", { days });
  }
  return t("approvalsCards.prompts.elapsed.aboutHoursAgo", { hours: Math.round(elapsed / HOUR_MS) });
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
export const REVIVAL_LAUNCH_FAILED_TEXTS: readonly string[] = lazyArray(() => [
  tpl("approvalsCards.prompts.revivalLaunchFailed.variant1"),
  tpl("approvalsCards.prompts.revivalLaunchFailed.variant2"),
  tpl("approvalsCards.prompts.revivalLaunchFailed.variant3"),
  tpl("approvalsCards.prompts.revivalLaunchFailed.variant4"),
  tpl("approvalsCards.prompts.revivalLaunchFailed.variant5"),
]);

/**
 * Raw template of a message in the current language, with its {placeholders} left for `fill` (a `t()` call would
 * fill them). Same fallback to en-US as `t()`.
 */
function tpl(key: MessageKey): string {
  return rawTemplate(getLocale(), key) ?? rawTemplate(DEFAULT_LOCALE, key) ?? key;
}

/**
 * Array whose content follows the current language: every access reads the current texts, so the module can keep
 * its exported names without being evaluated before the language is known.
 */
function lazyArray(read: () => readonly string[]): readonly string[] {
  return new Proxy([] as string[], {
    get: (_target, prop) => {
      const current = read();
      const value = Reflect.get(current, prop);
      return typeof value === "function" ? value.bind(current) : value;
    },
    has: (_target, prop) => Reflect.has(read(), prop),
  });
}
