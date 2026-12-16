/**
 * Which kind of machine the daemon runs on. macOS keeps every behavior it always had; `wsl` and `linux` select the
 * Linux equivalents (systemd user units, file-backed secrets, `notify-send`). Detection is a pure function of the
 * platform name and the environment, so tests inject both instead of running on each system.
 */
import { EnvKey, processEnv, readEnv } from "./env.js";

export type PlatformKind = "macos" | "wsl" | "linux" | "other";

/** True inside a WSL2 distribution (`WSL_DISTRO_NAME` or `WSL_INTEROP` is set). */
export function isWsl(env: NodeJS.ProcessEnv = processEnv()): boolean {
  return (readEnv(EnvKey.WslDistroName, env) ?? "") !== "" || (readEnv(EnvKey.WslInterop, env) ?? "") !== "";
}

export function platformKind(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = processEnv(),
): PlatformKind {
  if (platform === "darwin") return "macos";
  if (platform === "linux") return isWsl(env) ? "wsl" : "linux";
  return "other";
}

/** Linux in either flavor: the platforms the file-backed and systemd branches serve. */
export function isLinuxLike(kind: PlatformKind): boolean {
  return kind === "linux" || kind === "wsl";
}

/** A path on a Windows drive mounted into WSL (`/mnt/c/...`): no Unix permission bits, no unix sockets. */
export function isWindowsMountPath(path: string): boolean {
  return /^\/mnt\/[a-z](\/|$)/.test(path);
}
