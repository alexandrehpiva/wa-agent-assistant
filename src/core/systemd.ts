/**
 * Shared pieces of the systemd user-unit support: which service manager owns the daemon, the unit naming, the
 * `systemctl --user` port with its real adapter, and the units directory. They live in `core` because the client
 * (`ensureDaemon`), the installer, the doctor and the restart plan all need the same words and none of them may
 * import another module's internals. The adapter only talks through an injected `exec`; tests use a fake.
 * Not verified against a real systemd here.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { EnvKey, processEnv, readEnv } from "./env.js";
import { WaError } from "./types.js";

/** Which service manager owns the daemon: launchd (macOS, the default) or a systemd user unit (Linux and WSL2). */
export const ServiceManager = {
  Launchd: "launchd",
  Systemd: "systemd",
} as const;
export type ServiceManagerKind = (typeof ServiceManager)[keyof typeof ServiceManager];

/** The launchd label the CLI uses by default; on Linux it maps to `SYSTEMD_DEFAULT_UNIT`. */
export const DEFAULT_SERVICE_LABEL = "com.wa-agent-assistant.daemon";
/** Unit name (without `.service`) used for the default label. */
export const SYSTEMD_DEFAULT_UNIT = "wa-agent-assistant-daemon";
const UNIT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Unit name for a `--label`. The default launchd label maps to `wa-agent-assistant-daemon`; any other label that is
 * already a safe unit name (letters, digits, `.`, `_`, `-`) is used as given; anything else is refused instead of
 * being turned into a file name.
 */
export function systemdUnitNameFor(label: string): string {
  if (label === DEFAULT_SERVICE_LABEL) return SYSTEMD_DEFAULT_UNIT;
  if (!UNIT_NAME_PATTERN.test(label)) {
    throw new WaError(
      "INVALID_INPUT",
      `"${label}" is not a valid systemd unit name (letters, digits, ".", "_", "-").`,
    );
  }
  return label;
}

export function systemdUnitFile(unitName: string): string {
  return `${unitName}.service`;
}

/** `$XDG_CONFIG_HOME/systemd/user`, or `~/.config/systemd/user` when the variable is unset or empty. */
export function userUnitsDirFor(
  env: NodeJS.ProcessEnv = processEnv(),
  home: string = readEnv(EnvKey.Home, env) ?? homedir(),
): string {
  const xdg = readEnv(EnvKey.XdgConfigHome, env);
  return join(xdg?.startsWith("/") ? xdg : join(home, ".config"), "systemd", "user");
}

/** State of a user unit according to `systemctl --user show`. */
export interface SystemctlUnitState {
  /** `loaded`, `not-found`, ... (`LoadState`). */
  loadState: string;
  /** `active`, `inactive`, `failed`, `activating`, ... (`ActiveState`). */
  activeState: string;
  /** `enabled`, `disabled`, `static`, ... (`UnitFileState`; empty when the unit has no file). */
  unitFileState: string;
  /** Main process pid, `null` when the unit has none. */
  mainPid: number | null;
}

/**
 * `systemctl --user` operations the installer needs. Mutating calls throw on failure, except `disableNow`, which (like
 * `launchctl bootout`) does not fail when the unit is not enabled.
 */
export interface SystemctlPort {
  /** Is the user manager reachable (`systemctl --user show-environment` works)? */
  userSessionAvailable(): Promise<boolean>;
  /** `systemctl --user daemon-reload`. */
  daemonReload(): Promise<void>;
  /** `systemctl --user enable --now <unit>`. */
  enableNow(unit: string): Promise<void>;
  /** `systemctl --user disable --now <unit>`; does not fail if the unit is not enabled. */
  disableNow(unit: string): Promise<void>;
  /** `systemctl --user start <unit>`: a no-op when it already runs. */
  start(unit: string): Promise<void>;
  /** `systemctl --user restart <unit>`. */
  restart(unit: string): Promise<void>;
  /** `systemctl --user show <unit>` (read-only); `null` when the user manager cannot be reached. */
  show(unit: string): Promise<SystemctlUnitState | null>;
}

/** `systemctl --user stop`, kept apart from `SystemctlPort` so existing fakes of that port stay valid. */
export interface SystemctlStopPort {
  /** `systemctl --user stop <unit>`: throws on failure, a no-op when the unit is not active. */
  stop(unit: string): Promise<void>;
}

/** Is the unit enabled (it starts at login)? `null` = the user manager could not be reached. */
export function isEnabled(state: SystemctlUnitState | null): boolean {
  return state?.unitFileState.startsWith("enabled") === true;
}

/** The injected process runner (`execFile`-like); the real CLI passes `node:child_process`. */
export type SystemctlExec = (command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

const SHOW_PROPERTIES = "LoadState,ActiveState,UnitFileState,MainPID";

/** Parses `systemctl show -p LoadState,ActiveState,UnitFileState,MainPID` (`KEY=value` lines). */
export function parseSystemctlShow(stdout: string): SystemctlUnitState {
  const values = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) values.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
  }
  const pid = Number.parseInt(values.get("MainPID") ?? "0", 10);
  return {
    loadState: values.get("LoadState") ?? "",
    activeState: values.get("ActiveState") ?? "",
    unitFileState: values.get("UnitFileState") ?? "",
    mainPid: Number.isInteger(pid) && pid > 0 ? pid : null,
  };
}

export function createSystemctlPort(exec: SystemctlExec): SystemctlPort & SystemctlStopPort {
  const run = (...args: string[]) => exec("systemctl", ["--user", ...args]);
  return {
    async userSessionAvailable() {
      try {
        await run("show-environment");
        return true;
      } catch {
        return false;
      }
    },
    async daemonReload() {
      await run("daemon-reload");
    },
    async enableNow(unit) {
      await run("enable", "--now", unit);
    },
    async disableNow(unit) {
      await run("disable", "--now", unit).catch(() => undefined);
    },
    async start(unit) {
      await run("start", unit);
    },
    async stop(unit) {
      await run("stop", unit);
    },
    async restart(unit) {
      await run("restart", unit);
    },
    async show(unit) {
      try {
        return parseSystemctlShow((await run("show", "-p", SHOW_PROPERTIES, unit)).stdout);
      } catch {
        return null;
      }
    },
  };
}
