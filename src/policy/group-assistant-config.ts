/**
 * Group assistant configuration (`assistant.groups[]`): a WhatsApp group in which the assistant replies right
 * away, on request from the senders the list allows, and may change the schedules of a closed list of routines.
 * This file holds only the schema, the constants and the pure functions that the escalation comparator and the
 * trigger use. Without `groups` in the configuration, the daemon's behavior does not change.
 */
import { isAbsolute } from "node:path";
import { z } from "zod";

/** Configuration ceilings (the schema rejects anything above them). */
export const GROUP_CONFIG_LIMITS = {
  groups: 5,
  allowedSenders: 20,
  contextFiles: 20,
  schedules: 10,
  maxRepliesPerHour: 60,
  defaultRepliesPerHour: 12,
  /** Messages of one `wa agent group replay`. */
  replayMax: 10,
  maxPhotosPerHour: 100,
  skills: 10,
  defaultPhotosPerHour: 20,
} as const;

/**
 * Purpose of the group. `research` is the original one (product and property research, nothing stored);
 * `shopping_list` keeps the group's shopping list in the daemon, edited through structured tools.
 * Without the field, `research` applies.
 */
export const GROUP_PURPOSES = ["research", "shopping_list"] as const;
export type GroupPurpose = (typeof GROUP_PURPOSES)[number];
export const DEFAULT_GROUP_PURPOSE: GroupPurpose = "research";

/** Group JID: digits, with the optional hyphen of old groups, and the `g.us` domain. */
const GROUP_JID = /^[0-9]{6,20}(?:-[0-9]{6,20})?@g\.us$/;
/** Allowed sender: phone number (with or without +, spaces and hyphens) or JID/LID. */
const SENDER = /^\+?[0-9 ()-]{6,25}$|^[0-9]{5,25}(?::[0-9]{1,3})?@(?:s\.whatsapp\.net|lid)$/i;
/** Name of a mesh routine the assistant may touch: no spaces and no shell metacharacters. */
export const ROUTINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Skill: folder name in `~/.claude/skills` or absolute path of the folder (or of `SKILL.md`), without `..`. */
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Absolute path, without `..`; the `*` wildcard is only valid in the file name (last part). */
function validContextPath(value: string): boolean {
  if (!isAbsolute(value)) return false;
  const parts = value.split("/");
  if (parts.includes("..")) return false;
  const last = parts.at(-1) ?? "";
  return !parts.slice(0, -1).some((part) => part.includes("*")) && last.length > 0;
}

const groupSchema = z.strictObject({
  jid: z.string().regex(GROUP_JID, { message: "must be a group JID such as 1203630000000000@g.us" }),
  name: z.string().min(1).max(80),
  /** Who can make the assistant reply, besides the owner (always allowed). */
  allowedSenders: z
    .array(z.string().regex(SENDER, { message: "must be a phone number, a JID or a LID" }))
    .max(GROUP_CONFIG_LIMITS.allowedSenders)
    .default([]),
  /** Files and folders the daemon reads and attaches to the context; the `*` wildcard works in the file name. */
  contextFiles: z
    .array(
      z.string().min(1).max(500).refine(validContextPath, {
        message: "must be an absolute path without `..`; `*` only in the file name",
      }),
    )
    .max(GROUP_CONFIG_LIMITS.contextFiles)
    .default([]),
  /** Mesh routines whose schedule the assistant may change (only these, plus the ones it created itself). */
  schedules: z
    .array(z.string().regex(ROUTINE_NAME, { message: "must be a routine name without spaces" }))
    .max(GROUP_CONFIG_LIMITS.schedules)
    .default([]),
  maxRepliesPerHour: z
    .number()
    .int()
    .min(1)
    .max(GROUP_CONFIG_LIMITS.maxRepliesPerHour)
    .default(GROUP_CONFIG_LIMITS.defaultRepliesPerHour),
  /** The daemon's isolated headless browser. Turning it on asks for the authenticator code. */
  browser: z.boolean().default(false),
  /** Owner skills loaded into the context as the owner's instruction; changing them asks for the code. */
  skills: z
    .array(
      z
        .string()
        .min(1)
        .max(500)
        .refine((v) => SKILL_NAME.test(v) || validContextPath(v.replace(/\*/g, "")), {
          message: "must be a skill name (lowercase, digits, hyphen) or an absolute path without `..`",
        }),
    )
    .max(GROUP_CONFIG_LIMITS.skills)
    .default([]),
  /** Listing photos the daemon sends per hour; 0 turns photo sending off. */
  maxPhotosPerHour: z
    .number()
    .int()
    .min(0)
    .max(GROUP_CONFIG_LIMITS.maxPhotosPerHour)
    .default(GROUP_CONFIG_LIMITS.defaultPhotosPerHour),
  /** Purpose of the group; absent = `research`. Switching to one that stores data asks for the code. */
  purpose: z.enum(GROUP_PURPOSES).optional(),
  enabled: z.boolean().default(true),
});

export const groupAssistantListSchema = z
  .array(groupSchema)
  .max(GROUP_CONFIG_LIMITS.groups)
  .default([])
  .refine((groups) => new Set(groups.map((g) => g.jid.toLowerCase())).size === groups.length, {
    message: "each group may appear once",
  });

export type GroupAssistantConfig = z.output<typeof groupSchema>;

/** The group's purpose, defaulting to `research`. */
export function groupPurpose(group: Pick<GroupAssistantConfig, "purpose">): GroupPurpose {
  return group.purpose ?? DEFAULT_GROUP_PURPOSE;
}

/** Digits of the user part of a JID, LID or phone number (without the device suffix); `null` if there are none. */
export function senderDigits(value: string | null | undefined): string | null {
  if (!value) return null;
  const user = (value.includes("@") ? value.slice(0, value.indexOf("@")) : value).split(":")[0] ?? "";
  const digits = user.replace(/\D/g, "");
  return digits.length >= 5 ? digits : null;
}

/** Is the sender on the allowed list? Compares only the digits (phone, JID and LID share the same shape). */
export function senderAllowed(
  group: Pick<GroupAssistantConfig, "allowedSenders">,
  sender: string | null,
): boolean {
  const digits = senderDigits(sender);
  if (digits === null) return false;
  return group.allowedSenders.some((entry) => senderDigits(entry) === digits);
}

// ---- escalation comparator --------------------------------------------------

/** What a configuration proposal adds to a group (what the owner reads before approving). */
export interface GroupGrantSummary {
  jid: string;
  name: string;
  /** The group is new, or was turned back on. */
  opened: boolean;
  senders: string[];
  files: string[];
  schedules: string[];
  /** Replies-per-hour ceiling, when it was raised (or the new group's). */
  maxRepliesPerHour: number | null;
  /** Photos-per-hour ceiling, when it was raised (or the new group's). */
  maxPhotosPerHour: number | null;
  /** The daemon's browser was just turned on (or the new group already has it on). */
  browser: boolean;
  /** Skills added. */
  skills: string[];
  /** The group started keeping a shopping list in the daemon; only present when true. */
  listMemory?: true;
}

function parseGroups(value: unknown): GroupAssistantConfig[] {
  return Array.isArray(value) ? (value as GroupAssistantConfig[]) : [];
}

function missingFrom(
  previous: readonly string[],
  next: readonly string[],
  key: (e: string) => string,
): string[] {
  const known = new Set(previous.map(key));
  return next.filter((entry) => !known.has(key(entry)));
}

/** Per group, what became looser between the approved configuration and the proposal (empty list = nothing looser). */
export function groupGrants(before: unknown, after: unknown): GroupGrantSummary[] {
  const previous = new Map(parseGroups(before).map((g) => [g.jid.toLowerCase(), g]));
  const out: GroupGrantSummary[] = [];
  for (const group of parseGroups(after)) {
    const old = previous.get(group.jid.toLowerCase());
    const enabled = group.enabled !== false;
    const wasEnabled = old !== undefined && old.enabled !== false;
    // A disabled group grants nothing: it only becomes looser when it is turned on.
    if (!enabled) continue;
    const senders = missingFrom(old?.allowedSenders ?? [], group.allowedSenders, (e) => senderDigits(e) ?? e);
    const files = missingFrom(old?.contextFiles ?? [], group.contextFiles, (e) => e);
    const schedules = missingFrom(old?.schedules ?? [], group.schedules, (e) => e);
    const opened = old === undefined || !wasEnabled;
    const raised =
      old !== undefined && wasEnabled && group.maxRepliesPerHour > old.maxRepliesPerHour
        ? group.maxRepliesPerHour
        : null;
    const photosRaised =
      old !== undefined &&
      wasEnabled &&
      typeof old.maxPhotosPerHour === "number" &&
      group.maxPhotosPerHour > old.maxPhotosPerHour
        ? group.maxPhotosPerHour
        : null;
    const skills = missingFrom(old?.skills ?? [], group.skills ?? [], (e) => e);
    const browserOn = group.browser === true && (old === undefined || !wasEnabled || old.browser !== true);
    const listOn =
      groupPurpose(group) === "shopping_list" &&
      (old === undefined || !wasEnabled || groupPurpose(old) !== "shopping_list");
    // Turning it on again grants everything the group has, not just what changed.
    const all = opened;
    const summary: GroupGrantSummary = {
      jid: group.jid,
      name: group.name,
      opened,
      senders: all ? group.allowedSenders : senders,
      files: all ? group.contextFiles : files,
      schedules: all ? group.schedules : schedules,
      maxRepliesPerHour: all ? group.maxRepliesPerHour : raised,
      maxPhotosPerHour: all ? group.maxPhotosPerHour : photosRaised,
      browser: all ? group.browser === true : browserOn,
      skills: all ? (group.skills ?? []) : skills,
      ...(listOn ? { listMemory: true as const } : {}),
    };
    if (
      summary.opened ||
      summary.senders.length > 0 ||
      summary.files.length > 0 ||
      summary.schedules.length > 0 ||
      summary.maxRepliesPerHour !== null ||
      summary.maxPhotosPerHour !== null ||
      summary.browser ||
      summary.skills.length > 0 ||
      summary.listMemory === true
    ) {
      out.push(summary);
    }
  }
  return out;
}

/** Comparator verdict: something looser; only stricter (group removed, disabled, smaller list); identical. */
export function compareGroups(before: unknown, after: unknown): "looser" | "tighter" | "same" | "neutral" {
  if (JSON.stringify(before ?? []) === JSON.stringify(after ?? [])) return "same";
  if (groupGrants(before, after).length > 0) return "looser";
  // Nothing new granted: removing or restricting tightens; changing only the name or reordering is neutral.
  const removedSomething =
    parseGroups(before).length > parseGroups(after).length ||
    JSON.stringify(restrictionView(before)) !== JSON.stringify(restrictionView(after));
  return removedSomething ? "tighter" : "neutral";
}

function restrictionView(value: unknown): unknown {
  return parseGroups(value)
    .map((g) => ({
      jid: g.jid.toLowerCase(),
      enabled: g.enabled !== false,
      senders: [...g.allowedSenders.map((e) => senderDigits(e) ?? e)].sort(),
      files: [...g.contextFiles].sort(),
      schedules: [...g.schedules].sort(),
      max: g.maxRepliesPerHour,
      photos: g.maxPhotosPerHour,
      browser: g.browser === true,
      skills: [...(g.skills ?? [])].sort(),
      purpose: groupPurpose(g),
    }))
    .sort((a, b) => a.jid.localeCompare(b.jid));
}
