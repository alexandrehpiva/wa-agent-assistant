/**
 * Editing an existing watch: rule, action, hours, keywords, context sources and targets.
 * The same computation serves the CLI (the owner at the Mac, applies directly) and the conversation (the model
 * describes the change, the daemon shows the card with the before and after and only applies it with the owner's
 * answer). A new target goes through the same candidate resolution as creation; the model picks nothing.
 */
import { WaError } from "../core/types.js";
import type { WatchPatch } from "./store.js";
import { maskTarget } from "./teams/mask.js";
import { describeCron, safe } from "./text.js";
import type { GroupMode, WatchAction, WatchJob, WatchSpec, WatchTarget, WatchTrigger } from "./types.js";
import { validateSpec } from "./validate.js";
import { describeWindow, parseScheduleText, parseWindow } from "./window.js";

export interface EditInput {
  action?: WatchAction;
  trigger?: WatchTrigger;
  keywords?: string[];
  afterMin?: number;
  schedule?: string;
  mentionNames?: string[];
  groupCooldownMin?: number;
  debounceMin?: number;
  ownerGraceMin?: number;
  /** "mon-fri 08:00-20:00"; "always" removes the hours (tokens parsed by `parseWindow`). */
  window?: string;
  instructions?: string;
  /** Replace the current sources (session ids already resolved; paths already checked). */
  contextSessions?: string[];
  contextPaths?: string[];
  contextMessages?: number;
  /** Work session (id already checked); `null` stops forwarding. Terminal only. */
  workSession?: string | null;
  /** Labels of the targets to remove. */
  removeTargets?: string[];
  /** Group mode by label. */
  groupModes?: { label: string; groupMode: GroupMode }[];
}

export interface EditResult {
  patch: WatchPatch;
  /** Final list of targets (the ones that stay, with mode, and the new ones), or `null` when the targets do not change. */
  targets: WatchSpec["targets"] | null;
  /** What changes, in plain text, for the card and for the CLI reply. */
  changes: string[];
}

function fold(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036F]/g, "")
    .trim();
}

function minText(sec: number): string {
  return sec % 3600 === 0 && sec >= 3600 ? `${sec / 3600} h` : `${Math.round(sec / 60)} min`;
}

const ACTION_NAMES: Record<WatchAction, string> = {
  notify: "notify only",
  suggest_reply: "suggest a reply",
  summarize: "summarize",
};

const TRIGGER_NAMES: Record<WatchTrigger, string> = {
  inbound_quiet: "quiet chat",
  keyword: "keyword",
  unanswered: "unanswered message",
  schedule: "scheduled digest",
};

/**
 * Applies the edit to the current watch and validates the whole result (the edited watch obeys the same limits
 * as a new one). `added` are new targets already resolved and confirmed.
 */
export function computeEdit(
  job: WatchJob,
  current: readonly WatchTarget[],
  input: EditInput,
  added: WatchSpec["targets"] = [],
): EditResult {
  const changes: string[] = [];
  const removeKeys = new Set((input.removeTargets ?? []).map(fold));
  for (const label of input.removeTargets ?? []) {
    if (!current.some((t) => fold(t.label) === fold(label)))
      throw new WaError("NOT_FOUND", `the watch has no chat labeled "${label}"`, {
        reason: "target_not_found",
      });
  }
  const modes = new Map((input.groupModes ?? []).map((m) => [fold(m.label), m.groupMode]));
  const targets: WatchSpec["targets"] = [];
  for (const t of current) {
    if (removeKeys.has(fold(t.label))) {
      changes.push(`remove ${safe(t.label)} (${maskTarget(t.chatJid)})`);
      continue;
    }
    const mode = t.kind === "group" ? (modes.get(fold(t.label)) ?? t.groupMode) : "all";
    if (t.kind === "group" && mode !== t.groupMode) {
      changes.push(
        `group ${safe(t.label)}: ${mode === "all" ? "every message" : "only when you are mentioned"} (was ${t.groupMode === "all" ? "every message" : "mentions only"})`,
      );
    }
    targets.push({ chatJid: t.chatJid, label: t.label, kind: t.kind, groupMode: mode });
  }
  for (const label of modes.keys()) {
    if (!current.some((t) => fold(t.label) === label) && !added.some((a) => fold(a.label) === label))
      throw new WaError("NOT_FOUND", `the watch has no group labeled "${label}"`, {
        reason: "target_not_found",
      });
  }
  for (const a of added) {
    const mode = modes.get(fold(a.label));
    targets.push(a.kind === "group" && mode && !a.groupMode ? { ...a, groupMode: mode } : a);
    changes.push(`add ${safe(a.label)} (${maskTarget(a.chatJid)})`);
  }

  const trigger = input.trigger ?? job.trigger;
  const action = input.action ?? job.action;
  const triggerConfig = {
    ...job.triggerConfig,
    ...(input.keywords ? { keywords: input.keywords } : {}),
    ...(input.afterMin !== undefined ? { afterSec: Math.round(input.afterMin * 60) } : {}),
    ...(input.schedule ? { cron: parseScheduleText(input.schedule) } : {}),
    ...(input.mentionNames ? { mentionNames: input.mentionNames } : {}),
    ...(input.groupCooldownMin !== undefined
      ? { groupCooldownSec: Math.round(input.groupCooldownMin * 60) }
      : {}),
  };
  const activeWindow = input.window !== undefined ? parseWindow(input.window) : job.activeWindow;
  const context = {
    ...job.context,
    ...(input.contextSessions ? { sessions: input.contextSessions } : {}),
    ...(input.contextPaths ? { paths: input.contextPaths } : {}),
    ...(input.contextMessages !== undefined ? { messages: input.contextMessages } : {}),
    ...(input.workSession !== undefined ? { workSession: input.workSession } : {}),
  };
  const spec = validateSpec({
    name: job.name,
    trigger,
    triggerConfig,
    action,
    debounceSec: input.debounceMin !== undefined ? Math.round(input.debounceMin * 60) : job.debounceSec,
    ownerGraceSec:
      input.ownerGraceMin !== undefined ? Math.round(input.ownerGraceMin * 60) : job.ownerGraceSec,
    activeWindow,
    instructions: input.instructions ?? job.instructions,
    context,
    maxPerHour: job.maxPerHour,
    maxPerDay: job.maxPerDay,
    targets,
  });

  const patch: WatchPatch = {};
  const tc = spec.triggerConfig;
  if (spec.trigger !== job.trigger) {
    patch.trigger = spec.trigger;
    changes.push(`trigger: ${TRIGGER_NAMES[spec.trigger]} (was ${TRIGGER_NAMES[job.trigger]})`);
  }
  if (JSON.stringify(tc) !== JSON.stringify(job.triggerConfig)) {
    patch.triggerConfig = { ...job.triggerConfig, ...tc };
    if (tc.keywords.join("|") !== job.triggerConfig.keywords.join("|"))
      changes.push(`keywords: ${tc.keywords.map((k) => `"${safe(k)}"`).join(", ") || "none"}`);
    if (tc.afterSec !== job.triggerConfig.afterSec)
      changes.push(`unanswered for: ${minText(tc.afterSec)} (was ${minText(job.triggerConfig.afterSec)})`);
    if (tc.cron !== job.triggerConfig.cron) changes.push(`digest schedule: ${describeCron(tc.cron)}`);
    if (tc.mentionNames.join("|") !== job.triggerConfig.mentionNames.join("|"))
      changes.push(
        `names people call you by: ${tc.mentionNames.map(safe).join(", ") || "only the account name"}`,
      );
    if (tc.groupCooldownSec !== job.triggerConfig.groupCooldownSec)
      changes.push(`busy group interval: ${minText(tc.groupCooldownSec)}`);
  }
  if (spec.action !== job.action) {
    patch.action = spec.action;
    changes.push(`action: ${ACTION_NAMES[spec.action]} (was ${ACTION_NAMES[job.action]})`);
  }
  if (spec.debounceSec !== job.debounceSec) {
    patch.debounceSec = spec.debounceSec;
    changes.push(`silence: ${minText(spec.debounceSec)} (was ${minText(job.debounceSec)})`);
  }
  if (spec.ownerGraceSec !== job.ownerGraceSec) {
    patch.ownerGraceSec = spec.ownerGraceSec;
    changes.push(`time for you to reply: ${minText(spec.ownerGraceSec)} (was ${minText(job.ownerGraceSec)})`);
  }
  if (JSON.stringify(spec.activeWindow) !== JSON.stringify(job.activeWindow)) {
    patch.activeWindow = spec.activeWindow;
    changes.push(`hours: ${describeWindow(spec.activeWindow)} (was ${describeWindow(job.activeWindow)})`);
  }
  if (spec.instructions !== job.instructions) {
    patch.instructions = spec.instructions;
    changes.push(`instructions: ${spec.instructions ? safe(spec.instructions) : "none"}`);
  }
  if (JSON.stringify(spec.context) !== JSON.stringify(job.context)) {
    patch.context = spec.context;
    changes.push(
      `context: last ${spec.context.messages} messages, ${spec.context.sessions.length} session(s), ${spec.context.paths.length} folder(s) or file(s)`,
    );
    const work = spec.context.workSession ?? null;
    if (work !== (job.context.workSession ?? null))
      changes.push(
        work ? `session that receives work requests: ${work.slice(0, 8)}` : "work requests: stop forwarding",
      );
  }
  const targetsChanged = changes.some(
    (c) => c.startsWith("remove ") || c.startsWith("add ") || c.startsWith("group "),
  );
  if (changes.length === 0) throw new WaError("INVALID_INPUT", "nothing to change", { reason: "no_change" });
  return { patch, targets: targetsChanged ? spec.targets : null, changes };
}
