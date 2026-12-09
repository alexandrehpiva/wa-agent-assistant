/**
 * `/usage` in the owner's own chat: the daemon runs `claude -p /usage` without a model and returns the account's
 * usage (5-hour window and week) to the owner. No assistant run, no tools: only Claude Code's built-in command,
 * which reads the subscription usage and prints text. The output is reduced to short lines; the rest (tips and the
 * session ranking) is left out on purpose, so no project or skill name reaches the chat.
 */
import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";

/** Runs a binary and returns its standard output; fails with the process error. */
export type ExecText = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: Record<string, string>; timeoutMs: number },
) => Promise<string>;

export interface UsageProbeOptions {
  /** Absolute path of `claude` (`assistant.runner.command`). */
  command: string;
  /** Neutral folder where `claude` runs (outside any project). */
  cwd: string;
  env: Record<string, string>;
  timeoutMs?: number;
  exec?: ExecText;
  /** Label of the account in the queue (`claude-2`, etc.). */
  accountLabel?: string;
}

export interface UsageLine {
  /** `session` = 5-hour window; `week` = week across all models; `week_model` = week of one model. */
  kind: "session" | "week" | "week_model";
  label: string;
  usedPct: number;
  resets: string | null;
}

const DEFAULT_TIMEOUT_MS = 60_000;
/** `Current session: 88% used · resets Dec 3 at 9:30am (America/New_York)` and the week lines. */
const LINE =
  /^\s*Current\s+(session|week)(?:\s*\(([^)]+)\))?\s*:\s*(\d{1,3})%\s*used(?:\s*[·•-]\s*resets\s+(.+?))?\s*$/i;

/** Reads the usage lines from the `/usage` output. Unknown lines are ignored. */
export function parseUsage(output: string): UsageLine[] {
  const lines: UsageLine[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const m = LINE.exec(raw);
    if (!m) continue;
    const scope = (m[2] ?? "").trim();
    const kind: UsageLine["kind"] =
      m[1]?.toLowerCase() === "session"
        ? "session"
        : /^all models$/i.test(scope) || scope === ""
          ? "week"
          : "week_model";
    lines.push({
      kind,
      label: scope,
      usedPct: Math.min(100, Number(m[3])),
      resets: m[4] ? m[4].replace(/\s*\([^)]*\)\s*$/, "").trim() : null,
    });
  }
  return lines;
}

const MONTHS = new Set(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]);

/** `Dec 3 at 9:30am` becomes `Dec 3, 9:30am` (`:00` minutes dropped); an unknown format passes through as it came. */
export function formatResetTime(text: string): string {
  const m = /^([A-Za-z]{3})[a-z]*\s+(\d{1,2})(?:\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm))?$/i.exec(
    text.trim(),
  );
  if (!m) return text;
  const abbreviation = (m[1] ?? "").toLowerCase();
  if (!MONTHS.has(abbreviation)) return text;
  const day = `${abbreviation.charAt(0).toUpperCase()}${abbreviation.slice(1)} ${Number(m[2])}`;
  if (!m[3]) return day;
  const minutes = m[4] && m[4] !== "00" ? `:${m[4]}` : "";
  return `${day}, ${Number(m[3])}${minutes}${(m[5] ?? "").toLowerCase()}`;
}

export interface FormatUsageOptions {
  /** Label of the account in the queue (e.g. `claude-2`); omitted = the single implicit account. */
  accountLabel?: string;
}

/** Short text for the owner. With no recognized line it says so instead of passing the raw output along. */
export function formatUsage(lines: readonly UsageLine[], options?: FormatUsageOptions): string {
  if (lines.length === 0)
    return "I could not read the usage right now: the Claude Code /usage answered in a format I do not recognize.";
  const label = options?.accountLabel;
  const out = [
    label
      ? `Account ${label} (Claude Code; all sessions on this account draw from the same balance):`
      : "Claude Code account usage (all sessions draw from the same balance):",
  ];
  for (const line of lines) {
    const name =
      line.kind === "session" ? "5-hour window" : line.kind === "week" ? "Week" : `Week (${line.label})`;
    out.push(
      `- ${name}: ${line.usedPct}% used${line.resets ? `, resets ${formatResetTime(line.resets)}` : ""}`,
    );
  }
  return out.join("\n");
}

const defaultExec: ExecText = async (command, args, options) => {
  // Own neutral folder (0700): `claude` does not run inside any project or load that project's CLAUDE.md.
  await mkdir(options.cwd, { recursive: true, mode: 0o700 });
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { cwd: options.cwd, env: options.env, timeout: options.timeoutMs, maxBuffer: 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
    );
  });
};

/** Creates the `/usage` function. Never throws: an error becomes a sentence for the owner. */
export function createUsageProbe(options: UsageProbeOptions): () => Promise<string> {
  const exec = options.exec ?? defaultExec;
  return async () => {
    try {
      const output = await exec(options.command, ["-p", "/usage"], {
        cwd: options.cwd,
        env: options.env,
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });
      return formatUsage(parseUsage(output), { accountLabel: options.accountLabel });
    } catch {
      return "I could not read the usage right now: claude did not answer /usage. I will try again if you send /usage once more.";
    }
  };
}
