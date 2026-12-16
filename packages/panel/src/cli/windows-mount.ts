import { posix } from "node:path";

/** Matches `/mnt/c` and anything below it: the Windows drives that WSL mounts (drvfs). */
const WINDOWS_MOUNT = /^\/mnt\/[a-z](\/|$)/;

/** True when the path lives on a Windows drive seen from WSL. The paths of this package are absolute. */
export function isWindowsMountPath(path: string): boolean {
  return WINDOWS_MOUNT.test(posix.normalize(path));
}

/** Warnings for the panel files that sit on a Windows drive; empty when none does. Only meaningful inside WSL. */
export function windowsMountWarnings(paths: { stateDir: string; daemonSocket: string }): string[] {
  const warnings: string[] = [];
  if (isWindowsMountPath(paths.stateDir)) {
    warnings.push(
      `WARNING: the state directory ${paths.stateDir} is on a Windows drive. Windows drives do not enforce the 0600/0700 permissions that protect the tokens. Keep it inside the WSL home (ext4), for example ~/.wa-agent-panel.`,
    );
  }
  if (isWindowsMountPath(paths.daemonSocket)) {
    warnings.push(
      `WARNING: the daemon socket ${paths.daemonSocket} is on a Windows drive, which does not support unix sockets or their permissions. Keep it inside the WSL home (ext4).`,
    );
  }
  return warnings;
}
