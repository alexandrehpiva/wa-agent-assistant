/**
 * Real adapters of the installer ports (`launchctl`, `claude`, disk). Used only by the real CLI; tests use
 * fakes. The output parsers are pure functions and have their own tests.
 * The output formats of `launchctl print`, `claude mcp get` and `claude auth status` are not a stable contract:
 * parsing is tolerant and, when in doubt, the installer registers again instead of assuming it is the same.
 */
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { EnvKey, processEnv, readEnv } from "../core/env.js";
import { isLinuxLike, platformKind } from "../core/platform.js";
import { createSystemctlPort, ServiceManager, userUnitsDirFor } from "../core/systemd.js";
import { resolveDaemonPaths } from "../daemon/paths.js";
import { t } from "../i18n/index.js";
import type {
  ClaudeCliPort,
  InstallEnv,
  InstallFs,
  LaunchctlPort,
  LaunchctlState,
  McpRegistration,
} from "./ports.js";

const execFileAsync = promisify(execFile);
const EXEC_TIMEOUT_MS = 30_000;

export type Exec = (command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

const realExec: Exec = (command, args) =>
  execFileAsync(command, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });

export function parseLaunchctlPrint(stdout: string): LaunchctlState {
  const state = /^\s*state = (\S+)/m.exec(stdout)?.[1];
  const pid = /^\s*pid = (\d+)/m.exec(stdout)?.[1];
  return { loaded: true, ...(state ? { state } : {}), ...(pid ? { pid: Number(pid) } : {}) };
}

export function createLaunchctlPort(exec: Exec = realExec): LaunchctlPort {
  return {
    async bootstrap(domain, plistPath) {
      await exec("launchctl", ["bootstrap", domain, plistPath]);
    },
    async bootout(domain, label) {
      await exec("launchctl", ["bootout", `${domain}/${label}`]).catch(() => undefined);
    },
    async kickstart(domain, label, kill) {
      await exec("launchctl", ["kickstart", ...(kill ? ["-k"] : []), `${domain}/${label}`]);
    },
    async print(domain, label) {
      try {
        return parseLaunchctlPrint((await exec("launchctl", ["print", `${domain}/${label}`])).stdout);
      } catch {
        // `launchctl print` exits with an error when the service is not loaded.
        return { loaded: false };
      }
    },
  };
}

/** Reads the output of `claude mcp get <name>`; `null` if it is not user-scoped or cannot be understood. */
export function parseMcpGet(stdout: string): McpRegistration | null {
  const field = (name: string) => new RegExp(`^\\s*${name}:\\s*(.*)$`, "mi").exec(stdout)?.[1]?.trim();
  const scope = field("Scope");
  if (scope && !/user/i.test(scope)) return null;
  const command = field("Command");
  if (!command) return null;
  const args = (field("Args") ?? "").split(/\s+/).filter((a) => a.length > 0);
  const env: Record<string, string> = {};
  const block = /^\s*Environment:\s*\n((?:\s+\S+=.*\n?)*)/im.exec(stdout)?.[1] ?? "";
  for (const line of block.split("\n")) {
    const match = /^\s*([^=\s]+)=(.*)$/.exec(line);
    if (match?.[1]) env[match[1]] = (match[2] ?? "").trim();
  }
  return { command, args, env };
}

export function parseAuthStatus(stdout: string): {
  loggedIn: boolean;
  detail: string;
  authMethod?: string | null;
} {
  const text = stdout.trim();
  try {
    const json = JSON.parse(text) as { loggedIn?: unknown; authMethod?: unknown };
    if (typeof json.loggedIn === "boolean") {
      return {
        loggedIn: json.loggedIn,
        detail: json.loggedIn ? t("installOps.real.loggedIn") : t("installOps.real.notLoggedIn"),
        authMethod: typeof json.authMethod === "string" ? json.authMethod : null,
      };
    }
  } catch {
    // not JSON: falls back to text
  }
  const loggedIn = /logged in/i.test(text) && !/not logged in/i.test(text);
  return { loggedIn, detail: loggedIn ? t("installOps.real.loggedIn") : t("installOps.real.notLoggedIn") };
}

export function createClaudeCliPort(command: string, exec: Exec = realExec): ClaudeCliPort {
  return {
    async version() {
      return (await exec(command, ["--version"])).stdout;
    },
    async authStatus() {
      try {
        return parseAuthStatus((await exec(command, ["auth", "status"])).stdout);
      } catch {
        return { loggedIn: false, detail: t("installOps.real.notLoggedIn") };
      }
    },
    async mcpGet(name) {
      try {
        return parseMcpGet((await exec(command, ["mcp", "get", name])).stdout);
      } catch {
        return null;
      }
    },
    async mcpAdd(name, registration) {
      const env = Object.entries(registration.env).flatMap(([k, v]) => ["--env", `${k}=${v}`]);
      await exec(command, [
        "mcp",
        "add",
        "--scope",
        "user",
        name,
        ...env,
        "--",
        registration.command,
        ...registration.args,
      ]);
    },
    async mcpRemove(name) {
      await exec(command, ["mcp", "remove", name, "--scope", "user"]);
    },
  };
}

export function createRealFs(): InstallFs {
  return {
    async readText(path) {
      try {
        return await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    async writeText(path, content, mode) {
      await writeFile(path, content, { mode });
      await chmod(path, mode);
    },
    async mkdir(path, mode) {
      await mkdir(path, { recursive: true, mode });
    },
    chmod: (path, mode) => chmod(path, mode),
    remove: (path) => rm(path, { force: true }),
    async stat(path) {
      try {
        return { exists: true, mode: (await stat(path)).mode & 0o777 };
      } catch {
        return { exists: false, mode: 0 };
      }
    },
  };
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** First executable `claude` on the PATH or in `~/.local/bin`. */
export async function findClaude(pathEnv = readEnv(EnvKey.Path) ?? ""): Promise<string | null> {
  const dirs = [...pathEnv.split(delimiter), join(homedir(), ".local", "bin")];
  for (const dir of dirs) {
    if (dir && (await isExecutable(join(dir, "claude")))) return join(dir, "claude");
  }
  return null;
}

const BREW_NODE = "/opt/homebrew/bin/node";

export interface RealInstallEnvOptions {
  home?: string;
  daemonRunning: () => Promise<boolean>;
  exec?: Exec;
  /** Platform and environment used to choose the service manager; default: the real ones. */
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

/** Real installer environment. Only the CLI calls this, never the tests. */
export async function createRealInstallEnv(options: RealInstallEnvOptions): Promise<InstallEnv> {
  const paths = resolveDaemonPaths({ homeDir: options.home });
  const env = options.env ?? processEnv();
  const kind = platformKind(options.platform, env);
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const cliEntry = join(root, "dist", "cli", "main.js");
  const mcpEntry = join(root, "dist", "mcp", "main.js");
  const claudePath = await findClaude();
  const fs = createRealFs();
  return {
    launchctl: createLaunchctlPort(options.exec),
    claude: claudePath ? createClaudeCliPort(claudePath, options.exec) : null,
    claudePath,
    fs,
    nodeVersion: process.version,
    nodePath: (await isExecutable(BREW_NODE)) ? BREW_NODE : process.execPath,
    cliEntry,
    mcpEntry,
    entriesExist: async () => (await fs.stat(cliEntry)).exists && (await fs.stat(mcpEntry)).exists,
    stateDir: paths.stateDir,
    customHome: options.home ?? readEnv(EnvKey.AgentHome),
    configPath: paths.configPath,
    launchAgentsDir: join(homedir(), "Library", "LaunchAgents"),
    uid: process.getuid?.() ?? 0,
    daemonRunning: options.daemonRunning,
    ...(isLinuxLike(kind)
      ? {
          serviceManager: ServiceManager.Systemd,
          systemctl: createSystemctlPort(options.exec ?? realExec),
          userUnitsDir: userUnitsDirFor(env),
          inWsl: kind === "wsl",
          readProcVersion: () => readFile("/proc/version", "utf8").catch(() => null),
        }
      : {}),
  };
}
