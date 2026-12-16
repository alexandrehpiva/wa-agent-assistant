/**
 * LaunchAgent plist generator (pure function). Contract: label, absolute paths of node and of the entry,
 * `RunAtLoad`, `KeepAlive {SuccessfulExit:false}`, `ThrottleInterval`, `PATH` and logs in the state directory.
 * The output is deterministic: the content hash decides whether the install needs to rewrite it.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { InstallEnv } from "./ports.js";

export interface PlistOptions {
  label: string;
  nodePath: string;
  cliEntry: string;
  stateDir: string;
  /** Goes to `WA_AGENT_HOME` when the state is not at the default location. */
  customHome?: string;
  /** Directories of the service PATH (launchd does not have the shell's PATH). */
  pathDirs: readonly string[];
  throttleSeconds?: number;
}

const DEFAULT_THROTTLE = 10;

function esc(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function str(value: string, indent: string): string {
  return `${indent}<string>${esc(value)}</string>`;
}

export function plistLogPaths(stateDir: string): { out: string; err: string } {
  return { out: join(stateDir, "launchd.out.log"), err: join(stateDir, "launchd.err.log") };
}

/** PATH directories without repetition, in the given order. */
export function dedupePathDirs(dirs: readonly string[]): string[] {
  return [...new Set(dirs.filter((dir) => dir.length > 0))];
}

export function buildPlist(options: PlistOptions): string {
  const logs = plistLogPaths(options.stateDir);
  const env: [string, string][] = [["PATH", dedupePathDirs(options.pathDirs).join(":")]];
  if (options.customHome) env.push(["WA_AGENT_HOME", options.customHome]);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    str(options.label, "  "),
    "  <key>ProgramArguments</key>",
    "  <array>",
    str(options.nodePath, "    "),
    str(options.cliEntry, "    "),
    str("daemon", "    "),
    str("run", "    "),
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...env.flatMap(([key, value]) => [`    <key>${esc(key)}</key>`, str(value, "    ")]),
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>ThrottleInterval</key>",
    `  <integer>${options.throttleSeconds ?? DEFAULT_THROTTLE}</integer>`,
    "  <key>ProcessType</key>",
    "  <string>Background</string>",
    "  <key>WorkingDirectory</key>",
    str(options.stateDir, "  "),
    "  <key>StandardOutPath</key>",
    str(logs.out, "  "),
    "  <key>StandardErrorPath</key>",
    str(logs.err, "  "),
    "</dict>",
    "</plist>",
    "",
  ];
  return lines.join("\n");
}

export function plistHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function plistPathFor(launchAgentsDir: string, label: string): string {
  return join(launchAgentsDir, `${label}.plist`);
}

const SYSTEM_PATH = ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

function dirOf(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf("/"), 0)) || "/";
}

/** PATH directories of the service (launchd and systemd do not have the shell's PATH). */
export function servicePathDirs(env: Pick<InstallEnv, "nodePath" | "claudePath">): string[] {
  return dedupePathDirs([
    ...SYSTEM_PATH,
    dirOf(env.nodePath),
    ...(env.claudePath ? [dirOf(env.claudePath)] : []),
  ]);
}

/** Desired plist and its path; pure, depends only on the discovered environment. */
export function desiredPlist(
  env: InstallEnv,
  label: string,
): { path: string; content: string; hash: string } {
  // System directories first: the one holding `claude` is usually user-writable (`~/.local/bin`) and must not
  // shadow `/usr/bin` with a binary of the same name.
  const pathDirs = servicePathDirs(env);
  const content = buildPlist({
    label,
    nodePath: env.nodePath,
    cliEntry: env.cliEntry,
    stateDir: env.stateDir,
    customHome: env.customHome,
    pathDirs,
  });
  return { path: plistPathFor(env.launchAgentsDir, label), content, hash: plistHash(content) };
}
