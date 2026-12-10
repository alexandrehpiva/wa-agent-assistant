/**
 * Editing an existing watch: rule, action, hours, keywords, context sources and targets.
 * The same computation serves the CLI (the owner at the Mac, applies directly) and the conversation (the model
 * describes the change, the daemon shows the card with the before and after and only applies it with the owner's
 * answer). A new target goes through the same candidate resolution as creation; the model picks nothing.
 */
import { WaError } from "../core/types.js";
import { t } from "../i18n/index.js";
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
  /** The subset of `changes` that adds targets (shown with the target list, not in the change list). */
  addedChanges: string[];
}

function fold(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036F]/g, "")
    .trim();
}

function minText(sec: number): string {
  return sec % 3600 === 0 && sec >= 3600
    ? t("watch.edit.hoursShort", { count: sec / 3600 })
    : t("watch.text.minutesShort", { count: Math.round(sec / 60) });
}

function actionName(action: WatchAction): string {
  switch (action) {
    case "notify":
      return t("watch.edit.action.notify");
    case "suggest_reply":
      return t("watch.edit.action.suggestReply");
    case "summarize":
      return t("watch.edit.action.summarize");
  }
}

function triggerName(trigger: WatchTrigger): string {
  switch (trigger) {
    case "inbound_quiet":
      return t("watch.edit.trigger.inboundQuiet");
    case "keyword":
      return t("watch.edit.trigger.keyword");
    case "unanswered":
      return t("watch.edit.trigger.unanswered");
    case "schedule":
      return t("watch.edit.trigger.schedule");
  }
}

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
  const addedChanges: string[] = [];
  const removeKeys = new Set((input.removeTargets ?? []).map(fold));
  let targetsChanged = false;
  for (const label of input.removeTargets ?? []) {
    if (!current.some((t) => fold(t.label) === fold(label)))
      throw new WaError("NOT_FOUND", `the watch has no chat labeled "${label}"`, {
        reason: "target_not_found",
      });
  }
  const modes = new Map((input.groupModes ?? []).map((m) => [fold(m.label), m.groupMode]));
  const targets: WatchSpec["targets"] = [];
  for (const target of current) {
    if (removeKeys.has(fold(target.label))) {
      changes.push(
        t("watch.edit.removeTarget", { label: safe(target.label), chat: maskTarget(target.chatJid) }),
      );
      targetsChanged = true;
      continue;
    }
    const mode = target.kind === "group" ? (modes.get(fold(target.label)) ?? target.groupMode) : "all";
    if (target.kind === "group" && mode !== target.groupMode) {
      changes.push(
        t("watch.edit.groupMode", {
          label: safe(target.label),
          mode: mode === "all" ? t("watch.edit.groupEvery") : t("watch.edit.groupMentions"),
          previous:
            target.groupMode === "all" ? t("watch.edit.groupEvery") : t("watch.edit.groupMentionsOnly"),
        }),
      );
      targetsChanged = true;
    }
    targets.push({ chatJid: target.chatJid, label: target.label, kind: target.kind, groupMode: mode });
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
    const line = t("watch.edit.addTarget", { label: safe(a.label), chat: maskTarget(a.chatJid) });
    changes.push(line);
    addedChanges.push(line);
    targetsChanged = true;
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
    changes.push(
      t("watch.edit.triggerChanged", {
        trigger: triggerName(spec.trigger),
        previous: triggerName(job.trigger),
      }),
    );
  }
  if (JSON.stringify(tc) !== JSON.stringify(job.triggerConfig)) {
    patch.triggerConfig = { ...job.triggerConfig, ...tc };
    if (tc.keywords.join("|") !== job.triggerConfig.keywords.join("|"))
      changes.push(
        t("watch.edit.keywords", {
          keywords: tc.keywords.map((k) => `"${safe(k)}"`).join(", ") || t("watch.edit.none"),
        }),
      );
    if (tc.afterSec !== job.triggerConfig.afterSec)
      changes.push(
        t("watch.edit.unansweredFor", {
          after: minText(tc.afterSec),
          previous: minText(job.triggerConfig.afterSec),
        }),
      );
    if (tc.cron !== job.triggerConfig.cron)
      changes.push(t("watch.edit.digestSchedule", { schedule: describeCron(tc.cron) }));
    if (tc.mentionNames.join("|") !== job.triggerConfig.mentionNames.join("|"))
      changes.push(
        t("watch.edit.mentionNames", {
          names: tc.mentionNames.map(safe).join(", ") || t("watch.edit.onlyAccountName"),
        }),
      );
    if (tc.groupCooldownSec !== job.triggerConfig.groupCooldownSec)
      changes.push(t("watch.edit.busyGroupInterval", { interval: minText(tc.groupCooldownSec) }));
  }
  if (spec.action !== job.action) {
    patch.action = spec.action;
    changes.push(
      t("watch.edit.actionChanged", { action: actionName(spec.action), previous: actionName(job.action) }),
    );
  }
  if (spec.debounceSec !== job.debounceSec) {
    patch.debounceSec = spec.debounceSec;
    changes.push(
      t("watch.edit.silence", { silence: minText(spec.debounceSec), previous: minText(job.debounceSec) }),
    );
  }
  if (spec.ownerGraceSec !== job.ownerGraceSec) {
    patch.ownerGraceSec = spec.ownerGraceSec;
    changes.push(
      t("watch.edit.ownerGrace", {
        grace: minText(spec.ownerGraceSec),
        previous: minText(job.ownerGraceSec),
      }),
    );
  }
  if (JSON.stringify(spec.activeWindow) !== JSON.stringify(job.activeWindow)) {
    patch.activeWindow = spec.activeWindow;
    changes.push(
      t("watch.edit.hours", {
        window: describeWindow(spec.activeWindow),
        previous: describeWindow(job.activeWindow),
      }),
    );
  }
  if (spec.instructions !== job.instructions) {
    patch.instructions = spec.instructions;
    changes.push(
      t("watch.edit.instructions", {
        instructions: spec.instructions ? safe(spec.instructions) : t("watch.edit.none"),
      }),
    );
  }
  if (JSON.stringify(spec.context) !== JSON.stringify(job.context)) {
    patch.context = spec.context;
    changes.push(
      t("watch.edit.context", {
        messages: spec.context.messages,
        sessions: spec.context.sessions.length,
        paths: spec.context.paths.length,
      }),
    );
    const work = spec.context.workSession ?? null;
    if (work !== (job.context.workSession ?? null))
      changes.push(
        work ? t("watch.edit.workSession", { session: work.slice(0, 8) }) : t("watch.edit.stopForwarding"),
      );
  }
  if (changes.length === 0) throw new WaError("INVALID_INPUT", "nothing to change", { reason: "no_change" });
  return { patch, targets: targetsChanged ? spec.targets : null, changes, addedChanges };
}
