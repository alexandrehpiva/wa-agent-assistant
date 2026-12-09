/**
 * Trace (observability) of the group assistant: one JSONL file per run, in
 * `<stateDir>/traces/group/<YYYY-MM-DD>/<id>.jsonl` (directory 0700, file 0600, deleted after 14 days), with one line
 * per event (request, prompt, model init, each tool call, navigations, blocks, photos, reply, error, end). Everything
 * goes through the secret redactor, page text has a short cap, and cookies, tokens, password field values and page
 * content from the owner's logged-in window never enter (only the domain and status are kept).
 * A failure to write the trace NEVER brings the run down.
 */
import { appendFileSync, chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "../agent/reply/redactor.js";
import { BROWSER_TOOL_PREFIX, isWebContentTool, WEB_TOOL_NAMES } from "../agent/runner/stream-parser.js";
import type { ClaudeEvent } from "../core/agent-ports.js";
import { isoLocal } from "../core/text.js";

export const TRACE_RETENTION_DAYS = 14;
const DAY_MS = 86_400_000;

/** Fields that never go into the trace, whatever the value. */
const DROPPED_KEYS = /^(cookie|cookies|set-cookie|token|authorization|password|passwd|secret|headers)$/i;
/** Cap of an ordinary string and of a long text field (final reply, page excerpt). */
const STRING_CAP = 600;
const LONG_CAP: Readonly<Record<string, number>> = { reply: 4000, text: 4000, head: 500, prompt_head: 300 };

export type TraceData = Record<string, unknown>;

export interface GroupTraceRun {
  readonly id: string;
  /** The run uses the owner's logged-in window: the trace keeps only the domain and status. */
  setLogged(on: boolean): void;
  readonly logged: boolean;
  event(ev: string, data?: TraceData): void;
  /** Duration event: returns the function that closes it (records `ms`). */
  span(ev: string, data?: TraceData): (extra?: TraceData) => void;
  end(outcome: string, data?: TraceData): void;
}

export interface GroupTracer {
  begin(info: { groupJid: string; groupName: string }): GroupTraceRun;
}

/** Index row (the same one that goes to the store). */
export interface TraceIndexRow {
  id: string;
  groupJid: string;
  startedAt: number;
  endedAt: number | null;
  outcome: string | null;
  tools: number;
  file: string;
}

export interface FileTracerOptions {
  /** `<stateDir>/traces/group`. */
  dir: string;
  now(): number;
  index?: {
    start(row: TraceIndexRow): void;
    end(id: string, endedAt: number, outcome: string, tools: number): void;
  };
  logger?: { warn(obj: object | string, msg?: string): void };
}

const pad = (n: number): string => String(n).padStart(2, "0");
export function dayOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Single URL cut for the trace: origin only (logged-in window) or origin and path, without the query. `null` if invalid. */
export function cutUrl(raw: string, logged = false): string | null {
  try {
    const url = new URL(raw);
    if (logged) return url.origin;
    const query = url.search === "" ? "" : "?…";
    return `${url.origin}${url.pathname.slice(0, 160)}${query}`;
  } catch {
    return null;
  }
}

/** Only `https://host/path` (the query may carry a token) and at most 200 characters. */
export function traceUrl(raw: string, logged = false): string {
  return cutUrl(raw, logged) ?? raw.slice(0, 60);
}

/** Cleans a value: strings redacted and cut, forbidden keys dropped, depth limited. */
export function sanitizeTrace(value: unknown, key = "", depth = 0): unknown {
  if (depth > 5) return "[deep]";
  if (typeof value === "string") {
    const cap = LONG_CAP[key] ?? STRING_CAP;
    const cut = value.length > cap ? `${value.slice(0, cap)}…[+${value.length - cap}]` : value;
    return redactSecrets(withoutControls(cut), { keepUrls: true }).text;
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 40).map((v) => sanitizeTrace(v, key, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 60)) {
      out[k] = DROPPED_KEYS.test(k) ? "[dropped]" : sanitizeTrace(v, k, depth + 1);
    }
    return out;
  }
  return undefined;
}

/** Replaces control characters (line breaks included) with a space, so the JSONL line stays readable. */
function withoutControls(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    out += code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? " " : ch;
  }
  return out;
}

let seq = 0;

export function createFileTracer(options: FileTracerOptions): GroupTracer {
  const warn = (error: unknown): void =>
    options.logger?.warn(
      { err: error instanceof Error ? error.message : String(error) },
      "group trace failed",
    );
  let lastSweepDay = "";
  return {
    begin(info) {
      const startedAt = options.now();
      seq = (seq + 1) % 1000;
      const stamp = new Date(startedAt).toISOString().replace(/[-:]/g, "").slice(0, 15);
      const id = `g-${stamp}-${String(seq).padStart(3, "0")}`;
      const folder = join(options.dir, dayOf(startedAt));
      const file = join(folder, `${id}.jsonl`);
      let broken = false;
      let tools = 0;
      let logged = false;
      let ended = false;
      const write = (ev: string, data: TraceData = {}): void => {
        if (broken) return;
        try {
          const line = JSON.stringify({
            t: new Date(options.now()).toISOString(),
            ms: options.now() - startedAt,
            ev,
            ...(sanitizeTrace(data) as TraceData),
          });
          appendFileSync(file, `${line}\n`, { mode: 0o600 });
        } catch (error) {
          broken = true;
          warn(error);
        }
      };
      try {
        mkdirSync(options.dir, { recursive: true, mode: 0o700 });
        chmodSync(options.dir, 0o700);
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        chmodSync(folder, 0o700);
        const today = dayOf(startedAt);
        if (lastSweepDay !== today) {
          lastSweepDay = today;
          pruneTraces(options.dir, startedAt);
        }
        options.index?.start({
          id,
          groupJid: info.groupJid,
          startedAt,
          endedAt: null,
          outcome: null,
          tools: 0,
          file,
        });
      } catch (error) {
        broken = true;
        warn(error);
      }
      write("start", { id, group: info.groupJid, name: info.groupName });
      return {
        id,
        get logged() {
          return logged;
        },
        setLogged(on) {
          logged = on;
        },
        event(ev, data) {
          if (ev === "tool") tools += 1;
          write(ev, data);
        },
        span(ev, data) {
          const from = options.now();
          return (extra) => write(ev, { ...data, ...extra, took_ms: options.now() - from });
        },
        end(outcome, data) {
          if (ended) return;
          ended = true;
          write("end", { outcome, tools, ...data });
          try {
            options.index?.end(id, options.now(), outcome, tools);
          } catch (error) {
            warn(error);
          }
        },
      };
    },
  };
}

/** Deletes the day directories older than the retention (by directory name). Returns how many it deleted. */
export function pruneTraces(dir: string, now: number, days = TRACE_RETENTION_DAYS): number {
  const limit = dayOf(now - days * DAY_MS);
  let removed = 0;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(name) || name >= limit) continue;
    try {
      rmSync(join(dir, name), { recursive: true, force: true });
      removed += 1;
    } catch {
      // Directory in use or no permission: left for the next sweep.
    }
  }
  return removed;
}

// ---- leitura (CLI) -----------------------------------------------------------------------------

export interface TraceSummary {
  id: string;
  file: string;
  startedAt: string;
  ms: number | null;
  outcome: string | null;
  tools: number;
  replyChars: number | null;
  name: string;
  /** Group JID (the `group` field of the start event). */
  group: string;
  /** How many times the model ran in this trace (one per `model` event), with or without a reply to the group. */
  modelRuns: number;
}

export interface TraceLine {
  t: string;
  ms: number;
  ev: string;
  [key: string]: unknown;
}

export function readTraceLines(file: string): TraceLine[] {
  const lines: TraceLine[] = [];
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    if (raw.trim() === "") continue;
    try {
      lines.push(JSON.parse(raw) as TraceLine);
    } catch {
      // Truncated line (daemon stopped midway): ignored.
    }
  }
  return lines;
}

export function summarizeTrace(file: string): TraceSummary | null {
  let lines: TraceLine[];
  try {
    lines = readTraceLines(file);
  } catch {
    return null;
  }
  const start = lines.find((l) => l.ev === "start");
  if (!start) return null;
  const end = lines.findLast((l) => l.ev === "end");
  const reply = lines.findLast((l) => l.ev === "reply");
  return {
    id: String(start.id ?? ""),
    file,
    startedAt: start.t,
    ms: end ? end.ms : null,
    outcome: end ? String(end.outcome ?? "") : null,
    tools: lines.filter((l) => l.ev === "tool").length,
    replyChars: reply ? Number(reply.chars ?? 0) : null,
    name: String(start.name ?? ""),
    group: String(start.group ?? ""),
    modelRuns: lines.filter((l) => l.ev === "model").length,
  };
}

/** Model runs of a group in one local hour, uncapped: only so the owner can see the usage. */
export interface ModelRunsHour {
  group: string;
  name: string;
  /** `YYYY-MM-DD HH:00` in local time (the configured time zone, or the computer's). */
  hour: string;
  /** Times the model ran (one burst can run twice, if it asked for a logged-in session). */
  runs: number;
  /** Bursts in which the model ran. */
  bursts: number;
  /** Of those, the ones that ended with a reply posted to the group; the rest were people talking or an error. */
  answered: number;
}

/** Counts model runs by group and local hour, newest hour first. */
export function modelRunsByHour(traces: readonly TraceSummary[], timeZone?: string | null): ModelRunsHour[] {
  const rows = new Map<string, ModelRunsHour>();
  for (const trace of traces) {
    if (trace.modelRuns === 0) continue;
    const hour = `${isoLocal(Date.parse(trace.startedAt), timeZone).slice(0, 13).replace("T", " ")}:00`;
    const id = `${trace.group}|${hour}`;
    const row = rows.get(id) ?? {
      group: trace.group,
      name: trace.name,
      hour,
      runs: 0,
      bursts: 0,
      answered: 0,
    };
    row.runs += trace.modelRuns;
    row.bursts += 1;
    if (trace.replyChars !== null) row.answered += 1;
    rows.set(id, row);
  }
  return [...rows.values()].sort((a, b) => b.hour.localeCompare(a.hour) || a.name.localeCompare(b.name));
}

/** Traces of the days from `sinceMs` on (by day directory), newest first. */
export function listTraces(dir: string, sinceMs = 0): TraceSummary[] {
  let days: string[] = [];
  try {
    days = readdirSync(dir)
      .filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n) && n >= dayOf(sinceMs))
      .sort()
      .reverse();
  } catch {
    return [];
  }
  const out: TraceSummary[] = [];
  for (const day of days) {
    let files: string[] = [];
    try {
      files = readdirSync(join(dir, day))
        .filter((f) => f.endsWith(".jsonl"))
        .sort()
        .reverse();
    } catch {
      continue;
    }
    for (const f of files) {
      const summary = summarizeTrace(join(dir, day, f));
      if (summary && Date.parse(summary.startedAt) >= sinceMs) out.push(summary);
    }
  }
  return out;
}

/** Finds the file of an id (or the newest one, with `last`). */
export function findTrace(dir: string, id: string): string | null {
  if (id === "last") return listTraces(dir)[0]?.file ?? null;
  if (!/^g-[0-9T]+-\d{3}$/.test(id)) return null;
  try {
    for (const day of readdirSync(dir).sort().reverse()) {
      const file = join(dir, day, `${id}.jsonl`);
      try {
        if (statSync(file).isFile()) return file;
      } catch {
        // Not in this day.
      }
    }
  } catch {
    return null;
  }
  return null;
}

const KEEP_KEYS_OUT = new Set(["t", "ms", "ev"]);

/** Readable timeline: time since the start, event type and the fields as `key=value`. */
export function formatTimeline(lines: readonly TraceLine[]): string {
  return lines
    .map((line) => {
      const rest = Object.entries(line)
        .filter(([k]) => !KEEP_KEYS_OUT.has(k))
        .map(([k, v]) => `${k}=${typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v)}`)
        .join(" ");
      const at = `+${(line.ms / 1000).toFixed(1)}s`.padStart(8);
      return `${at}  ${line.ev.padEnd(12)} ${rest}`;
    })
    .join("\n");
}

/** `claude` events the trace keeps: init (tools and MCP offered), web tools, model text. */
export function traceModelEvent(
  trace: GroupTraceRun,
  started: Map<string, { name: string; input: unknown; at: number }>,
  event: ClaudeEvent,
): void {
  const logged = trace.logged;
  if (event.type === "init") {
    trace.event("model_init", {
      tools: event.tools.length,
      browser_tools: event.tools.filter((t) => t.startsWith(BROWSER_TOOL_PREFIX)),
      web_tools: event.tools.filter((t) => WEB_TOOL_NAMES.includes(t)),
      other_tools: event.tools.filter((t) => !isWebContentTool(t)),
      mcp: event.mcpServers,
    });
  } else if (event.type === "tool_use") {
    started.set(event.toolUseId, { name: event.name, input: event.input, at: Date.now() });
  } else if (event.type === "tool_result") {
    const call = started.get(event.toolUseId);
    // Browser tools are recorded by the hub (with status, title and time); here, the others.
    if (!call || call.name.startsWith(BROWSER_TOOL_PREFIX)) return;
    const input = (call.input ?? {}) as { url?: unknown; query?: unknown; prompt?: unknown };
    trace.event("tool", {
      source: "web",
      name: call.name,
      args: {
        url: typeof input.url === "string" ? traceUrl(input.url, logged) : undefined,
        query: logged ? undefined : input.query,
        prompt: logged ? undefined : input.prompt,
      },
      ok: !event.isError,
      took_ms: Date.now() - call.at,
      chars: event.content?.length ?? 0,
      head: logged ? undefined : event.content?.slice(0, 300),
    });
  } else if (event.type === "text") {
    trace.event("model_text", {
      chars: event.text.length,
      head: logged ? undefined : event.text.slice(0, 200),
    });
  } else if (event.type === "rate_limit") {
    trace.event("rate_limit", { status: event.status, resets_at: event.resetsAt });
  }
}
