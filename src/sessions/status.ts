/**
 * Live STATUS of a Claude Code session, read-only (tool `wa_sessions_status`). Answers "what is that running
 * session doing?" from files the client already writes: the main transcript (orchestrator), the sibling
 * `<sessionId>/subagents/agent-*.jsonl` (+ `.meta.json`) files and the client registry. Nothing is written.
 *
 * Layout facts (observed on a Claude Code 2.1.x install by listing names and JSON KEYS only):
 * - main transcript `<projects>/<slug>/<sessionId>.jsonl`; subagents `<sessionId>/subagents/agent-<id>.jsonl`
 *   with `isSidechain: true` entries and a sibling `agent-<id>.meta.json` holding `description`, `agentType`,
 *   `toolUseId` (the parent's Agent tool_use id) and `finished` (true when done, absent or null otherwise);
 * - the orchestrator's subagent launch tool is named `Agent` (`Task` in older versions: [unverified]);
 * - assistant entries carry `message.stop_reason` (`end_turn` on a final message, `tool_use` mid-turn);
 * - registry `<claudeDir>/sessions/<pid>.json` has `sessionId`, `pid`, `status` (`idle` seen; `busy` is the
 *   owner's description: [unverified] here), `updatedAt`/`statusUpdatedAt`, `entrypoint`.
 *
 * Everything here is BEST EFFORT. Subagent state is a heuristic (see `classifySubagent`), a pending tool call
 * may be an interrupted one, and tail-only reads give lower bounds. The model must say so.
 *
 * Safety: scope and deny rules are the catalog/scope ones (cwd recorded in the transcript), text is redacted
 * and wrapped as untrusted exactly like `wa_sessions_read`, files are read through `scanJsonl` (tail only,
 * byte, line and time budgets), only regular files are followed (no symlinks), and tool names (not inputs or
 * outputs) are the only tool data that leaves.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { truncationMarker } from "../core/text.js";
import { SessionsError } from "./errors.js";
import type { SessionIndexRecord } from "./index-store.js";
import { type JsonlEntry, scanJsonl } from "./jsonl-reader.js";
import type { LivenessDetector, LivenessReason, LivenessState } from "./liveness.js";
import { sanitizeInline, sanitizeText, truncateChars, wrapUntrusted } from "./output.js";
import type { Redactor } from "./redact.js";
import { absorbEntry, emptyMeta, entryTime, extractTurn } from "./transcript.js";

// ---- public types -----------------------------------------------------------------

export const SUBAGENT_STATES = ["running", "finished", "unknown"] as const;
export type SubagentState = (typeof SUBAGENT_STATES)[number];

export const SUBAGENT_STATE_REASONS = [
  "meta_finished",
  "final_message",
  "recent_write",
  "parent_waiting",
  "parent_result",
  "no_signal",
] as const;
export type SubagentStateReason = (typeof SUBAGENT_STATE_REASONS)[number];

export const REGISTRY_STATUSES = ["busy", "idle", "other", "none"] as const;
export type RegistryStatus = (typeof REGISTRY_STATUSES)[number];

export const ORCHESTRATOR_PHASES = [
  "waiting_for_subagent",
  "running_tool",
  "background_subagents_running",
  "no_pending_tool",
] as const;
export type OrchestratorPhase = (typeof ORCHESTRATOR_PHASES)[number];

export const OVERALL_STATES = ["working", "waiting_on_subagents", "idle", "not_live", "unknown"] as const;
export type OverallState = (typeof OVERALL_STATES)[number];

/** Tools of the orchestrator that launch a subagent. */
export const SUBAGENT_TOOL_NAMES: readonly string[] = ["Agent", "Task"];

export interface StatusLimits {
  mainTailBytes: number;
  subTailBytes: number;
  subHeadBytes: number;
  maxLineBytes: number;
  /** Time budget of each file scan (ms). */
  scanMaxMs: number;
  /** Most subagent files scanned (newest first); the rest are only counted. */
  maxSubagentsScanned: number;
  /** Most subagents listed in the result (running first). */
  maxSubagentsShown: number;
  assistantExcerptChars: number;
  promptExcerptChars: number;
  labelChars: number;
  /** A subagent file written within this window counts as running. */
  runningWindowMs: number;
  concurrency: number;
}

/** How to read the whole text of a truncated session status. */
export const STATUS_READ_REST =
  "read the full turns with wa_sessions_read (lastTurns: 1 brings the latest report whole)";

export const DEFAULT_STATUS_LIMITS: StatusLimits = {
  mainTailBytes: 512 * 1024,
  subTailBytes: 192 * 1024,
  subHeadBytes: 64 * 1024,
  maxLineBytes: 4 * 1024 * 1024,
  scanMaxMs: 1500,
  maxSubagentsScanned: 40,
  maxSubagentsShown: 12,
  assistantExcerptChars: 600,
  promptExcerptChars: 300,
  labelChars: 100,
  runningWindowMs: 120_000,
  concurrency: 4,
};

export interface ToolRef {
  name: string;
  ageMs: number | null;
}

export interface SubagentStatus {
  id: string;
  /** Untrusted-wrapped short label (description, else first prompt); null when unavailable. */
  label: string | null;
  labelSource: "description" | "first_prompt" | "none";
  state: SubagentState;
  stateReason: SubagentStateReason;
  lastActivityAtMs: number | null;
  lastActivityAgeMs: number | null;
  toolCalls: number;
  /** True when the file is bigger than the scanned tail: `toolCalls` is a lower bound. */
  toolCallsIsLowerBound: boolean;
  lastTool: ToolRef | null;
}

export interface SessionStatus {
  sessionId: string;
  generatedAtMs: number;
  liveness: { state: LivenessState; reasons: LivenessReason[] };
  registry: {
    status: RegistryStatus;
    /** null when there is no registry entry for the session. */
    pidAlive: boolean | null;
    updatedAtMs: number | null;
    entrypoint: string | null;
  };
  activity: {
    /** Latest of the main transcript and the subagent files. */
    lastActivityAtMs: number | null;
    lastActivityAgeMs: number | null;
    mainTranscriptMtimeMs: number | null;
    mainLastEntryAtMs: number | null;
    mainLastEntryAgeMs: number | null;
  };
  orchestrator: {
    phase: OrchestratorPhase;
    /** Newest tool call without a matching tool_result in the scanned tail (name and age only). */
    pendingTool: (ToolRef & { isSubagentLaunch: boolean }) | null;
    pendingSubagentCalls: number;
    lastTool: ToolRef | null;
    /** Untrusted-wrapped, redacted, bounded. */
    lastAssistantText: string | null;
    lastUserPrompt: string | null;
  };
  subagents: {
    /** Always true: state is inferred from files, never reported by the client. */
    stateIsHeuristic: true;
    total: number;
    running: number;
    finished: number;
    unknown: number;
    /** Files found but not scanned (over `maxSubagentsScanned`). */
    notScanned: number;
    items: SubagentStatus[];
  };
  limits: {
    mainTailTruncated: boolean;
    subagentsOmitted: number;
    scanTimeCut: boolean;
  };
}

// ---- ports -------------------------------------------------------------------------

export interface RegistryInfo {
  status: RegistryStatus;
  pid: number;
  pidAlive: boolean;
  updatedAtMs: number | null;
  entrypoint: string | null;
}

export interface SubagentFile {
  agentId: string;
  path: string;
  metaPath: string;
}

export interface SubagentMeta {
  description: string | null;
  toolUseId: string | null;
  finished: boolean | null;
}

export interface FileInfo {
  mtimeMs: number;
  sizeBytes: number;
}

/** Thin file-system port; tests use the real adapter on temp dirs (never the real `~/.claude`). */
export interface StatusFiles {
  stat(file: string): Promise<FileInfo | null>;
  listSubagents(sessionPath: string): Promise<SubagentFile[]>;
  readMeta(file: string): Promise<SubagentMeta | null>;
  registry(sessionId: string): Promise<RegistryInfo | null>;
  /** Scans the last `bytes` of a file; entries go to `onEntry` (bounded by the budgets). */
  scanTail(
    file: string,
    sizeBytes: number,
    opts: { bytes: number; maxMs: number; maxLineBytes: number },
    onEntry: (entry: JsonlEntry) => void,
  ): Promise<{ stoppedByBudget: boolean }>;
  scanHead(
    file: string,
    opts: { bytes: number; maxMs: number; maxLineBytes: number },
    onEntry: (entry: JsonlEntry) => boolean | undefined,
  ): Promise<void>;
}

export interface StatusPorts {
  catalog: { locate(rawId: string): Promise<{ record: SessionIndexRecord }> };
  scope: { allowsRead(cwd: string | null): Promise<boolean> };
  redact: Redactor;
  liveness: Pick<LivenessDetector, "check">;
  files: StatusFiles;
  limits?: Partial<StatusLimits>;
}

export type GetSessionStatusInput = { sessionId: string; now: number } & StatusPorts;

// ---- digest of a transcript ----------------------------------------------------------

const MAX_TRACKED_TOOLS = 2000;

interface ToolUse {
  name: string;
  atMs: number | null;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Tool names come from an untrusted file: keep a safe charset and a short length. */
export function cleanToolName(name: string): string {
  return sanitizeInline(name, 64).replace(/[^A-Za-z0-9_.:-]/g, "_");
}

/** What a bounded tail of a transcript tells; pure, fed entry by entry. */
export class TranscriptDigest {
  entries = 0;
  lastEntryAtMs: number | null = null;
  lastAssistantText: string | null = null;
  /** The last assistant entry seen ended its turn (`stop_reason: end_turn`). */
  lastAssistantEndedTurn = false;
  toolCalls = 0;
  lastTool: ToolUse | null = null;
  readonly toolUses = new Map<string, ToolUse>();
  readonly resolved = new Set<string>();
  readonly meta = emptyMeta();

  constructor(private readonly opts: { dropSidechain: boolean }) {}

  absorb(entry: JsonlEntry): void {
    if (this.opts.dropSidechain && entry.isSidechain === true) return;
    if (entry.type !== "user" && entry.type !== "assistant") return;
    this.entries += 1;
    const at = entryTime(entry);
    if (at !== null && (this.lastEntryAtMs === null || at > this.lastEntryAtMs)) this.lastEntryAtMs = at;
    // Subagent files mark every entry as sidechain; `extractTurn` would drop them, so normalise the flag.
    const normalised = entry.isSidechain === true ? { ...entry, isSidechain: false } : entry;
    if (entry.type === "user") absorbEntry(this.meta, normalised, true);
    const message = asRecord(entry.message);
    const content = message?.content;
    if (Array.isArray(content)) {
      for (const b of content) {
        const block = asRecord(b);
        if (!block) continue;
        if (entry.type === "assistant" && block.type === "tool_use" && typeof block.name === "string") {
          this.toolCalls += 1;
          const use: ToolUse = { name: block.name, atMs: at };
          this.lastTool = use;
          if (typeof block.id === "string" && this.toolUses.size < MAX_TRACKED_TOOLS) {
            this.toolUses.set(block.id, use);
          }
        } else if (
          entry.type === "user" &&
          block.type === "tool_result" &&
          typeof block.tool_use_id === "string"
        ) {
          this.resolved.add(block.tool_use_id);
        }
      }
    }
    if (entry.type === "assistant") {
      this.lastAssistantEndedTurn = message?.stop_reason === "end_turn";
      const turn = extractTurn(normalised, false);
      if (turn) this.lastAssistantText = turn.text;
    }
  }

  /** Tool calls in the scanned window with no matching result, oldest first. */
  pending(): ToolUse[] {
    const out: ToolUse[] = [];
    for (const [id, use] of this.toolUses) if (!this.resolved.has(id)) out.push(use);
    return out;
  }

  parentResult(toolUseId: string | null): "matched" | "unmatched" | "unknown" {
    if (toolUseId === null) return "unknown";
    if (this.resolved.has(toolUseId)) return "matched";
    return this.toolUses.has(toolUseId) ? "unmatched" : "unknown";
  }
}

// ---- heuristics ------------------------------------------------------------------------

export interface SubagentSignals {
  metaFinished: boolean | null;
  parentResult: "matched" | "unmatched" | "unknown";
  /** The last assistant entry of the subagent ended its turn. */
  endedTurn: boolean;
  ageMs: number | null;
  runningWindowMs: number;
}

/**
 * Heuristic, in this order: the `finished` flag of the meta file; a last assistant entry with
 * `stop_reason: end_turn`; a recent write (running); the parent still waiting for the call's result
 * (running); a matched result in the parent (finished: for a background launch the result comes at launch
 * time, so a stale file is the only other evidence); otherwise unknown.
 */
export function classifySubagent(s: SubagentSignals): { state: SubagentState; reason: SubagentStateReason } {
  if (s.metaFinished === true) return { state: "finished", reason: "meta_finished" };
  if (s.endedTurn) return { state: "finished", reason: "final_message" };
  if (s.ageMs !== null && s.ageMs < s.runningWindowMs) return { state: "running", reason: "recent_write" };
  if (s.parentResult === "unmatched") return { state: "running", reason: "parent_waiting" };
  if (s.parentResult === "matched") return { state: "finished", reason: "parent_result" };
  return { state: "unknown", reason: "no_signal" };
}

const ageOf = (now: number, at: number | null): number | null => (at === null ? null : Math.max(0, now - at));

// ---- main entry --------------------------------------------------------------------------

export async function getSessionStatus(input: GetSessionStatusInput): Promise<SessionStatus> {
  const { now, catalog, scope, redact, liveness, files } = input;
  const limits: StatusLimits = { ...DEFAULT_STATUS_LIMITS, ...input.limits };

  const { record } = await catalog.locate(input.sessionId);
  if (record.hidden || record.kind === "assistant") {
    throw new SessionsError("SESSION_NOT_FOUND", "session not found");
  }
  if (!(await scope.allowsRead(record.cwd))) {
    throw new SessionsError("SESSION_OUT_OF_SCOPE", "the session is outside the configured scope");
  }
  const sessionId = record.sessionId;
  const wrap = (text: string, maxChars: number): string | null => {
    const clean = sanitizeText(redact(text).text).trim();
    if (clean === "") return null;
    const cut = truncateChars(clean, maxChars);
    // A truncated excerpt carries an explicit marker with its size and the way to read everything.
    const body = cut.truncated
      ? `${cut.text}\n${truncationMarker([...cut.text].length, [...clean].length, STATUS_READ_REST)}`
      : cut.text;
    return wrapUntrusted(body, { sessionId });
  };
  const wrapInline = (text: string, maxChars: number): string | null => {
    const clean = sanitizeInline(redact(text).text, maxChars);
    return clean === "" ? null : wrapUntrusted(clean, { sessionId });
  };

  let scanTimeCut = false;
  const main = new TranscriptDigest({ dropSidechain: true });
  const mainInfo = await files.stat(record.path);
  let mainTailTruncated = false;
  if (mainInfo) {
    const r = await files
      .scanTail(
        record.path,
        mainInfo.sizeBytes,
        { bytes: limits.mainTailBytes, maxMs: limits.scanMaxMs, maxLineBytes: limits.maxLineBytes },
        (e) => main.absorb(e),
      )
      .catch(() => ({ stoppedByBudget: false }));
    scanTimeCut ||= r.stoppedByBudget;
    mainTailTruncated = mainInfo.sizeBytes > limits.mainTailBytes;
  }

  // Subagents, newest first; classify the first `maxSubagentsScanned`.
  const listed = await files.listSubagents(record.path).catch((): SubagentFile[] => []);
  const withInfo = (
    await Promise.all(listed.map(async (f) => ({ f, info: await files.stat(f.path).catch(() => null) })))
  )
    .filter((x): x is { f: SubagentFile; info: FileInfo } => x.info !== null)
    .sort((a, b) => b.info.mtimeMs - a.info.mtimeMs || a.f.agentId.localeCompare(b.f.agentId));
  const toScan = withInfo.slice(0, limits.maxSubagentsScanned);

  const scanOne = async ({ f, info }: { f: SubagentFile; info: FileInfo }): Promise<SubagentStatus> => {
    const meta = await files.readMeta(f.metaPath).catch(() => null);
    const digest = new TranscriptDigest({ dropSidechain: false });
    const tail = await files
      .scanTail(
        f.path,
        info.sizeBytes,
        { bytes: limits.subTailBytes, maxMs: limits.scanMaxMs, maxLineBytes: limits.maxLineBytes },
        (e) => digest.absorb(e),
      )
      .catch(() => ({ stoppedByBudget: false }));
    scanTimeCut ||= tail.stoppedByBudget;
    let label: string | null = null;
    let labelSource: SubagentStatus["labelSource"] = "none";
    if (meta?.description) {
      label = wrapInline(meta.description, limits.labelChars);
      if (label) labelSource = "description";
    }
    if (!label) {
      const head = emptyMeta();
      await files
        .scanHead(
          f.path,
          { bytes: limits.subHeadBytes, maxMs: limits.scanMaxMs, maxLineBytes: limits.maxLineBytes },
          (e) => {
            if (e.type === "user") absorbEntry(head, { ...e, isSidechain: false }, false);
            return head.firstPrompt === null;
          },
        )
        .catch(() => undefined);
      if (head.firstPrompt) {
        label = wrapInline(head.firstPrompt, limits.labelChars);
        if (label) labelSource = "first_prompt";
      }
    }
    const lastAt = digest.lastEntryAtMs ?? info.mtimeMs;
    const verdict = classifySubagent({
      metaFinished: meta?.finished ?? null,
      parentResult: main.parentResult(meta?.toolUseId ?? null),
      endedTurn: digest.lastAssistantEndedTurn,
      ageMs: ageOf(now, Math.max(lastAt, info.mtimeMs)),
      runningWindowMs: limits.runningWindowMs,
    });
    return {
      id: f.agentId,
      label,
      labelSource,
      state: verdict.state,
      stateReason: verdict.reason,
      lastActivityAtMs: Math.max(lastAt, info.mtimeMs),
      lastActivityAgeMs: ageOf(now, Math.max(lastAt, info.mtimeMs)),
      toolCalls: digest.toolCalls,
      toolCallsIsLowerBound: info.sizeBytes > limits.subTailBytes,
      lastTool: digest.lastTool
        ? { name: cleanToolName(digest.lastTool.name), ageMs: ageOf(now, digest.lastTool.atMs) }
        : null,
    };
  };

  const scanned: SubagentStatus[] = new Array(toScan.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      const item = toScan[i];
      if (!item) return;
      scanned[i] = await scanOne(item).catch(
        (): SubagentStatus => ({
          id: item.f.agentId,
          label: null,
          labelSource: "none",
          state: "unknown",
          stateReason: "no_signal",
          lastActivityAtMs: item.info.mtimeMs,
          lastActivityAgeMs: ageOf(now, item.info.mtimeMs),
          toolCalls: 0,
          toolCallsIsLowerBound: true,
          lastTool: null,
        }),
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(limits.concurrency, toScan.length) }, worker));

  const count = (s: SubagentState): number => scanned.filter((x) => x.state === s).length;
  const rank: Record<SubagentState, number> = { running: 0, unknown: 1, finished: 2 };
  const shown = [...scanned]
    .sort(
      (a, b) =>
        rank[a.state] - rank[b.state] ||
        (b.lastActivityAtMs ?? 0) - (a.lastActivityAtMs ?? 0) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, limits.maxSubagentsShown);

  // Registry and liveness.
  const reg = await files.registry(sessionId).catch(() => null);
  const live = await liveness
    .check({ sessionId, path: record.path, cwds: record.cwd ? [record.cwd] : [] })
    .catch((): { state: LivenessState; reasons: LivenessReason[] } => ({
      state: "unknown",
      reasons: ["registry_unavailable"],
    }));

  // Orchestrator.
  const pending = main.pending();
  const pendingLaunches = pending.filter((p) => SUBAGENT_TOOL_NAMES.includes(p.name));
  const newestPending = pending.length > 0 ? (pending[pending.length - 1] as ToolUse) : null;
  const running = count("running");
  const phase: OrchestratorPhase =
    pendingLaunches.length > 0
      ? "waiting_for_subagent"
      : newestPending
        ? "running_tool"
        : running > 0
          ? "background_subagents_running"
          : "no_pending_tool";

  const subActivity = scanned.map((s) => s.lastActivityAtMs ?? 0);
  const lastActivityAtMs = Math.max(mainInfo?.mtimeMs ?? 0, main.lastEntryAtMs ?? 0, ...subActivity);
  const lastAt = lastActivityAtMs > 0 ? lastActivityAtMs : null;

  return {
    sessionId,
    generatedAtMs: now,
    liveness: { state: live.state, reasons: live.reasons },
    registry: {
      status: reg ? (reg.pidAlive ? reg.status : "other") : "none",
      pidAlive: reg ? reg.pidAlive : null,
      updatedAtMs: reg?.updatedAtMs ?? null,
      entrypoint: reg?.entrypoint ? sanitizeInline(reg.entrypoint, 40) : null,
    },
    activity: {
      lastActivityAtMs: lastAt,
      lastActivityAgeMs: ageOf(now, lastAt),
      mainTranscriptMtimeMs: mainInfo?.mtimeMs ?? null,
      mainLastEntryAtMs: main.lastEntryAtMs,
      mainLastEntryAgeMs: ageOf(now, main.lastEntryAtMs),
    },
    orchestrator: {
      phase,
      pendingTool: newestPending
        ? {
            name: cleanToolName(newestPending.name),
            ageMs: ageOf(now, newestPending.atMs),
            isSubagentLaunch: SUBAGENT_TOOL_NAMES.includes(newestPending.name),
          }
        : null,
      pendingSubagentCalls: pendingLaunches.length,
      lastTool: main.lastTool
        ? { name: cleanToolName(main.lastTool.name), ageMs: ageOf(now, main.lastTool.atMs) }
        : null,
      lastAssistantText: main.lastAssistantText
        ? wrap(main.lastAssistantText, limits.assistantExcerptChars)
        : null,
      lastUserPrompt: main.meta.lastPrompt ? wrap(main.meta.lastPrompt, limits.promptExcerptChars) : null,
    },
    subagents: {
      stateIsHeuristic: true,
      total: withInfo.length,
      running,
      finished: count("finished"),
      unknown: count("unknown"),
      notScanned: withInfo.length - toScan.length,
      items: shown,
    },
    limits: {
      mainTailTruncated,
      subagentsOmitted: Math.max(0, scanned.length - shown.length),
      scanTimeCut,
    },
  };
}

// ---- plain-data summary (wording belongs to the assistant model) ----------------------------

export interface AgeValue {
  value: number;
  unit: "s" | "min" | "h" | "d";
}

export function toAge(ms: number | null): AgeValue | null {
  if (ms === null) return null;
  const s = Math.floor(ms / 1000);
  if (s < 90) return { value: s, unit: "s" };
  if (s < 90 * 60) return { value: Math.round(s / 60), unit: "min" };
  if (s < 36 * 3600) return { value: Math.round(s / 3600), unit: "h" };
  return { value: Math.round(s / 86400), unit: "d" };
}

export interface StatusSummary {
  overall: OverallState;
  liveness: LivenessState;
  registryStatus: RegistryStatus;
  phase: OrchestratorPhase;
  subagents: { running: number; finished: number; unknown: number; total: number };
  lastActivityAge: AgeValue | null;
  oldestRunningSubagentAge: AgeValue | null;
  pendingToolName: string | null;
  /** Caveats the answer must keep (enumerators; the assistant words them). */
  caveats: ("subagent_state_is_heuristic" | "tail_only" | "scan_time_cut" | "subagents_not_all_shown")[];
}

const WORKING_WINDOW_MS = 60_000;

export function renderStatusSummary(s: SessionStatus): StatusSummary {
  const waiting = s.orchestrator.phase === "waiting_for_subagent" || s.subagents.running > 0;
  let overall: OverallState;
  if (s.liveness.state === "not_live") overall = "not_live";
  else if (waiting) overall = "waiting_on_subagents";
  else if (
    s.registry.status === "busy" ||
    (s.activity.mainLastEntryAgeMs !== null && s.activity.mainLastEntryAgeMs < WORKING_WINDOW_MS)
  ) {
    overall = "working";
  } else if (s.registry.status === "idle") overall = "idle";
  else overall = "unknown";

  const runningAges = s.subagents.items
    .filter((i) => i.state === "running")
    .map((i) => i.lastActivityAgeMs)
    .filter((a): a is number => a !== null);
  const caveats: StatusSummary["caveats"] = [];
  if (s.subagents.total > 0) caveats.push("subagent_state_is_heuristic");
  if (s.limits.mainTailTruncated) caveats.push("tail_only");
  if (s.limits.scanTimeCut) caveats.push("scan_time_cut");
  if (s.limits.subagentsOmitted > 0 || s.subagents.notScanned > 0) caveats.push("subagents_not_all_shown");
  return {
    overall,
    liveness: s.liveness.state,
    registryStatus: s.registry.status,
    phase: s.orchestrator.phase,
    subagents: {
      running: s.subagents.running,
      finished: s.subagents.finished,
      unknown: s.subagents.unknown,
      total: s.subagents.total,
    },
    lastActivityAge: toAge(s.activity.lastActivityAgeMs),
    // Longest running = the one quiet for the longest (largest age).
    oldestRunningSubagentAge: toAge(runningAges.length > 0 ? Math.max(...runningAges) : null),
    pendingToolName: s.orchestrator.pendingTool?.name ?? null,
    caveats,
  };
}

// ---- thin fs adapter ---------------------------------------------------------------------------

const MAX_META_BYTES = 64 * 1024;
const MAX_REGISTRY_FILES = 500;
const MAX_REGISTRY_FILE_BYTES = 64 * 1024;
const AGENT_FILE = /^agent-([A-Za-z0-9]{1,64})\.jsonl$/;

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface FsStatusFilesOptions {
  /** `<claudeDir>/sessions`, the client registry. */
  registryDir: string;
  pidAlive?: (pid: number) => boolean;
}

export function createFsStatusFiles(opts: FsStatusFilesOptions): StatusFiles {
  const alive = opts.pidAlive ?? defaultPidAlive;
  return {
    async stat(file) {
      try {
        const st = await stat(file);
        return st.isFile() ? { mtimeMs: Math.floor(st.mtimeMs), sizeBytes: st.size } : null;
      } catch {
        return null;
      }
    },
    async listSubagents(sessionPath) {
      const dir = path.join(sessionPath.replace(/\.jsonl$/, ""), "subagents");
      let entries: import("node:fs").Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return [];
      }
      const out: SubagentFile[] = [];
      for (const e of entries) {
        if (!e.isFile()) continue; // symlinks and directories are never followed
        const m = AGENT_FILE.exec(e.name);
        if (!m) continue;
        const agentId = m[1] as string;
        out.push({
          agentId,
          path: path.join(dir, e.name),
          metaPath: path.join(dir, `agent-${agentId}.meta.json`),
        });
      }
      return out;
    },
    async readMeta(file) {
      try {
        const st = await stat(file);
        if (!st.isFile() || st.size > MAX_META_BYTES) return null;
        const raw = asRecord(JSON.parse(await readFile(file, "utf8")));
        if (!raw) return null;
        return {
          description: typeof raw.description === "string" ? raw.description : null,
          toolUseId: typeof raw.toolUseId === "string" ? raw.toolUseId : null,
          finished: typeof raw.finished === "boolean" ? raw.finished : null,
        };
      } catch {
        return null;
      }
    },
    async registry(sessionId) {
      let names: string[];
      try {
        names = (await readdir(opts.registryDir))
          .filter((n) => n.endsWith(".json"))
          .slice(0, MAX_REGISTRY_FILES);
      } catch {
        return null;
      }
      let best: RegistryInfo | null = null;
      for (const name of names) {
        try {
          const file = path.join(opts.registryDir, name);
          const st = await stat(file);
          if (!st.isFile() || st.size > MAX_REGISTRY_FILE_BYTES) continue;
          const raw = asRecord(JSON.parse(await readFile(file, "utf8")));
          if (!raw || raw.sessionId !== sessionId || typeof raw.pid !== "number") continue;
          const status: RegistryStatus =
            raw.status === "busy" || raw.status === "idle" ? raw.status : "other";
          const stamp = typeof raw.statusUpdatedAt === "number" ? raw.statusUpdatedAt : raw.updatedAt;
          const info: RegistryInfo = {
            status,
            pid: raw.pid,
            pidAlive: alive(raw.pid),
            updatedAtMs: typeof stamp === "number" ? stamp : null,
            entrypoint: typeof raw.entrypoint === "string" ? raw.entrypoint : null,
          };
          if (!best || (info.pidAlive && !best.pidAlive)) best = info;
        } catch {
          // unreadable or malformed registry file: skip
        }
      }
      return best;
    },
    async scanTail(file, sizeBytes, o, onEntry) {
      const stats = await scanJsonl(
        file,
        {
          startOffset: Math.max(0, sizeBytes - o.bytes),
          skipPartialFirstLine: true,
          maxBytes: o.bytes + 64 * 1024,
          maxMs: o.maxMs,
          maxLineBytes: o.maxLineBytes,
        },
        (entry) => {
          onEntry(entry);
        },
      );
      return { stoppedByBudget: stats.stoppedBy === "time" };
    },
    async scanHead(file, o, onEntry) {
      await scanJsonl(
        file,
        { maxBytes: o.bytes, maxMs: o.maxMs, maxLineBytes: o.maxLineBytes, chunkBytes: 64 * 1024 },
        (entry) => onEntry(entry),
      );
    },
  };
}
