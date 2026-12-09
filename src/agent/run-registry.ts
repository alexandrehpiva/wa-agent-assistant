/**
 * Registry of the `claude` runs the daemon knows about (assistant and delegated). It is the view the
 * `ApprovalService` uses to validate a permission request: is the run active? does the request match a `tool_use`
 * the runner saw on the stream? is it a delegated run (and for which session)? The pipeline (assistant runs) and
 * the session service (delegated runs) feed it through `begin`/`event`/`end`.
 *
 * A delegated run is always tainted: it reads and acts on content from another session.
 */
import type { ClaudeEvent } from "../core/agent-ports.js";
import type { ApprovalRunLookup } from "./approvals/approval-service.js";

interface Entry {
  active: boolean;
  delegatedSessionId: string | null;
  /** Cwd of the delegated run (Write/Edit inside it are T2 instead of T3). */
  delegatedCwd: string | null;
  toolUses: Map<string, { name: string; input: unknown }>;
  waiters: Set<() => void>;
  endedAt: number | null;
}

const MAX_FINISHED = 200;
const MAX_TOOL_USES_PER_RUN = 2_000;

export class RunRegistry implements ApprovalRunLookup {
  private readonly runs = new Map<string, Entry>();

  /** `taintOf` decides the taint of assistant runs (the pipeline); delegated runs are always tainted. */
  constructor(private readonly taintOf: (runId: string) => boolean) {}

  begin(runId: string, delegatedSessionId: string | null = null, delegatedCwd?: string): void {
    this.runs.set(runId, {
      active: true,
      delegatedSessionId,
      delegatedCwd: delegatedCwd ?? null,
      toolUses: new Map(),
      waiters: new Set(),
      endedAt: null,
    });
  }

  /** Keeps each `tool_use` seen on the stream (name and input) for the permission-tool cross-check. */
  event(runId: string, event: ClaudeEvent): void {
    if (event.type !== "tool_use") return;
    const entry = this.runs.get(runId);
    if (!entry || entry.toolUses.size >= MAX_TOOL_USES_PER_RUN) return;
    entry.toolUses.set(event.toolUseId, { name: event.name, input: event.input });
    for (const wake of [...entry.waiters]) wake();
  }

  /** Ids of runs still active (a daemon restart must not cut one of them). */
  activeRunIds(): string[] {
    return [...this.runs.entries()].filter(([, e]) => e.active).map(([id]) => id);
  }

  end(runId: string): void {
    const entry = this.runs.get(runId);
    if (!entry) return;
    entry.active = false;
    entry.endedAt = Date.now();
    for (const wake of [...entry.waiters]) wake();
    this.evict();
  }

  getRun(runId: string): { active: boolean; tainted: boolean } | null {
    const entry = this.runs.get(runId);
    if (!entry) return null;
    return {
      active: entry.active,
      tainted: entry.delegatedSessionId !== null ? true : this.taintOf(runId),
    };
  }

  findToolUse(runId: string, toolUseId: string): { name: string; input: unknown } | null {
    return this.runs.get(runId)?.toolUses.get(toolUseId) ?? null;
  }

  delegatedCwdOf(runId: string): string | null {
    return this.runs.get(runId)?.delegatedCwd ?? null;
  }

  /** Delegated session of the run (`null` for an assistant run or an unknown one). */
  delegatedSessionOf(runId: string): string | null {
    return this.runs.get(runId)?.delegatedSessionId ?? null;
  }

  /**
   * The permission request can reach the daemon a moment before the `tool_use` event is read from the `claude`
   * stdout: waits up to `timeoutMs` for the `tool_use` (or the end of the run) before the request is judged.
   */
  waitForToolUse(runId: string, toolUseId: string, timeoutMs: number): Promise<void> {
    const entry = this.runs.get(runId);
    if (!entry?.active || entry.toolUses.has(toolUseId)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        entry.waiters.delete(check);
        resolve();
      };
      const check = (): void => {
        if (entry.toolUses.has(toolUseId) || !entry.active) done();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref();
      entry.waiters.add(check);
    });
  }

  private evict(): void {
    const finished = [...this.runs.entries()].filter(([, e]) => !e.active);
    if (finished.length <= MAX_FINISHED) return;
    finished.sort((a, b) => (a[1].endedAt ?? 0) - (b[1].endedAt ?? 0));
    for (const [id] of finished.slice(0, finished.length - MAX_FINISHED)) this.runs.delete(id);
  }
}
