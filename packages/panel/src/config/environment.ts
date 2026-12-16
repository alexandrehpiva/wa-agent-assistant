/**
 * The only place that reads `process.env`. Everything else receives plain values.
 */
import { homedir } from "node:os";
import { join } from "node:path";

export interface Environment {
  /** Home directory of the OS user. */
  homeDir: string;
  /** `$WA_PANEL_HOME`, when set. */
  panelHome: string | null;
  /** `$WA_AGENT_SOCKET`, when set. */
  agentSocket: string | null;
  /** `$PATH`, so a service started by the system can find `docker` and the model CLI. */
  path: string | null;
  /** True inside WSL (`$WSL_DISTRO_NAME` or `$WSL_INTEROP` is set). Absent counts as false. */
  wsl?: boolean;
  /** `$XDG_CONFIG_HOME`, when set to an absolute path: where the systemd user unit lives on Linux. */
  xdgConfigHome?: string | null;
}

export function readEnvironment(env: NodeJS.ProcessEnv = process.env): Environment {
  const panelHome = env.WA_PANEL_HOME?.trim();
  const agentSocket = env.WA_AGENT_SOCKET?.trim();
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  return {
    homeDir: homedir(),
    panelHome: panelHome ? panelHome : null,
    agentSocket: agentSocket ? agentSocket : null,
    path: env.PATH ? env.PATH : null,
    wsl: Boolean(env.WSL_DISTRO_NAME?.trim() || env.WSL_INTEROP?.trim()),
    xdgConfigHome: xdgConfigHome?.startsWith("/") ? xdgConfigHome : null,
  };
}

export function stateDirOf(environment: Environment): string {
  return environment.panelHome ?? join(environment.homeDir, ".wa-agent-panel");
}

export function defaultDaemonSocket(environment: Environment): string {
  return environment.agentSocket ?? join(environment.homeDir, ".wa-agent", "daemon.sock");
}

/** Directory of the systemd user units: `$XDG_CONFIG_HOME/systemd/user`, else `~/.config/systemd/user`. */
export function systemdUserDir(environment: Environment): string {
  return join(environment.xdgConfigHome ?? join(environment.homeDir, ".config"), "systemd", "user");
}

/** Environment for child processes (docker compose, launchctl): the current one plus the given values. */
export function childProcessEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...extra };
}
