/**
 * `wa doctor` check of what the assistant sandbox needs on Linux and WSL2. The assistant launches `claude` with the
 * sandbox on and `failIfUnavailable: true` (`agent/runner/launch-profile.ts`), so without `bwrap` (bubblewrap) and
 * `socat` it does not run. That stays so: this only tells the owner what to install. macOS needs nothing: no checks.
 *
 * The need for bubblewrap and socat, and that the sandbox does not work on WSL1, come from the Claude Code
 * documentation and were not verified on a real WSL. The WSL1 test (`/proc/version`) is also not verified on a real
 * WSL1: WSL1 reports a `-Microsoft` kernel without the `WSL2` marker, WSL2 reports `microsoft-standard-WSL2`.
 */
import { accessSync, constants, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { DoctorCheck } from "../cli/doctor.js";
import { EnvKey, processEnv, readEnv } from "../core/env.js";
import { isLinuxLike, type PlatformKind, platformKind } from "../core/platform.js";
import { t } from "../i18n/index.js";

export interface SandboxDepsPorts {
  kind: PlatformKind;
  /** Is the command on the PATH? */
  hasCommand(command: string): Promise<boolean>;
  /** Content of `/proc/version`; `null` when unreadable. */
  readProcVersion(): Promise<string | null>;
  /** The assistant is enabled: a missing dependency is a failure; otherwise only a warning. */
  assistantEnabled: boolean;
}

/** Command to look for -> apt package that provides it. */
const SANDBOX_COMMANDS: readonly { command: string; pkg: string }[] = [
  { command: "bwrap", pkg: "bubblewrap" },
  { command: "socat", pkg: "socat" },
];
/** Used by the daemon to inspect processes (`ps`) and open files (`lsof`). */
const PROCESS_COMMANDS: readonly { command: string; pkg: string }[] = [
  { command: "ps", pkg: "procps" },
  { command: "lsof", pkg: "lsof" },
];

/** WSL1 has a `Microsoft` kernel and no `WSL2` marker in `/proc/version`. [not verified on a real WSL1] */
export function looksLikeWsl1(procVersion: string): boolean {
  return /microsoft/i.test(procVersion) && !/wsl2/i.test(procVersion);
}

async function missingOf(
  ports: SandboxDepsPorts,
  wanted: readonly { command: string; pkg: string }[],
): Promise<{ command: string; pkg: string }[]> {
  const missing: { command: string; pkg: string }[] = [];
  for (const item of wanted) if (!(await ports.hasCommand(item.command))) missing.push(item);
  return missing;
}

export async function checkSandboxDeps(ports: SandboxDepsPorts): Promise<DoctorCheck[]> {
  if (!isLinuxLike(ports.kind)) return [];
  const failure = ports.assistantEnabled ? "fail" : "warn";
  const out: DoctorCheck[] = [];

  if (ports.kind === "wsl") {
    const version = await ports.readProcVersion().catch(() => null);
    if (version !== null && looksLikeWsl1(version)) {
      out.push({
        name: t("sandboxDeps.wslVersionName"),
        status: failure,
        detail: t("sandboxDeps.wsl1Detail"),
        fix: t("sandboxDeps.wsl1Fix"),
      });
    }
  }

  const sandboxMissing = await missingOf(ports, SANDBOX_COMMANDS);
  out.push(
    sandboxMissing.length === 0
      ? { name: t("sandboxDeps.sandboxName"), status: "ok", detail: t("sandboxDeps.sandboxOk") }
      : {
          name: t("sandboxDeps.sandboxName"),
          status: failure,
          detail: t("sandboxDeps.sandboxMissing", {
            missing: sandboxMissing.map((m) => m.command).join(", "),
          }),
          fix: t("sandboxDeps.installFix", { packages: sandboxMissing.map((m) => m.pkg).join(" ") }),
        },
  );

  const processMissing = await missingOf(ports, PROCESS_COMMANDS);
  out.push(
    processMissing.length === 0
      ? { name: t("sandboxDeps.processToolsName"), status: "ok", detail: t("sandboxDeps.processToolsOk") }
      : {
          name: t("sandboxDeps.processToolsName"),
          status: "warn",
          detail: t("sandboxDeps.processToolsMissing", {
            missing: processMissing.map((m) => m.command).join(", "),
          }),
          fix: t("sandboxDeps.installFix", { packages: processMissing.map((m) => m.pkg).join(" ") }),
        },
  );
  return out;
}

function isOnPath(command: string, pathEnv: string): boolean {
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, command), constants.X_OK);
      return true;
    } catch {
      // Not in this directory.
    }
  }
  return false;
}

/** Real ports: the process platform, the PATH and `/proc/version`. */
export function realSandboxDepsPorts(
  assistantEnabled: boolean,
  env: NodeJS.ProcessEnv = processEnv(),
): SandboxDepsPorts {
  return {
    kind: platformKind(process.platform, env),
    hasCommand: async (command) => isOnPath(command, readEnv(EnvKey.Path, env) ?? ""),
    readProcVersion: async () => {
      try {
        return readFileSync("/proc/version", "utf8");
      } catch {
        return null;
      }
    },
    assistantEnabled,
  };
}
