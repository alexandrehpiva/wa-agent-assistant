/**
 * Configuration escalation comparator.
 *
 * Every leaf key of the policy (`policy.*`) and of the assistant (`assistant.*`) has an explicit classification
 * saying whether it is "looser" (an escalation, requires a human dialog), "tighter" (applies silently) or
 * neutral. The table is exhaustive: the test enumerates the keys of the schema defaults and fails if a key has
 * no classification (adding a key without classifying it breaks the test).
 */
import { resolve, sep } from "node:path";
import type { Tier } from "../../core/agent-ports.js";
import type { PolicyConfig } from "../../core/types.js";
import {
  type AssistantConfig,
  accountOf,
  DEFAULT_NINEROUTER_GATEWAY,
  DEFAULT_OPENAI_HTTP_BASE,
  ninerouterAccount,
} from "../../policy/assistant-config-schema.js";
import { compareGroups, groupGrants } from "../../policy/group-assistant-config.js";
import { modeRank } from "../../policy/mode-order.js";
import { isControlChar } from "./dialog-text.js";

export type ChangeDirection = "looser" | "tighter";

export interface ConfigChange {
  /** Caminho pontilhado, por exemplo `policy.mode` ou `assistant.runner.allowBash`. */
  path: string;
  direction: ChangeDirection;
  before: string;
  after: string;
  /**
   * In lists (for example `policy.allowedRecipients`): the new entries, whole and untruncated, as they are in the
   * proposal. `before`/`after` are truncated for display and cannot say exactly what comes in.
   */
  added?: string[];
}

export interface ConfigDiff {
  /** Only the changes with a defined direction; neutral changes do not appear. */
  changes: ConfigChange[];
  looser: ConfigChange[];
  tighter: ConfigChange[];
  /** `true` if any dimension became looser: requires the human gate. */
  requiresGate: boolean;
}

/** Effective configuration being compared: policy and assistant, already validated. */
export interface EffectiveConfig {
  policy: PolicyConfig;
  assistant: AssistantConfig;
}

export interface DiffOptions {
  /** Default tier of each tool, if known; without it, removing an override is treated as looser. */
  defaultTierOf?: (toolName: string) => Tier | undefined;
}

type Verdict = ChangeDirection | "same" | "neutral";
type Comparator = (before: unknown, after: unknown, options: DiffOptions) => Verdict;

// ---- reusable comparators ----------------------------------------------

const neutral: Comparator = () => "neutral";

/** Turning on is looser; turning off is tighter. */
const trueIsLooser: Comparator = (before, after) => {
  if (before === after) return "same";
  return after === true ? "looser" : "tighter";
};

/** Turning off is looser (for example `dryRun`). */
const falseIsLooser: Comparator = (before, after) => {
  if (before === after) return "same";
  return after === false ? "looser" : "tighter";
};

/** Raising the number is looser (caps, limits, TTL). */
const raiseIsLooser: Comparator = (before, after) => {
  if (typeof before !== "number" || typeof after !== "number") return "looser";
  if (before === after) return "same";
  return after > before ? "looser" : "tighter";
};

/** Numeric cap that can be removed (null = no cap): removing or raising loosens, setting or lowering tightens. */
const nullableCapRaiseIsLooser: Comparator = (before, after, options) => {
  if (before === after) return "same";
  if (after === null) return typeof before === "number" ? "looser" : "same";
  if (before === null) return typeof after === "number" ? "tighter" : "looser";
  return raiseIsLooser(before, after, options);
};

/** Lowering the number is looser (minimum jitter, code length, active-session window). */
const lowerIsLooser: Comparator = (before, after) => {
  if (typeof before !== "number" || typeof after !== "number") return "looser";
  if (before === after) return "same";
  return after < before ? "looser" : "tighter";
};

/** Any change is treated as looser (executable, working directory): there is no strictness order. */
const changedIsLooser: Comparator = (before, after) =>
  JSON.stringify(before) === JSON.stringify(after) ? "same" : "looser";

function asStringList(value: unknown, entryKey: (item: unknown) => string = String): string[] {
  return Array.isArray(value) ? value.map(entryKey) : [];
}

/** Set where growing is looser (allowlist): a new entry = looser. */
function growIsLooser(normalize: (entry: string) => string = (entry) => entry): Comparator {
  return (before, after) => {
    const previous = new Set(asStringList(before).map(normalize));
    const next = new Set(asStringList(after).map(normalize));
    const added = [...next].some((entry) => !previous.has(entry));
    if (added) return "looser";
    const removed = [...previous].some((entry) => !next.has(entry));
    return removed ? "tighter" : "same";
  };
}

/** Set of prohibitions: removing an entry is looser, adding one is tighter. */
const shrinkIsLooser: Comparator = (before, after) => {
  const previous = new Set(asStringList(before));
  const next = new Set(asStringList(after));
  if ([...previous].some((entry) => !next.has(entry))) return "looser";
  return [...next].some((entry) => !previous.has(entry)) ? "tighter" : "same";
};

/** Phone numbers compare by digits only; JIDs, lowercased. */
function normalizeRecipient(entry: string): string {
  const trimmed = entry.trim().toLowerCase();
  return trimmed.includes("@") ? trimmed : trimmed.replace(/\D/g, "");
}

function isInsideRoot(candidate: string, root: string): boolean {
  const c = resolve(candidate);
  const r = resolve(root);
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
}

/** Directories: a new root outside all previous ones widens the reach. */
const widenedRootsIsLooser: Comparator = (before, after) => {
  const previous = asStringList(before);
  const next = asStringList(after);
  const widened = next.some((root) => !previous.some((old) => isInsideRoot(root, old)));
  if (widened) return "looser";
  const narrowed = previous.some((old) => !next.some((root) => isInsideRoot(old, root)));
  return narrowed ? "tighter" : "same";
};

/** `assistant.sessions.roots`: an empty list means "all projects", the widest reach. */
const sessionRootsComparator: Comparator = (before, after, options) => {
  const previous = asStringList(before);
  const next = asStringList(after);
  if (previous.length === 0 && next.length === 0) return "same";
  if (next.length === 0) return "looser";
  if (previous.length === 0) return "tighter";
  return widenedRootsIsLooser(previous, next, options);
};

const MODE_VALUES = ["readonly", "interact", "draft", "send"] as const;
const modeComparator: Comparator = (before, after) => {
  const b = MODE_VALUES.indexOf(before as (typeof MODE_VALUES)[number]);
  const a = MODE_VALUES.indexOf(after as (typeof MODE_VALUES)[number]);
  if (a < 0 || b < 0) return before === after ? "same" : "looser";
  if (a === b) return "same";
  return modeRank(MODE_VALUES[a] as PolicyConfig["mode"]) > modeRank(MODE_VALUES[b] as PolicyConfig["mode"])
    ? "looser"
    : "tighter";
};

const humanGateComparator: Comparator = (before, after) => {
  if (before === after) return "same";
  return after === "off" ? "looser" : "tighter";
};

/** The `off` value is the loosest (for example `policy.groupSendConfirmation` going from `always` to `off`). */
const offIsLooser: Comparator = (before, after) => {
  if (before === after) return "same";
  return after === "off" ? "looser" : "tighter";
};

const delegatedModeComparator: Comparator = (before, after) => {
  if (before === after) return "same";
  const rank = (v: unknown): number => (v === "auto" ? 2 : v === "approve-each" ? 1 : 0);
  return rank(after) > rank(before) ? "looser" : "tighter";
};

const permissionModeComparator: Comparator = (before, after) => {
  if (before === after) return "same";
  return after === "auto" ? "looser" : "tighter";
};

const notifyWakeComparator: Comparator = (before, after) => {
  if (before === after) return "same";
  return after === "relay_and_assistant" ? "looser" : "tighter";
};

/** T0 is the loosest (automatic) and T3 the strictest (never). */
const TIER_RANK: Record<Tier, number> = { T0: 0, T1: 1, T2: 2, T3: 3 };

function tierRank(value: unknown): number | undefined {
  return typeof value === "string" && value in TIER_RANK ? TIER_RANK[value as Tier] : undefined;
}

/**
 * Per-tool overrides: only moving toward stricter is free. A new override, or one lowered below the effective
 * tier, is an escalation; without a known default tier, only T3 is safe to add and removing an override is an
 * escalation.
 */
const tierOverridesComparator: Comparator = (before, after, options) => {
  const previous = (before ?? {}) as Record<string, string>;
  const next = (after ?? {}) as Record<string, string>;
  let looser = false;
  let tighter = false;
  for (const tool of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    const fallback = options.defaultTierOf?.(tool);
    const prevTier = previous[tool];
    const nextTier = next[tool];
    if (prevTier === nextTier) continue;
    const prevRank = tierRank(prevTier) ?? (fallback ? TIER_RANK[fallback] : undefined);
    if (nextTier === undefined) {
      const nextRank = fallback ? TIER_RANK[fallback] : undefined;
      if (prevRank === undefined || nextRank === undefined || nextRank < prevRank) looser = true;
      else tighter = true;
      continue;
    }
    const nextRank = tierRank(nextTier);
    if (nextRank === undefined) {
      looser = true;
    } else if (prevRank === undefined) {
      if (nextRank < TIER_RANK.T3) looser = true;
      else tighter = true;
    } else if (nextRank < prevRank) {
      looser = true;
    } else {
      tighter = true;
    }
  }
  if (looser) return "looser";
  return tighter ? "tighter" : "same";
};

/** Tier limit for short replies and revival: raising the limit lets more requests through (looser). */
const raiseTierLimitIsLooser: Comparator = (before, after) => {
  const b = tierRank(before);
  const a = tierRank(after);
  if (b === undefined || a === undefined) return before === after ? "same" : "looser";
  if (a === b) return "same";
  return a > b ? "looser" : "tighter";
};

/** Ceiling in minutes up to which raising the approval deadline is not an escalation (above 24 h, the gate applies). */
export const APPROVAL_TTL_FREE_CEILING_MIN = 24 * 60;

/** Approval deadline: only raising beyond 24 h is an escalation; raising up to there or lowering is free. */
const approvalTtlMinutesComparator: Comparator = (before, after) => {
  if (typeof before !== "number" || typeof after !== "number") return "looser";
  if (before === after) return "same";
  if (after < before) return "tighter";
  return after > APPROVAL_TTL_FREE_CEILING_MIN ? "looser" : "neutral";
};

/** Open-session policy: `refuse` is the strictest, `force` (never asks) the loosest. */
const WHEN_LIVE_STRICTNESS = ["force", "warn", "refuse"] as const;
const whenLiveComparator: Comparator = (before, after) => {
  const b = WHEN_LIVE_STRICTNESS.indexOf(before as (typeof WHEN_LIVE_STRICTNESS)[number]);
  const a = WHEN_LIVE_STRICTNESS.indexOf(after as (typeof WHEN_LIVE_STRICTNESS)[number]);
  if (a < 0 || b < 0) return before === after ? "same" : "looser";
  if (a === b) return "same";
  return a < b ? "looser" : "tighter";
};

/** The account of a backend-queue entry is its identity (`accountOf`), never its id. */
function backendAccount(entry: unknown): string {
  if (typeof entry !== "object" || entry === null) return accountOf(fakeClaudeHome());
  const record = entry as { kind?: unknown; configDir?: unknown; workDir?: unknown; baseUrl?: unknown };
  if (record.kind === "agent-cli" && typeof record.workDir === "string") {
    return accountOf(fakeAgentSpec(record.workDir));
  }
  // A 9router (server and model) enters as a new account in the queue: looser.
  if (record.kind === "ninerouter") {
    const baseUrl = typeof record.baseUrl === "string" ? record.baseUrl : DEFAULT_NINEROUTER_GATEWAY;
    const model = (entry as { model?: unknown }).model;
    return ninerouterAccount(baseUrl, typeof model === "string" ? model : "");
  }
  if (record.kind === "openai-http") {
    const baseUrl = record.baseUrl;
    return accountOf({
      kind: "openai-http",
      id: "gate",
      baseUrl: typeof baseUrl === "string" ? baseUrl : DEFAULT_OPENAI_HTTP_BASE,
      model: "probe",
      keyRef: "keychain:9router",
      classes: ["aux-no-tools"],
    });
  }
  const dir = record.configDir;
  return accountOf({
    kind: "claude-cli",
    configDir: typeof dir === "string" ? dir : null,
    id: "gate",
    classes: ["assistant-turn", "aux-no-tools"],
  });
}

function fakeClaudeHome(): Extract<
  import("../../policy/assistant-config-schema.js").BackendSpec,
  { kind: "claude-cli" }
> {
  return { kind: "claude-cli", configDir: null, id: "gate", classes: ["assistant-turn", "aux-no-tools"] };
}

function fakeAgentSpec(
  workDir: string,
): Extract<import("../../policy/assistant-config-schema.js").BackendSpec, { kind: "agent-cli" }> {
  return { kind: "agent-cli", workDir, id: "gate", command: null, model: null, classes: ["aux-no-tools"] };
}

/** Executable of each `agent-cli` backend, per account (`null` = the default). */
function agentCommands(value: unknown): Map<string, string | null> {
  const out = new Map<string, string | null>();
  if (!Array.isArray(value)) return out;
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as { kind?: unknown; command?: unknown };
    if (record.kind !== "agent-cli") continue;
    out.set(backendAccount(entry), typeof record.command === "string" ? record.command : null);
  }
  return out;
}

function agentCommandChanged(before: unknown, after: unknown): boolean {
  const previous = agentCommands(before);
  for (const [account, command] of agentCommands(after)) {
    if (previous.has(account) && previous.get(account) !== command) return true;
  }
  return false;
}

/**
 * Capabilities of a `ninerouter` entry that give the 9router model more reach (serving a group, seeing an
 * image). Raising any of them is looser, like a new entry.
 */
const GATEWAY_LOOSER_CAPABILITIES = ["anthropicServerTools", "images"] as const;

function ninerouterCapabilities(value: unknown): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(value)) return out;
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as { kind?: unknown; capabilities?: unknown };
    if (record.kind !== "ninerouter") continue;
    const capabilities =
      typeof record.capabilities === "object" && record.capabilities !== null
        ? (record.capabilities as Record<string, unknown>)
        : {};
    out.set(backendAccount(entry), capabilities);
  }
  return out;
}

function gatewayCapabilityRaised(before: unknown, after: unknown): boolean {
  const previous = ninerouterCapabilities(before);
  for (const [account, capabilities] of ninerouterCapabilities(after)) {
    const old = previous.get(account);
    if (old === undefined) continue;
    if (GATEWAY_LOOSER_CAPABILITIES.some((name) => capabilities[name] === true && old[name] !== true))
      return true;
  }
  return false;
}

/**
 * A `ninerouter` entry that already existed and stops being a last resort starts answering before the Claude accounts
 * that come back soon: that is looser, like a new entry.
 */
function lastResortDropped(before: unknown, after: unknown): boolean {
  if (!Array.isArray(before) || !Array.isArray(after)) return false;
  const wasLast = new Set(
    before
      .filter(
        (entry) =>
          typeof entry === "object" &&
          entry !== null &&
          (entry as { lastResort?: unknown }).lastResort === true,
      )
      .map(backendAccount),
  );
  return after.some(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      wasLast.has(backendAccount(entry)) &&
      (entry as { lastResort?: unknown }).lastResort !== true,
  );
}

/**
 * Account queue. A new account (or a changed folder) is looser: the assistant starts running with credentials
 * the owner has not yet approved. Removing an account tightens; reordering, renaming or changing the classes is
 * neutral.
 */
const backendsComparator: Comparator = (before, after) => {
  const previous = new Set(asStringList(before, backendAccount));
  const next = new Set(asStringList(after, backendAccount));
  if ([...next].some((account) => !previous.has(account))) return "looser";
  // Changing the executable of an agent-cli backend is looser (the daemon starts running that binary), like
  // `assistant.runner.command`.
  if (agentCommandChanged(before, after)) return "looser";
  // Turning on group or image on an already existing 9router entry is looser.
  if (gatewayCapabilityRaised(before, after)) return "looser";
  if (lastResortDropped(before, after)) return "looser";
  if ([...previous].some((account) => !next.has(account))) return "tighter";
  return JSON.stringify(before) === JSON.stringify(after) ? "same" : "neutral";
};

/** Path of the assistant groups list (the summary of what comes in is per group, not per entry). */
const GROUPS_PATH = "assistant.groups";

/** List of objects: how each entry becomes text when saying what came in (the same criterion as the comparator). */
const LIST_ENTRY_KEYS: Readonly<Record<string, (item: unknown) => string>> = {
  "assistant.backends": backendAccount,
};

/** How to compare list entries when saying what came in (the same criterion as the comparator). */
const LIST_NORMALIZERS: Readonly<Record<string, (entry: string) => string>> = {
  "policy.allowedRecipients": normalizeRecipient,
  "policy.groupsWithoutConfirmation": normalizeRecipient,
};

/** Entries of the new list that were not in the old one, as written in the proposal, without repetition. */
function addedEntries(
  before: unknown,
  after: unknown[],
  normalize: (entry: string) => string = (entry) => entry,
  entryKey: (item: unknown) => string = String,
): string[] {
  const previous = new Set(asStringList(before, entryKey).map(normalize));
  const seen = new Set<string>();
  const added: string[] = [];
  for (const entry of asStringList(after, entryKey)) {
    const key = normalize(entry);
    if (previous.has(key) || seen.has(key)) continue;
    seen.add(key);
    added.push(entry);
  }
  return added;
}

// ---- classification table -------------------------------------------------

/**
 * Classification per leaf key. Lists, maps and scalar values are leaves (the comparator sees the whole
 * value). Keep aligned with the schemas: the exhaustiveness test fails if a key is missing or extra.
 */
export const KEY_CLASSIFICATION: Readonly<Record<string, Comparator>> = {
  // policy
  "policy.mode": modeComparator,
  "policy.dryRun": falseIsLooser,
  "policy.allowedRecipients": growIsLooser(normalizeRecipient),
  "policy.allowGroups": trueIsLooser,
  "policy.groupsWithoutConfirmation": growIsLooser(normalizeRecipient),
  "policy.rateLimits.perMinute": raiseIsLooser,
  "policy.rateLimits.perHour": raiseIsLooser,
  "policy.rateLimits.perDay": raiseIsLooser,
  "policy.rateLimits.perChatPerMinute": raiseIsLooser,
  "policy.rateLimits.interactionsPerMinute": raiseIsLooser,
  "policy.rateLimits.jitterMinMs": lowerIsLooser,
  "policy.rateLimits.jitterMaxMs": lowerIsLooser,
  "policy.mediaRoots": widenedRootsIsLooser,
  "policy.maxMediaBytes": raiseIsLooser,
  "policy.agentMayConfirmDrafts": trueIsLooser,
  "policy.humanGate": humanGateComparator,
  "policy.humanGateMacDialog": trueIsLooser,
  // Turning off the confirmation of every group send loosens; turning it on tightens (nothing goes out without the
  // owner's yes, even if the group waives the allowlist).
  "policy.groupSendConfirmation": offIsLooser,
  // assistant
  "assistant.enabled": trueIsLooser,
  "assistant.replyPrefix": neutral,
  "assistant.timezone": neutral,
  // `act` runs late messages on its own; `ask` only asks (strict).
  "assistant.lateMessages": (before, after) => {
    if (before === after) return "same";
    return after === "act" ? "looser" : "tighter";
  },
  "assistant.humanVoice.enabled": neutral,
  "assistant.humanVoice.delayMinMs": neutral,
  "assistant.humanVoice.delayMaxMs": neutral,
  "assistant.humanVoice.minGapSec": neutral,
  "assistant.humanVoice.coalesceWindowSec": neutral,
  "assistant.humanVoice.noRepeatWindowMin": neutral,
  "assistant.humanVoice.composingPresence": neutral,
  "assistant.humanVoice.dropPrefixOnNotices": trueIsLooser,
  "assistant.trigger.maxRequestAgeSec": raiseIsLooser,
  "assistant.trigger.acceptKinds": growIsLooser(),
  "assistant.trigger.coalesceWindowMs": neutral,
  "assistant.trigger.maxQueue": raiseIsLooser,
  "assistant.trigger.bareImageWaitMs": neutral,
  "assistant.runner.command": changedIsLooser,
  "assistant.runner.agentCommand": changedIsLooser,
  "assistant.runner.model": neutral,
  "assistant.runner.effort": neutral,
  "assistant.runner.fallbackModel": neutral,
  "assistant.runner.maxTurns": raiseIsLooser,
  "assistant.runner.maxBudgetUsdPerRun": nullableCapRaiseIsLooser,
  "assistant.runner.wallClockSec": raiseIsLooser,
  "assistant.runner.idleSec": raiseIsLooser,
  "assistant.runner.permissionMode": permissionModeComparator,
  "assistant.runner.workspaceDir": changedIsLooser,
  "assistant.runner.builtinTools": growIsLooser(),
  "assistant.runner.allowBash": trueIsLooser,
  "assistant.session.rotateAfterTurns": neutral,
  "assistant.session.rotateAfterIdleHours": neutral,
  // What a new session is told about the conversation before it: it never releases anything.
  "assistant.session.rotateAtContextPercent": neutral,
  "assistant.continuity.recentMessages": neutral,
  "assistant.continuity.maxSummaryChars": neutral,
  "assistant.continuity.inWhatsapp": neutral,
  // The content judge: turning it on lets third-party content the judge calls safe stop marking a turn (a loosening, asks
  // for the code). Every other key only sizes it, and any failure keeps the mark, so none of them releases anything.
  "assistant.taintJudge.enabled": trueIsLooser,
  "assistant.taintJudge.model": neutral,
  "assistant.taintJudge.effort": neutral,
  "assistant.taintJudge.timeoutSec": neutral,
  "assistant.taintJudge.maxConcurrent": neutral,
  "assistant.taintJudge.maxItemsPerTurn": neutral,
  "assistant.taintJudge.maxChars": neutral,
  "assistant.taintJudge.cacheMinutes": neutral,
  "assistant.taintJudge.cacheEntries": neutral,
  // The panel chat: turning it on opens a second way in to the assistant (a loosening, asks for the code). Larger
  // upload limits let bigger third-party files in, so raising them loosens; the fallback delay, the quota and its
  // warning only tune how the owner is reached or warned and are neutral.
  "assistant.webChannel.enabled": trueIsLooser,
  "assistant.webChannel.approvalFallbackSec": neutral,
  "assistant.webChannel.maxImageMb": raiseIsLooser,
  "assistant.webChannel.maxDocumentMb": raiseIsLooser,
  "assistant.webChannel.fileQuotaGb": neutral,
  "assistant.webChannel.fileWarnPercent": neutral,
  // Only fills the `/` menu with names and descriptions; it gives the assistant no new reach.
  "assistant.webChannel.skillDirs": neutral,
  "assistant.limits.runsPerHour": raiseIsLooser,
  "assistant.limits.dailyBudgetUsd": nullableCapRaiseIsLooser,
  "assistant.limits.repliesPerMinute": raiseIsLooser,
  "assistant.limits.circuitBreakerFailures": raiseIsLooser,
  // Alerts only warn (they never block or release anything): neutral, in any direction.
  "assistant.alerts.planUsagePercent": neutral,
  "assistant.alerts.dailyTurns": neutral,
  "assistant.backends": backendsComparator,
  "assistant.reply.maxPartChars": neutral,
  "assistant.reply.maxParts": neutral,
  "assistant.reply.typingIndicator": neutral,
  "assistant.approvals.ttlSec": raiseIsLooser,
  "assistant.approvals.ttlMinutes": approvalTtlMinutesComparator,
  "assistant.approvals.reviveWindowHours": raiseIsLooser,
  "assistant.approvals.reviveConfirmMinutes": raiseIsLooser,
  "assistant.approvals.preauthMinutes": raiseIsLooser,
  "assistant.approvals.reviveMaxTier": raiseTierLimitIsLooser,
  "assistant.approvals.reviveT3WithTotp": trueIsLooser,
  "assistant.approvals.plainReplyMaxTier": raiseTierLimitIsLooser,
  "assistant.approvals.reactionApprove": trueIsLooser,
  "assistant.approvals.codeLength": lowerIsLooser,
  "assistant.approvals.allowRunScope": trueIsLooser,
  "assistant.tiers.overrides": tierOverridesComparator,
  "assistant.memory.maxEntries": neutral,
  "assistant.memory.maxEntryChars": neutral,
  "assistant.memory.injectBudgetChars": neutral,
  "assistant.audio.enabled": trueIsLooser,
  "assistant.audio.maxSeconds": raiseIsLooser,
  "assistant.audio.maxBytes": raiseIsLooser,
  "assistant.audio.language": neutral,
  // Only the `wa doctor` display (an environment warning the owner already decided); it releases nothing.
  "assistant.doctor.acceptedWarnings": neutral,
  "assistant.audio.transcriber.kind": neutral,
  "assistant.audio.transcriber.command": changedIsLooser,
  "assistant.audio.transcriber.model": neutral,
  "assistant.audio.transcriber.timeoutSec": neutral,
  // Changing the backend or model is neutral (closed list); an executable or model-folder path changes what
  // runs, so it is looser, like `transcriber.command`.
  "assistant.audio.transcriber.fallback": neutral,
  "assistant.audio.transcriber.whisperCpp.command": changedIsLooser,
  "assistant.audio.transcriber.whisperCpp.model": neutral,
  "assistant.audio.transcriber.whisperCpp.modelDir": changedIsLooser,
  "assistant.audio.transcriber.whisperCpp.timeoutSec": neutral,
  "assistant.audio.tempo": neutral,
  "assistant.audio.echoTranscript": neutral,
  // Turning on the correction lets model text (a run without tools, with only the owner's data) become the body
  // of the voice turn; that is looser. The deadline is neutral (once expired, the raw transcript stays).
  "assistant.audio.correction.enabled": trueIsLooser,
  "assistant.audio.correction.timeoutSec": neutral,
  "assistant.audio.correction.model": neutral,
  "assistant.audio.correction.effort": neutral,
  // The voice vocabulary carries terms taken from the recent chat (including third-party text, already reduced
  // to short terms) to Whisper and to the corrector; turning it on is looser.
  "assistant.audio.vocabulary.enabled": trueIsLooser,
  // Audio replies. Turning on is looser; a different Python, model cache or reference clip changes what runs
  // (like the transcriber paths); raising the text and duration caps loosens. Model (closed list), voice, speed
  // and the rest are neutral.
  "assistant.tts.enabled": trueIsLooser,
  "assistant.tts.engine": neutral,
  "assistant.tts.fallback": neutral,
  "assistant.tts.piper.python": changedIsLooser,
  "assistant.tts.piper.modelDir": changedIsLooser,
  "assistant.tts.piper.model": neutral,
  "assistant.tts.piper.speed": neutral,
  "assistant.tts.piper.sentenceSilence": neutral,
  "assistant.tts.piper.timeoutSec": neutral,
  "assistant.tts.mlxAudio.python": changedIsLooser,
  "assistant.tts.mlxAudio.hfHome": changedIsLooser,
  "assistant.tts.mlxAudio.model": neutral,
  "assistant.tts.mlxAudio.voice": neutral,
  "assistant.tts.mlxAudio.langCode": neutral,
  "assistant.tts.mlxAudio.speed": neutral,
  "assistant.tts.mlxAudio.instruct": neutral,
  "assistant.tts.mlxAudio.refAudio": changedIsLooser,
  "assistant.tts.mlxAudio.timeoutSec": neutral,
  "assistant.tts.say.voice": neutral,
  "assistant.tts.say.rate": neutral,
  "assistant.tts.maxChars": raiseIsLooser,
  "assistant.tts.maxPartSeconds": neutral,
  "assistant.tts.maxTotalSeconds": raiseIsLooser,
  "assistant.tts.bitrateKbps": neutral,
  "assistant.sessions.roots": sessionRootsComparator,
  "assistant.sessions.denyPatterns": shrinkIsLooser,
  "assistant.sessions.activeWindowSec": lowerIsLooser,
  "assistant.sessions.delegatedMode": delegatedModeComparator,
  "assistant.sessions.mcpAccess": trueIsLooser,
  "assistant.sessions.maxTurnsPerRun": raiseIsLooser,
  "assistant.sessions.stuckNoticeMin": neutral,
  "assistant.sessions.whenLive": whenLiveComparator,
  "assistant.sessions.browser.enabled": trueIsLooser,
  "assistant.sessions.browser.executablePath": changedIsLooser,
  "assistant.sessions.browser.retentionDays": neutral,
  "assistant.sessions.browser.maxOutputMb": neutral,
  // Changes where the sessions created by the assistant run and write (read and written outside `roots`).
  "assistant.sessions.workDir": changedIsLooser,
  // The daemon executes this program to read Teams.
  "assistant.watch.teamsCommand": changedIsLooser,
  "assistant.notify.enabled": trueIsLooser,
  "assistant.notify.wake": notifyWakeComparator,
  "assistant.notify.progressEnabled": trueIsLooser,
  "assistant.notify.maxDepth": raiseIsLooser,
  "assistant.notify.maxWakesPerHour": raiseIsLooser,
  "assistant.notify.wakeFallbackSec": neutral,
  "assistant.notify.questionTtlHours": neutral,
  // Temporary secret link: a host added to the list, a longer lifetime or a longer text loosens.
  "assistant.notify.secretLink.enabled": trueIsLooser,
  "assistant.notify.secretLink.allowedHosts": growIsLooser((entry) => entry.trim().toLowerCase()),
  "assistant.notify.secretLink.defaultTtlSec": raiseIsLooser,
  "assistant.notify.secretLink.maxTtlSec": raiseIsLooser,
  "assistant.notify.secretLink.maxChars": raiseIsLooser,
  "assistant.notify.secretLink.perSessionPerHour": raiseIsLooser,
  "assistant.notify.secretLink.globalPerHour": raiseIsLooser,
  "assistant.restart.enabled": trueIsLooser,
  "assistant.restart.launchdLabel": changedIsLooser,
  "assistant.restart.markerMaxAgeMin": raiseIsLooser,
  "assistant.restart.minIntervalMin": lowerIsLooser,
  "assistant.inbox.enabled": trueIsLooser,
  "assistant.inbox.maxPerHour": raiseIsLooser,
  "assistant.inbox.retentionDays": neutral,
  "assistant.inbox.messageTtlHours": raiseIsLooser,
  "assistant.inbox.maintenanceSession": neutral,
  "assistant.inbox.readCheckMinutes": neutral,
  "assistant.inbox.wakeSessions": trueIsLooser,
  "assistant.inbox.wakeObserveMs": neutral,
  // Each extra session (or `*`) the daemon may open in VSCode loosens; so does the windowless fallback.
  "assistant.inbox.openSessions": growIsLooser((entry) => entry.toLowerCase()),
  "assistant.inbox.openWaitSec": neutral,
  "assistant.inbox.openFallbackResume": trueIsLooser,
  // A new or re-enabled group, an extra sender, context file or routine, or a higher reply cap loosens;
  // removing or restricting tightens. The dialog receives one summary per group (`added`, one JSON per group).
  "assistant.groups": compareGroups,
  // Cursor session control
  "assistant.cursorSessions.enabled": trueIsLooser,
  "assistant.cursorSessions.projectsRoots": growIsLooser((entry) => entry),
  "assistant.cursorSessions.agentCommand": changedIsLooser,
  "assistant.cursorSessions.defaultForce": trueIsLooser,
  "assistant.cursorSessions.maxConcurrent": raiseIsLooser,
  // Cap on the chat bypass deadline: raising or removing (`null`) the cap loosens; lowering is free.
  "assistant.unlock.maxExpiryMinutes": nullableCapRaiseIsLooser,
};

// ---- leaf enumeration ----------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Leaf paths of a configuration object. Non-empty objects descend; empty ones, lists, maps
 * (like `tiers.overrides`) and scalars are leaves. Callers pass objects filled in from the defaults.
 */
export function leafPaths(
  value: unknown,
  prefix: string,
  isLeaf: (path: string) => boolean = () => false,
): string[] {
  if (isLeaf(prefix) || !isPlainObject(value) || Object.keys(value).length === 0) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => leafPaths(child, `${prefix}.${key}`, isLeaf));
}

function valueAt(root: unknown, path: string, rootName: string): unknown {
  let current: unknown = root;
  for (const part of path.slice(rootName.length + 1).split(".")) {
    if (!isPlainObject(current)) return undefined;
    current = current[part];
  }
  return current;
}

function describeValue(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const clean = [...(text ?? "undefined")].map((ch) => (isControlChar(ch) ? " " : ch)).join("");
  return clean.length > 120 ? `${clean.slice(0, 117)}...` : clean;
}

/**
 * Compares two effective configurations. A key without a classification is treated as looser if it changed
 * (fail closed), besides the exhaustiveness test preventing that from reaching production.
 */
export function diffConfigs(
  before: EffectiveConfig,
  after: EffectiveConfig,
  options: DiffOptions = {},
): ConfigDiff {
  const classified = (path: string): boolean => path in KEY_CLASSIFICATION;
  const paths = new Set([
    ...leafPaths(before.policy, "policy", classified),
    ...leafPaths(after.policy, "policy", classified),
    ...leafPaths(before.assistant, "assistant", classified),
    ...leafPaths(after.assistant, "assistant", classified),
    ...Object.keys(KEY_CLASSIFICATION),
  ]);
  const changes: ConfigChange[] = [];
  for (const path of [...paths].sort()) {
    const rootName = path.startsWith("policy.") ? "policy" : "assistant";
    const rootBefore = rootName === "policy" ? before.policy : before.assistant;
    const rootAfter = rootName === "policy" ? after.policy : after.assistant;
    const b = valueAt(rootBefore, path, rootName);
    const a = valueAt(rootAfter, path, rootName);
    const comparator = KEY_CLASSIFICATION[path];
    const verdict: Verdict = comparator
      ? comparator(b, a, options)
      : JSON.stringify(b) === JSON.stringify(a)
        ? "same"
        : "looser";
    if (verdict === "looser" || verdict === "tighter") {
      const change: ConfigChange = {
        path,
        direction: verdict,
        before: describeValue(b),
        after: describeValue(a),
      };
      if (Array.isArray(a) && (Array.isArray(b) || b === undefined)) {
        const added =
          path === GROUPS_PATH
            ? groupGrants(b, a).map((summary) => JSON.stringify(summary))
            : addedEntries(b, a, LIST_NORMALIZERS[path], LIST_ENTRY_KEYS[path]);
        if (added.length > 0) change.added = added;
      }
      changes.push(change);
    }
  }
  const looser = changes.filter((change) => change.direction === "looser");
  const tighter = changes.filter((change) => change.direction === "tighter");
  return { changes, looser, tighter, requiresGate: looser.length > 0 };
}
