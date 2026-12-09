/**
 * Node executable written into the inbox hook. Claude Code runs the hook with `/bin/sh -c`; when launched from VS Code,
 * Finder or in the background, PATH lacks `/opt/homebrew/bin`, and a bare `node` becomes "command not found" (exit 127)
 * on every PreToolUse, PostToolUse, UserPromptSubmit and Stop. So the hook carries an absolute path: the stable
 * Homebrew link when it exists (it survives `brew upgrade node`), otherwise the node that is running now.
 */
import { accessSync, constants } from "node:fs";

export const STABLE_NODE_PATHS = ["/opt/homebrew/bin/node", "/usr/local/bin/node"] as const;

export interface NodePathProbe {
  isExecutable(path: string): boolean;
  execPath: string;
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
};

export function resolveHookNodePath(probe: NodePathProbe = realProbe): string {
  return STABLE_NODE_PATHS.find((candidate) => probe.isExecutable(candidate)) ?? probe.execPath;
}
