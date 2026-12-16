# Running the panel and the assistant on Windows with WSL2

This guide takes a Windows machine from nothing to a working setup: the WhatsApp daemon (`wa`), the subjects panel (`wa-panel`) and, optionally, the assistant chat, all running inside Ubuntu on WSL2, with the panel opened in your Windows browser.

Related documents: [README.md](../README.md), [ASSISTANT.md](ASSISTANT.md), [PANEL-CHAT.md](PANEL-CHAT.md), [SECURITY-MODEL.md](SECURITY-MODEL.md), [TROUBLESHOOTING.md](TROUBLESHOOTING.md), [the panel README](../packages/panel/README.md).

Commands marked "not verified" were not run on a real Windows machine. The last section lists exactly what was and was not tested.

## Who this is for

- Windows 11 or Windows 10 with WSL2 and Ubuntu 24.04. Run everything inside the Ubuntu distribution; only the browser, and optionally Tailscale and Docker Desktop, live on the Windows side.
- A regular Linux machine works the same way. Skip the sections about the Windows side (the WSL2 VM, the Windows browser, Tailscale on Windows).
- Windows without WSL is not supported. Three reasons: the daemon talks to the CLI, the panel and the MCP server through a unix socket, which Node on Windows cannot open at a file path; the assistant runs Claude Code in a sandbox that does not exist on native Windows; and the 0600 and 0700 permissions that protect the tokens and secrets have no effect there.

## 1. Prepare WSL2

### 1.1 WSL2 and Ubuntu 24.04

In PowerShell, as a regular user:

```powershell
wsl --install -d Ubuntu-24.04
wsl -l -v
```

The `VERSION` column must say `2`. If it says `1`, run `wsl --set-version Ubuntu-24.04 2`. WSL1 is not supported: the Claude Code sandbox the assistant needs is documented to require WSL2 (not verified here).

### 1.2 Turn systemd on

The daemon and the panel run as systemd user services, and Docker Engine as a system service. Inside Ubuntu, add these lines to `/etc/wsl.conf` (create the file if it does not exist, keep any lines already there):

```ini
[boot]
systemd=true
```

Then, in PowerShell, restart the WSL2 VM and reopen Ubuntu:

```powershell
wsl --shutdown
```

Check, inside Ubuntu:

```bash
systemctl --user show-environment
```

It must print environment variables. If it prints an error, systemd is not running. Also run this once so your user services start without an open terminal:

```bash
sudo loginctl enable-linger "$USER"
```

Without systemd the project still works, but nothing starts by itself: run `wa daemon start` and `wa-panel serve` by hand in a terminal (or under tmux), and the commands `wa install` and `wa-panel service install` do not apply.

### 1.3 Keep everything on the Linux disk

Work in your Linux home (`/home/alice`, which is on ext4), never under `/mnt/c`. The Windows drives do not honor the 0600 and 0700 permissions that protect the tokens, and they do not support unix sockets. The state directories `~/.wa-agent` and `~/.wa-agent-panel` and the clone of the repository must all live in your Linux home. `wa-panel setup` warns when a panel path is under `/mnt/`, and `wa doctor` reports a secrets directory there.

### 1.4 System packages

```bash
sudo apt-get update
sudo apt-get install -y git curl ca-certificates procps lsof bubblewrap socat
```

`procps` and `lsof` are used by the CLI to inspect processes. `bubblewrap` and `socat` are what the Claude Code sandbox needs on Linux; without them the assistant refuses to start (it fails closed on purpose) while the rest keeps working.

### 1.5 Node 24 and pnpm 11

The project needs Node.js 24 or newer (`.nvmrc` pins 24) and pnpm 11. Install Node with any method you like (nvm, fnm, NodeSource). With nvm already installed:

```bash
nvm install 24
corepack enable        # provides the pnpm version pinned in package.json
node --version         # v24.x
pnpm --version         # 11.x
```

The panel service records the path of the `node` binary and your `PATH` when you install it. If you change the Node version later, run `wa-panel service install` again.

### 1.6 Docker for MongoDB

The panel keeps its data in a MongoDB container (`mongodb/mongodb-atlas-local:8`, published on `127.0.0.1:27027`, in a named volume). Pick one of the two options below.

**Default: Docker Engine inside WSL2.** No Windows license is involved and everything lives in the distribution. Package names are the ones Ubuntu 24.04 ships (not verified here):

```bash
sudo apt-get install -y docker.io docker-compose-v2
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER"
```

Close and reopen the Ubuntu terminal (or run `wsl --shutdown` in PowerShell and reopen it) so the new group applies, then check:

```bash
docker run --rm hello-world
docker compose version
```

**Alternative: Docker Desktop with the WSL2 integration.** In Docker Desktop, enable "Use the WSL 2 based engine" and turn on the integration for your Ubuntu distribution. Two things to know, both from the design study and not verified here: Docker Desktop has a license that can require a paid plan for companies, and the engine only runs while Docker Desktop is running, so the panel's database is down whenever it is closed. The panel commands are the same in both cases (`docker compose`).

### 1.7 Claude Code, inside WSL2

Install Claude Code inside Ubuntu, following its own documentation, and log in there. A copy installed on Windows does not count: the daemon runs in Linux and looks for `claude` in the Linux `PATH` (`~/.local/bin` is searched too).

```bash
claude --version
claude auth login
```

The panel uses it to classify messages into subjects, and the assistant uses it to answer you.

### 1.8 Memory

The MongoDB image is the heavy part. As an estimate (not measured), plan for about 4 GB of RAM free for the container on top of the rest. WSL2 takes up to half of the Windows RAM by default; if that is too little, raise it in `%UserProfile%\.wslconfig` (`[wsl2]` section, `memory=` key) and run `wsl --shutdown`.

## 2. Keep the WSL2 virtual machine awake

WSL2 runs in a virtual machine that Windows shuts down when nothing is using it. When it stops, the panel, the daemon, MongoDB and the WhatsApp connection all stop with it, and systemd's `enable-linger` does not prevent that. Keep it alive with a process that never exits. Both options below are not verified on a real Windows machine.

**Option A (recommended): a scheduled task that runs `sleep infinity` at logon.** Find the exact distribution name with `wsl -l -v` and use it in place of `Ubuntu-24.04`. In PowerShell:

```powershell
schtasks /Create /TN "WSL keepalive" /SC ONLOGON /TR "wsl.exe -d Ubuntu-24.04 --exec sleep infinity"
schtasks /Run /TN "WSL keepalive"
```

The same with PowerShell cmdlets:

```powershell
$action = New-ScheduledTaskAction -Execute "wsl.exe" -Argument "-d Ubuntu-24.04 --exec sleep infinity"
$trigger = New-ScheduledTaskTrigger -AtLogOn
Register-ScheduledTask -TaskName "WSL keepalive" -Action $action -Trigger $trigger
```

Remove it with `schtasks /Delete /TN "WSL keepalive" /F`. A console window may appear for this task; you can minimize it.

**Option B: `vmIdleTimeout` in `%UserProfile%\.wslconfig`.** Recent WSL versions have a `vmIdleTimeout` setting (milliseconds) under `[wsl2]` that sets how long the VM waits before stopping. Check `wsl --version` and the Microsoft documentation for your version before relying on it: it does not exist in older releases, and this guide does not claim a value that disables the timeout.

## 3. Install and start

All commands run inside Ubuntu, in your Linux home.

1. Clone and install. The filters install the daemon, the panel and what they share, and skip the git hooks of the contributors:

   ```bash
   cd ~
   git clone https://github.com/alexandrehpiva/wa-agent-assistant.git
   cd wa-agent-assistant
   pnpm install --frozen-lockfile --filter "wa-agent-assistant..." --filter wa-agent-assistant-panel...
   pnpm build
   pnpm --filter wa-agent-assistant-panel build
   ```

   The root `pnpm build` builds the daemon and the shared contracts. The panel has its own build, the second command.

2. Put `wa` and `wa-panel` on your `PATH`. If `pnpm link` complains that there is no global bin directory, run `pnpm setup`, open a new terminal and retry:

   ```bash
   pnpm link --global
   (cd packages/panel && pnpm link --global)
   ```

   If `wa-panel` is still not found, run it as `node ~/wa-agent-assistant/packages/panel/dist/cli/main.js`.

3. Install the daemon as a systemd user service, so it starts at login and restarts after a failure. Preview first:

   ```bash
   wa install --dry-run
   wa install
   ```

   This writes `~/.config/systemd/user/wa-agent-assistant-daemon.service` (under `$XDG_CONFIG_HOME` when that is set) and, like on macOS, registers the `wa` MCP server in Claude Code at user scope; add `--no-mcp` to skip that.

4. Link your phone. `wa login` shows the QR code in the terminal. On the phone: WhatsApp, Settings, Linked devices, Link a device. If the terminal QR is hard to scan, the same QR is written as a PNG at `~/.wa-agent/qr.png` while the login is pending; open it in Windows with either of these (not verified):

   ```bash
   wslview ~/.wa-agent/qr.png
   explorer.exe "$(wslpath -w ~/.wa-agent/qr.png)"
   ```

   No camera? `wa login --phone <your number>` prints a pairing code instead. Then check:

   ```bash
   wa status --json       # "state": "connected"
   wa doctor
   ```

5. Set up the panel and its database:

   ```bash
   wa-panel setup
   wa-panel db up
   wa-panel service install
   wa-panel service status
   ```

   `wa-panel service install` writes `~/.config/systemd/user/wa-panel.service`. It records the Node binary and your `PATH`, so `docker` and `claude` are found when systemd starts it.

6. Enroll the authenticator app. Several actions need a six-digit code from an authenticator app on your phone, and the chat of the panel (next step) cannot be turned on without one:

   ```bash
   wa totp setup
   ```

   It shows a QR once and asks you to type a code to confirm. On Linux and WSL2 the seed is stored as a file, `~/.wa-agent/secrets/totp.seed`, with mode 0600 inside a 0700 directory. The command prints a notice saying so: the file is not encrypted, and any process running as your Linux user can read it. The same applies to the database key and the 9router key, which use `db.key` and `ninerouter.key` in that directory. Read [Security on Linux and WSL2](SECURITY-MODEL.md#linux-and-wsl2) before you go on.

7. Turn on the assistant and the panel chat (optional). Turning the panel chat on always asks for the code from step 6; turning the assistant on asks for it only once the human gate of step 8 is on. The assistant needs `bubblewrap` and `socat` (section 1.4) and a logged-in `claude` (section 1.7):

   ```bash
   wa agent enable
   wa agent web-channel enable
   wa agent web-channel status
   ```

   How the chat works and how to turn it off again: [PANEL-CHAT.md](PANEL-CHAT.md). Without these two commands the panel still organizes your self chat into subjects and pending items.

8. Optional but recommended on Linux: turn the human gate on. Outside macOS, `policy.humanGate` is `off` by default, which means actions that loosen the policy do not ask for a code. Once the authenticator is enrolled (`wa totp status`), this turns it on, and it asks for no code because it is the stricter direction:

   ```bash
   wa policy set humanGate dialog
   ```

   The value `dialog` is a historical name for "gate on". The popup of that name exists only on macOS; here the channel is your authenticator code, typed in the terminal or sent in your own WhatsApp chat.

## 4. Open the panel in the Windows browser

The panel listens on `127.0.0.1:4310` inside WSL2. With WSL2's localhost forwarding (on by default) it is reachable from Windows at:

```text
http://localhost:4310
```

Use `localhost`, not the IP address of the WSL2 virtual machine. The panel accepts only loopback hosts by design, so `http://<VM IP>:4310` is refused.

To open it signed in, run this inside Ubuntu:

```bash
wa-panel open
```

In WSL2 the command tries `wslview` (package `wslu`), then `explorer.exe`, then `xdg-open`, and hands the browser a single-use sign-in link instead of the permanent owner token, because the address of a Windows program is visible in the Windows process list. If none of them works it tells you so; then use `wa-panel open --print` and paste the URL into the browser yourself. Treat that URL like a password: it carries the permanent owner token.

To get notifications with the panel closed (Web Push), turn on "Avisar com o painel fechado" in the bell settings, as described in [the panel README](../packages/panel/README.md#notifications-with-the-panel-closed-web-push). On the computer that runs the panel, `http://localhost:4310` counts as a secure origin, so Chrome and Edge accept the permission without HTTPS. Windows only shows the notification if the browser is running: keep Chrome or Edge allowed to run in the background after you close the window (in the browser settings, System, "Continue running background apps when the browser is closed"; the wording varies by version). Focus assist or "Do not disturb" in Windows also hides notifications. You can install the panel as an app from the browser menu (Install app).

## 5. Use it from your phone

The phone reaches the panel through Tailscale, over HTTPS. Install Tailscale on Windows, not inside WSL2.

1. Install Tailscale for Windows, sign in, and install it on the phone with the same account.
2. In PowerShell on Windows, publish the panel on your tailnet. Check `tailscale serve status` first and pick a free HTTPS port (10000 here). Never use `tailscale funnel`: it publishes the panel to the internet.

   ```powershell
   tailscale serve --bg --https=10000 http://127.0.0.1:4310
   ```

3. In Ubuntu, tell the panel which address it answers to (your machine's MagicDNS name, shown by `tailscale status`) and restart it:

   ```bash
   wa-panel remote set --host my-pc.example.ts.net:10000
   systemctl --user restart wa-panel
   ```

4. On the phone, with Tailscale connected, sign in with a single-use link (valid for 30 minutes) generated in Ubuntu:

   ```bash
   wa-panel open --print --once
   ```

   The panel README explains `--owner-login`, which signs in a Tailscale identity without a link.

To turn it off: `tailscale serve --https=10000 off` in PowerShell, then `wa-panel remote off` and `systemctl --user restart wa-panel` in Ubuntu.

Why Tailscale goes on Windows: one node represents the machine, and the Windows Tailscale reaches the panel through the same localhost forwarding your browser uses. Inside WSL2 it would create a second node for the same computer, it needs systemd and `/dev/net/tun`, and it goes down whenever the VM does. These are the reasons from the design study; running Tailscale inside WSL2 was not tried.

## 6. Operate

Logs:

```bash
wa daemon logs -n 100                      # daemon log in ~/.wa-agent
tail -n 100 ~/.wa-agent-panel/logs/panel.err.log
tail -n 100 ~/.wa-agent-panel/logs/panel.out.log
journalctl --user -u wa-agent-assistant-daemon -n 100
journalctl --user -u wa-panel -n 100
```

The panel service writes its output to the two files under `~/.wa-agent-panel/logs/`; `journalctl` shows the unit starting, stopping and restarting. Status and health:

```bash
wa doctor
wa status --json
wa-panel status
wa-panel service status
wa-panel db status
```

Update:

```bash
cd ~/wa-agent-assistant
git pull
pnpm install --frozen-lockfile --filter "wa-agent-assistant..." --filter wa-agent-assistant-panel...
pnpm build
pnpm --filter wa-agent-assistant-panel build
wa daemon restart
systemctl --user restart wa-panel
```

Uninstall the services (the WhatsApp session, the state directories and the database are kept):

```bash
wa-panel service uninstall
wa uninstall
wa-panel db down        # stops MongoDB; the data volume stays
```

To remove everything for good, also delete `~/.wa-agent`, `~/.wa-agent-panel` and the Docker volume of the panel database (`docker volume ls` lists it; compose prefixes its name with `wa-agent-panel`). That deletes the linked-device session and the panel data, so it is not reversible.

Problems with the setup are covered in [TROUBLESHOOTING.md](TROUBLESHOOTING.md#windows-and-wsl2).

## 7. Security on this platform

The model is different from macOS in four ways: secrets are plain files, the boundary is the Windows machine, the human gate is off by default, and the assistant's deny rules and sandbox have their own Linux requirements. They are described in [SECURITY-MODEL.md](SECURITY-MODEL.md#linux-and-wsl2). Read that section before you link a number you care about.

## 8. Limits and what was not verified

This was written from the code and from a design study done without a Windows machine. Nothing in this guide was run on a real WSL2 on Windows. Each item below is a claim or command that only a real Windows and WSL2 setup can confirm:

- Localhost forwarding: that `http://localhost:4310` on Windows reaches the panel inside WSL2 in the NAT mode and in the mirrored mode.
- Interop: that `wslview`, `explorer.exe` and `powershell.exe` open the browser or the QR image from inside Ubuntu, and the `wslpath` conversion used above.
- The VM going to sleep and coming back: that the scheduled task keeps it awake, that `vmIdleTimeout` works on your WSL version, and what the panel, the daemon, MongoDB and the WhatsApp reconnection do after a stop. When the VM stops, WhatsApp disconnects and reconnects when it returns.
- Docker Desktop against Docker Engine in WSL2: ports, memory, speed, the license and the "only while Docker Desktop is open" behavior, and the Ubuntu package names in section 1.6.
- Web Push and the installed app in Chrome and Edge on Windows: that a push arrives with the browser in the background and the tab closed, and how the Windows notification center and focus assist treat it. The push subject falls back to a placeholder address when no remote host is set; whether every push service accepts that was not checked.
- The Windows toast: the daemon's own desktop notification for a WhatsApp disconnection is not verified from a systemd service in WSL2.
- Tailscale on Windows with `tailscale serve` pointing at the panel in WSL2, including the `Tailscale-User-Login` identity.
- Performance under `/mnt/c`, which this guide tells you to avoid, and the prebuilt native SQLite binaries (`better-sqlite3-multiple-ciphers`) on x86-64. Whether the install finds a prebuilt binary for your CPU was not checked on x86-64.
- Memory: the 4 GB figure for MongoDB is an estimate.

What was tested instead, on 2026-12-16: a scripted run in a fresh Ubuntu 24.04 container with systemd as PID 1 (Docker Desktop on an Apple Silicon Mac, so linux/arm64; Node 24 and pnpm 11 installed inside it; 92 checks, none failing). It covers `pnpm install` and the build on Linux, `wa install --dry-run`, `wa install` and its idempotence, the daemon coming back after `kill -9` and staying stopped after `wa daemon stop`, `wa uninstall`, a state directory and a clone with a space in the path, `wa totp setup` writing `totp.seed` with mode 0600 in a 0700 directory with the seed absent from the process list and the logs, `wa doctor` on Linux (systemd unit, secrets storage, the `bubblewrap` and `socat` messages when `socat` is removed), `wa-panel service install`, `status` and `uninstall`, `systemd-analyze --user verify` on both units, `wa-panel open` with `WSL_DISTRO_NAME` set (it fails without leaking the token when no Windows opener exists), and the desktop notice falling back to a log line or to a fake `notify-send` that receives hostile text as one argument. The script is `scripts/linux-integration/run.sh` (see its README) and needs Docker with privileged containers. It does not cover real WSL2, Windows, MongoDB, the panel API, a WhatsApp login, Claude Code, or an x86-64 machine.

Out of scope on purpose: Windows without WSL, the WSL1 distributions, Alpine and other musl systems, and a panel on Windows with the daemon in WSL2 (the socket cannot cross; run both in the same distribution).
