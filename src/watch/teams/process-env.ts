/**
 * Pieces shared by the two uses of the `teams` CLI (event reader and read client): minimal child-process
 * environment, content-free logger and argument guard. Nothing here interprets third-party text.
 */

/**
 * Variables `teams` needs: `PATH` and `HOME` (the Keychain and the state folder depend on `HOME`) and, if present,
 * the state folder and log level of the Teams CLI. No wa-agent-assistant variable (tokens, keys, database paths) is
 * passed to the child.
 */
export const TEAMS_CHILD_ENV_KEYS = ["PATH", "HOME", "TEAMS_AGENT_HOME", "TEAMS_AGENT_LOG_LEVEL"] as const;

/** Builds the child environment from a source (injectable in tests): only the allowed, defined variables. */
export function teamsChildEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of TEAMS_CHILD_ENV_KEYS) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** Minimal logger (pino-compatible). Only codes and counts: never line or message content. */
export interface TeamsSourceLogger {
  debug(obj: object | string, msg?: string): void;
  info(obj: object | string, msg?: string): void;
  warn(obj: object | string, msg?: string): void;
  error(obj: object | string, msg?: string): void;
}

export const silentTeamsLogger: TeamsSourceLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** A value passed as a positional or option argument must not become a CLI option (`-x`) nor be empty. */
export function assertPlainArgument(value: string, what: string): void {
  if (value.length === 0 || value.startsWith("-")) throw new Error(`invalid ${what} argument`);
}

/** Signals the child process by pid (it stays in the daemon's group, so launchd cleans it up if the daemon dies). */
export function killChild(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(pid, signal);
  } catch {
    // Already dead.
  }
}
