/**
 * macOS implementation of `HumanPresencePort`: a native dialog via `osascript`.
 *
 * Fail closed: default button and Esc = Deny; timeout = `timeout`; no graphical session (ssh, daemon outside
 * the `gui/<uid>` domain) or an osascript error = `unavailable`. The process is spawned with `execFile` (no
 * shell) and the text is escaped inside the AppleScript literal. Limit: a process with Accessibility permission
 * can still click the button, so this is a presence check, not a proof of human identity.
 */
import { execFile } from "node:child_process";
import type { HumanPresencePort } from "../../core/agent-ports.js";
import { EnvKey, processEnv, readEnv } from "../../core/env.js";
import { t } from "../../i18n/index.js";
import { isControlChar } from "./dialog-text.js";

export type PresenceResult = Awaited<ReturnType<HumanPresencePort["confirm"]>>;

export interface ExecResult {
  stdout: string;
  stderr: string;
}

/** Injectable executor (tests never open a real dialog). */
export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; killSignal: NodeJS.Signals },
) => Promise<ExecResult>;

export interface OsascriptPresenceOptions {
  exec?: ExecFileFn;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  osascriptPath?: string;
}

/** Button labels of the Mac dialog (read at call time: the language is not known when modules load). */
const approveButton = (): string => t("approvalsFlow.osascriptPresence.approveButton");
const denyButton = (): string => t("approvalsFlow.osascriptPresence.denyButton");
/** Slack beyond `giving up after`, so osascript can finish on its own before the kill. */
const KILL_GRACE_MS = 10_000;

const defaultExec: ExecFileFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { ...options, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });

/**
 * Escapes text for an AppleScript string literal: backslash and quotes become escape sequences, line breaks
 * become `\n` and other control characters become a space. Emoji and Unicode pass through unchanged.
 */
export function escapeAppleScriptString(text: string): string {
  let out = "";
  for (const ch of text) {
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") out += "\\n";
    else if (ch === "\t") out += " ";
    else if (isControlChar(ch)) out += " ";
    else out += ch;
  }
  return out;
}

export function clampTimeoutSec(timeoutSec: number): number {
  if (!Number.isFinite(timeoutSec)) return 60;
  return Math.min(300, Math.max(1, Math.floor(timeoutSec)));
}

/** Dialog script: default button Deny, caution icon and `giving up after`. */
export function buildDialogScript(req: { title: string; body: string; timeoutSec: number }): string {
  const body = escapeAppleScriptString(req.body);
  const title = escapeAppleScriptString(req.title);
  const deny = denyButton();
  return `display dialog "${body}" with title "${title}" buttons {"${deny}", "${approveButton()}"} default button "${deny}" cancel button "${deny}" with icon caution giving up after ${clampTimeoutSec(req.timeoutSec)}`;
}

/** Parses the `button returned:X, gave up:true|false` output; anything unrecognized denies. */
export function parseDialogOutput(stdout: string): PresenceResult {
  const match = /button returned:(.*?), gave up:(true|false)/s.exec(stdout);
  if (!match) return "denied";
  if (match[2] === "true") return "timeout";
  return match[1]?.trim() === approveButton() ? "approved" : "denied";
}

export class OsascriptPresence implements HumanPresencePort {
  private readonly exec: ExecFileFn;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly osascriptPath: string;

  constructor(options: OsascriptPresenceOptions = {}) {
    this.exec = options.exec ?? defaultExec;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? processEnv();
    this.osascriptPath = options.osascriptPath ?? "/usr/bin/osascript";
  }

  async confirm(req: { title: string; body: string; timeoutSec: number }): Promise<PresenceResult> {
    if (this.platform !== "darwin") return "unavailable";
    // Remote session: the dialog would appear on a screen nobody is watching, or on none.
    if (
      readEnv(EnvKey.SshConnection, this.env) ||
      readEnv(EnvKey.SshTty, this.env) ||
      readEnv(EnvKey.SshClient, this.env)
    )
      return "unavailable";
    const script = buildDialogScript(req);
    const timeoutMs = clampTimeoutSec(req.timeoutSec) * 1000 + KILL_GRACE_MS;
    try {
      const { stdout } = await this.exec(this.osascriptPath, ["-e", script], {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
      });
      return parseDialogOutput(stdout);
    } catch (error) {
      const err = error as { killed?: boolean; stderr?: string; message?: string };
      if (err.killed) return "timeout";
      // -128 = "User canceled": Esc or the cancel button (Deny).
      if (/\(-128\)/.test(`${err.stderr ?? ""} ${err.message ?? ""}`)) return "denied";
      return "unavailable";
    }
  }
}
