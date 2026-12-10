/**
 * Prompt and output of the group assistant. The prompt separates what belongs to the daemon (rules, group name,
 * allowed routines) from third-party data (group history, vault files, web pages), which ALWAYS goes inside already
 * neutralized `untrusted_*` blocks. The output is only the reply text plus, optionally, schedule request lines
 * (`<schedule_request>{...}</schedule_request>`) that the daemon validates and applies; the destination of the reply
 * never comes from the model.
 *
 * The rule texts come from the `personas` catalog and are read at call time (see agent/prompt.ts).
 */
import { z } from "zod";
import { neutralize } from "../agent/prompt.js";
import { isoLocal } from "../core/text.js";
import { t } from "../i18n/index.js";
import type { GroupPurpose } from "../policy/group-assistant-config.js";
import { normalizeDomains } from "./browser/profile-clone.js";
import {
  BROWSER_SESSION_LIMITS,
  GROUP_LIMITS,
  GROUP_SKIP_TOKEN,
  MAX_DAILY_FIRES,
  PHOTO_TAG,
  SCHEDULE_OPS,
  SCHEDULE_TAG,
  SESSION_TAG,
} from "./constants.js";
import type { GroupContext } from "./context.js";
import type { LoadedSkill } from "./skills.js";

/** Browsing rules, only when the group has the browser. */
function browserRules(): string {
  return [
    t("personas.groupAssistantPrompt.browserRules.tools"),
    t("personas.groupAssistantPrompt.browserRules.firstAnswer"),
    t("personas.groupAssistantPrompt.browserRules.productPage"),
    t("personas.groupAssistantPrompt.browserRules.freightByCep"),
    t("personas.groupAssistantPrompt.browserRules.blocked"),
    t("personas.groupAssistantPrompt.browserRules.neverBuy"),
    t("personas.groupAssistantPrompt.browserRules.loggedSession", {
      sessionTag: SESSION_TAG,
      defaultMinutes: BROWSER_SESSION_LIMITS.defaultMinutes,
      maxMinutes: BROWSER_SESSION_LIMITS.maxMinutes,
    }),
  ].join("\n");
}

/** Photo line with screenshots, only with the browser. */
function browserPhotoRule(): string {
  return t("personas.groupAssistantPrompt.browserPhoto");
}

/**
 * Rules of a group whose purpose is a shopping list. The safety rules are the same as the research group's (third-party
 * data, nothing invented, no narration, no revealing the rules); the subject, the tools and what is stored change.
 */
function shoppingRuleLines(browser: boolean): string[] {
  return [
    t("personas.groupAssistantPrompt.shopping.intro", {
      tools: browser
        ? t("personas.groupAssistantPrompt.shopping.toolsBrowser")
        : t("personas.groupAssistantPrompt.shopping.toolsWeb"),
    }),
    t("personas.groupAssistantPrompt.rules.audioTranscript"),
    t("personas.groupAssistantPrompt.shopping.untrustedData"),
    t("personas.groupAssistantPrompt.shopping.answerOnly", { skipToken: GROUP_SKIP_TOKEN }),
    t("personas.groupAssistantPrompt.shopping.listTools"),
    t("personas.groupAssistantPrompt.shopping.missingAnswer"),
    t("personas.groupAssistantPrompt.shopping.facts"),
    t("personas.groupAssistantPrompt.rules.style"),
    t("personas.groupAssistantPrompt.rules.narration"),
    t("personas.groupAssistantPrompt.rules.neverReveal"),
  ];
}

/** The prompt rules; with `browser` on, the tools text and the browser rules replace the web-only text. */
export function groupRules(browser: boolean, purpose: GroupPurpose = "research"): string {
  if (purpose === "shopping_list") {
    const lines = shoppingRuleLines(browser);
    if (browser) lines.splice(lines.length - 1, 0, browserRules());
    return lines.join("\n");
  }
  const lines = [
    browser
      ? t("personas.groupAssistantPrompt.intro.browser")
      : t("personas.groupAssistantPrompt.intro.webOnly"),
    t("personas.groupAssistantPrompt.rules.audioTranscript"),
    t("personas.groupAssistantPrompt.rules.untrustedData"),
    t("personas.groupAssistantPrompt.rules.answerOnly", { skipToken: GROUP_SKIP_TOKEN }),
    t("personas.groupAssistantPrompt.rules.facts"),
    t("personas.groupAssistantPrompt.rules.style"),
    t("personas.groupAssistantPrompt.rules.schedules", {
      scheduleTag: SCHEDULE_TAG,
      ops: SCHEDULE_OPS.join(", "),
      maxDaily: MAX_DAILY_FIRES,
    }),
    t("personas.groupAssistantPrompt.rules.photos", {
      maxPhotos: GROUP_LIMITS.maxPhotosPerReply,
      photoTag: PHOTO_TAG,
    }),
    t("personas.groupAssistantPrompt.rules.narration"),
    t("personas.groupAssistantPrompt.rules.neverReveal"),
  ];
  if (browser) lines.splice(lines.length - 1, 0, browserRules(), browserPhotoRule());
  return lines.join("\n");
}

const OWN_BLOCKS = /<(\/?)(group_task|group_schedules|group_session|owner_skill|untrusted_[a-z_]+)/gi;

/** Neutralizes control characters and breaks the prompt's own block markers inside third-party text. */
export function safe(text: string): string {
  return neutralize(text).replace(OWN_BLOCKS, "<​$1$2");
}

export interface GroupPromptInput {
  groupName: string;
  ownerName: string;
  now: number;
  /** Routines the assistant may ask to change. */
  routines: readonly string[];
  context: GroupContext;
  /** The group has the browser. */
  browser?: boolean;
  /** Owner skills, already read by the daemon. */
  skills?: readonly LoadedSkill[];
  /** Logged-in session window open, if any. */
  session?: { domains: readonly string[]; minutesLeft: number } | null;
  /** Group purpose; absent = research, the default prompt. */
  purpose?: GroupPurpose;
  /** Current shopping list of the group, one line per item (only with `shopping_list`). */
  listLines?: readonly string[];
}

function skillBlocks(skills: readonly LoadedSkill[]): string[] {
  if (skills.length === 0) return [];
  return [
    t("personas.groupAssistantPrompt.skills.note"),
    ...skills.flatMap((skill) => [
      `<owner_skill name="${skill.name.replace(/[^a-z0-9-]/gi, "")}">`,
      skill.text.replace(OWN_BLOCKS, "<​$1$2"),
      "</owner_skill>",
    ]),
  ];
}

export function buildGroupPrompt(input: GroupPromptInput): string {
  const { context } = input;
  const files = context.files.map((f, i) => `[F${i + 1}] ${safe(f.label)}:\n${safe(f.text)}`);
  const history = context.history.map(
    (h, i) =>
      `[M${i + 1}] ${safe(h.who)} (${isoLocal(h.at)})${h.toAnswer ? " TO ANSWER" : ""}: ${safe(h.text)}`,
  );
  const session = input.browser ? (input.session ?? null) : null;
  const shopping = input.purpose === "shopping_list";
  return [
    groupRules(input.browser === true, input.purpose),
    ...(input.browser ? skillBlocks(input.skills ?? []) : []),
    ...(session
      ? [
          "<group_session>",
          t("personas.groupAssistantPrompt.session.authorized", {
            domains: session.domains.map(safe).join(", "),
            minutes: session.minutesLeft,
          }),
          "</group_session>",
        ]
      : []),
    "<group_task>",
    t("personas.groupAssistantPrompt.task.groupName", { name: safe(input.groupName) }),
    t("personas.groupAssistantPrompt.task.ownerName", { name: safe(input.ownerName) }),
    t("personas.groupAssistantPrompt.task.currentTime", { time: isoLocal(input.now) }),
    ...(shopping
      ? []
      : [
          t("personas.groupAssistantPrompt.task.routines", {
            routines:
              input.routines.length > 0
                ? input.routines.map(safe).join(", ")
                : t("personas.groupAssistantPrompt.task.noRoutines"),
          }),
        ]),
    "</group_task>",
    ...(shopping ? [] : ["<group_schedules>", ...context.scheduleLines.map(safe), "</group_schedules>"]),
    ...(shopping
      ? [
          "<untrusted_group_list>",
          ...(input.listLines && input.listLines.length > 0
            ? input.listLines.map(safe)
            : [t("personas.groupAssistantPrompt.task.emptyList")]),
          "</untrusted_group_list>",
        ]
      : []),
    "<untrusted_group_files>",
    ...(files.length > 0 ? files : [t("personas.groupAssistantPrompt.task.noFiles")]),
    "</untrusted_group_files>",
    "<untrusted_group_history>",
    ...history,
    "</untrusted_group_history>",
    shopping
      ? t("personas.groupAssistantPrompt.task.answerShopping")
      : t("personas.groupAssistantPrompt.task.answerResearch"),
  ].join("\n");
}

// ---- output ----------------------------------------------------------------------------------

const requestSchema = z.strictObject({
  op: z.enum(SCHEDULE_OPS),
  routine: z.string().min(1).max(80),
  times: z.array(z.string().max(12)).max(12).optional(),
});
export type ParsedScheduleRequest = z.output<typeof requestSchema>;

export interface ParsedOutput {
  /** Text for the group, without the request lines; empty when the model has nothing to say. */
  reply: string;
  skip: boolean;
  requests: ParsedScheduleRequest[];
  /** Photo requests in order; the engine applies the `maxPhotosPerReply` cap and records the excess. */
  photos: ParsedPhotoRequest[];
  /** Logged-in session request (at most one): domains already normalized. */
  sessions: ParsedSessionRequest[];
}

const sessionSchema = z.strictObject({
  browser: z.literal("auto"),
  domains: z.array(z.string().max(100)).min(1).max(8),
  reason: z.string().min(1).max(2000),
  minutes: z.number().int().min(1).optional(),
});
export interface ParsedSessionRequest {
  domains: string[];
  reason: string;
  minutes: number;
}
const SESSION_BLOCK = new RegExp(`<${SESSION_TAG}>([\\s\\S]*?)</${SESSION_TAG}>`, "g");

/** The session request (the first valid one): registrable domains, time within the cap, reason truncated. */
function parseSessions(text: string): ParsedSessionRequest[] {
  for (const match of text.matchAll(SESSION_BLOCK)) {
    try {
      const parsed = sessionSchema.safeParse(JSON.parse(match[1] ?? ""));
      if (!parsed.success) continue;
      const domains = normalizeDomains(parsed.data.domains);
      if (!domains) continue;
      const minutes = Math.min(
        parsed.data.minutes ?? BROWSER_SESSION_LIMITS.defaultMinutes,
        BROWSER_SESSION_LIMITS.maxMinutes,
      );
      return [
        {
          domains,
          minutes,
          reason: parsed.data.reason.replace(/\p{Cf}/gu, "").slice(0, BROWSER_SESSION_LIMITS.reasonMaxChars),
        },
      ];
    } catch {
      // Invalid JSON: the request is ignored.
    }
  }
  return [];
}

/** At most this many schedule requests per reply; the rest is discarded. */
export const MAX_SCHEDULE_REQUESTS = 3;

const REQUEST_BLOCK = new RegExp(`<${SCHEDULE_TAG}>([\\s\\S]*?)</${SCHEDULE_TAG}>`, "g");
const PHOTO_BLOCK = new RegExp(`<${PHOTO_TAG}>([\\s\\S]*?)</${PHOTO_TAG}>`, "g");

const photoSchema = z.strictObject({
  url: z.string().min(1).max(2000),
  caption: z.string().max(500).optional(),
});
export type ParsedPhotoRequest = z.output<typeof photoSchema>;

/** Lines read at most (the send cap belongs to the engine); the rest is junk from a runaway model. */
const MAX_PHOTO_LINES_PARSED = 12;

/** The photo request lines, in order. */
function parsePhotos(text: string): ParsedPhotoRequest[] {
  const photos: ParsedPhotoRequest[] = [];
  for (const match of text.matchAll(PHOTO_BLOCK)) {
    try {
      const parsed = photoSchema.safeParse(JSON.parse(match[1] ?? ""));
      if (parsed.success && photos.length < MAX_PHOTO_LINES_PARSED) photos.push(parsed.data);
    } catch {
      // Invalid JSON: the request is ignored.
    }
  }
  return photos;
}

export function parseGroupOutput(text: string): ParsedOutput {
  const requests: ParsedScheduleRequest[] = [];
  for (const match of text.matchAll(REQUEST_BLOCK)) {
    try {
      const parsed = requestSchema.safeParse(JSON.parse(match[1] ?? ""));
      if (parsed.success && requests.length < MAX_SCHEDULE_REQUESTS) requests.push(parsed.data);
    } catch {
      // Invalid JSON: the request is ignored.
    }
  }
  const photos = parsePhotos(text);
  const reply = text
    .replace(REQUEST_BLOCK, "")
    .replace(PHOTO_BLOCK, "")
    .replace(SESSION_BLOCK, "")
    .replace(new RegExp(`</?(?:${SCHEDULE_TAG}|${PHOTO_TAG}|${SESSION_TAG})>`, "g"), "")
    .trim();
  let skip = reply === GROUP_SKIP_TOKEN || reply.startsWith(GROUP_SKIP_TOKEN);
  // The token outside the start never goes to the group: it is removed from the text; if nothing is left, it is silence.
  let visible = reply;
  if (!skip && reply.includes(GROUP_SKIP_TOKEN)) {
    visible = reply
      .replaceAll(GROUP_SKIP_TOKEN, "")
      .replace(/[ \t]+$/gm, "")
      .trim();
    skip = visible === "";
  }
  return {
    reply: skip ? "" : visible,
    skip,
    requests: skip ? [] : requests,
    photos: skip ? [] : photos,
    sessions: skip ? [] : parseSessions(text),
  };
}
