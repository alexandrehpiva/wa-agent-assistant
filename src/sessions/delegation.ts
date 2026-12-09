/**
 * Delegation to another session (send/create): per-session lock and activity probe. The isolated launch profile
 * comes from the shared builder `agent/runner/launch-profile` (a single source for the deny list, the sandbox and
 * `disableAllHooks`), injected as `SessionsDeps.buildProfile`. The module builds the `ClaudeRunRequest` and hands
 * it to the `ClaudeRunner` (port); it never launches `claude` on its own and never hands the `wa` MCP server to
 * the delegated child.
 */
import { mkdir, open, readFile, rm } from "node:fs/promises";
import path from "node:path";

/** `auto` = session managed like an ordinary owner session (auto mode, full tools); it is the default. */
export type DelegatedMode = "readonly" | "approve-each" | "auto";

const DELEGATED_RANK: Record<DelegatedMode, number> = { readonly: 0, "approve-each": 1, auto: 2 };

/**
 * Effective mode: the request (or, without one, the configured default) never exceeds the
 * `assistant.sessions.delegatedMode` cap. A `readonly` cap keeps everything read-only.
 */
export function effectiveDelegated(cap: DelegatedMode, requested?: DelegatedMode | null): DelegatedMode {
  const wanted = requested ?? cap;
  return DELEGATED_RANK[wanted] <= DELEGATED_RANK[cap] ? wanted : cap;
}

export interface PermissionServerSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface DelegatedProfileInput {
  mode: DelegatedMode;
  /** Working directory of the child (recorded cwd of the session or a new project, already validated). */
  cwd: string;
  /** Name of the new session (`-n`), already sanitized. */
  name?: string;
  /** Permission MCP server (`approve-each` only), already carrying the delegated context and the run token. */
  permissionServer?: PermissionServerSpec;
  /** Source environment the allow list is copied from. */
  env: Record<string, string | undefined>;
  /** Id of the session to run (the bypass grant matches it exactly). */
  sessionId?: string;
  /** Who asked: a fork never inherits the grant of its origin. */
  origin?: "owner_or_assistant" | "fork" | "notify_wake" | "session_started";
  /** Isolated browser for this run: only `true` for an `auto` session with the capability available. */
  browser?: boolean;
}

/** Session name safe as an argument: no control characters, no leading hyphen, length-limited. */
export function sanitizeSessionName(name: string): string {
  const flat = name
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^-+/, "")
    .trim();
  return [...flat].slice(0, 80).join("");
}

/**
 * Form for comparing two session names: no accents, no case, punctuation and repeated spaces collapse into a
 * single space. A structural text comparison, no word lists.
 */
export function normalizeSessionName(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

// ---- per-session lock --------------------------------------------------------

export interface SessionLock {
  release(): Promise<void>;
}

/**
 * Per-session-id file lock (`wx`, exclusive), with stale-lock detection (dead process or age greater than
 * `staleMs`). In-process, a set prevents a race between two simultaneous calls.
 */
export class SessionLocks {
  private readonly held = new Set<string>();

  constructor(
    private readonly dir: string,
    private readonly staleMs: number,
    private readonly now: () => number,
    private readonly pid: number = process.pid,
  ) {}

  async tryAcquire(sessionId: string): Promise<SessionLock | null> {
    if (this.held.has(sessionId)) return null;
    this.held.add(sessionId);
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const file = path.join(this.dir, `${sessionId}.lock`);
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const handle = await open(file, "wx", 0o600);
          await handle.writeFile(JSON.stringify({ pid: this.pid, at: this.now() }));
          await handle.close();
          return {
            release: async () => {
              await rm(file, { force: true });
              this.held.delete(sessionId);
            },
          };
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
          if (!(await this.isStale(file))) {
            this.held.delete(sessionId);
            return null;
          }
          await rm(file, { force: true });
        }
      }
      this.held.delete(sessionId);
      return null;
    } catch (err) {
      this.held.delete(sessionId);
      throw err;
    }
  }

  private async isStale(file: string): Promise<boolean> {
    try {
      const info = JSON.parse(await readFile(file, "utf8")) as { pid?: number; at?: number };
      if (typeof info.at === "number" && this.now() - info.at > this.staleMs) return true;
      if (typeof info.pid === "number") {
        try {
          process.kill(info.pid, 0);
          return false;
        } catch (err) {
          return (err as NodeJS.ErrnoException).code === "ESRCH";
        }
      }
      return true;
    } catch {
      return true;
    }
  }
}
