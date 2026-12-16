/**
 * Namespace `installSystemd`: the systemd user-unit counterpart of the launchd texts (install plan and result, the
 * `wa install status` lines, the daemon-start notices of the CLI, the supervisor check and the `wa doctor` lines).
 * Top-level keys are the areas. Keys are camelCase paths; values are the exact English texts.
 */
export default {
  client: {
    unitDisabled:
      'The daemon is stopped on purpose: its systemd unit {unit} is installed but disabled. Nothing was started. Start it with "wa daemon start" or "systemctl --user enable --now {unit}".',
    startFailed:
      'Could not ask systemd to start {unit} ("systemctl --user start {unit}" failed). Check "systemctl --user status {unit}" and {log}.',
    enabled:
      "Enabled the daemon unit {unit} (systemctl --user enable --now); waiting for systemd to start its daemon.",
    started:
      "systemd manages the daemon and it has not answered yet. Asked systemd to start {unit} (systemctl --user start); waiting (will not start another one).",
    notReady:
      'The daemon is managed by systemd and did not answer within {ms} ms. Check {log}, or run "systemctl --user status {unit}" and "systemctl --user restart {unit}".',
  },
  supervisor: {
    noUnit: "no systemd unit; daemon pid {pid}",
    systemdPid: "systemd (pid {pid})",
    disabled: "the systemd unit is disabled",
    notRunning: "the systemd unit is not running",
    jobPid: "the systemd unit runs pid {jobPid}",
    outsideSystemd:
      'the daemon answering the socket (pid {pid}) runs outside systemd; {job}. A build and "{restart}" do not reach it.',
    stopAndEnable: "Stop it (kill {pid}) and enable the unit: systemctl --user enable --now {unit}",
    restartUnit:
      'Restart the unit ("{restart}"): the systemd daemon asks the stray one to exit and takes over. Or stop it yourself: kill {pid}.',
  },
  plan: {
    writeUnit: "Write {path} (0644) only if its content changed (sha256 {hash})",
    reload: "Make systemd read the unit file",
    enable:
      "Enable the unit and start it now (starts at login; skipped when already enabled with an identical unit)",
    restartIfChanged: "Restart the daemon only if the unit changed and it was already running",
  },
  actions: {
    restartedChanged: "systemctl --user restart (unit changed)",
    enabledNow: "systemctl --user daemon-reload + enable --now",
    enabledNotLoaded: "systemctl --user enable --now (unit was identical but not enabled)",
    alreadyUpToDate: "systemd unit already installed and up to date",
  },
  unavailable: {
    wsl: 'systemd is not running in this WSL distribution, so the daemon cannot be installed as a service. To turn it on: as root add "[boot]" and "systemd=true" to /etc/wsl.conf, run "wsl --shutdown" in Windows, open the distribution again and run "wa install" again. Without systemd you can still start the daemon with "wa daemon start", but it will not restart on its own and will not start when you log in.',
    linux:
      'The systemd user session is not available ("systemctl --user" does not work), so the daemon cannot be installed as a service. Log in through a normal session (or run "loginctl enable-linger <your-user>" and log in again) so the user manager runs, then run "wa install" again. Without systemd you can still start the daemon with "wa daemon start", but it will not restart on its own and will not start when you log in.',
  },
  status: {
    unit: "systemd unit: {state} ({path})",
    service: "systemd: {state}",
    upToDate: "present, up to date",
    differs: "present, DIFFERS from expected",
    enabled: "enabled",
    notEnabled: "not enabled",
  },
  doctor: {
    unitName: "systemd unit",
    unitNotInstalled: "{path} not installed",
    unitDiffers: "installed unit differs from the expected one (binary path or settings changed)",
    unitUpToDate: "up to date (sha256 {hash})",
    stateName: "systemd state",
    stateEnabled: "{state}",
    notEnabled: "the unit is not enabled",
    runWaInstall: "Run `wa install`.",
    runWaInstallRefresh: "Run `wa install` to refresh it.",
    sessionName: "systemd user session",
    sessionOk: "`systemctl --user` works",
    sessionUnavailableWsl:
      "systemd is not running in this WSL distribution; the daemon only runs detached (`wa daemon start`), without restart and without starting at login",
    sessionUnavailableLinux:
      "the systemd user session is not reachable; the daemon only runs detached (`wa daemon start`), without restart and without starting at login",
    sessionFixWsl:
      'As root add "[boot]" and "systemd=true" to /etc/wsl.conf, run `wsl --shutdown` in Windows and reopen the distribution.',
    sessionFixLinux:
      "Log in through a normal session, or run `loginctl enable-linger <your-user>` and log in again.",
    wslName: "WSL version",
    wsl2: "WSL2",
    wsl1: "WSL1: systemd does not run in WSL1, so the daemon cannot be a service",
    wsl1Fix: "Convert the distribution to WSL2 from Windows: `wsl --set-version <distribution> 2`.",
    wslUnknown: "could not tell WSL1 from WSL2 [not confirmed]",
  },
} as const;
