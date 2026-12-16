/** Real CLI wiring: DaemonClient, daemon lifecycle, config.json and terminal. */
import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runsSummaryLine, summarizeRuns } from "../agent/run-trace.js";
import { createTranscriber } from "../audio/transcriber-factory.js";
import { browserDoctorChecks, createRealBrowserSetupDeps, resolveBrowserSetup } from "../browser/index.js";
import { DaemonClient, ensureDaemon, isDaemonRunning } from "../client/daemon-client.js";
import { defaultManagedService, serviceManagerFor } from "../client/service-managed.js";
import type { SystemdStopResult } from "../client/systemd-managed.js";
import type { RunRecord } from "../core/agent-ports.js";
import type { WaApi } from "../core/api.js";
import { EnvKey, processEnv, readEnv } from "../core/env.js";
import { type PlatformKind, platformKind } from "../core/platform.js";
import { ServiceManager } from "../core/systemd.js";
import { type PolicyConfig, WaError } from "../core/types.js";
import { findExecutable } from "../daemon/assistant-parts.js";
import { queryRunningBackends, runBackendDoctor } from "../daemon/backend-doctor.js";
import {
  loadAssistantConfig,
  loadPolicyConfig,
  type PolicyPatch,
  updatePolicyConfig,
} from "../daemon/config.js";
import { groupRunsDoctorChecks } from "../daemon/group-runs-doctor.js";
import { readLanguage, saveLanguage } from "../daemon/language-config.js";
import { DaemonAlreadyRunningError } from "../daemon/lock.js";
import { resolveDaemonPaths } from "../daemon/paths.js";
import { runWatchDoctor } from "../daemon/watch-doctor.js";
import { t } from "../i18n/index.js";
import { wakeDoctorChecks } from "../inbox/wake-doctor.js";
import {
  DEFAULT_MIN_CLAUDE_VERSION,
  type InstallDoctorEnv,
  runInstallDoctorChecks,
} from "../install/doctor-checks.js";
import { DEFAULT_LABEL } from "../install/ports.js";
import { createRealInstallEnv } from "../install/real.js";
import { realSandboxDepsPorts } from "../install/sandbox-deps.js";
import type { AssistantConfig } from "../policy/index.js";
import { assistantWorkspaceDir, DoctorWarningId, ttsConfigOf } from "../policy/index.js";
import { secretBackendOptions, usesFileSecrets } from "../secrets/secret-backends.js";
import { describeSecretStorage, SecretCheckStatus } from "../secrets/secret-storage-report.js";
import { VERSION } from "../service/version.js";
import { ttsDoctorReport } from "../tts/doctor.js";
import {
  BYPASS_SETTINGS_FILE,
  BypassSettingsLedger,
  describeDrift,
  findSettingsDrift,
} from "../unlock/bypass-settings.js";
import { realDbDoctorChecks } from "./commands/db-module.js";
import type { CliDeps, CliIo, DaemonControl, DaemonState } from "./context.js";
import { daemonSupervisionChecks } from "./daemon-doctor.js";
import type { DoctorCheck, DoctorEnv } from "./doctor.js";
import { detectMcpLaunch } from "./mcp-config.js";
import { readHidden } from "./terminal-input.js";

const STOP_WAIT_MS = 10_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Does the typed answer mean yes? The two words come from the catalog of the owner's language, never from a list here. */
export function isAffirmative(answer: string): boolean {
  const typed = answer.trim().toLowerCase();
  return (
    typed === t("cliCore.runtime.confirmYesShort").toLowerCase() ||
    typed === t("cliCore.runtime.confirmYesLong").toLowerCase()
  );
}

export function createTerminalIo(): CliIo {
  return {
    out: (text) => void process.stdout.write(text),
    err: (text) => void process.stderr.write(text),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    readStdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString("utf8");
    },
    confirm: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const answer = await rl.question(`${question} ${t("cliCore.runtime.confirmHint")} `);
        return isAffirmative(answer);
      } finally {
        rl.close();
      }
    },
  };
}

/**
 * Asks for the authenticator app code in the terminal, with hidden typing. Only with a TTY: without a terminal
 * there is nowhere to type, and the denial surfaces as an error (the WhatsApp request is the other channel).
 */
export async function promptGateCodeHidden(info: { words: string; attempt: number }): Promise<string | null> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return null;
  const lead =
    info.attempt === 1
      ? t("cliCore.runtime.promptCodeWords", { words: info.words })
      : t("cliCore.runtime.codeNotWorked");
  return readHidden(lead);
}

/** Does the CLI have somewhere for the user to type the code (stdin and stderr on a terminal)? */
function hasTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

/**
 * CLI client: with a TTY, the authenticator code is asked for in the terminal when an action needs approval.
 * Without a TTY (a Claude Code session or another program), it asks the daemon for the WhatsApp channel: for
 * the actions that support it, the account owner receives the request in their own chat and the call waits for the code.
 */
function cliClient(home: string | undefined): DaemonClient {
  return new DaemonClient({
    homeDir: home,
    actor: "cli",
    gateCodePrompt: promptGateCodeHidden,
    askOwnerOnWhatsApp: !hasTerminal(),
  });
}

/** `GET /health` on the socket, to get the daemon's pid and version. */
function fetchHealth(socketPath: string): Promise<{
  pid?: number;
  version?: string;
  startedAt?: number;
  buildFile?: string;
  buildMtimeMs?: number | null;
} | null> {
  return new Promise((resolve) => {
    const req = request({ socketPath, path: "/health", method: "GET", timeout: 1500 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        try {
          resolve(res.statusCode === 200 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Command line of a process (`ps`); `null` when it cannot be obtained. */
async function processCommand(pid: number): Promise<string | null> {
  try {
    const { stdout } = await promisify(execFile)("ps", ["-o", "command=", "-p", String(pid)]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** Recognizes the daemon command (`.../cli/main.js daemon run` or `wa daemon run`). */
const DAEMON_COMMAND = /(main\.[jt]s|\/wa)\s(.*\s)?daemon\s+run\b/;

export interface DaemonControlDeps {
  /** Sends the signal; defaults to `process.kill`. */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Command line of the process, to confirm the pid is the daemon's when the socket does not answer. */
  commandOf?: (pid: number) => Promise<string | null>;
  /** How long to wait for the daemon to stop; default 10 s. */
  stopWaitMs?: number;
  /** Does launchd manage the daemon? Default: real detection (loaded plist). */
  launchd?: NonNullable<Parameters<typeof ensureDaemon>[0]["launchd"]>;
  /** Runs the daemon in this process (default `runDaemon`). */
  runDaemon?: (options: { homeDir: string | undefined }) => Promise<unknown>;
  /** Pid of the process launchd runs for the daemon label (default: `launchctl print`). */
  launchdJobPid?: () => Promise<number | null>;
  /** Stops the daemon through the service manager (systemd unit). Default: real, only on Linux and WSL. */
  managedStop?: () => Promise<SystemdStopResult>;
  /** Pid of this process (default `process.pid`). */
  selfPid?: number;
  /** Terminal message (default: stderr). */
  notice?: (line: string) => void;
}

async function readPidFile(pidPath: string): Promise<number | null> {
  try {
    const pid = Number.parseInt((await readFile(pidPath, "utf8")).trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function createDaemonControl(home: string | undefined, deps: DaemonControlDeps = {}): DaemonControl {
  const paths = resolveDaemonPaths({ homeDir: home });
  const kill = deps.kill ?? ((pid, signal) => void process.kill(pid, signal));
  const commandOf = deps.commandOf ?? processCommand;
  const stopWaitMs = deps.stopWaitMs ?? STOP_WAIT_MS;
  const state = async (): Promise<DaemonState> => {
    const health = await fetchHealth(paths.socketPath);
    return { running: health !== null, pid: health?.pid ?? null, version: health?.version ?? null };
  };
  const waitStopped = async (pid: number | null): Promise<void> => {
    const deadline = Date.now() + stopWaitMs;
    while (Date.now() < deadline) {
      const stillAnswers = (await fetchHealth(paths.socketPath)) !== null;
      if (!stillAnswers && (pid === null || !isAlive(pid))) return;
      await sleep(100);
    }
  };
  /** Is the pid the daemon of this state directory: `/health` returns that pid, or the command line is the daemon's. */
  const confirmDaemonPid = async (pid: number): Promise<boolean> => {
    const health = await fetchHealth(paths.socketPath);
    if (health !== null) return health.pid === pid;
    const command = await commandOf(pid);
    return command !== null && DAEMON_COMMAND.test(command);
  };
  return {
    status: state,
    start: async () => {
      const before = await state();
      if (before.running) return { ...before, alreadyRunning: true };
      await ensureDaemon({
        homeDir: home,
        spawn: true,
        // An explicit start request may load an unloaded LaunchAgent; it never starts a stray daemon.
        launchd: deps.launchd ?? defaultLaunchd(home, true),
        onWaitingForLaunchd: deps.notice ?? ((line) => void process.stderr.write(`${line}\n`)),
      });
      return { ...(await state()), alreadyRunning: false };
    },
    /**
     * Only signals a pid confirmed as the daemon's: `/health` returns the real pid and it must match the pid
     * file; if it does not, the file is stale and the shutdown goes through the socket. With no answer on the
     * socket, the pid file's pid is signaled only if its command line is the daemon's.
     */
    stop: async () => {
      // With the systemd unit active (or waiting to restart after a crash) the stop goes through systemd: a signal
      // or a stale pid file would let `Restart=on-failure` bring the daemon back.
      const managed = await (
        deps.managedStop ??
        (() =>
          home === undefined &&
          !readEnv(EnvKey.AgentHome) &&
          serviceManagerFor(platformKind()) === ServiceManager.Systemd
            ? defaultManagedService(platformKind(), false).stop()
            : Promise.resolve<SystemdStopResult>("absent"))
      )().catch(() => "absent" as const);
      if (managed === "stopped") {
        await waitStopped(null);
        return { wasRunning: true };
      }
      const filePid = await readPidFile(paths.pidPath);
      const health = await fetchHealth(paths.socketPath);
      if (health !== null) {
        if (typeof health.pid === "number" && health.pid === filePid) {
          kill(health.pid, "SIGTERM");
          await waitStopped(health.pid);
        } else {
          await cliClient(home).shutdown();
          await waitStopped(null);
        }
        return { wasRunning: true };
      }
      if (filePid === null || !isAlive(filePid)) return { wasRunning: false };
      const command = await commandOf(filePid);
      if (command === null || !DAEMON_COMMAND.test(command)) return { wasRunning: false };
      kill(filePid, "SIGTERM");
      await waitStopped(filePid);
      return { wasRunning: true };
    },
    logs: async (lines) => {
      try {
        return (await readFile(paths.logPath, "utf8"))
          .split("\n")
          .slice(-lines - 1)
          .join("\n");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
        throw error;
      }
    },
    run: async () => {
      const runDaemon = deps.runDaemon ?? (await import("../daemon/main.js")).runDaemon;
      const notice = deps.notice ?? ((line) => void process.stderr.write(`${line}\n`));
      try {
        await runDaemon({ homeDir: home });
        return;
      } catch (error) {
        if (!(error instanceof DaemonAlreadyRunningError)) throw error;
        const holder = typeof error.details?.pid === "number" ? error.details.pid : null;
        // The decision is "is this process the launchd job?" (the pid from `launchctl print` is mine).
        const jobPid = await (
          deps.launchdJobPid ??
          (() =>
            home === undefined && !readEnv(EnvKey.AgentHome)
              ? defaultManagedService(platformKind(), false).jobPid()
              : Promise.resolve(null))
        )().catch(() => null);
        const self = deps.selfPid ?? process.pid;
        if (jobPid !== self) {
          // Outside launchd (manual or detached): do not fight the daemon that is already running.
          notice(t("cliCore.runtime.daemonExitNotice", { message: error.message }));
          return;
        }
        // I am the launchd daemon and another process holds the lock: it is a stray daemon (launchd runs only one
        // per label). It is asked to exit with SIGTERM only if confirmed as a daemon of this state; otherwise I exit
        // with a non-zero code and launchd retries after the ThrottleInterval (with 0 it would give up).
        const confirmed = holder !== null && (await confirmDaemonPid(holder));
        if (!confirmed || holder === null) {
          throw new WaError(
            "NOT_CONNECTED",
            t("cliCore.runtime.launchdLockUnconfirmed", { holder: holder ?? "?", stateDir: paths.stateDir }),
            { reason: "lock_held_unconfirmed" },
          );
        }
        notice(t("cliCore.runtime.strayTakeover", { holder }));
        kill(holder, "SIGTERM");
        await waitStopped(holder);
        if (isAlive(holder) || (await fetchHealth(paths.socketPath)) !== null) {
          throw new WaError(
            "NOT_CONNECTED",
            t("cliCore.runtime.launchdStrayNotStopped", { holder, ms: stopWaitMs }),
            { reason: "stray_did_not_stop" },
          );
        }
        await runDaemon({ homeDir: home });
      }
    },
  };
}

/**
 * launchd for the default state directory. With a custom home launchd manages ANOTHER directory, so it does not
 * apply. `allowBootstrap` is only set by `wa daemon start` (explicit request); other commands do not load a job the
 * user unloaded on purpose (for example during a migration).
 */
export function defaultLaunchd(
  home: string | undefined,
  allowBootstrap: boolean,
  kind: PlatformKind = platformKind(),
): NonNullable<Parameters<typeof ensureDaemon>[0]["launchd"]> | undefined {
  if (home !== undefined || readEnv(EnvKey.AgentHome)) return undefined;
  const service = defaultManagedService(kind, allowBootstrap);
  return { manager: service.manager, state: service.state, start: service.start };
}

/** Builds the real dependencies. `home` comes from `--home` (or the environment, handled in `resolveDaemonPaths`). */
export function createRealDeps(home: string | undefined): CliDeps {
  const paths = resolveDaemonPaths({ homeDir: home });
  let client: Promise<WaApi> | undefined;
  const api = (): Promise<WaApi> => {
    client ??= ensureDaemon({
      homeDir: home,
      spawn: true,
      // With a custom home launchd manages ANOTHER state directory: it only applies to the default one.
      launchd: defaultLaunchd(home, false),
      onWaitingForLaunchd: (line) => void process.stderr.write(`${line}\n`),
    }).then(() => cliClient(home));
    return client;
  };
  const managed = defaultManagedService(platformKind(), false);
  const doctorEnv: DoctorEnv = {
    nodeVersion: process.version,
    stateDir: paths.stateDir,
    configPath: paths.configPath,
    statPath: async (path) => {
      try {
        return { exists: true, mode: (await stat(path)).mode & 0o777 };
      } catch {
        return { exists: false, mode: 0 };
      }
    },
    daemonRunning: () => isDaemonRunning(home),
    connectionStatus: () => new DaemonClient({ homeDir: home, actor: "cli" }).status(),
    assistantChecks: () => assistantDoctorChecks(paths, home),
    language: async () => ({ env: readEnv(EnvKey.AgentLang), config: await readLanguage(paths) }),
    encryptionChecks: async () => {
      // FileVault off, already accepted by the user, is not pending (unreadable config = normal warning).
      const accepted = await loadAssistantConfig(paths)
        .then((c) => c.doctor.acceptedWarnings.find((w) => w.id === DoctorWarningId.FileVault))
        .catch(() => undefined);
      const secretOptions = secretBackendOptions(paths.stateDir);
      const storage = usesFileSecrets(secretOptions.kind) ? describeSecretStorage(secretOptions) : null;
      return [
        ...(await realDbDoctorChecks(home, accepted)),
        // Only where secrets live in files (Linux, WSL2); nothing is added on macOS.
        ...(storage
          ? [
              {
                name: t("fileSecrets.storage.doctorName"),
                status: storage.status === SecretCheckStatus.Ok ? ("ok" as const) : ("warn" as const),
                detail: storage.checks.map((c) => c.message).join(" "),
              },
            ]
          : []),
      ];
    },
    groupRunChecks: async () => groupRunsDoctorChecks(paths.stateDir),
    runChecks: async () => {
      if (!(await isDaemonRunning(home))) return [];
      const runs = await cliClient(home).callModule<RunRecord[]>("agentRuns", { limit: 500 });
      const zone = await loadAssistantConfig(paths)
        .then((c) => c.timezone)
        .catch(() => null);
      const summary = summarizeRuns(runs, Date.now() - 24 * 3_600_000);
      return [
        {
          name: t("cliCore.runtime.assistantRuns"),
          status: summary.latestFailed ? "warn" : "ok",
          detail: runsSummaryLine(summary, zone),
          ...(summary.failed > 0 ? { fix: t("cliCore.runtime.seeTrace") } : {}),
        },
      ];
    },
    groupPolicy: async () => {
      const policy = await loadPolicyConfig(paths);
      return {
        allowGroups: policy.allowGroups,
        groupSendConfirmation: policy.groupSendConfirmation,
        groupsWithoutConfirmation: policy.groupsWithoutConfirmation.length,
      };
    },
    supervisionChecks: () =>
      daemonSupervisionChecks({
        health: () => fetchHealth(paths.socketPath),
        // With a custom home launchd manages another directory: only the default one counts.
        manager: managed.manager,
        launchd: () =>
          home === undefined && !readEnv(EnvKey.AgentHome) ? managed.state() : Promise.resolve("absent"),
        jobPid: () => managed.jobPid(),
        label: DEFAULT_LABEL,
        fileMtime: async (file) => {
          try {
            return Math.floor((await stat(file)).mtimeMs);
          } catch {
            return null;
          }
        },
        processStartMs: async (pid) => {
          try {
            const { stdout } = await promisify(execFile)("ps", ["-o", "lstart=", "-p", String(pid)]);
            const ms = Date.parse(stdout.trim());
            return Number.isNaN(ms) ? null : ms;
          } catch {
            return null;
          }
        },
        localBuildFile: import.meta.url.endsWith(".js")
          ? fileURLToPath(new URL("../daemon/server.js", import.meta.url))
          : null,
        clock: (ms) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }),
      }),
  };
  const explicitHome = home ?? readEnv(EnvKey.AgentHome);
  return {
    api,
    io: createTerminalIo(),
    daemon: createDaemonControl(home),
    policy: {
      configPath: paths.configPath,
      read: () => loadPolicyConfig(paths),
      update: async (patch) => {
        // With the daemon up the change goes through it (human escalation gate); without a daemon it is written
        // directly and the escalation diff runs on the next start.
        if (await isDaemonRunning(home)) {
          if (!hasTerminal()) {
            process.stderr.write(t("cliCore.runtime.noTerminalPolicy"));
          }
          const policy = await cliClient(home).callModule<PolicyConfig>("policyUpdate", { patch });
          return { policy, reloaded: true };
        }
        const policy = await updatePolicyConfig(paths, patch as PolicyPatch);
        return { policy, reloaded: false };
      },
    },
    language: {
      configPath: paths.configPath,
      read: async () => ({ env: readEnv(EnvKey.AgentLang), config: await readLanguage(paths) }),
      save: async (locale) => {
        await saveLanguage(paths, locale);
        // A running daemon reloads the file (the language is outside the approved configuration: no dialog for it).
        if (!(await isDaemonRunning(home))) return { reloaded: false };
        try {
          await cliClient(home).reloadConfig();
          return { reloaded: true };
        } catch (error) {
          return { reloaded: false, reloadError: error instanceof Error ? error.message : String(error) };
        }
      },
    },
    doctorEnv,
    mcp: { launch: detectMcpLaunch(import.meta.url), ...(explicitHome ? { home: explicitHome } : {}) },
    now: () => Date.now(),
    assistantTimeZone: async () => {
      try {
        return (await loadAssistantConfig(paths)).timezone;
      } catch {
        return null;
      }
    },
    sleep,
    version: VERSION,
  };
}

/**
 * The queue accounts (ok, blocked until HH:MM, not logged in) and the state of each queue: running (asked to the
 * daemon), approved awaiting restart, and proposed in `config.json`.
 */
async function assistantBackendChecks(
  paths: ReturnType<typeof resolveDaemonPaths>,
  home: string | undefined,
  config: AssistantConfig,
): Promise<DoctorCheck[]> {
  return runBackendDoctor({
    stateDir: paths.stateDir,
    configured: config.backends,
    running: await queryRunningBackends({
      daemonRunning: () => isDaemonRunning(home),
      callModule: (method, body) => cliClient(home).callModule(method, body),
    }),
    command:
      config.runner.command ??
      (await findExecutable("claude", processEnv(), [
        join(readEnv(EnvKey.Home) ?? homedir(), ".local", "bin"),
      ])),
    agentCommand:
      config.runner.agentCommand ??
      (await findExecutable("agent", processEnv(), [
        join(readEnv(EnvKey.Home) ?? homedir(), ".local", "bin"),
      ])) ??
      (await findExecutable("cursor-agent", processEnv(), [
        join(readEnv(EnvKey.Home) ?? homedir(), ".local", "bin"),
      ])),
    home: readEnv(EnvKey.Home) ?? homedir(),
  });
}

/**
 * Assistant checks for `wa doctor`. When disabled on disk: an informational line plus the queue, because the daemon
 * may still be running it and an account pending at first start must show up.
 */
export async function assistantDoctorChecks(
  paths: ReturnType<typeof resolveDaemonPaths>,
  home: string | undefined,
): Promise<DoctorCheck[]> {
  const config = await loadAssistantConfig(paths);
  if (!config.enabled) {
    return [
      { name: t("cliCore.runtime.assistantName"), status: "ok", detail: t("cliCore.runtime.disabled") },
      ...(await assistantBackendChecks(paths, home, config)),
    ];
  }
  const install = await createRealInstallEnv({ home, daemonRunning: () => isDaemonRunning(home) });
  const run = promisify(execFile);
  const env: InstallDoctorEnv = {
    install,
    label: DEFAULT_LABEL,
    minClaudeVersion: DEFAULT_MIN_CLAUDE_VERSION,
    apiKeyPresent: Boolean(readEnv(EnvKey.AnthropicApiKey)),
    platform: platformKind(),
    ffmpeg: async () => {
      const found = await findExecutable("ffmpeg", processEnv(), ["/opt/homebrew/bin", "/usr/local/bin"]);
      if (!found) return { ok: false, detail: t("cliCore.runtime.ffmpegNotFound") };
      try {
        await run(found, ["-version"], { timeout: 10_000 });
        return { ok: true, detail: found };
      } catch (error) {
        return { ok: false, detail: error instanceof Error ? error.message : String(error) };
      }
    },
    transcriberAvailable: config.audio.enabled
      ? async () => {
          // Same transcriber as the daemon (backend, model, installed state and the fallback).
          const transcriber = await createTranscriber(config.audio.transcriber, {
            env: processEnv(),
            home: readEnv(EnvKey.Home) ?? homedir(),
            findExecutable,
            platform: platformKind(),
          });
          const result = await transcriber.available();
          const tempo =
            config.audio.tempo === 1 ? "" : t("cliCore.runtime.tempoSuffix", { factor: config.audio.tempo });
          return {
            ok: result.ok,
            detail: t("cliCore.runtime.transcriberDetail", {
              kind: config.audio.transcriber.kind,
              detail: result.detail,
              tempo,
            }),
          };
        }
      : null,
    // The same speech parts as the daemon (venv, model, espeak-ng, absolute ffmpeg, `say` fallback).
    ttsAvailable: async () =>
      ttsDoctorReport(ttsConfigOf(config), {
        home: readEnv(EnvKey.Home) ?? homedir(),
        ffmpeg: await findExecutable("ffmpeg", processEnv(), ["/opt/homebrew/bin", "/usr/local/bin"]),
        platform: platformKind(),
      }),
    workspaceDir: assistantWorkspaceDir(config, paths.stateDir),
    tccProbeDir: null,
    sandboxDeps: realSandboxDepsPorts(true),
    probeRead: async (dir) => {
      try {
        await readdir(dir);
        return "ok";
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "denied";
      }
    },
  };
  const browserSetup = await resolveBrowserSetup({
    ...createRealBrowserSetupDeps({
      settings: config.sessions.browser,
      stateDir: paths.stateDir,
      home: homedir(),
    }),
    // The doctor only looks: it does not create the browser directory.
    ensureDirs: async () => undefined,
  });
  return [
    ...(await runInstallDoctorChecks(env)),
    await bypassSettingsCheck(paths.stateDir),
    ...browserDoctorChecks(browserSetup),
    ...(await assistantBackendChecks(paths, home, config)),
    ...runWatchDoctor({
      stateDir: paths.stateDir,
      messagesDbPath: paths.dbPath,
      daemonRunning: await isDaemonRunning(home).catch(() => false),
    }),
    // Inbox wake bell (only reads the registry, the settings and the last wake; it sends nothing).
    ...(await wakeDoctorChecks({
      inboxEnabled: config.inbox.enabled,
      wakeSessions: config.inbox.wakeSessions,
      sessionsDir: join(homedir(), ".claude", "sessions"),
      settingsFiles: [
        { scope: "managed", file: "/Library/Application Support/ClaudeCode/managed-settings.json" },
        { scope: "user", file: join(homedir(), ".claude", "settings.json") },
      ],
      lastWakePath: join(paths.stateDir, "inbox-wake.json"),
      pidAlive: (pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === "EPERM";
        }
      },
      now: () => Date.now(),
    })),
  ];
}

/** Warning (never a block): Claude settings changed since a bypass was granted. */
async function bypassSettingsCheck(stateDir: string): Promise<DoctorCheck> {
  const records = await new BypassSettingsLedger(join(stateDir, BYPASS_SETTINGS_FILE)).list();
  if (records.length === 0) {
    return {
      name: t("cliCore.runtime.bypassName"),
      status: "ok",
      detail: t("cliCore.runtime.bypassNoRecord"),
    };
  }
  const drifted = await findSettingsDrift(records);
  if (drifted.length === 0) {
    return {
      name: t("cliCore.runtime.bypassName"),
      status: "ok",
      detail: t("cliCore.runtime.grantsUnchanged", { count: records.length }),
    };
  }
  return {
    name: t("cliCore.runtime.bypassName"),
    status: "warn",
    detail: t("cliCore.runtime.settingsDrift", { drift: describeDrift(drifted) }),
    fix: t("cliCore.runtime.settingsDriftFix"),
  };
}
