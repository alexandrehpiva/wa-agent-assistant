/**
 * Extra `wa doctor` checks for the assistant and autostart. They follow the shape of `DoctorCheck` and come in
 * through an injectable environment (like the core's `DoctorEnv`); the result of `runInstallDoctorChecks` is
 * concatenated to that of `runDoctor`.
 */
import type { DoctorCheck } from "../cli/doctor.js";
import { isLinuxLike, type PlatformKind } from "../core/platform.js";
import { ServiceManager } from "../core/systemd.js";
import { t } from "../i18n/index.js";
import { desiredPlist, plistHash } from "./plist.js";
import type { ClaudeCliPort, InstallEnv } from "./ports.js";
import { checkSandboxDeps, type SandboxDepsPorts } from "./sandbox-deps.js";
import { systemdDoctorChecks } from "./systemd-doctor.js";

/** Default minimum `claude` version (adjustable by configuration). */
export const DEFAULT_MIN_CLAUDE_VERSION = "2.0.0";
const MIN_NODE_MAJOR = 24;

export function nodeMajor(version: string): number {
  return Number.parseInt(version.replace(/^v/, "").split(".")[0] ?? "0", 10);
}

/** Extracts `x.y.z` from a text such as `2.1.0 (Claude Code)`. */
export function parseVersion(text: string): [number, number, number] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function compareVersions(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export async function checkClaudeVersion(
  claude: ClaudeCliPort,
  minVersion: string,
): Promise<{ ok: boolean; detail: string }> {
  let raw: string;
  try {
    raw = (await claude.version()).trim();
  } catch (error) {
    return {
      ok: false,
      detail: t("installOps.doctorChecks.couldNotRunClaudeVersion", {
        error: error instanceof Error ? error.message : String(error),
      }),
    };
  }
  const found = parseVersion(raw);
  const min = parseVersion(minVersion);
  if (!found) return { ok: false, detail: t("installOps.doctorChecks.unrecognizedVersionOutput", { raw }) };
  if (min && compareVersions(found, min) < 0) {
    return {
      ok: false,
      detail: t("installOps.doctorChecks.needMinVersion", { found: found.join("."), minVersion }),
    };
  }
  return { ok: true, detail: found.join(".") };
}

export type ReadProbe = "ok" | "denied" | "missing";

export interface InstallDoctorEnv {
  install: InstallEnv;
  label: string;
  minClaudeVersion: string;
  /** `ANTHROPIC_API_KEY` set in the environment (bills per token instead of using the subscription). */
  apiKeyPresent: boolean;
  ffmpeg: () => Promise<{ ok: boolean; detail: string }>;
  /** `Transcriber.available()`; `null` if the assistant does not use transcription. */
  transcriberAvailable: (() => Promise<{ ok: boolean; detail: string }>) | null;
  /** State of audio replies (`ttsDoctorReport`); absent or `null` = item skipped. */
  ttsAvailable?: (() => Promise<{ ok: boolean; detail: string; fix?: string }>) | null;
  workspaceDir: string;
  /** User directory protected by TCC that the assistant must be able to read (e.g. a notes folder). `null` = skip. */
  tccProbeDir: string | null;
  /** Tries to list the directory; returns the result. */
  probeRead: (dir: string) => Promise<ReadProbe>;
  /** `wa doctor --selftest`: a minimal, isolated call to `claude`. Absent = skipped. */
  selftest?: () => Promise<{ ok: boolean; detail: string }>;
  /** Linux/WSL sandbox dependencies (`bwrap`, `socat`). Absent = skipped (macOS needs none). */
  sandboxDeps?: SandboxDepsPorts;
  /** Selects the install hints (apt on Linux and WSL); absent = macOS texts. */
  platform?: PlatformKind;
}

function octal(mode: number): string {
  return `0${(mode & 0o777).toString(8)}`;
}

async function guarded(name: string, fn: () => Promise<DoctorCheck[]>): Promise<DoctorCheck[]> {
  try {
    return await fn();
  } catch (error) {
    return [{ name, status: "fail", detail: error instanceof Error ? error.message : String(error) }];
  }
}

export async function runInstallDoctorChecks(env: InstallDoctorEnv): Promise<DoctorCheck[]> {
  const out: DoctorCheck[] = [];
  const { install } = env;

  out.push({
    name: t("installOps.doctorChecks.nodeName"),
    status: nodeMajor(install.nodeVersion) >= MIN_NODE_MAJOR ? "ok" : "fail",
    detail: install.nodeVersion,
    ...(nodeMajor(install.nodeVersion) >= MIN_NODE_MAJOR
      ? {}
      : { fix: t("installOps.doctorChecks.installNode", { major: MIN_NODE_MAJOR }) }),
  });

  // claude: presence, version, login
  if (!install.claude) {
    out.push({
      name: "claude CLI",
      status: "warn",
      detail: t("installOps.doctorChecks.notFound"),
      fix: t("installOps.doctorChecks.installClaudeCode"),
    });
  } else {
    const claude = install.claude;
    out.push(
      ...(await guarded("claude CLI", async () => {
        const version = await checkClaudeVersion(claude, env.minClaudeVersion);
        const checks: DoctorCheck[] = [
          version.ok
            ? { name: "claude CLI", status: "ok", detail: version.detail }
            : {
                name: "claude CLI",
                status: "fail",
                detail: version.detail,
                fix: t("installOps.doctorChecks.updateClaudeCode"),
              },
        ];
        const auth = await claude.authStatus();
        checks.push(
          auth.loggedIn
            ? { name: "claude login", status: "ok", detail: auth.detail }
            : {
                name: "claude login",
                status: "fail",
                detail: auth.detail || t("installOps.doctorChecks.notLoggedIn"),
                fix: t("installOps.doctorChecks.runClaudeAuthLogin"),
              },
        );
        return checks;
      })),
    );
  }

  out.push(
    env.apiKeyPresent
      ? {
          name: "ANTHROPIC_API_KEY",
          status: "warn",
          detail: t("installOps.doctorChecks.apiKeySet"),
          fix: t("installOps.doctorChecks.unsetApiKey"),
        }
      : { name: "ANTHROPIC_API_KEY", status: "ok", detail: t("installOps.doctorChecks.notSet") },
  );

  out.push(
    ...(await guarded("ffmpeg", async () => {
      const ffmpeg = await env.ffmpeg();
      return [
        ffmpeg.ok
          ? { name: "ffmpeg", status: "ok" as const, detail: ffmpeg.detail }
          : {
              name: "ffmpeg",
              status: "warn" as const,
              detail: ffmpeg.detail,
              fix: isLinuxLike(env.platform ?? "macos")
                ? t("installOps.doctorChecks.installFfmpegApt")
                : t("installOps.doctorChecks.installFfmpeg"),
            },
      ];
    })),
  );

  const sandboxPorts = env.sandboxDeps;
  if (sandboxPorts) out.push(...(await guarded("sandbox", () => checkSandboxDeps(sandboxPorts))));

  if (env.transcriberAvailable) {
    const probe = env.transcriberAvailable;
    out.push(
      ...(await guarded(t("installOps.doctorChecks.transcriberName"), async () => {
        const result = await probe();
        return [
          result.ok
            ? {
                name: t("installOps.doctorChecks.transcriberName"),
                status: "ok" as const,
                detail: result.detail,
              }
            : {
                name: t("installOps.doctorChecks.transcriberName"),
                status: "warn" as const,
                detail: result.detail,
                fix: t("installOps.doctorChecks.installTranscriber"),
              },
        ];
      })),
    );
  }

  if (env.ttsAvailable) {
    const probe = env.ttsAvailable;
    out.push(
      ...(await guarded(t("installOps.doctorChecks.textToSpeechName"), async () => {
        const result = await probe();
        return [
          result.ok
            ? {
                name: t("installOps.doctorChecks.textToSpeechName"),
                status: "ok" as const,
                detail: result.detail,
              }
            : {
                name: t("installOps.doctorChecks.textToSpeechName"),
                status: "warn" as const,
                detail: result.detail,
                fix: result.fix ?? t("installOps.doctorChecks.runTtsSetup"),
              },
        ];
      })),
    );
  }

  // Service: the systemd user unit (Linux and WSL2) or, as always, the LaunchAgent
  if (install.serviceManager === ServiceManager.Systemd) {
    out.push(...(await guarded("systemd", () => systemdDoctorChecks(install, env.label))));
  } else {
    out.push(
      ...(await guarded("LaunchAgent", async () => {
        const plist = desiredPlist(install, env.label);
        const existing = await install.fs.readText(plist.path);
        const checks: DoctorCheck[] = [];
        if (existing === null) {
          checks.push({
            name: t("installOps.doctorChecks.plistName"),
            status: "warn",
            detail: t("installOps.doctorChecks.plistNotInstalled", { path: plist.path }),
            fix: t("installOps.doctorChecks.runWaInstall"),
          });
        } else if (plistHash(existing) !== plist.hash) {
          checks.push({
            name: t("installOps.doctorChecks.plistName"),
            status: "warn",
            detail: t("installOps.doctorChecks.plistDiffers"),
            fix: t("installOps.doctorChecks.runWaInstallRefresh"),
          });
        } else {
          checks.push({
            name: t("installOps.doctorChecks.plistName"),
            status: "ok",
            detail: t("installOps.doctorChecks.upToDateSha", { hash: plist.hash.slice(0, 12) }),
          });
        }
        const state = await install.launchctl.print(`gui/${install.uid}`, env.label);
        checks.push(
          state.loaded
            ? {
                name: t("installOps.doctorChecks.launchdStateName"),
                status: "ok",
                detail: `${state.state ?? "loaded"}${state.pid ? ` (pid ${state.pid})` : ""}`,
              }
            : {
                name: t("installOps.doctorChecks.launchdStateName"),
                status: "warn",
                detail: t("installOps.doctorChecks.notLoaded"),
                fix: t("installOps.doctorChecks.runWaInstall"),
              },
        );
        return checks;
      })),
    );
  }

  // workspace permissions
  const workspace = await install.fs.stat(env.workspaceDir);
  if (!workspace.exists) {
    out.push({
      name: t("installOps.doctorChecks.workspaceName"),
      status: "warn",
      detail: t("installOps.doctorChecks.workspaceDoesNotExist", { dir: env.workspaceDir }),
      fix: t("installOps.doctorChecks.runWaInstallCreates"),
    });
  } else if ((workspace.mode & 0o077) !== 0) {
    out.push({
      name: t("installOps.doctorChecks.workspaceName"),
      status: "fail",
      detail: t("installOps.doctorChecks.workspaceMode", {
        dir: env.workspaceDir,
        mode: octal(workspace.mode),
      }),
      fix: `chmod 700 "${env.workspaceDir}"`,
    });
  } else {
    out.push({
      name: t("installOps.doctorChecks.workspaceName"),
      status: "ok",
      detail: `${env.workspaceDir} (${octal(workspace.mode)})`,
    });
  }

  // TCC: the test runs in the terminal's process, not under launchd (so it may differ from the daemon's access)
  if (env.tccProbeDir && install.serviceManager !== ServiceManager.Systemd) {
    const result = await env.probeRead(env.tccProbeDir).catch(() => "denied" as const);
    out.push(
      result === "ok"
        ? {
            name: t("installOps.doctorChecks.privacyName"),
            status: "ok",
            detail: t("installOps.doctorChecks.tccCanRead", { dir: env.tccProbeDir }),
          }
        : result === "missing"
          ? {
              name: t("installOps.doctorChecks.privacyName"),
              status: "warn",
              detail: t("installOps.doctorChecks.tccMissing", { dir: env.tccProbeDir }),
            }
          : {
              name: t("installOps.doctorChecks.privacyName"),
              status: "warn",
              detail: t("installOps.doctorChecks.tccCannotRead", { dir: env.tccProbeDir }),
              fix: t("installOps.doctorChecks.grantFullDiskAccess"),
            },
    );
  }

  if (env.selftest) {
    const run = env.selftest;
    out.push(
      ...(await guarded(t("installOps.doctorChecks.selftestName"), async () => {
        const result = await run();
        return [
          result.ok
            ? {
                name: t("installOps.doctorChecks.selftestName"),
                status: "ok" as const,
                detail: result.detail,
              }
            : {
                name: t("installOps.doctorChecks.selftestName"),
                status: "fail" as const,
                detail: result.detail,
                fix: t("installOps.doctorChecks.runAgentStatusAndLogs"),
              },
        ];
      })),
    );
  }
  return out;
}
