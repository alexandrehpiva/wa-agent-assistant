/**
 * Validation of a watch specification. It applies to the CLI, to the proposal made through the chat and to what
 * comes back from the database: nothing outside the limits gets in, and no default loosens what already exists.
 */
import { isAbsolute } from "node:path";
import { parseCron, validTimeZone } from "../core/schedule.js";
import { WaError } from "../core/types.js";
import { isTeamsChatRef } from "./teams/contract.js";
import {
  ACTIONS_BY_TRIGGER,
  DEFAULT_CONTEXT,
  DEFAULT_TRIGGER_CONFIG,
  GROUP_MODES,
  type TriggerConfig,
  WATCH_ACTIONS,
  WATCH_DEFAULTS,
  WATCH_LIMITS,
  WATCH_TARGET_KINDS,
  WATCH_TRIGGERS,
  type WatchAction,
  type WatchContextSpec,
  type WatchSpec,
  type WatchTrigger,
} from "./types.js";
import { validateWindow } from "./window.js";

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JID = /^[0-9]{6,20}@s\.whatsapp\.net$|^[0-9-]{6,40}@g\.us$/;

function clampInt(value: number, min: number, max: number, field: string): number {
  if (!Number.isFinite(value)) throw new WaError("INVALID_INPUT", `${field} must be a number`);
  return Math.min(max, Math.max(min, Math.round(value)));
}

function cleanText(text: string, max: number, field: string): string {
  // Control characters out (except line break and tab): by code point, no control-character regex.
  const flat = [...text]
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return ch === "\n" || ch === "\t" || (code >= 0x20 && code !== 0x7f);
    })
    .join("")
    .trim();
  if ([...flat].length > max) throw new WaError("INVALID_INPUT", `${field} is longer than ${max} characters`);
  return flat;
}

export function validateContext(input: Partial<WatchContextSpec> | undefined): WatchContextSpec {
  const c = { ...DEFAULT_CONTEXT, ...input };
  const sessions = [...new Set(c.sessions.map((s) => s.trim().toLowerCase()))];
  if (sessions.length > WATCH_LIMITS.maxContextSessions)
    throw new WaError("INVALID_INPUT", `at most ${WATCH_LIMITS.maxContextSessions} context sessions`);
  for (const s of sessions) {
    if (!SESSION_ID.test(s)) throw new WaError("INVALID_INPUT", `"${s}" is not a session id`);
  }
  const paths = [...new Set(c.paths.map((p) => p.trim()))];
  if (paths.length > WATCH_LIMITS.maxContextPaths)
    throw new WaError("INVALID_INPUT", `at most ${WATCH_LIMITS.maxContextPaths} context paths`);
  for (const p of paths) {
    if (!isAbsolute(p)) throw new WaError("INVALID_INPUT", `context path "${p}" must be absolute`);
  }
  // The work session is a session id like the context ones; without it, the field is omitted.
  const workSession = typeof c.workSession === "string" ? c.workSession.trim().toLowerCase() : "";
  if (workSession !== "" && !SESSION_ID.test(workSession))
    throw new WaError("INVALID_INPUT", `"${workSession}" is not a session id`);
  return {
    messages: clampInt(c.messages, 1, WATCH_LIMITS.maxContextMessages, "context.messages"),
    ownerReplies: clampInt(c.ownerReplies, 0, WATCH_LIMITS.maxOwnerReplies, "context.ownerReplies"),
    sessions,
    paths,
    maxChars: clampInt(c.maxChars, 1000, WATCH_LIMITS.maxContextChars, "context.maxChars"),
    ...(workSession !== "" ? { workSession } : {}),
  };
}

function cleanList(list: readonly string[], maxItems: number, maxChars: number, field: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const v = cleanText(raw, maxChars, field).replace(/\s+/g, " ");
    const key = v
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    if (v === "" || seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  if (out.length > maxItems) throw new WaError("INVALID_INPUT", `at most ${maxItems} ${field}`);
  return out;
}

/** Trigger and its configuration: what each trigger requires, within the limits. */
export function validateTrigger(
  trigger: WatchTrigger,
  action: string,
  input: Partial<TriggerConfig> | undefined,
): TriggerConfig {
  if (!(WATCH_TRIGGERS as readonly string[]).includes(trigger))
    throw new WaError("INVALID_INPUT", `unknown trigger "${trigger}"`);
  if (!(WATCH_ACTIONS as readonly string[]).includes(action))
    throw new WaError("INVALID_INPUT", `unknown action "${action}"`);
  if (!(ACTIONS_BY_TRIGGER[trigger] as readonly string[]).includes(action)) {
    throw new WaError(
      "INVALID_INPUT",
      `the action "${action}" does not fit the trigger "${trigger}" (use ${ACTIONS_BY_TRIGGER[trigger].join(" or ")})`,
    );
  }
  const c = { ...DEFAULT_TRIGGER_CONFIG, ...input };
  const keywords = cleanList(c.keywords, WATCH_LIMITS.maxKeywords, WATCH_LIMITS.maxKeywordChars, "keywords");
  if (trigger === "keyword" && keywords.filter((k) => [...k].length >= 2).length === 0)
    throw new WaError("INVALID_INPUT", "a keyword watch needs at least one keyword of 2 or more letters");
  let cron: string | null = null;
  if (trigger === "schedule") {
    if (!c.cron) throw new WaError("INVALID_INPUT", "a scheduled watch needs a time (cron)");
    cron = c.cron.trim().replace(/\s+/g, " ");
    parseCron(cron);
  }
  const timeZone = c.timeZone?.trim() || null;
  if (timeZone !== null && !validTimeZone(timeZone))
    throw new WaError("INVALID_INPUT", `unknown time zone "${timeZone}"`);
  return {
    keywords: keywords.filter((k) => [...k].length >= 2),
    afterSec: clampInt(c.afterSec, WATCH_LIMITS.minAfterSec, WATCH_LIMITS.maxAfterSec, "unanswered time"),
    cron,
    timeZone,
    mentionNames: cleanList(
      c.mentionNames,
      WATCH_LIMITS.maxMentionNames,
      WATCH_LIMITS.maxLabelChars,
      "names",
    ),
    groupCooldownSec: clampInt(c.groupCooldownSec, 0, WATCH_LIMITS.maxGroupCooldownSec, "group cooldown"),
  };
}

/**
 * What a watch with a Teams target does not support yet; `null` when the combination is valid. This is the single
 * decision point: `keyword` needs the message text, which the engine does not receive; `schedule` has no digest
 * source on Teams yet; `summarize` comes in a later slice (just allow it here). `suggest_reply` is valid: the
 * suggestion comes with an approval card and nothing goes out without the owner's answer.
 */
export function teamsUnsupportedReason(trigger: WatchTrigger, action: WatchAction): string | null {
  if (trigger === "keyword")
    return "a keyword watch cannot target a Teams chat: the engine never sees message text (use inbound_quiet or unanswered)";
  if (trigger === "schedule") return "a scheduled watch cannot target a Teams chat yet";
  if (action !== "notify" && action !== "suggest_reply")
    return `the action "${action}" is not available for a Teams chat yet (use notify or suggest_reply)`;
  return null;
}

/** Validated specification: complete trigger and configuration. */
export type ValidWatchSpec = WatchSpec & { trigger: WatchTrigger; triggerConfig: TriggerConfig };

export function validateSpec(input: WatchSpec): ValidWatchSpec {
  const name = cleanText(input.name, WATCH_LIMITS.maxNameChars, "name");
  if (name === "") throw new WaError("INVALID_INPUT", "the watch needs a name");
  const trigger = input.trigger ?? "inbound_quiet";
  const triggerConfig = validateTrigger(trigger, input.action, input.triggerConfig);
  if (input.targets.length === 0) throw new WaError("INVALID_INPUT", "the watch needs at least one chat");
  if (input.targets.length > WATCH_LIMITS.maxTargets)
    throw new WaError("INVALID_INPUT", `at most ${WATCH_LIMITS.maxTargets} chats per watch`);
  const seen = new Set<string>();
  const targets = input.targets.map((t) => {
    const teams = isTeamsChatRef(t.chatJid);
    if (!teams && !JID.test(t.chatJid))
      throw new WaError("INVALID_INPUT", "a target is not a resolved WhatsApp or Teams chat");
    if (teams) {
      const unsupported = teamsUnsupportedReason(trigger, input.action);
      if (unsupported !== null) throw new WaError("INVALID_INPUT", unsupported);
      if (!(WATCH_TARGET_KINDS as readonly string[]).includes(t.kind))
        throw new WaError("INVALID_INPUT", "a Teams target needs a kind (person or group)");
    }
    if (seen.has(t.chatJid)) throw new WaError("INVALID_INPUT", "the same chat appears twice");
    seen.add(t.chatJid);
    const label = cleanText(t.label, WATCH_LIMITS.maxLabelChars, "label");
    if (label === "") throw new WaError("INVALID_INPUT", "every chat needs a label");
    if (t.groupMode !== undefined && !(GROUP_MODES as readonly string[]).includes(t.groupMode))
      throw new WaError("INVALID_INPUT", `unknown group mode "${t.groupMode}"`);
    const kind = teams ? t.kind : t.chatJid.endsWith("@g.us") ? ("group" as const) : ("person" as const);
    return {
      chatJid: t.chatJid,
      label,
      kind,
      ...(kind === "group" && t.groupMode ? { groupMode: t.groupMode } : {}),
    };
  });
  const context = validateContext(input.context);
  // Forwarding of work requests only exists for Teams chats.
  if (context.workSession && !targets.every((t) => isTeamsChatRef(t.chatJid)))
    throw new WaError(
      "INVALID_INPUT",
      "a work session applies only to a watch whose chats are all Teams chats",
    );
  return {
    name,
    trigger,
    triggerConfig,
    action: input.action,
    debounceSec: clampInt(
      input.debounceSec,
      WATCH_LIMITS.minDebounceSec,
      WATCH_LIMITS.maxDebounceSec,
      "debounce",
    ),
    ownerGraceSec: clampInt(input.ownerGraceSec, 0, WATCH_LIMITS.maxGraceSec, "owner grace"),
    activeWindow: input.activeWindow ? validateWindow(input.activeWindow) : null,
    instructions: cleanText(input.instructions, WATCH_LIMITS.maxInstructionsChars, "instructions"),
    context,
    maxPerHour: clampInt(
      input.maxPerHour ?? WATCH_DEFAULTS.maxPerHour,
      1,
      WATCH_LIMITS.maxPerHour,
      "maxPerHour",
    ),
    maxPerDay: clampInt(input.maxPerDay ?? WATCH_DEFAULTS.maxPerDay, 1, WATCH_LIMITS.maxPerDay, "maxPerDay"),
    targets,
  };
}
