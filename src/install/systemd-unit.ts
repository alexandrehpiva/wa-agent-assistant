/**
 * systemd user unit generator (pure function), the Linux counterpart of `plist.ts`. Contract: `ExecStart` runs node
 * on the CLI entry with the same arguments the plist uses (`daemon run`), `PATH` (and `WA_AGENT_HOME` when the state
 * is not at the default location) in `Environment=`, `Restart=on-failure` (the `KeepAlive SuccessfulExit=false`
 * equivalent: a clean exit, which is what `wa daemon stop` produces, stays stopped; a crash or the watchdog's exit
 * 75 starts it again), `RestartSec` (the `ThrottleInterval`) and logs appended in the state directory.
 * The output is deterministic: the content hash decides whether the install needs to rewrite it.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { systemdUnitFile, systemdUnitNameFor } from "../core/systemd.js";
import { WaError } from "../core/types.js";
import { dedupePathDirs, servicePathDirs } from "./plist.js";
import type { InstallEnv } from "./ports.js";

export {
  SYSTEMD_DEFAULT_UNIT,
  systemdUnitFile,
  systemdUnitNameFor,
  userUnitsDirFor,
} from "../core/systemd.js";

const DEFAULT_RESTART_SECONDS = 10;

export function systemdUnitPath(userUnitsDir: string, unitName: string): string {
  return join(userUnitsDir, systemdUnitFile(unitName));
}

export function systemdLogPaths(stateDir: string): { out: string; err: string } {
  return { out: join(stateDir, "systemd.out.log"), err: join(stateDir, "systemd.err.log") };
}

function assertSingleLine(value: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new WaError("INVALID_INPUT", "A systemd unit value cannot contain a line break.");
  }
}

/** `%` starts a specifier in unit files and `$` a variable in `ExecStart=`; both are doubled to stay literal. */
function escapeSpecifiers(value: string): string {
  return value.replaceAll("%", "%%");
}

/** One word of `ExecStart=`: plain when safe, otherwise double-quoted with `\\` and `"` escaped. */
export function quoteExecWord(word: string): string {
  assertSingleLine(word);
  const literal = escapeSpecifiers(word).replaceAll("$", "$$$$");
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(literal) && !literal.includes("$")) return literal;
  return `"${literal.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/** `Environment="KEY=value"`: the whole assignment is quoted so a value with spaces stays one assignment. */
export function environmentLine(key: string, value: string): string {
  assertSingleLine(key);
  assertSingleLine(value);
  const text = escapeSpecifiers(`${key}=${value}`).replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return `Environment="${text}"`;
}

export interface SystemdUnitOptions {
  nodePath: string;
  cliEntry: string;
  stateDir: string;
  /** Goes to `WA_AGENT_HOME` when the state is not at the default location. */
  customHome?: string;
  /** Directories of the service PATH (a user manager does not have the shell's PATH). */
  pathDirs: readonly string[];
  restartSeconds?: number;
}

export function buildSystemdUnit(options: SystemdUnitOptions): string {
  const logs = systemdLogPaths(options.stateDir);
  for (const value of [options.stateDir, logs.out, logs.err]) assertSingleLine(value);
  const lines = [
    "[Unit]",
    "Description=wa-agent-assistant daemon (WhatsApp)",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${[options.nodePath, options.cliEntry, "daemon", "run"].map(quoteExecWord).join(" ")}`,
    environmentLine("PATH", dedupePathDirs(options.pathDirs).join(":")),
    ...(options.customHome ? [environmentLine("WA_AGENT_HOME", options.customHome)] : []),
    "Restart=on-failure",
    `RestartSec=${options.restartSeconds ?? DEFAULT_RESTART_SECONDS}`,
    `WorkingDirectory=${escapeSpecifiers(options.stateDir)}`,
    `StandardOutput=append:${escapeSpecifiers(logs.out)}`,
    `StandardError=append:${escapeSpecifiers(logs.err)}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ];
  return lines.join("\n");
}

export function systemdUnitHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Desired unit and its path; pure, depends only on the discovered environment. */
export function desiredSystemdUnit(
  env: InstallEnv,
  label: string,
): { name: string; path: string; content: string; hash: string } {
  if (!env.userUnitsDir)
    throw new WaError("INTERNAL", "userUnitsDir is required for the systemd service manager.");
  const name = systemdUnitNameFor(label);
  const content = buildSystemdUnit({
    nodePath: env.nodePath,
    cliEntry: env.cliEntry,
    stateDir: env.stateDir,
    customHome: env.customHome,
    pathDirs: servicePathDirs(env),
  });
  return { name, path: systemdUnitPath(env.userUnitsDir, name), content, hash: systemdUnitHash(content) };
}
