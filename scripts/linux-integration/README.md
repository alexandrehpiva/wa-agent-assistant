# Linux integration test (Ubuntu 24.04 + systemd, in Docker)

Runs the built product inside a throwaway Ubuntu 24.04 container with systemd as PID 1 and an ordinary user,
and checks what unit tests cannot: the real `systemctl --user` behaviour of the daemon and panel units, secrets
in files, the doctor, notifications and the sandbox prerequisite.

## Requirements

- Docker that can run a privileged container (tested on Docker Desktop, linux/arm64, cgroup v2). The run
  needs network access (Ubuntu packages, Node tarball from nodejs.org, npm packages).
- A clean `git` checkout: the tree that is tested is `git archive HEAD`, so commit first. Uncommitted changes
  are not tested.

## Run

```sh
scripts/linux-integration/run.sh          # builds, runs, prints PASS/FAIL, removes everything it created
scripts/linux-integration/run.sh --keep   # keeps the container and the image for debugging (names are printed)
```

Exit code is non-zero when any assertion fails. Known product defects found by the run print `[KNOWN]` and do
not fail it; set `ITEST_STRICT=1` in the container environment to turn them into failures.

## What it does

`run.sh` builds an image (`Dockerfile`: Ubuntu 24.04, systemd, Node 24 from the official tarball verified against
`SHASUMS256.txt`, pnpm at the `packageManager` version), starts one uniquely named container
(`wa-wsl2-itest-<pid>`, privileged, `--cgroupns=host`, no published ports, nothing from the host home mounted,
no Docker socket), copies the committed tree in, runs `in-container.sh` as user `tester` (uid 1000, lingering
enabled) and removes the container and the image on exit. It compares `docker ps -a` before and after.

`in-container.sh` covers:

- A. systemd as PID 1, user manager, packages, Node and pnpm versions, `pnpm install --frozen-lockfile`
  (proves the native SQLite prebuilds on Linux arm64) and the builds.
- B. Daemon unit: `wa install` dry run, install, idempotence, crash restart, `wa daemon stop/start`, behaviour of
  `wa status` with the unit stopped, `wa doctor` (with and without `socat`), `wa uninstall`.
- C. The same install with spaces in `WA_AGENT_HOME` and in the code path.
- D. `wa totp setup` with the file backend: modes 600/700, the not-encrypted notice, the seed absent from `ps`,
  `/proc/*/cmdline`, log files and the journal.
- E. Panel: `wa-panel setup`, `service install/status/uninstall`, `systemd-analyze --user verify` of both units,
  `remote set` hints, `open --print`, `open` under `WSL_DISTRO_NAME` without any opener.
- F. `notifyOwnerOs` without a notifier and with a fake `notify-send` (hostile text arrives as one argument).
- G. Whether `bwrap --unshare-all --ro-bind / / true` works (informational).

## What it does not cover

Real WSL2 (kernel, `/etc/wsl.conf` systemd switch, `wslview`/`explorer.exe`/`powershell.exe` interop, `/mnt/c`),
Windows, Docker Desktop on the Windows side, a WhatsApp login, MongoDB and the panel server with its API
(the panel unit starts and restarts because MongoDB is unreachable), the Claude Code CLI itself, and macOS.
