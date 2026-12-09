/**
 * Paths of the daemon's local state. Everything lives in `$WA_AGENT_HOME` or `~/.wa-agent` (0700).
 */
import { chmod, mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { EnvKey, processEnv } from "../core/env.js";
import { WaError } from "../core/types.js";

export const HOME_ENV_VAR = EnvKey.AgentHome;
/** Limit of the unix socket `sun_path` on macOS (104) minus the terminator margin. */
const MAX_SOCKET_PATH = 100;

export interface DaemonPaths {
  stateDir: string;
  authDir: string;
  dbPath: string;
  mediaDir: string;
  /** Default directory of `policy.mediaRoots`: the owner puts there what the agent may send. */
  outboxDir: string;
  configPath: string;
  socketPath: string;
  pidPath: string;
  logPath: string;
  qrPngPath: string;
}

export function resolveDaemonPaths(options: { homeDir?: string; env?: NodeJS.ProcessEnv } = {}): DaemonPaths {
  const env = options.env ?? processEnv();
  const stateDir = resolve(options.homeDir ?? env[HOME_ENV_VAR] ?? join(homedir(), ".wa-agent"));
  const socketPath = join(stateDir, "daemon.sock");
  if (socketPath.length > MAX_SOCKET_PATH) {
    throw new WaError(
      "INVALID_INPUT",
      `State directory path is too long for a unix socket (${socketPath.length} > ${MAX_SOCKET_PATH} chars). Set ${HOME_ENV_VAR} to a shorter path.`,
    );
  }
  return {
    stateDir,
    authDir: join(stateDir, "auth"),
    dbPath: join(stateDir, "db.sqlite"),
    mediaDir: join(stateDir, "media"),
    outboxDir: join(stateDir, "outbox"),
    configPath: join(stateDir, "config.json"),
    socketPath,
    pidPath: join(stateDir, "daemon.pid"),
    logPath: join(stateDir, "daemon.log"),
    qrPngPath: join(stateDir, "qr.png"),
  };
}

/** Creates the directories with 0700 (and fixes the permission if they already exist more open). */
export async function ensureStateDirs(paths: DaemonPaths): Promise<void> {
  for (const dir of [paths.stateDir, paths.authDir, paths.mediaDir, paths.outboxDir]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await stat(dir);
    if ((info.mode & 0o077) !== 0) await chmod(dir, 0o700);
  }
}

/** Ensures 0600 on a sensitive file, if it exists. */
export async function restrictFile(path: string): Promise<void> {
  try {
    await chmod(path, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
