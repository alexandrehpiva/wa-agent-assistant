/**
 * Test infrastructure for the Teams source: a fake `teams` executable (`fake-teams-cli.mjs`, a real child
 * process), builders for the CLI's NDJSON lines and the in-memory ports (`TeamsSourceStore`,
 * `TeamsEventSink`, recording logger) that the runner consumes.
 */
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  TeamsEventBatch,
  TeamsEventSink,
  TeamsSourceNotice,
  TeamsSourceStore,
} from "../../src/watch/teams/contract.js";
import type { TeamsSourceLogger } from "../../src/watch/teams/process-env.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_SCRIPT = join(HERE, "fake-teams-cli.mjs");

// ---- scenario -----------------------------------------------------------------------------------

export type FakeTeamsStep =
  | { stdout: string }
  | { line: unknown }
  | { bigLine: number }
  | { stderr: string }
  | { sleep: number }
  | { hang: true }
  | { ignoreSigterm: true }
  | { pageOf: unknown[][] }
  | { exit: number };

export interface FakeTeamsRun {
  steps: FakeTeamsStep[];
  /** Steps used when the call carries `--cursor`. */
  stepsWithCursor?: FakeTeamsStep[];
}

export interface FakeTeamsScenario {
  /** Per command (`events`, `chats`, `messages`): call N uses run N (the last one repeats). */
  runs: Partial<Record<"events" | "chats" | "messages" | "send", FakeTeamsRun[]>>;
}

export interface FakeTeamsCall {
  pid: number;
  command: string;
  args: string[];
  envNames: string[];
  cursor: string | null;
  /** Text received on standard input (only for `send`; `null` for other commands). */
  stdin: string | null;
}

export interface FakeTeams {
  /** Folder passed as `TEAMS_AGENT_HOME`. */
  home: string;
  /** Absolute path of the fake executable. */
  command: string;
  /** Environment variable source for the runner: the real PATH, the fake's folder and wa-agent-assistant variables that must NOT pass through. */
  envSource: NodeJS.ProcessEnv;
  setScenario(scenario: FakeTeamsScenario): void;
  calls(): FakeTeamsCall[];
  cleanup(): void;
}

/** Creates the fake executable in a temporary folder (node script with a shebang, `chmod +x`). */
export function createFakeTeams(scenario: FakeTeamsScenario = { runs: {} }): FakeTeams {
  const home = mkdtempSync(join(tmpdir(), "fake-teams-"));
  const command = join(home, "teams");
  copyFileSync(FAKE_SCRIPT, command);
  chmodSync(command, 0o755);
  const fake: FakeTeams = {
    home,
    command,
    envSource: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TEAMS_AGENT_HOME: home,
      TEAMS_AGENT_LOG_LEVEL: "error",
      WA_AGENT_SECRET_TOKEN: "must-not-leak",
      WA_AGENT_DB_KEY: "must-not-leak",
    },
    setScenario: (s) => writeFileSync(join(home, "scenario.json"), JSON.stringify(s)),
    calls: () => {
      try {
        return readFileSync(join(home, "calls.jsonl"), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as FakeTeamsCall);
      } catch {
        return [];
      }
    },
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
  fake.setScenario(scenario);
  return fake;
}

/** Does the pid still exist? (proof that no orphan child was left behind). */
export function isAlive(pid: number): boolean {
  if (pid <= 0) throw new Error("pid unknown: the fake had not registered its call yet");
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ---- NDJSON lines of the CLI -----------------------------------------------------------------------

/** CLI output on a refused send (`renderFailure` + exit code 3): the code, the reason and, if any, the hint. */
export function sendDeniedSteps(reason: string, hint?: string): FakeTeamsStep[] {
  return [
    {
      stderr: `error SEND_DENIED: Send denied.\nreason: ${reason}\n${hint ? `hint: ${hint}\n` : ""}`,
    },
    { exit: 3 },
  ];
}

export const FAKE_CHAT_ID = "19:abc@thread.v2";
export const FAKE_MESSAGE_TEXT = "confidential third-party text";
export const FAKE_AUTHOR = "Carol Fictional";

export function teamsEventLine(
  over: { id?: string; kind?: string; fromSelf?: boolean; mentionsSelf?: boolean } = {},
) {
  const id = over.id ?? `work|${FAKE_CHAT_ID}|m1|v1|message.created`;
  return {
    schema: "teams/event@1",
    id,
    kind: over.kind ?? "message.created",
    account: "work",
    occurredAt: "2026-12-08T12:00:00.000Z",
    chat: { id: FAKE_CHAT_ID, type: "group", topic: "Confidential topic" },
    message: {
      id: "m1",
      version: "v1",
      from: { userId: "u1", displayName: FAKE_AUTHOR, tenantId: null },
      fromSelf: over.fromSelf ?? false,
      text: FAKE_MESSAGE_TEXT,
      mentionsSelf: over.mentionsSelf ?? false,
      replyToId: null,
    },
  };
}

export function teamsCursorLine(cursor: string, gap = false) {
  return { schema: "teams/cursor@1", account: "work", cursor, gap, at: "2026-12-08T12:00:01.000Z" };
}

// ---- in-memory ports -----------------------------------------------------------------------

export class MemoryTeamsStore implements TeamsSourceStore {
  readonly cursors = new Map<string, string>();
  readonly notices = new Set<string>();

  loadCursor(account: string): string | null {
    return this.cursors.get(account) ?? null;
  }
  clearCursor(account: string): void {
    this.cursors.delete(account);
  }
  noticeGiven(account: string, notice: TeamsSourceNotice): boolean {
    return this.notices.has(`${account}:${notice}`);
  }
  markNotice(account: string, notice: TeamsSourceNotice): void {
    this.notices.add(`${account}:${notice}`);
  }
  clearNotice(account: string, notice: TeamsSourceNotice): void {
    this.notices.delete(`${account}:${notice}`);
  }
}

/**
 * Recording sink. Like the real sink, it is the one that writes the cursor to the store when the batch succeeds;
 * `failNext` makes the next `n` deliveries reject (nothing is stored), and `failNotices` makes the notice reject.
 */
export class RecordingSink implements TeamsEventSink {
  readonly batches: TeamsEventBatch[] = [];
  /** Instant (ms) at which each batch arrived, to measure the backoff between starts. */
  readonly batchTimes: number[] = [];
  readonly notices: { notice: TeamsSourceNotice; account: string }[] = [];
  failNext = 0;
  failNotices = false;
  /** Delay of each delivery (to prove the runner awaits the promise). */
  deliveryDelayMs = 0;
  inFlight = 0;
  maxInFlight = 0;

  constructor(private readonly store: MemoryTeamsStore) {}

  async handleBatch(batch: TeamsEventBatch): Promise<void> {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.deliveryDelayMs > 0) await new Promise((r) => setTimeout(r, this.deliveryDelayMs));
      this.batches.push(batch);
      this.batchTimes.push(Date.now());
      if (this.failNext > 0) {
        this.failNext--;
        throw new Error("sink offline");
      }
      this.store.cursors.set(batch.account, batch.cursor);
    } finally {
      this.inFlight--;
    }
  }

  async notice(notice: TeamsSourceNotice, account: string): Promise<void> {
    this.notices.push({ notice, account });
    if (this.failNotices) throw new Error("notice failed");
  }

  noticesOf(notice: TeamsSourceNotice): number {
    return this.notices.filter((n) => n.notice === notice).length;
  }
}

/** Logger that keeps everything it received, to prove that no message content was logged. */
export class RecordingLogger implements TeamsSourceLogger {
  readonly entries: { level: string; text: string }[] = [];
  private record(level: string, obj: object | string, msg?: string): void {
    this.entries.push({ level, text: `${typeof obj === "string" ? obj : JSON.stringify(obj)} ${msg ?? ""}` });
  }
  debug = (obj: object | string, msg?: string) => this.record("debug", obj, msg);
  info = (obj: object | string, msg?: string) => this.record("info", obj, msg);
  warn = (obj: object | string, msg?: string) => this.record("warn", obj, msg);
  error = (obj: object | string, msg?: string) => this.record("error", obj, msg);
  dump(): string {
    return this.entries.map((e) => e.text).join("\n");
  }
}
