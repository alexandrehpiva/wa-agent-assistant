/**
 * Node executable written into the inbox hook. Claude Code runs the hook with `/bin/sh -c`; when launched from VS Code,
 * Finder or in the background, PATH lacks `/opt/homebrew/bin`, and a bare `node` becomes "command not found" (exit 127)
 * on every PreToolUse, PostToolUse, UserPromptSubmit and Stop. So the hook carries an absolute path: the stable
 * Homebrew link when it exists (it survives `brew upgrade node`), otherwise the node that is running now.
 * On Linux and WSL the order is the other way round: the running node comes first, because `/usr/local/bin/node` may
 * be an unrelated (older) install while the daemon runs under nvm or fnm, whose path is not in the macOS list.
 */
import { accessSync, constants } from "node:fs";
import { isLinuxLike, type PlatformKind, platformKind } from "../core/platform.js";

export const STABLE_NODE_PATHS = ["/opt/homebrew/bin/node", "/usr/local/bin/node"] as const;

export interface NodePathProbe {
  isExecutable(path: string): boolean;
  execPath: string;
  /** Absent = `macos`: the order every macOS install always had. */
  platform?: PlatformKind;
}

const realProbe: NodePathProbe = {
  isExecutable: (path) => {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
  execPath: process.execPath,
  platform: platformKind(),
};

export function resolveHookNodePath(probe: NodePathProbe = realProbe): string {
  const candidates = isLinuxLike(probe.platform ?? "macos")
    ? [probe.execPath, ...STABLE_NODE_PATHS]
    : STABLE_NODE_PATHS;
  return candidates.find((candidate) => probe.isExecutable(candidate)) ?? probe.execPath;
}
