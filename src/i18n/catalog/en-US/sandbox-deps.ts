/** Namespace `sandboxDeps`: `wa doctor` check of the assistant sandbox dependencies on Linux and WSL2. */
export default {
  sandboxName: "Assistant sandbox (bwrap, socat)",
  sandboxOk: "bwrap and socat found",
  sandboxMissing:
    "{missing} not found on the PATH. Without it the assistant does not run: the sandbox is mandatory and is never turned off.",
  processToolsName: "Process tools (ps, lsof)",
  processToolsOk: "ps and lsof found",
  processToolsMissing:
    "{missing} not found on the PATH. The daemon uses them to inspect processes and open files.",
  installFix:
    "Install with: sudo apt install {packages} (on another distribution, use its package manager for the same packages)",
  wslVersionName: "WSL version",
  wsl1Detail:
    "This looks like WSL 1, where the sandbox does not work, so the assistant does not run. The assistant needs WSL 2.",
  wsl1Fix: "In Windows PowerShell: wsl --set-version <distribution name> 2 (list the names with wsl -l -v)",
} as const;
