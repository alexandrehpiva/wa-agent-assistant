/**
 * Picks the service manager of the daemon by platform and exposes it behind the shape `ensureDaemon` and the doctor
 * already use. macOS gets exactly the launchd functions it always had; Linux and WSL get the systemd user unit; any
 * other platform keeps the launchd functions (which report `absent` outside macOS).
 */
import { isLinuxLike, type PlatformKind } from "../core/platform.js";
import { ServiceManager, type ServiceManagerKind, SYSTEMD_DEFAULT_UNIT } from "../core/systemd.js";
import {
  type LaunchdProbePorts,
  type LaunchdStartResult,
  type LaunchdState,
  launchdJobPid,
  launchdState,
  startLaunchdJob,
} from "./launchd-managed.js";
import {
  type SystemdProbePorts,
  type SystemdStopResult,
  startSystemdJob,
  stopSystemdJob,
  systemdJobPid,
  systemdState,
} from "./systemd-managed.js";

export function serviceManagerFor(kind: PlatformKind): ServiceManagerKind {
  return isLinuxLike(kind) ? ServiceManager.Systemd : ServiceManager.Launchd;
}

export interface ManagedService {
  manager: ServiceManagerKind;
  state(): Promise<LaunchdState>;
  start(): Promise<LaunchdStartResult>;
  jobPid(): Promise<number | null>;
  /** Stops the daemon through the service manager. Only systemd does it; launchd keeps the SIGTERM path. */
  stop(): Promise<SystemdStopResult>;
}

export function defaultManagedService(
  kind: PlatformKind,
  allowBootstrap: boolean,
  ports?: { launchd?: LaunchdProbePorts; systemd?: SystemdProbePorts },
): ManagedService {
  if (serviceManagerFor(kind) === ServiceManager.Systemd) {
    return {
      manager: ServiceManager.Systemd,
      state: () => systemdState(SYSTEMD_DEFAULT_UNIT, ports?.systemd),
      start: () => startSystemdJob({ allowBootstrap }, ports?.systemd),
      jobPid: () => systemdJobPid(SYSTEMD_DEFAULT_UNIT, ports?.systemd),
      stop: () => stopSystemdJob(SYSTEMD_DEFAULT_UNIT, ports?.systemd),
    };
  }
  return {
    manager: ServiceManager.Launchd,
    state: () => launchdState(undefined, ports?.launchd),
    start: () => startLaunchdJob({ allowBootstrap }, ports?.launchd),
    jobPid: () => launchdJobPid(undefined, ports?.launchd),
    stop: () => Promise.resolve("absent"),
  };
}
