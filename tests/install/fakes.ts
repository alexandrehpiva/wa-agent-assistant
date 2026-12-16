/** Fakes for the installer ports: nothing here touches the real launchd, `claude` or disk. */
import type {
  ClaudeCliPort,
  InstallEnv,
  InstallFs,
  LaunchctlPort,
  LaunchctlState,
  McpRegistration,
  SystemctlPort,
  SystemctlUnitState,
} from "../../src/install/ports.js";

export class FakeLaunchctl implements LaunchctlPort {
  calls: string[] = [];
  loaded = false;
  async bootstrap(domain: string, plistPath: string): Promise<void> {
    this.calls.push(`bootstrap ${domain} ${plistPath}`);
    this.loaded = true;
  }
  async bootout(domain: string, label: string): Promise<void> {
    this.calls.push(`bootout ${domain}/${label}`);
    this.loaded = false;
  }
  async kickstart(domain: string, label: string, kill: boolean): Promise<void> {
    this.calls.push(`kickstart${kill ? " -k" : ""} ${domain}/${label}`);
  }
  async print(): Promise<LaunchctlState> {
    return this.loaded ? { loaded: true, state: "running", pid: 99 } : { loaded: false };
  }
}

export class FakeClaude implements ClaudeCliPort {
  calls: string[] = [];
  registered: McpRegistration | null = null;
  versionText = "2.1.0 (Claude Code)";
  loggedIn = true;
  /** What `claude auth status` reports as the login method (`claude.ai` = a subscription login). */
  authMethod: string | null = null;
  async version(): Promise<string> {
    return this.versionText;
  }
  async authStatus(): Promise<{ loggedIn: boolean; detail: string; authMethod?: string | null }> {
    return {
      loggedIn: this.loggedIn,
      detail: this.loggedIn ? "logged in" : "not logged in",
      authMethod: this.authMethod,
    };
  }
  async mcpGet(): Promise<McpRegistration | null> {
    return this.registered;
  }
  async mcpAdd(name: string, registration: McpRegistration): Promise<void> {
    this.calls.push(`add ${name}`);
    this.registered = registration;
  }
  async mcpRemove(name: string): Promise<void> {
    this.calls.push(`remove ${name}`);
    this.registered = null;
  }
}

/** In-memory file system; the keys are paths. */
export class FakeFs implements InstallFs {
  files = new Map<string, { content: string; mode: number }>();
  dirs = new Map<string, number>();
  writes: string[] = [];
  async readText(path: string): Promise<string | null> {
    return this.files.get(path)?.content ?? null;
  }
  async writeText(path: string, content: string, mode: number): Promise<void> {
    this.writes.push(path);
    this.files.set(path, { content, mode });
  }
  async mkdir(path: string, mode: number): Promise<void> {
    this.dirs.set(path, mode);
  }
  async chmod(path: string, mode: number): Promise<void> {
    const file = this.files.get(path);
    if (file) file.mode = mode;
    else this.dirs.set(path, mode);
  }
  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
  async stat(path: string): Promise<{ exists: boolean; mode: number }> {
    const file = this.files.get(path);
    if (file) return { exists: true, mode: file.mode };
    const dir = this.dirs.get(path);
    return dir === undefined ? { exists: false, mode: 0 } : { exists: true, mode: dir };
  }
}

export interface FakeEnvBundle {
  env: InstallEnv;
  launchctl: FakeLaunchctl;
  claude: FakeClaude;
  fs: FakeFs;
}

export function makeFakeEnv(overrides: Partial<InstallEnv> = {}): FakeEnvBundle {
  const launchctl = new FakeLaunchctl();
  const claude = new FakeClaude();
  const fs = new FakeFs();
  const env: InstallEnv = {
    launchctl,
    claude,
    claudePath: "/home/test/.local/bin/claude",
    fs,
    nodeVersion: "v24.1.0",
    nodePath: "/opt/homebrew/bin/node",
    cliEntry: "/pkg/dist/cli/main.js",
    mcpEntry: "/pkg/dist/mcp/main.js",
    entriesExist: async () => true,
    stateDir: "/state/.wa-agent",
    configPath: "/state/.wa-agent/config.json",
    launchAgentsDir: "/state/LaunchAgents",
    uid: 501,
    daemonRunning: async () => true,
    ...overrides,
  };
  return { env, launchctl, claude, fs };
}

/** Fake `systemctl --user`: records the calls and keeps a tiny model of one unit. */
export class FakeSystemctl implements SystemctlPort {
  calls: string[] = [];
  sessionAvailable = true;
  enabled = false;
  active = false;
  mainPid: number | null = null;
  async userSessionAvailable(): Promise<boolean> {
    return this.sessionAvailable;
  }
  async daemonReload(): Promise<void> {
    this.calls.push("daemon-reload");
  }
  async enableNow(unit: string): Promise<void> {
    this.calls.push(`enable --now ${unit}`);
    this.enabled = true;
    this.active = true;
    this.mainPid = 4242;
  }
  async disableNow(unit: string): Promise<void> {
    this.calls.push(`disable --now ${unit}`);
    this.enabled = false;
    this.active = false;
    this.mainPid = null;
  }
  async start(unit: string): Promise<void> {
    this.calls.push(`start ${unit}`);
    this.active = true;
  }
  async restart(unit: string): Promise<void> {
    this.calls.push(`restart ${unit}`);
    this.active = true;
  }
  async show(): Promise<SystemctlUnitState | null> {
    if (!this.sessionAvailable) return null;
    return {
      loadState: "loaded",
      activeState: this.active ? "active" : "inactive",
      unitFileState: this.enabled ? "enabled" : "disabled",
      mainPid: this.mainPid,
    };
  }
}

export interface FakeSystemdBundle extends FakeEnvBundle {
  systemctl: FakeSystemctl;
}

/** Environment of a Linux machine: the systemd branch of the installer, with `launchctl` left untouched. */
export function makeFakeSystemdEnv(overrides: Partial<InstallEnv> = {}): FakeSystemdBundle {
  const systemctl = new FakeSystemctl();
  const bundle = makeFakeEnv({
    nodePath: "/usr/bin/node",
    stateDir: "/home/alice/.wa-agent",
    configPath: "/home/alice/.wa-agent/config.json",
    claudePath: "/home/alice/.local/bin/claude",
    serviceManager: "systemd",
    systemctl,
    userUnitsDir: "/home/alice/.config/systemd/user",
    ...overrides,
  });
  return { ...bundle, systemctl };
}
