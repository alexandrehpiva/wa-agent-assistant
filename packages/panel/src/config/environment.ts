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
}

export function readEnvironment(env: NodeJS.ProcessEnv = process.env): Environment {
  const panelHome = env.WA_PANEL_HOME?.trim();
  const agentSocket = env.WA_AGENT_SOCKET?.trim();
  return {
    homeDir: homedir(),
    panelHome: panelHome ? panelHome : null,
    agentSocket: agentSocket ? agentSocket : null,
    path: env.PATH ? env.PATH : null,
  };
}

export function stateDirOf(environment: Environment): string {
  return environment.panelHome ?? join(environment.homeDir, ".wa-agent-panel");
}

export function defaultDaemonSocket(environment: Environment): string {
  return environment.agentSocket ?? join(environment.homeDir, ".wa-agent", "daemon.sock");
}

/** Environment for child processes (docker compose, launchctl): the current one plus the given values. */
export function childProcessEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...extra };
}
