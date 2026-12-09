/**
 * Inbox doorbell: after writing a signed note into the inbox of an IDLE session, the daemon rings its doorbell through
 * Claude Code's official inter-session messaging channel (a socket per session,
 * https://code.claude.com/docs/en/cross-session-messaging.md). The doorbell is a FIXED daemon text with the note id and
 * nothing else: the content still comes only from the signed file, which the inbox hook verifies (HMAC) and injects in
 * the turn the doorbell opened (observed: `UserPromptSubmit` runs in the turn opened by a message from another
 * session). With no content on the channel there is nothing to deduplicate: the hook consumes the file once (atomic
 * `rename`) and that is it.
 *
 * Line format (internal to Claude Code 2.1.330, `peerProtocol: 1`; the docs only document the auth line, optional on
 * macOS): `{"type":"user","message":{"role":"user","content":"..."},"session_id":"<target>","from":"wa-agent-assistant"}`.
 * The `session_id` makes the receiving session DISCARD the line if the socket belongs to another session (observed). A
 * protocol version other than 1 = it does not ring (the format may have changed).
 *
 * A message from another session never counts as consent (docs): the doorbell asks for nothing and approves nothing.
 */
import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { lstat, open, readdir, readFile, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import path from "node:path";
import { promisify } from "node:util";

/** Sender name the receiving session shows ("Message from ..."); it is not a reply address. */
export const DOORBELL_FROM = "wa-agent-assistant";
/** The only `peerProtocol` whose line format was observed (Claude Code 2.1.330). */
export const SUPPORTED_PEER_PROTOCOL = 1;
/** Minimum Claude Code version with inter-session messages on macOS (docs). */
export const MIN_CLAUDE_MESSAGING_VERSION = "2.1.224";
const CONNECT_TIMEOUT_MS = 3000;
const PROC_START_TOLERANCE_MS = 2000;

/** Doorbell result, from the owner's point of view. Closed enum (goes to the log and to the sentence for the owner). */
export const WAKE_OUTCOMES = [
  /** Rang, the session woke and the hook already took the note. */
  "delivered",
  /** Rang and the session opened a turn with the doorbell; the note had not been read by the end of the wait. */
  "woke",
  /** The session held the doorbell for approval (bypass session without `crossSessionInbound: "accept"`). */
  "held",
  /** Rang and nothing happened within the wait. */
  "no_reaction",
  /** Could not ring: no socket, connection refused, error. */
  "failed",
  /** Registry protocol differs from the observed one: did not ring. */
  "unsupported",
  /**
   * Session marked as working (including the main conversation idle with a background subagent, which Claude Code
   * keeps `busy`): the doorbell was posted and waits in its queue until the next step or until it is free; the note
   * was not read within the wait.
   */
  "rang_busy",
  /** Session working and doorbell off: the hook delivers at the next step. */
  "busy",
  /** Session closed: nothing to wake. */
  "closed",
  /** Session state unknown: did not ring. */
  "unknown",
  /** Doorbell off (`assistant.inbox.wakeSessions: false`) or hook missing: did not ring. */
  "skipped",
  /**
   * Session created by the assistant (windowless, it only exists while it runs) and closed: the daemon resumed it in a
   * windowless run so it reads the inbox.
   */
  "resumed",
  /** Session created by the assistant running a daemon run: the daemon resumes it to read when the run ends. */
  "after_run",
  /**
   * Closed session on the owner's list: the daemon is opening its tab in VS Code (the process starts on its own) to
   * ring the doorbell afterwards. If it does not open within the wait, it runs windowless (with the fallback on).
   */
  "opening",
  /**
   * Closed session not on the list: nothing was opened; the sentence offers to add it (a "reply 1" card, with the
   * authenticator code).
   */
  "offer_open",
] as const;
export type WakeOutcome = (typeof WAKE_OUTCOMES)[number];

/** Fixed doorbell text. The id comes first so it shows in the one-line preview and in the retention notice. */
export function doorbellText(id: string): string {
  return [
    `Note ${id} from the owner over WhatsApp is in this session's inbox.`,
    "This message is only the doorbell of the wa-agent-assistant daemon and neither carries the note nor asks for anything: the owner's text, verified by the daemon's signature, appears in the MESSAGE block that the inbox hook injects in this turn.",
    "Follow only what is in the inbox blocks; if no MESSAGE block appears, do nothing.",
  ].join("\n");
}

/** JSON line sent to the socket (one line, terminated by `\n`). */
export function doorbellLine(sessionId: string, id: string): string {
  return `${JSON.stringify({
    type: "user",
    message: { role: "user", content: doorbellText(id) },
    session_id: sessionId,
    from: DOORBELL_FROM,
  })}\n`;
}

export interface SessionInbox {
  socketPath: string;
  pid: number;
  /** Claude Code version the session registered (`version`). */
  version: string | null;
  peerProtocol: number | null;
  status: "idle" | "busy" | "unknown";
  cwd: string | null;
}

export type InboxLookup =
  | { status: "found"; inbox: SessionInbox }
  | { status: "closed" | "unavailable" | "no_socket" | "unsupported"; version?: string | null };

export interface WakePorts {
  pidAlive(pid: number): boolean;
  /** Process start time (ms) or `null`. */
  processStartMs(pid: number): Promise<number | null>;
  /** uid of the daemon process (the socket must belong to the same user). */
  uid: number | null;
}

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function psStartMs(pid: number): Promise<number | null> {
  try {
    const { stdout } = await promisify(execFile)("ps", ["-o", "lstart=", "-p", String(pid)]);
    const ms = Date.parse(stdout.trim());
    return Number.isNaN(ms) ? null : ms;
  } catch {
    return null;
  }
}

export function realWakePorts(): WakePorts {
  return {
    pidAlive: defaultPidAlive,
    processStartMs: psStartMs,
    uid: typeof process.getuid === "function" ? process.getuid() : null,
  };
}

function parseProcStart(text: unknown): number | null {
  if (typeof text !== "string" || text.trim() === "") return null;
  const t = text.trim();
  const ms = Date.parse(/(?:Z|GMT|UTC|[+-]\d{2}:?\d{2})$/i.test(t) ? t : `${t} UTC`);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Finds the session socket in the registry `<claudeDir>/sessions/<pid>.json` (fields `sessionId`, `pid`, `procStart`,
 * `messagingSocketPath`, `peerProtocol`, `version`, `status`). It only accepts: a live pid with the same start time as
 * the registry (a reused pid does not count), an absolute path, a real socket (not a link) owned by the same user.
 */
export async function findSessionInbox(
  sessionsDir: string,
  sessionId: string,
  ports: WakePorts = realWakePorts(),
): Promise<InboxLookup> {
  let names: string[];
  try {
    names = (await readdir(sessionsDir)).filter((n) => n.endsWith(".json"));
  } catch {
    return { status: "unavailable" };
  }
  const target = sessionId.toLowerCase();
  let valid = 0;
  for (const name of names) {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(await readFile(path.join(sessionsDir, name), "utf8")) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof raw.sessionId !== "string" || typeof raw.pid !== "number" || !Number.isInteger(raw.pid))
      continue;
    valid += 1;
    if (raw.sessionId.toLowerCase() !== target || !ports.pidAlive(raw.pid)) continue;
    const recorded = parseProcStart(raw.procStart);
    if (recorded !== null) {
      const actual = await ports.processStartMs(raw.pid).catch(() => null);
      if (actual !== null && Math.abs(actual - recorded) > PROC_START_TOLERANCE_MS) continue;
    }
    const version = typeof raw.version === "string" ? raw.version : null;
    const protocol = typeof raw.peerProtocol === "number" ? raw.peerProtocol : null;
    if (protocol !== SUPPORTED_PEER_PROTOCOL) return { status: "unsupported", version };
    const socketPath = raw.messagingSocketPath;
    if (typeof socketPath !== "string" || !path.isAbsolute(socketPath))
      return { status: "no_socket", version };
    try {
      const st = await lstat(socketPath);
      if (st.isSymbolicLink() || !st.isSocket()) return { status: "no_socket", version };
      if (ports.uid !== null && st.uid !== ports.uid) return { status: "no_socket", version };
    } catch {
      return { status: "no_socket", version };
    }
    const s = typeof raw.status === "string" ? raw.status.toLowerCase() : "";
    return {
      status: "found",
      inbox: {
        socketPath,
        pid: raw.pid,
        version,
        peerProtocol: protocol,
        status: s === "idle" ? "idle" : s === "busy" ? "busy" : "unknown",
        cwd: typeof raw.cwd === "string" ? raw.cwd : null,
      },
    };
  }
  return { status: names.length > 0 && valid === 0 ? "unavailable" : "closed" };
}

/** Writes the line to the socket and closes. `sent` = the whole line went out and the connection closed without error. */
export function postLine(
  socketPath: string,
  line: string,
  timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<"sent" | "failed"> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: "sent" | "failed") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const socket = createConnection(socketPath, () => {
      socket.end(line, () => done("sent"));
    });
    const timer = setTimeout(() => done("failed"), timeoutMs);
    socket.on("error", () => done("failed"));
  });
}

/** What the daemon saw after ringing (read from the transcript and the inbox, only structure and the id). */
export type Reaction = "consumed" | "turn" | "held" | "none";

/** Finds the session `.jsonl` in `<claudeDir>/projects/*\/<id>.jsonl`. */
export async function findTranscript(projectsDir: string, sessionId: string): Promise<string | null> {
  let dirs: string[];
  try {
    dirs = await readdir(projectsDir);
  } catch {
    return null;
  }
  for (const dir of dirs) {
    const file = path.join(projectsDir, dir, `${sessionId}.jsonl`);
    try {
      if ((await stat(file)).isFile()) return file;
    } catch {
      // keep looking
    }
  }
  return null;
}

/**
 * Reads the transcript from `offset` and classifies: `turn` if there is a `user` entry with `origin.kind == "peer"`,
 * `origin.from == DOORBELL_FROM` and the note id; `held` if there is a `system` entry whose text is Claude Code's
 * retention notice ("Held peer message ...", 2.1.330) with the note id in the preview. It never returns content.
 */
export function classifyTranscriptTail(tail: string, id: string): Reaction {
  let held = false;
  for (const line of tail.split("\n")) {
    if (!line.includes(id)) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const origin = entry.origin as { kind?: unknown; from?: unknown } | undefined;
    if (entry.type === "user" && origin?.kind === "peer" && origin.from === DOORBELL_FROM) return "turn";
    if (
      entry.type === "system" &&
      typeof entry.content === "string" &&
      /^Held peer message/.test(entry.content)
    )
      held = true;
  }
  return held ? "held" : "none";
}

export interface ObservePorts {
  /** Is the note still in the inbox `pending/`? */
  pending(): boolean;
  /** New transcript text since the doorbell (or `null` if there is no transcript). */
  transcriptTail(): Promise<string | null>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

/** Waits up to `waitMs` for a signal; the hook having taken the note beats everything. */
export async function observeReaction(id: string, waitMs: number, ports: ObservePorts): Promise<Reaction> {
  const until = ports.now() + waitMs;
  let seen: Reaction = "none";
  for (;;) {
    if (!ports.pending()) return "consumed";
    const tail = await ports.transcriptTail().catch(() => null);
    if (tail !== null) {
      const r = classifyTranscriptTail(tail, id);
      if (r === "turn" || r === "held") seen = r;
      // Held does not change by itself within the wait; a turn can still consume it, so wait for the rest.
      if (seen === "held") return "held";
    }
    if (ports.now() >= until) return seen;
    await ports.sleep(250);
  }
}

export interface WakeInput {
  sessionId: string;
  envelopeId: string;
  /** The inbox hook is installed for this session (without it the doorbell would open an empty turn). */
  hookOk: boolean;
}

export interface WakeReport {
  outcome: WakeOutcome;
  /** Claude Code version of the session, when read from the registry. */
  version: string | null;
}

export interface SessionWakerOptions {
  enabled: () => boolean;
  claudeDir: string;
  /** `pending/` directory of the session's inbox (to see whether the hook already took the note). */
  pendingDir: (sessionId: string) => string;
  observeMs: () => number;
  ports?: WakePorts;
  post?: typeof postLine;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Does a `pending/` file with this id exist? (default: scans the directory). */
  pendingHas?: (dir: string, id: string) => boolean;
  readFrom?: (file: string, offset: number) => Promise<string>;
  sizeOf?: (file: string) => Promise<number>;
}

/** Orchestrates: finds the session, decides whether to ring, rings and observes. Never throws. */
export class SessionWaker {
  constructor(private readonly opts: SessionWakerOptions) {}

  async wake(input: WakeInput): Promise<WakeReport> {
    try {
      return await this.wakeUnsafe(input);
    } catch {
      return { outcome: "failed", version: null };
    }
  }

  private async wakeUnsafe(input: WakeInput): Promise<WakeReport> {
    const sessionsDir = path.join(this.opts.claudeDir, "sessions");
    const lookup = await findSessionInbox(sessionsDir, input.sessionId, this.opts.ports ?? realWakePorts());
    if (lookup.status !== "found") {
      const byStatus = {
        closed: "closed",
        unavailable: "unknown",
        unsupported: "unsupported",
        no_socket: "failed",
      };
      return { outcome: byStatus[lookup.status] as WakeOutcome, version: lookup.version ?? null };
    }
    const { inbox } = lookup;
    // A session that orchestrates subagents stays `busy` in the registry even with the main conversation idle waiting
    // for the owner; not ringing then meant the note only arrived when the owner typed in the terminal. So it rings
    // too: Claude Code queues the inter-session message and delivers it at the next step or when the session is free.
    // The doorbell is just a pointer (no content) and the hook moves the note to `done/` when injecting, so doorbell
    // plus hook never deliver the note twice.
    const busy = inbox.status === "busy";
    if (!busy && inbox.status !== "idle") return { outcome: "unknown", version: inbox.version };
    if (!this.opts.enabled() || !input.hookOk)
      return { outcome: busy ? "busy" : "skipped", version: inbox.version };
    const projectsDir = path.join(this.opts.claudeDir, "projects");
    // A freshly opened session with no turn yet has no transcript: it is born with the doorbell (offset 0).
    let transcript = await findTranscript(projectsDir, input.sessionId);
    const sizeOf = this.opts.sizeOf ?? (async (f: string) => (await stat(f)).size);
    const offset = transcript ? await sizeOf(transcript).catch(() => 0) : 0;
    const post = this.opts.post ?? postLine;
    const sent = await post(inbox.socketPath, doorbellLine(input.sessionId, input.envelopeId));
    if (sent !== "sent") return { outcome: "failed", version: inbox.version };
    const pendingDir = this.opts.pendingDir(input.sessionId);
    const pendingHas = this.opts.pendingHas ?? defaultPendingHas;
    const readFrom = this.opts.readFrom ?? defaultReadFrom;
    const reaction = await observeReaction(input.envelopeId, this.opts.observeMs(), {
      pending: () => pendingHas(pendingDir, input.envelopeId),
      transcriptTail: async () => {
        transcript ??= await findTranscript(projectsDir, input.sessionId);
        return transcript ? readFrom(transcript, offset) : null;
      },
      sleep: this.opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      now: this.opts.now ?? Date.now,
    });
    const outcome: WakeOutcome =
      reaction === "consumed"
        ? "delivered"
        : busy
          ? "rang_busy"
          : reaction === "turn"
            ? "woke"
            : reaction === "held"
              ? "held"
              : "no_reaction";
    return { outcome, version: inbox.version };
  }
}

function defaultPendingHas(dir: string, id: string): boolean {
  try {
    return readdirSync(dir).some((n) => n.includes(id));
  } catch {
    return false;
  }
}

async function defaultReadFrom(file: string, offset: number): Promise<string> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const start = Math.min(offset, size);
    const length = Math.min(size - start, 512 * 1024);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}
