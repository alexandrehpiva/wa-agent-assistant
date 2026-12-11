/**
 * Implementation of `SessionsModule`: list, search, read and delegate (send/create) to Claude Code sessions.
 * Reads are always streamed under a budget; scope is checked against the recorded `cwd`; output is redacted and
 * wrapped as untrusted content; delegation goes through a `ClaudeRunner` with an isolated profile and a per-session lock.
 */
import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type {
  ClaudeEvent,
  ClaudeRunner,
  ClaudeRunRequest,
  ClaudeRunResult,
  Clock,
  LaunchProfile,
  RunServerSpec,
  RunTokenIssuer,
  SessionSummary,
  SessionsModule,
} from "../core/agent-ports.js";
import { processEnv } from "../core/env.js";
import { truncationMarker } from "../core/text.js";
import { t } from "../i18n/index.js";
import type { AssistantConfig } from "../policy/assistant-config-schema.js";
import { assertSessionId, SessionCatalog } from "./catalog.js";
import {
  type DelegatedMode,
  type DelegatedProfileInput,
  effectiveDelegated,
  normalizeSessionName,
  type PermissionServerSpec,
  sanitizeSessionName,
} from "./delegation.js";
import {
  type AcceptRequest,
  createDelegationManager,
  type DelegationManagerDeps,
  type DelegationNotifier,
  type ExecuteJob,
  type PreparedDelegation,
  ProcessLiveLocks,
  type ProcessProbe,
  type SessionDelegationManager,
  systemProcessProbe,
} from "./delegation-manager.js";
import { SessionsError } from "./errors.js";
import {
  type DelegationLog,
  type DelegationStore,
  isDelegationStore,
  MemoryDelegationStore,
  MemorySessionArchiveStore,
  MemorySessionFlagsStore,
  MemorySessionIndexStore,
  NullDelegationLog,
  type SessionArchiveStore,
  type SessionFlagsStore,
  type SessionIndexRecord,
  type SessionIndexStore,
} from "./index-store.js";
import { scanJsonl } from "./jsonl-reader.js";
import {
  createLivenessDetector,
  createRegistryLivenessSignals,
  type LivenessSignals,
  readTailEntryTypes,
} from "./liveness.js";
import { sanitizeInline, sanitizeText, truncateChars, wrapUntrusted } from "./output.js";
import { defaultRedactor, type Redactor } from "./redact.js";
import { SessionScope } from "./scope.js";
import { createFsStatusFiles, getSessionStatus } from "./status.js";
import { extractTurn, TurnMerger } from "./transcript.js";

/** The isolated browser (`browser`) is assembled by the daemon and enters through `browserServer`, not through this config. */
export type SessionsConfig = Omit<AssistantConfig["sessions"], "browser" | "workDir"> & {
  /** `null`/absent = no dedicated work folder (the daemon passes the resolved one in `SessionsDeps.workDir`). */
  workDir?: string | null;
};

export interface ScanBudgets {
  readMaxBytes: number;
  readMaxMs: number;
  searchMaxBytes: number;
  searchMaxMs: number;
  /** Per-session cap during a search. */
  searchPerSessionBytes: number;
  maxLineBytes: number;
}

export const DEFAULT_BUDGETS: ScanBudgets = {
  readMaxBytes: 128 * 1024 * 1024,
  readMaxMs: 8000,
  searchMaxBytes: 256 * 1024 * 1024,
  searchMaxMs: 10_000,
  searchPerSessionBytes: 64 * 1024 * 1024,
  maxLineBytes: 4 * 1024 * 1024,
};

export interface DelegationLimits {
  wallClockMs: number;
  idleMs: number;
  maxTurns: number;
  /** `null` = no cost cap (subscription usage). */
  maxBudgetUsd: number | null;
}
export const DEFAULT_DELEGATION_LIMITS: DelegationLimits = {
  wallClockMs: 600_000,
  idleMs: 120_000,
  maxTurns: 250,
  maxBudgetUsd: null,
};

export interface SessionsDeps {
  /** Claude configuration directory (`~/.claude`); always injected, never assumed. */
  claudeDir: string;
  config: SessionsConfig;
  /** The owner's home (a cwd equal to home or an ancestor of it is refused). */
  home?: string;
  /** Is the bypass grant that applied when the profile was built still active now? (rechecked when the child spawns) */
  bypassStillValid?: (input: { sessionId: string; origin: string }) => boolean;
  /** Kills the child's process group (used when the bypass stopped being valid before the spawn finished). */
  killRunGroup?: (pid: number) => void;
  runner: ClaudeRunner;
  clock: Clock;
  /** Directory of the per-session locks (e.g. `<stateDir>/sessions-locks`). */
  lockDir: string;
  index?: SessionIndexStore;
  /**
   * Delegation registry. A `DelegationStore` (such as `SqliteDelegationLog`) also keeps the state-machine rows of
   * asynchronous delegations; a plain `DelegationLog` keeps those rows in memory only.
   */
  delegations?: DelegationLog | DelegationStore;
  /** Per-session flags (`session_flags`: `live_override_at`); default: in memory. */
  sessionFlags?: SessionFlagsStore;
  /** Sessions removed from the list at the owner's request (`archived_sessions`); default: in memory. */
  archive?: SessionArchiveStore;
  /** Delivers the events of asynchronous delegations to the owner (assistant pipeline). Without it nothing is delivered. */
  delegationNotifier?: DelegationNotifier;
  /** Signals of the open-session detector; default: registry markers, `ps` and mtime. */
  livenessSignals?: LivenessSignals;
  /** Session notice: token registry, configuration and how to launch the `wa-notify` server. */
  notify?: DelegationManagerDeps["notify"];
  /** Process liveness for the lock and reconciliation; default: `kill -0` and `ps`. */
  processProbe?: ProcessProbe;
  /** Run-token issuer: required for `approve-each` (the permission server authenticates with it). */
  runTokens?: RunTokenIssuer;
  /** Permission MCP server; required for `approve-each`. The module adds the delegated context. */
  permissionServer?: PermissionServerSpec;
  /** The assistant's working directories (sessions inside them are excluded). */
  assistantCwds?: readonly string[];
  /** Session ids of the assistant itself (excluded). */
  assistantSessionIds?: () => readonly string[];
  /**
   * Work folder of the sessions the assistant creates without a project (already resolved by the daemon from
   * `assistant.sessions.workDir`). Absent = `config.workDir`; with neither, creation requires `projectDir`.
   */
  workDir?: string;
  /** Prepares the work folder before the first creation in it (the daemon creates the default folder and the hook). */
  prepareWorkDir?: (dir: string) => Promise<void>;
  redact?: Redactor;
  budgets?: Partial<ScanBudgets>;
  limits?: Partial<DelegationLimits>;
  /** Source environment for the child's variable filter (default: `process.env`). */
  env?: Record<string, string | undefined>;
  newId?: () => string;
  /**
   * Isolated browser: returns the MCP server when the capability is on and available, otherwise `null`.
   * Read on every run (the configuration can change live). Only `auto` sessions receive it.
   */
  browserServer?: () => RunServerSpec | null;
  /** Builder of the delegated profile (the daemon injects the shared one from `agent/runner/launch-profile`). */
  buildProfile: (input: DelegatedProfileInput) => LaunchProfile;
  minRefreshIntervalMs?: number;
  logger?: { info?(obj: object, msg?: string): void; warn(obj: object | string, msg?: string): void };
  /**
   * Lifecycle observer of delegated runs: the daemon feeds the `ApprovalService` view of runs with it
   * (active, `tool_use` seen, delegated session) to validate `approve-each` permission requests.
   * A delegated run is always tainted (it read the content of another session).
   */
  runObserver?: {
    begin(runId: string, delegatedSessionId: string, cwd?: string): void;
    event(runId: string, event: ClaudeEvent): void;
    end(runId: string): void;
  };
}

export interface ScanReport {
  bytesScanned: number;
  sessionsScanned: number;
  truncated: boolean;
  peakLineBufferBytes: number;
}

export interface SessionsService extends SessionsModule {
  searchWithStats(q: Parameters<SessionsModule["search"]>[0]): Promise<{
    results: Awaited<ReturnType<SessionsModule["search"]>>;
    stats: ScanReport;
  }>;
  refresh(force?: boolean): Promise<void>;
  /** Aborts the delegations in progress (daemon shutdown). */
  stop(): void;
  /**
   * Asynchronous delegation: `accept` returns immediately; the result is delivered by event. The descriptors of
   * `wa_sessions_send_message` and `wa_sessions_create` must call this, not `send`.
   */
  readonly delegations: SessionDelegationManager;
  /** `true` while an assistant run holds the session (the catalog shows "held by assistant"). */
  isHeldByAssistant(sessionId: string): Promise<boolean>;
  /** The session was created by the assistant (`wa_sessions_create`): no window, it exists only while it runs. */
  isCreatedByAssistant(sessionId: string): boolean;
  /** What the removal card shows the owner, from the index and the registry only (synchronous, no network). */
  peekRetire(sessionId: string): RetirePeek;
  /** Ends the session's run (if any) and removes it from the list; the transcript stays on disk. */
  retire(sessionId: string, opts?: { confirmBusy?: boolean }): Promise<RetireResult>;
  /** Puts a removed session back on the list. `false` if it was not removed. */
  restore(sessionId: string): boolean;
}

/** Why a session cannot be removed by the assistant. */
export const RETIRE_REFUSALS = ["not_created_by_assistant", "not_found", "open_elsewhere"] as const;
export type RetireRefusal = (typeof RETIRE_REFUSALS)[number];

export interface RetirePeek {
  sessionId: string;
  createdByAssistant: boolean;
  /** Sanitized, redacted name; `null` if the session is not in the catalog. */
  name: string | null;
  /** Last write to the transcript (ms); `null` if unknown. */
  lastActivityMs: number | null;
  /** An assistant run is in progress or queued for this session. */
  busy: boolean;
  archived: boolean;
}

export type RetireResult =
  | { status: "retired"; sessionId: string; name: string | null; endedRuns: number }
  | { status: "already_retired"; sessionId: string; name: string | null }
  | {
      status: "busy_needs_confirmation";
      sessionId: string;
      name: string | null;
      lastActivityMs: number | null;
    }
  | { status: RetireRefusal; sessionId: string; name: string | null };

const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
const DEFAULT_READ_CHARS = 6000;
const MAX_READ_CHARS = 40_000;
/** How much of the end of the file the last-turns read walks through. */
const TAIL_READ_BYTES = 8 * 1024 * 1024;
const SNIPPET_RADIUS = 80;
const MAX_SNIPPETS = 3;
const MAX_SEND_CHARS = 20_000;

function pathStartsWithDir(cwd: string, project: string): boolean {
  return cwd === project || cwd.startsWith(project.endsWith("/") ? project : `${project}/`);
}

export function createSessionsService(deps: SessionsDeps): SessionsService {
  const redact = deps.redact ?? defaultRedactor;
  const budgets: ScanBudgets = { ...DEFAULT_BUDGETS, ...deps.budgets };
  const limits: DelegationLimits = {
    ...DEFAULT_DELEGATION_LIMITS,
    maxTurns: deps.config.maxTurnsPerRun,
    ...deps.limits,
  };
  // The work folder of created sessions is valid for reading and writing even outside `roots`.
  const workDir = (deps.workDir ?? deps.config.workDir ?? null)?.replace(/\/+$/, "") ?? null;
  const scope = new SessionScope({
    roots: deps.config.roots,
    denyPatterns: deps.config.denyPatterns,
    ...(deps.home ? { home: deps.home } : {}),
    ...(workDir ? { workDirs: [workDir] } : {}),
  });
  const probe = deps.processProbe ?? systemProcessProbe;
  // The lock follows process liveness (daemon and child), not the clock: a long run keeps its lock.
  const locks = new ProcessLiveLocks(deps.lockDir, probe, () => deps.clock.now());
  const newId = deps.newId ?? randomUUID;
  const delegations = deps.delegations ?? new NullDelegationLog();
  const delegationStore: DelegationStore = isDelegationStore(deps.delegations)
    ? deps.delegations
    : new MemoryDelegationStore();
  const sessionNames = new Map<string, string>();
  const active = new Set<AbortController>();
  const assistantCwds = (deps.assistantCwds ?? []).map((c) => c.replace(/\/+$/, ""));
  const inAssistantCwd = (cwd: string): boolean =>
    assistantCwds.some((a) => pathStartsWithDir(path.resolve(cwd), a));

  // Registry of the work sessions the assistant created for the owner. It comes from the `create` rows of the
  // delegations table (loaded once, which also recovers sessions created before this version) and grows with each
  // creation by this daemon. A session in the registry is never "the assistant's own", even if it runs in its work folder.
  const createdIds = new Set<string>();
  let createdLoaded = false;
  const createdSessions = (): Set<string> => {
    if (!createdLoaded) {
      createdLoaded = true;
      try {
        for (const id of delegationStore.createdSessionIds?.() ?? []) createdIds.add(id.toLowerCase());
      } catch (err) {
        deps.logger?.warn({ err: String(err) }, "could not load the created sessions registry");
      }
    }
    return createdIds;
  };
  const registerCreated = (sessionId: string): void => {
    createdSessions().add(sessionId.toLowerCase());
  };

  const archive = deps.archive ?? new MemorySessionArchiveStore();

  const catalog = new SessionCatalog({
    claudeDir: deps.claudeDir,
    store: deps.index ?? new MemorySessionIndexStore(),
    clock: deps.clock,
    redact,
    isAssistant: ({ sessionId, cwd }) =>
      (deps.assistantSessionIds?.() ?? []).includes(sessionId) ||
      (cwd !== null && inAssistantCwd(cwd) && !createdSessions().has(sessionId.toLowerCase())),
    // One database read per scan instead of one per transcript.
    assistantSnapshot: () => {
      const mainIds = new Set(deps.assistantSessionIds?.() ?? []);
      return ({ sessionId, cwd }) =>
        mainIds.has(sessionId) ||
        (cwd !== null && inAssistantCwd(cwd) && !createdSessions().has(sessionId.toLowerCase()));
    },
    isArchived: (sessionId) => archive.has(sessionId),
    archivedIds: () => new Set(archive.all().map((a) => a.sessionId.toLowerCase())),
    minRefreshIntervalMs: deps.minRefreshIntervalMs,
    logger: deps.logger,
  });

  // ---- presentation (redacted, wrapped output) ----------------------------

  const present = (r: SessionIndexRecord): SessionSummary => {
    const wrap = (s: string | null): string | null =>
      s === null || s === "" ? s : wrapUntrusted(s, { sessionId: r.sessionId });
    return {
      sessionId: r.sessionId,
      projectDir: r.projectDir,
      cwd: r.cwd,
      title: wrap(r.title),
      aiTitle: wrap(r.aiTitle),
      firstPrompt: wrap(r.firstPrompt),
      lastPrompt: wrap(r.lastPrompt),
      entrypoint: r.entrypoint,
      sizeBytes: r.sizeBytes,
      mtimeMs: r.mtimeMs,
      kind: r.kind,
    };
  };

  async function inScope(records: SessionIndexRecord[]): Promise<SessionIndexRecord[]> {
    const out: SessionIndexRecord[] = [];
    for (const r of records) if (await scope.allowsRead(r.cwd)) out.push(r);
    return out;
  }

  function matchesProject(r: SessionIndexRecord, project: string | undefined): boolean {
    if (!project) return true;
    const p = project.trim().toLowerCase();
    if (p === "") return true;
    const hay = (r.cwd ?? r.projectDir).toLowerCase();
    return p.startsWith("/") ? pathStartsWithDir(hay, p.replace(/\/+$/, "")) : hay.includes(p);
  }

  /** A located session that is inside the read scope and is not the assistant's own. */
  async function locateReadable(rawId: string): Promise<SessionIndexRecord> {
    const { record } = await catalog.locate(rawId);
    if (record.hidden || record.kind === "assistant") {
      throw new SessionsError("SESSION_NOT_FOUND", "session not found");
    }
    if (!(await scope.allowsRead(record.cwd))) {
      throw new SessionsError("SESSION_OUT_OF_SCOPE", "the session is outside the configured scope");
    }
    return record;
  }

  // ---- creation: folder and name ----------------------------------------------

  /**
   * Folder where a new session runs. Without `projectDir`, or with a `projectDir` inside the assistant's own work
   * folder (where the session would come out hidden, without the inbox hook and without the bell), the sessions work
   * folder (`assistant.sessions.workDir`) applies. No created session runs in the assistant's folder.
   */
  async function resolveCreateDir(projectDir: string | undefined): Promise<string> {
    const wanted = typeof projectDir === "string" ? projectDir.trim() : "";
    let cwd: string;
    if (wanted === "" || inAssistantCwd(wanted)) {
      if (workDir === null) {
        throw new SessionsError(
          "INVALID_REQUEST",
          wanted === ""
            ? "projectDir is required (no assistant.sessions.workDir is configured)"
            : "the assistant workspace cannot hold a session and no assistant.sessions.workDir is configured",
        );
      }
      await deps.prepareWorkDir?.(workDir);
      cwd = await scope.resolveWriteDir(workDir, { requireRoots: true });
    } else {
      cwd = await scope.resolveWriteDir(wanted, { requireRoots: true });
    }
    // The real path must not land in the assistant folder either (symlink, or a `workDir` configured inside it).
    const realAssistantCwds = await Promise.all(assistantCwds.map((a) => realpath(a).catch(() => a)));
    if (inAssistantCwd(cwd) || realAssistantCwds.some((a) => pathStartsWithDir(cwd, a))) {
      throw new SessionsError(
        "WRITE_SCOPE_DENIED",
        "the folder is inside the assistant workspace; sessions created for the owner never run there",
      );
    }
    return cwd;
  }

  /** A visible session (or one created by this daemon with no transcript yet) with the same normalized name. */
  async function findSameName(name: string): Promise<{ sessionId: string; sessionName: string } | null> {
    const wanted = normalizeSessionName(redact(name).text);
    if (wanted === "") return null;
    await catalog.refresh(true);
    for (const r of await inScope(catalog.visible())) {
      if (r.title !== null && normalizeSessionName(r.title) === wanted)
        return { sessionId: r.sessionId, sessionName: displayName(r) };
    }
    const indexed = new Set(catalog.visible().map((r) => r.sessionId));
    for (const id of createdSessions()) {
      if (indexed.has(id)) continue;
      const label = sessionNames.get(id);
      if (label !== undefined && normalizeSessionName(label) === wanted)
        return { sessionId: id, sessionName: label };
    }
    return null;
  }

  async function refuseSameName(name: string, allowSameName: boolean | undefined): Promise<void> {
    if (name === "" || allowSameName === true) return;
    const existing = await findSameName(name);
    if (existing) {
      throw new SessionsError("SESSION_NAME_EXISTS", "a visible session already has this name", {
        sessionId: existing.sessionId,
        sessionName: existing.sessionName,
      });
    }
  }

  // ---- list ------------------------------------------------------------------

  async function list(q: Parameters<SessionsModule["list"]>[0] = {}): Promise<SessionSummary[]> {
    await catalog.refresh();
    const limit = Math.min(Math.max(1, q.limit ?? DEFAULT_LIST_LIMIT), MAX_LIST_LIMIT);
    const needle = q.query?.trim().toLowerCase();
    const rows = (await inScope(catalog.visible())).filter((r) => {
      if (q.since !== undefined && r.mtimeMs < q.since) return false;
      if (!matchesProject(r, q.project)) return false;
      if (needle) {
        const hay = [r.title, r.aiTitle, r.firstPrompt, r.lastPrompt, r.cwd]
          .filter(Boolean)
          .join("\n")
          .toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
    return rows.slice(0, limit).map(present);
  }

  // ---- search ----------------------------------------------------------------

  async function searchWithStats(q: Parameters<SessionsModule["search"]>[0]) {
    const query = q.query.trim();
    if (query.length < 2)
      throw new SessionsError("INVALID_REQUEST", "the query must have at least 2 characters");
    await catalog.refresh();
    const limit = Math.min(Math.max(1, q.limit ?? 10), MAX_LIST_LIMIT);
    const totalBudget = Math.min(q.maxScanBytes ?? budgets.searchMaxBytes, budgets.searchMaxBytes);
    const candidates = (await inScope(catalog.visible())).filter((r) => matchesProject(r, q.project));
    const lowerQuery = query.toLowerCase();
    const canPrefilter = !/["\\]/.test(query);
    const deadline = performance.now() + budgets.searchMaxMs;
    const stats: ScanReport = {
      bytesScanned: 0,
      sessionsScanned: 0,
      truncated: false,
      peakLineBufferBytes: 0,
    };
    const results: { session: SessionSummary; snippets: string[] }[] = [];

    for (const rec of candidates) {
      if (results.length >= limit) break;
      const remainingBytes = totalBudget - stats.bytesScanned;
      const remainingMs = deadline - performance.now();
      if (remainingBytes <= 0 || remainingMs <= 0) {
        stats.truncated = true;
        break;
      }
      const snippets: string[] = [];
      const merger = new TurnMerger();
      const collect = (text: string): void => {
        let from = 0;
        const lower = text.toLowerCase();
        while (snippets.length < MAX_SNIPPETS) {
          const at = lower.indexOf(lowerQuery, from);
          if (at < 0) return;
          from = at + lowerQuery.length;
          // Redact a larger window first and only then cut, so a secret is not split in half.
          const region = redact(text.slice(Math.max(0, at - 300), at + query.length + 300)).text;
          const j = region.toLowerCase().indexOf(lowerQuery);
          if (j < 0) continue;
          const snip = sanitizeInline(
            region.slice(Math.max(0, j - SNIPPET_RADIUS), j + query.length + SNIPPET_RADIUS),
            query.length + 2 * SNIPPET_RADIUS + 2,
          );
          snippets.push(wrapUntrusted(snip, { sessionId: rec.sessionId }));
        }
      };
      let scanStats: Awaited<ReturnType<typeof scanJsonl>>;
      try {
        scanStats = await scanJsonl(
          rec.path,
          {
            maxBytes: Math.min(remainingBytes, budgets.searchPerSessionBytes),
            maxMs: remainingMs,
            maxLineBytes: budgets.maxLineBytes,
          },
          (entry, raw) => {
            if (entry.type !== "user" && entry.type !== "assistant") return;
            if (canPrefilter && !raw.toLowerCase().includes(lowerQuery)) return;
            const turn = extractTurn(entry, false);
            if (!turn) return;
            const done = merger.push(turn);
            if (done) collect(done.text);
            return snippets.length < MAX_SNIPPETS;
          },
        );
      } catch (err) {
        deps.logger?.warn({ sessionId: rec.sessionId, err: String(err) }, "failed to scan session");
        continue;
      }
      const last = merger.flush();
      if (last) collect(last.text);
      stats.bytesScanned += scanStats.bytesRead;
      stats.sessionsScanned += 1;
      stats.peakLineBufferBytes = Math.max(stats.peakLineBufferBytes, scanStats.peakLineBufferBytes);
      if (scanStats.stoppedBy === "bytes" || scanStats.stoppedBy === "time") stats.truncated = true;
      if (snippets.length > 0) results.push({ session: present(rec), snippets });
    }
    return { results, stats };
  }

  // ---- read ------------------------------------------------------------------

  /**
   * The last `lastTurns` turns, read from the END of the file (`TAIL_READ_BYTES`). Reading only from the start,
   * limited by bytes, meant the final report of a long session never arrived. The character budget is spent from the
   * newest turn to the oldest; whatever is left out is marked.
   */
  async function readTail(
    rec: SessionIndexRecord,
    lastTurns: number,
    maxChars: number,
    includeTools: boolean,
  ): ReturnType<SessionsModule["read"]> {
    const size = (await stat(rec.path)).size;
    const merger = new TurnMerger();
    const all: { role: "user" | "assistant"; at: number | null; text: string }[] = [];
    await scanJsonl(
      rec.path,
      {
        startOffset: Math.max(0, size - TAIL_READ_BYTES),
        skipPartialFirstLine: size > TAIL_READ_BYTES,
        maxBytes: TAIL_READ_BYTES + 64 * 1024,
        maxMs: budgets.readMaxMs,
        maxLineBytes: budgets.maxLineBytes,
      },
      (entry) => {
        const turn = extractTurn(entry, includeTools);
        if (!turn) return;
        const done = merger.push(turn);
        if (done) all.push(done);
      },
    );
    const last = merger.flush();
    if (last) all.push(last);
    const wanted = all.slice(-lastTurns);
    let truncated = wanted.length < lastTurns && size > TAIL_READ_BYTES;
    let room = maxChars;
    const picked: { role: "user" | "assistant"; at: number | null; text: string }[] = [];
    for (const turn of [...wanted].reverse()) {
      if (room <= 0) {
        truncated = true;
        break;
      }
      const clean = sanitizeText(redact(turn.text).text);
      const cut = truncateChars(clean, room);
      const shown = cut.truncated
        ? `${cut.text}\n${truncationMarker([...cut.text].length, [...clean].length, t("sessions.service.readAgainLargerMax", { max: MAX_READ_CHARS }))}`
        : cut.text;
      picked.push({ role: turn.role, at: turn.at, text: wrapUntrusted(shown, { sessionId: rec.sessionId }) });
      room -= cut.text.length;
      truncated ||= cut.truncated;
    }
    return { turns: picked.reverse(), truncated };
  }

  async function read(q: Parameters<SessionsModule["read"]>[0]): ReturnType<SessionsModule["read"]> {
    const rec = await locateReadable(q.sessionId);
    if (q.lastTurns !== undefined) {
      const maxChars = Math.min(Math.max(200, q.maxChars ?? DEFAULT_READ_CHARS), MAX_READ_CHARS);
      return readTail(rec, Math.max(1, Math.floor(q.lastTurns)), maxChars, q.includeToolResults === true);
    }
    const fromTurn = Math.max(0, Math.floor(q.fromTurn ?? 0));
    const maxChars = Math.min(Math.max(200, q.maxChars ?? DEFAULT_READ_CHARS), MAX_READ_CHARS);
    const includeTools = q.includeToolResults === true;
    const turns: { role: "user" | "assistant"; at: number | null; text: string }[] = [];
    let index = 0;
    let used = 0;
    let truncated = false;
    let full = false;
    const merger = new TurnMerger();

    const emit = (turn: { role: "user" | "assistant"; at: number | null; text: string }): boolean => {
      const i = index++;
      if (i < fromTurn) return true;
      const clean = sanitizeText(redact(turn.text).text);
      const room = maxChars - used;
      const cut = truncateChars(clean, Math.max(0, room));
      if (cut.text.length > 0) {
        // A turn cut by the budget carries an explicit marker, in addition to the result's `truncated`.
        const shown = cut.truncated
          ? `${cut.text}\n${truncationMarker([...cut.text].length, [...clean].length, t("sessions.service.readAgainFromTurn", { turn: i, max: MAX_READ_CHARS }))}`
          : cut.text;
        turns.push({
          role: turn.role,
          at: turn.at,
          text: wrapUntrusted(shown, { sessionId: rec.sessionId }),
        });
        used += cut.text.length;
      }
      if (cut.truncated || used >= maxChars) {
        truncated = cut.truncated || truncated;
        full = true;
        return false;
      }
      return true;
    };

    const scanStats = await scanJsonl(
      rec.path,
      { maxBytes: budgets.readMaxBytes, maxMs: budgets.readMaxMs, maxLineBytes: budgets.maxLineBytes },
      (entry) => {
        const turn = extractTurn(entry, includeTools);
        if (!turn) return;
        const done = merger.push(turn);
        if (done && !emit(done)) return false;
      },
    );
    if (!full) {
      const last = merger.flush();
      if (last && !emit(last)) full = true;
    }
    if (full) {
      // Stopped by the character budget: there is more content if the file did not end or text was left over.
      truncated = true;
    } else if (scanStats.stoppedBy === "bytes" || scanStats.stoppedBy === "time") {
      truncated = true;
    }
    return { turns, truncated };
  }

  // ---- delegation -------------------------------------------------------------

  async function assertNotActive(rec: SessionIndexRecord, mode: "resume" | "fork"): Promise<void> {
    if (mode !== "resume") return;
    let mtimeMs = rec.mtimeMs;
    try {
      mtimeMs = Math.floor((await stat(rec.path)).mtimeMs);
    } catch {
      // the file vanished: the runner will report it
    }
    const windowMs = deps.config.activeWindowSec * 1000;
    if (deps.clock.now() - mtimeMs < windowMs) {
      throw new SessionsError(
        "SESSION_BUSY",
        "the session was modified recently; resuming could lose messages. Use mode=fork instead",
        { suggestedMode: "fork" },
      );
    }
  }

  function profileFor(
    mode: DelegatedMode,
    cwd: string,
    runId: string,
    sessionLabel: string,
    name?: string,
    origin: DelegatedProfileInput["origin"] = "owner_or_assistant",
  ): {
    profile: LaunchProfile;
    revoke: () => void;
    permissionServer?: PermissionServerSpec;
    browserServer?: RunServerSpec;
  } {
    // Browser only in `auto` sessions: the profile allows the tools and the runner assembles the server.
    const browserServer = mode === "auto" ? (deps.browserServer?.() ?? null) : null;
    let permissionServer: PermissionServerSpec | undefined;
    let revoke = (): void => {};
    if (mode !== "readonly") {
      if (!deps.permissionServer || !deps.runTokens) {
        throw new SessionsError("DELEGATION_UNAVAILABLE", "approve-each is not configured on this daemon");
      }
      const issuer = deps.runTokens;
      const token = issuer.issue(runId);
      revoke = () => issuer.revoke(runId);
      permissionServer = {
        ...deps.permissionServer,
        env: { ...deps.permissionServer.env, WA_RUN_TOKEN: token, WA_DELEGATED_SESSION_ID: sessionLabel },
      };
    }
    const build = deps.buildProfile;
    try {
      return {
        profile: build({
          mode,
          cwd,
          name,
          permissionServer,
          env: deps.env ?? processEnv(),
          sessionId: sessionLabel,
          origin,
          ...(browserServer ? { browser: true } : {}),
        }),
        revoke,
        ...(permissionServer ? { permissionServer } : {}),
        ...(browserServer ? { browserServer } : {}),
      };
    } catch (err) {
      revoke();
      throw err;
    }
  }

  async function runDelegated(opts: {
    kind: "send" | "create";
    target: string | null;
    mode: string;
    delegated: DelegatedMode;
    request: Omit<
      ClaudeRunRequest,
      "runId" | "profile" | "mcpConfig" | "permissionServer" | "signal" | "limits" | "onEvent"
    >;
    runId: string;
    name?: string;
    revoke: () => void;
    profile: LaunchProfile;
    permissionServer?: PermissionServerSpec;
    browserServer?: RunServerSpec;
    /** Label of the delegated session (the send target or the id of the new session). */
    sessionLabel: string;
  }): Promise<ClaudeRunResult> {
    const controller = new AbortController();
    active.add(controller);
    delegations.start({
      id: opts.runId,
      kind: opts.kind,
      targetSessionId: opts.target,
      mode: opts.mode,
      delegated: opts.delegated,
      runId: opts.runId,
      startedAt: deps.clock.now(),
    });
    let status: "ok" | "error" | "cancelled" = "error";
    let cost: number | null = null;
    deps.runObserver?.begin(opts.runId, opts.sessionLabel, opts.request.cwd);
    try {
      const result = await deps.runner.run({
        ...opts.request,
        runId: opts.runId,
        profile: opts.profile,
        // The delegated child never receives the `wa` server (`mcpConfig` omitted); only approve-each's `wa-perm`.
        ...(opts.permissionServer ? { permissionServer: opts.permissionServer } : {}),
        ...(opts.browserServer ? { browserServer: opts.browserServer } : {}),
        signal: controller.signal,
        limits,
        onEvent: (event) => deps.runObserver?.event(opts.runId, event),
      });
      cost = result.costUsdDelta;
      status = result.ok ? "ok" : controller.signal.aborted ? "cancelled" : "error";
      return result;
    } finally {
      active.delete(controller);
      deps.runObserver?.end(opts.runId);
      opts.revoke();
      delegations.finish(opts.runId, { endedAt: deps.clock.now(), status, costUsd: cost });
    }
  }

  function failure(result: ClaudeRunResult): SessionsError {
    return new SessionsError(
      "DELEGATION_FAILED",
      `the delegated run failed (${result.failure ?? "unknown"})`,
      {
        failure: result.failure ?? "unknown",
        ...(result.usageLimitResetsAt ? { usageLimitResetsAt: result.usageLimitResetsAt } : {}),
      },
    );
  }

  function reply(text: string, sessionId: string): string {
    return wrapUntrusted(sanitizeText(redact(text).text), { sessionId });
  }

  async function send(q: Parameters<SessionsModule["send"]>[0]): ReturnType<SessionsModule["send"]> {
    const text = q.text;
    if (typeof text !== "string" || text.trim() === "" || text.length > MAX_SEND_CHARS) {
      throw new SessionsError("INVALID_REQUEST", `the text must have 1 to ${MAX_SEND_CHARS} characters`);
    }
    if (q.mode !== "resume" && q.mode !== "fork")
      throw new SessionsError("INVALID_REQUEST", "mode must be resume or fork");
    const delegated = effectiveDelegated(deps.config.delegatedMode, q.delegated);
    const id = assertSessionId(q.sessionId);
    const rec = await locateReadable(id);
    if (rec.cwd === null)
      throw new SessionsError("WRITE_SCOPE_DENIED", "the session has no recorded working directory");
    const cwd = await scope.resolveWriteDir(rec.cwd, { requireRoots: false });
    await assertNotActive(rec, q.mode);
    const lock = await locks.tryAcquire(id);
    if (!lock) {
      throw new SessionsError("SESSION_BUSY", "another delegated run holds this session", {
        suggestedMode: "fork",
      });
    }
    const runId = `delegation-${newId()}`;
    let revoke = (): void => {};
    try {
      // Recheck after the lock: closes the window between the probe and the acquisition.
      await assertNotActive(rec, q.mode);
      const built = profileFor(delegated, cwd, runId, id);
      revoke = built.revoke;
      const result = await runDelegated({
        kind: "send",
        target: id,
        mode: `${q.mode}`,
        delegated,
        runId,
        revoke,
        profile: built.profile,
        ...(built.permissionServer ? { permissionServer: built.permissionServer } : {}),
        ...(built.browserServer ? { browserServer: built.browserServer } : {}),
        sessionLabel: id,
        request: {
          prompt: text,
          sessionId: id,
          resume: true,
          ...(q.mode === "fork" ? { forkSession: true } : {}),
          cwd,
        },
      });
      if (!result.ok) throw failure(result);
      const sessionId = q.mode === "fork" ? result.sessionId : id;
      return { text: reply(result.text, sessionId), sessionId };
    } finally {
      revoke();
      await lock.release();
    }
  }

  async function create(q: Parameters<SessionsModule["create"]>[0]): ReturnType<SessionsModule["create"]> {
    if (typeof q.prompt !== "string" || q.prompt.trim() === "" || q.prompt.length > MAX_SEND_CHARS) {
      throw new SessionsError("INVALID_REQUEST", `the prompt must have 1 to ${MAX_SEND_CHARS} characters`);
    }
    const delegated = effectiveDelegated(deps.config.delegatedMode, q.delegated);
    const name = q.name ? sanitizeSessionName(q.name) : "";
    await refuseSameName(name, q.allowSameName);
    const cwd = await resolveCreateDir(q.projectDir);
    const sessionId = newId();
    assertSessionId(sessionId);
    registerCreated(sessionId);
    if (name) sessionNames.set(sessionId, sanitizeInline(redact(name).text, 60));
    const lock = await locks.tryAcquire(sessionId);
    if (!lock) throw new SessionsError("SESSION_BUSY", "another delegated run holds this session id");
    const runId = `delegation-${newId()}`;
    let revoke = (): void => {};
    try {
      const built = profileFor(delegated, cwd, runId, sessionId, name || undefined);
      revoke = built.revoke;
      const result = await runDelegated({
        kind: "create",
        target: sessionId,
        mode: "new",
        delegated,
        runId,
        revoke,
        profile: built.profile,
        ...(built.permissionServer ? { permissionServer: built.permissionServer } : {}),
        ...(built.browserServer ? { browserServer: built.browserServer } : {}),
        sessionLabel: sessionId,
        request: { prompt: q.prompt, sessionId, resume: false, cwd },
      });
      if (!result.ok) throw failure(result);
      return { sessionId, text: reply(result.text, sessionId) };
    } finally {
      revoke();
      await lock.release();
    }
  }

  // ---- asynchronous delegation ----------------------------------------------------

  // No time limit on session runs: 0 turns off both of the runner's clocks; only the cost and turn caps remain.
  const asyncLimits: DelegationLimits = { ...limits, wallClockMs: 0, idleMs: 0 };

  const displayName = (rec: SessionIndexRecord): string =>
    sanitizeInline(redact(rec.title ?? rec.aiTitle ?? "").text, 60) || t("sessions.service.unnamed");

  async function prepareDelegation(req: AcceptRequest): Promise<PreparedDelegation> {
    const text = req.text;
    if (typeof text !== "string" || text.trim() === "" || text.length > MAX_SEND_CHARS) {
      throw new SessionsError("INVALID_REQUEST", `the text must have 1 to ${MAX_SEND_CHARS} characters`);
    }
    // The configuration cap prevails over the request (the daemon's `capped` only covers the synchronous send).
    const delegated = effectiveDelegated(deps.config.delegatedMode, req.delegated);
    if (delegated !== "readonly" && (!deps.permissionServer || !deps.runTokens)) {
      throw new SessionsError("DELEGATION_UNAVAILABLE", "approve-each is not configured on this daemon");
    }
    if (req.kind === "send") {
      const mode = req.mode ?? "resume";
      if (mode !== "resume" && mode !== "fork")
        throw new SessionsError("INVALID_REQUEST", "mode must be resume or fork");
      const id = assertSessionId(req.sessionId ?? "");
      const rec = await locateReadable(id);
      if (rec.cwd === null)
        throw new SessionsError("WRITE_SCOPE_DENIED", "the session has no recorded working directory");
      const cwd = await scope.resolveWriteDir(rec.cwd, { requireRoots: false });
      const name = displayName(rec);
      sessionNames.set(id, name);
      return {
        kind: "send",
        sessionId: id,
        sessionName: name,
        sessionPath: rec.path,
        sessionCwd: rec.cwd,
        cwd,
        mode,
        delegated,
        prompt: text,
      };
    }
    const name = req.name ? sanitizeSessionName(req.name) : "";
    await refuseSameName(name, req.allowSameName);
    const cwd = await resolveCreateDir(req.projectDir);
    const sessionId = newId();
    assertSessionId(sessionId);
    // Enters the registry before the run, so the transcript is never classified as the assistant's own.
    registerCreated(sessionId);
    const label = sanitizeInline(redact(name).text, 60) || t("sessions.service.newSession");
    sessionNames.set(sessionId, label);
    return {
      kind: "create",
      sessionId,
      sessionName: label,
      sessionPath: null,
      cwd,
      mode: "new",
      delegated,
      prompt: text,
      ...(name ? { name } : {}),
    };
  }

  async function executeDelegated(job: ExecuteJob): Promise<ClaudeRunResult> {
    const { prepared } = job;
    const built = profileFor(
      prepared.delegated,
      prepared.cwd,
      job.runId,
      prepared.sessionId,
      prepared.name,
      prepared.launchOrigin ?? (prepared.mode === "fork" ? "fork" : "owner_or_assistant"),
    );
    job.onLaunchMode?.(built.profile.launchMode ?? "auto");
    deps.runObserver?.begin(job.runId, prepared.sessionId, prepared.cwd);
    try {
      const request: ClaudeRunRequest = {
        prompt: job.prompt,
        sessionId: prepared.sessionId,
        resume: prepared.kind === "send",
        ...(prepared.mode === "fork" ? { forkSession: true } : {}),
        cwd: prepared.cwd,
        runId: job.runId,
        profile: built.profile,
        // The delegated child never receives the `wa` server; only approve-each's `wa-perm`.
        ...(built.permissionServer ? { permissionServer: built.permissionServer } : {}),
        ...(built.browserServer ? { browserServer: built.browserServer } : {}),
        signal: job.signal,
        limits: asyncLimits,
        onEvent: (event: ClaudeEvent) => {
          job.onSignal();
          deps.runObserver?.event(job.runId, event);
        },
        onSpawn: (pid) => {
          job.onSpawn(pid);
          // The grant may have been revoked between building the profile and the process spawning: a bypass without
          // an active grant is cut right away, without waiting for the run to end.
          if (
            built.profile.launchMode === "bypass" &&
            deps.bypassStillValid &&
            !deps.bypassStillValid({
              sessionId: prepared.sessionId,
              origin: prepared.launchOrigin ?? (prepared.mode === "fork" ? "fork" : "owner_or_assistant"),
            })
          )
            deps.killRunGroup?.(pid);
        },
        // The runner writes `wa-notify` into the 0600 `--mcp-config` and adds `extraAllowedTools` to `--allowedTools`.
        ...(job.notifyServer ? { notifyServer: job.notifyServer } : {}),
        extraAllowedTools: job.extraAllowedTools,
      };
      return await deps.runner.run(request);
    } finally {
      deps.runObserver?.end(job.runId);
      built.revoke();
    }
  }

  const livenessDetector = createLivenessDetector({
    signals:
      deps.livenessSignals ??
      createRegistryLivenessSignals({
        sessionsDir: path.join(deps.claudeDir, "sessions"),
        // Children launched by the daemon itself register the same session: they are not the owner's client.
        excludePids: () =>
          delegationStore
            .listByStates(["started"])
            .map((row) => row.pid)
            .filter((pid): pid is number => pid !== null),
      }),
    now: () => deps.clock.now(),
    activeWindowMs: deps.config.activeWindowSec * 1000,
  });

  const delegationManager = createDelegationManager({
    store: delegationStore,
    flags: deps.sessionFlags ?? new MemorySessionFlagsStore(),
    locks,
    probe,
    clock: deps.clock,
    detector: livenessDetector,
    ...(deps.delegationNotifier ? { notifier: deps.delegationNotifier } : {}),
    ...(deps.notify ? { notify: deps.notify } : {}),
    newId,
    whenLive: () => deps.config.whenLive,
    stuckNoticeMin: deps.config.stuckNoticeMin,
    limits: { maxTurns: limits.maxTurns, maxBudgetUsd: limits.maxBudgetUsd },
    prepare: prepareDelegation,
    execute: executeDelegated,
    wrapResult: reply,
    describeSession: async (sessionId) => {
      try {
        const { record } = await catalog.locate(sessionId);
        return { name: displayName(record), path: record.path };
      } catch {
        return { name: sessionNames.get(sessionId) ?? t("sessions.service.unnamed"), path: null };
      }
    },
    activity: async (file) => {
      try {
        return Math.floor((await stat(file)).mtimeMs);
      } catch {
        return null;
      }
    },
    inspectFinalAnswer: async (file) => {
      const types = await readTailEntryTypes(file);
      const lastTurn = [...types].reverse().find((t) => t === "user" || t === "assistant");
      return lastTurn === undefined ? null : lastTurn === "assistant";
    },
    ...(deps.logger ? { logger: deps.logger } : {}),
  });

  // ---- removing a session the assistant created from the list ---------------------------------

  const ACTIVE_STATES = ["queued", "started", "awaiting_handoff"] as const;
  const activeRunsOf = (id: string) =>
    delegationStore.listByStates(ACTIVE_STATES).filter((row) => row.targetSessionId?.toLowerCase() === id);

  function peekRetire(rawId: string): RetirePeek {
    const id = assertSessionId(rawId);
    const record = catalog.visible().find((r) => r.sessionId === id);
    const name = record ? displayName(record) : (sessionNames.get(id) ?? null);
    return {
      sessionId: id,
      createdByAssistant: createdSessions().has(id),
      name,
      lastActivityMs: record?.mtimeMs ?? null,
      busy: activeRunsOf(id).length > 0,
      archived: archive.has(id),
    };
  }

  async function retire(rawId: string, opts: { confirmBusy?: boolean } = {}): Promise<RetireResult> {
    const id = assertSessionId(rawId);
    // Only the creation registry counts: nothing coming from the model says a session is "the assistant's".
    if (!createdSessions().has(id))
      return { status: "not_created_by_assistant", sessionId: id, name: sessionNames.get(id) ?? null };
    const wasArchived = archive.has(id);
    let record: SessionIndexRecord | null = null;
    try {
      record = (await catalog.locate(id)).record;
    } catch {
      record = null;
    }
    const name = record ? displayName(record) : (sessionNames.get(id) ?? null);
    if (wasArchived) return { status: "already_retired", sessionId: id, name };
    const runs = activeRunsOf(id);
    // With no run of ours and the owner's client open on the session: we do not kill a process that is not the assistant's.
    if (runs.length === 0 && record) {
      const verdict = await livenessDetector.check({
        sessionId: id,
        path: record.path,
        cwds: record.cwd ? [record.cwd] : [],
      });
      if (verdict.state === "live") return { status: "open_elsewhere", sessionId: id, name };
    }
    if (runs.length === 0 && !record && !sessionNames.has(id))
      return { status: "not_found", sessionId: id, name: null };
    if (runs.length > 0 && opts.confirmBusy !== true)
      return {
        status: "busy_needs_confirmation",
        sessionId: id,
        name,
        lastActivityMs: record?.mtimeMs ?? null,
      };
    let ended = 0;
    for (const run of runs) if (await delegationManager.cancel(run.id)) ended += 1;
    archive.add(id, name, deps.clock.now());
    return { status: "retired", sessionId: id, name, endedRuns: ended };
  }

  return {
    list,
    search: async (q) => (await searchWithStats(q)).results,
    searchWithStats,
    read,
    status: (q) =>
      getSessionStatus({
        sessionId: q.sessionId,
        now: deps.clock.now(),
        catalog,
        scope,
        redact,
        files: createFsStatusFiles({ registryDir: path.join(deps.claudeDir, "sessions") }),
        liveness: livenessDetector,
      }),
    send,
    create,
    refresh: (force) => catalog.refresh(force),
    stop: () => {
      for (const c of active) c.abort();
      delegationManager.stop();
    },
    delegations: delegationManager,
    isHeldByAssistant: (sessionId) => locks.isHeld(sessionId),
    isCreatedByAssistant: (sessionId) => createdSessions().has(sessionId.toLowerCase()),
    peekRetire,
    retire,
    restore: (sessionId) => archive.restore(assertSessionId(sessionId)),
  };
}
