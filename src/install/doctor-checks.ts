/**
 * Extra `wa doctor` checks for the assistant and autostart. They follow the shape of `DoctorCheck` and come in
 * through an injectable environment (like the core's `DoctorEnv`); the result of `runInstallDoctorChecks` is
 * concatenated to that of `runDoctor`.
 */
import type { DoctorCheck } from "../cli/doctor.js";
import { desiredPlist, plistHash } from "./plist.js";
import type { ClaudeCliPort, InstallEnv } from "./ports.js";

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
      detail: `could not run \`claude --version\`: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const found = parseVersion(raw);
  const min = parseVersion(minVersion);
  if (!found) return { ok: false, detail: `unrecognized version output "${raw}"` };
  if (min && compareVersions(found, min) < 0) {
    return { ok: false, detail: `${found.join(".")} (need >= ${minVersion})` };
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
    name: "Node.js (install)",
    status: nodeMajor(install.nodeVersion) >= MIN_NODE_MAJOR ? "ok" : "fail",
    detail: install.nodeVersion,
    ...(nodeMajor(install.nodeVersion) >= MIN_NODE_MAJOR
      ? {}
      : { fix: `Install Node ${MIN_NODE_MAJOR} or newer.` }),
  });

  // claude: presence, version, login
  if (!install.claude) {
    out.push({
      name: "claude CLI",
      status: "warn",
      detail: "not found",
      fix: "Install Claude Code (needed for the assistant and the MCP registration).",
    });
  } else {
    const claude = install.claude;
    out.push(
      ...(await guarded("claude CLI", async () => {
        const version = await checkClaudeVersion(claude, env.minClaudeVersion);
        const checks: DoctorCheck[] = [
          version.ok
            ? { name: "claude CLI", status: "ok", detail: version.detail }
            : { name: "claude CLI", status: "fail", detail: version.detail, fix: "Update Claude Code." },
        ];
        const auth = await claude.authStatus();
        checks.push(
          auth.loggedIn
            ? { name: "claude login", status: "ok", detail: auth.detail }
            : {
                name: "claude login",
                status: "fail",
                detail: auth.detail || "not logged in",
                fix: "Run `claude auth login`.",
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
          detail: "is set: runs may be billed per token instead of using the subscription",
          fix: "Unset ANTHROPIC_API_KEY for the daemon environment unless that is intended.",
        }
      : { name: "ANTHROPIC_API_KEY", status: "ok", detail: "not set" },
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
              fix: "Install ffmpeg (brew install ffmpeg) for voice notes.",
            },
      ];
    })),
  );

  if (env.transcriberAvailable) {
    const probe = env.transcriberAvailable;
    out.push(
      ...(await guarded("Transcriber", async () => {
        const result = await probe();
        return [
          result.ok
            ? { name: "Transcriber", status: "ok" as const, detail: result.detail }
            : {
                name: "Transcriber",
                status: "warn" as const,
                detail: result.detail,
                fix: "Install whisper-cpp and its model (docs/ASSISTANT.md section 7) or check assistant.audio.transcriber.*.",
              },
        ];
      })),
    );
  }

  if (env.ttsAvailable) {
    const probe = env.ttsAvailable;
    out.push(
      ...(await guarded("Text-to-speech", async () => {
        const result = await probe();
        return [
          result.ok
            ? { name: "Text-to-speech", status: "ok" as const, detail: result.detail }
            : {
                name: "Text-to-speech",
                status: "warn" as const,
                detail: result.detail,
                fix: result.fix ?? "Run scripts/tts-setup.sh (docs/ASSISTANT.md, voice replies section).",
              },
        ];
      })),
    );
  }

  // launchd
  out.push(
    ...(await guarded("LaunchAgent", async () => {
      const plist = desiredPlist(install, env.label);
      const existing = await install.fs.readText(plist.path);
      const checks: DoctorCheck[] = [];
      if (existing === null) {
        checks.push({
          name: "LaunchAgent plist",
          status: "warn",
          detail: `${plist.path} not installed`,
          fix: "Run `wa install`.",
        });
      } else if (plistHash(existing) !== plist.hash) {
        checks.push({
          name: "LaunchAgent plist",
          status: "warn",
          detail: "installed plist differs from the expected one (binary path or settings changed)",
          fix: "Run `wa install` to refresh it.",
        });
      } else {
        checks.push({
          name: "LaunchAgent plist",
          status: "ok",
          detail: `up to date (sha256 ${plist.hash.slice(0, 12)})`,
        });
      }
      const state = await install.launchctl.print(`gui/${install.uid}`, env.label);
      checks.push(
        state.loaded
          ? {
              name: "launchd state",
              status: "ok",
              detail: `${state.state ?? "loaded"}${state.pid ? ` (pid ${state.pid})` : ""}`,
            }
          : { name: "launchd state", status: "warn", detail: "not loaded", fix: "Run `wa install`." },
      );
      return checks;
    })),
  );

  // workspace permissions
  const workspace = await install.fs.stat(env.workspaceDir);
  if (!workspace.exists) {
    out.push({
      name: "Assistant workspace",
      status: "warn",
      detail: `${env.workspaceDir} does not exist`,
      fix: "Run `wa install` (creates it with mode 0700).",
    });
  } else if ((workspace.mode & 0o077) !== 0) {
    out.push({
      name: "Assistant workspace",
      status: "fail",
      detail: `${env.workspaceDir} has mode ${octal(workspace.mode)} (expected 0700)`,
      fix: `chmod 700 "${env.workspaceDir}"`,
    });
  } else {
    out.push({
      name: "Assistant workspace",
      status: "ok",
      detail: `${env.workspaceDir} (${octal(workspace.mode)})`,
    });
  }

  // TCC: the test runs in the terminal's process, not under launchd (so it may differ from the daemon's access)
  if (env.tccProbeDir) {
    const result = await env.probeRead(env.tccProbeDir).catch(() => "denied" as const);
    out.push(
      result === "ok"
        ? {
            name: "macOS privacy (TCC)",
            status: "ok",
            detail: `can read ${env.tccProbeDir} from this terminal [not confirmed under launchd]`,
          }
        : result === "missing"
          ? {
              name: "macOS privacy (TCC)",
              status: "warn",
              detail: `${env.tccProbeDir} does not exist; probe skipped`,
            }
          : {
              name: "macOS privacy (TCC)",
              status: "warn",
              detail: `cannot read ${env.tccProbeDir} [not confirmed under launchd]`,
              fix: "Grant Full Disk Access to the node binary used by the LaunchAgent (System Settings > Privacy & Security).",
            },
    );
  }

  if (env.selftest) {
    const run = env.selftest;
    out.push(
      ...(await guarded("Assistant selftest", async () => {
        const result = await run();
        return [
          result.ok
            ? { name: "Assistant selftest", status: "ok" as const, detail: result.detail }
            : {
                name: "Assistant selftest",
                status: "fail" as const,
                detail: result.detail,
                fix: "Run `wa agent status` and `wa daemon logs`.",
              },
        ];
      })),
    );
  }
  return out;
}
