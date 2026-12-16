#!/usr/bin/env bash
# Runs INSIDE the container as the ordinary user "tester" (started by run.sh). Every assertion prints one line,
# "[PASS] ..." or "[FAIL] ...", and the script ends with IN_CONTAINER_DONE. It never stops at the first failure.
# Sections follow the README: A environment, B daemon, D file secrets (run while the daemon is up), C path with
# a space, E panel, F notifications, G sandbox.
# The "A && pass || fail" idiom is safe here (pass never fails); the single-quoted hostile strings and the ps/ls
# calls are deliberate.
# shellcheck disable=SC2015,SC2016,SC2009,SC2012
set -euo pipefail

SRC="${SRC:-$HOME/wa-src}"
UNIT="wa-agent-assistant-daemon"
PANEL_UNIT="wa-panel"
UNIT_DIR="$HOME/.config/systemd/user"
PASS=0
FAIL=0

pass() {
  echo "[PASS] $1"
  PASS=$((PASS + 1))
}
fail() {
  echo "[FAIL] $1"
  FAIL=$((FAIL + 1))
}
info() { echo "[INFO] $1"; }
section() { echo; echo "== $1"; }

# cap SECONDS COMMAND...: runs with a timeout, never aborts the script; sets OUT (stdout+stderr) and RC.
OUT=""
RC=0
cap() {
  local secs=$1
  shift
  set +e
  OUT="$(timeout "$secs" "$@" 2>&1)"
  RC=$?
  set -e
}
show() { printf '%s\n' "$OUT" | head -n 40 | sed 's/^/    | /'; }
# Defects of the product found by this run. They print [KNOWN] and do not fail the run, unless ITEST_STRICT=1.
known() {
  if [ "${ITEST_STRICT:-0}" = "1" ]; then fail "$1"; else echo "[KNOWN] $1"; fi
}

# ok DESCRIPTION: pass when the previous cap succeeded; check_has DESCRIPTION TEXT: OUT contains TEXT (fixed string).
ok() { if [ "$RC" -eq 0 ]; then pass "$1"; else fail "$1 (exit $RC)"; show; fi; }
has() {
  if grep -qF -- "$2" <<< "$OUT"; then pass "$1"; else
    fail "$1 (missing: $2)"
    show
  fi
}
lacks() {
  if grep -qF -- "$2" <<< "$OUT"; then
    fail "$1 (found: $2)"
    show
  else pass "$1"; fi
}
assert_eq() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (got '$2', want '$3')"; fi; }

# The entry points. WA_ENTRY changes in section C (code directory with a space).
WA_ENTRY="$SRC/dist/cli/main.js"
PANEL_ENTRY="$SRC/packages/panel/dist/cli/main.js"
# Wrappers on the PATH so that `timeout` (cap) can run them; they read the exported entry points.
export WA_ENTRY PANEL_ENTRY
mkdir -p "$HOME/bin"
printf '#!/bin/sh\nexec node "$WA_ENTRY" "$@"\n' > "$HOME/bin/wa"
printf '#!/bin/sh\nexec node "$PANEL_ENTRY" "$@"\n' > "$HOME/bin/wa-panel"
chmod +x "$HOME/bin/wa" "$HOME/bin/wa-panel"
export PATH="$HOME/bin:$PATH"
sc() { systemctl --user "$@"; }
mainpid() { sc show -p MainPID --value "$UNIT"; }
wait_active() { # wait_active UNIT SECONDS
  local i
  for ((i = 0; i < $2; i++)); do
    [ "$(sc is-active "$1" 2> /dev/null || true)" = "active" ] && return 0
    sleep 1
  done
  return 1
}
loose_daemons() { pgrep -af 'cli/main.js daemon run' || true; }

# ---------------------------------------------------------------- A. environment
section "A. environment"
cap 10 ps -p 1 -o comm=
assert_eq "A1 PID 1 is systemd" "$OUT" "systemd"
cap 30 systemctl is-system-running
case "$OUT" in running | degraded) pass "A2 systemd state is $OUT" ;; *) fail "A2 systemd state: $OUT" ;; esac
assert_eq "A3 running as tester (uid 1000)" "$(id -un):$(id -u)" "tester:1000"
cap 10 loginctl show-user tester -p Linger --value
assert_eq "A4 linger enabled for tester" "$OUT" "yes"
cap 20 systemctl --user show-environment
ok "A5 systemctl --user reaches the user manager"
cap 10 bash -c 'for c in git curl ps lsof bwrap socat xz; do command -v "$c" > /dev/null || { echo "missing $c"; exit 1; }; done; dpkg -s procps lsof bubblewrap socat xz-utils git curl ca-certificates > /dev/null'
ok "A6 required packages are present"
cap 10 node --version
case "$OUT" in v24.*) pass "A7 node $OUT" ;; *) fail "A7 node version: $OUT" ;; esac
want_pnpm="$(sed -n 's/.*"packageManager": "pnpm@\([^"]*\)".*/\1/p' "$SRC/package.json")"
cap 20 pnpm --version
assert_eq "A8 pnpm matches packageManager ($want_pnpm)" "$OUT" "$want_pnpm"
info "arch: $(uname -m); kernel: $(uname -r)"

if [ "${ITEST_SKIP_BUILD:-0}" != "1" ]; then
  cd "$SRC"
  export CI=true
  cap 900 pnpm install --frozen-lockfile --filter "wa-agent-assistant..." --filter "wa-agent-assistant-panel..."
  ok "A9 pnpm install --frozen-lockfile (daemon and panel graphs)"
  cap 900 pnpm build
  ok "A10 pnpm build (root)"
  cap 900 pnpm --filter wa-agent-assistant-panel build
  ok "A11 panel build"
fi
test -f "$WA_ENTRY" && test -f "$PANEL_ENTRY" && pass "A12 dist entry points exist" || fail "A12 dist entry points exist"
cap 60 node -e 'const D=require("node:sqlite"); console.log("node:sqlite ok", typeof D.DatabaseSync)'
info "sqlite check: $OUT"
cap 60 wa --version
ok "A13 wa --version ($OUT)"
cap 60 wa-panel --help
ok "A14 wa-panel --help"

# ---------------------------------------------------------------- B. daemon
section "B. daemon as a systemd user service"
export HOME
unset WA_AGENT_HOME || true
cap 60 wa install --dry-run
ok "B1 wa install --dry-run"
has "B1b dry-run prints a systemctl command" "systemctl"
test ! -e "$UNIT_DIR/$UNIT.service" && pass "B1c dry-run wrote no unit" || fail "B1c dry-run wrote a unit"

cap 120 wa install --no-mcp
ok "B2 wa install --no-mcp"
show
test -f "$UNIT_DIR/$UNIT.service" && pass "B3 unit file exists" || fail "B3 unit file exists"
if wait_active "$UNIT" 30; then pass "B4 systemctl --user is-active = active"; else
  fail "B4 unit not active ($(sc is-active "$UNIT" || true))"
  sc status "$UNIT" --no-pager 2>&1 | sed 's/^/    | /' || true
fi
PID1="$(mainpid)"
info "MainPID after install: $PID1"
info "unit file:"
sed 's/^/    | /' "$UNIT_DIR/$UNIT.service" || true

cap 120 wa install --no-mcp
ok "B5 second wa install succeeds"
has "B5b idempotent: reports up to date" "up to date"
PID1b="$(mainpid)"
assert_eq "B5c idempotent: same MainPID" "$PID1b" "$PID1"

cap 60 wa install status
ok "B6 wa install status"
show

kill -9 "$PID1"
new=""
for _ in $(seq 1 40); do
  sleep 1
  cur="$(mainpid)"
  if [ -n "$cur" ] && [ "$cur" != "0" ] && [ "$cur" != "$PID1" ] && [ "$(sc is-active "$UNIT" || true)" = "active" ]; then
    new="$cur"
    break
  fi
done
if [ -n "$new" ]; then pass "B7 kill -9 $PID1: unit restarted with MainPID $new"; else
  fail "B7 unit did not come back within 40 s after kill -9"
  sc status "$UNIT" --no-pager 2>&1 | sed 's/^/    | /' || true
fi

# After the kill -9 the new daemon needs a moment before it answers on its socket: wait for that.
answering=0
for _ in $(seq 1 40); do
  cap 20 wa daemon status
  if grep -q "Daemon running" <<< "$OUT"; then answering=1; break; fi
  sleep 1
done
[ "$answering" -eq 1 ] && pass "B7b the restarted daemon answers (wa daemon status: $OUT)" || fail "B7b the restarted daemon does not answer"
cap 60 wa daemon stop
ok "B8 wa daemon stop"
has "B8a says it stopped" "Daemon stopped"
sleep 12
assert_eq "B8b unit stays stopped (no restart after 12 s)" "$(sc is-active "$UNIT" || true)" "inactive"
cap 60 wa daemon start
ok "B9 wa daemon start"
if wait_active "$UNIT" 30; then pass "B9b unit active again"; else fail "B9b unit active again"; fi

# Probe: `wa daemon stop` right after a crash restart, while the new daemon does not answer yet.
P="$(mainpid)"
kill -9 "$P"
for _ in $(seq 1 40); do
  sleep 1
  N="$(mainpid)"
  [ "$N" != "0" ] && [ "$N" != "$P" ] && break
done
cap 60 wa daemon stop
sleep 12
if [ "$(sc is-active "$UNIT" || true)" = "active" ] && grep -q "was not running" <<< "$OUT"; then
  fail "B8c wa daemon stop right after a crash restart says 'Daemon was not running' and leaves the unit active (the pid file is stale and the socket is not up yet)"
else
  pass "B8c wa daemon stop right after a crash restart stops the unit"
fi
cap 60 wa daemon start
wait_active "$UNIT" 30 || true

# Documented behaviour with the unit stopped: no stray daemon outside systemd when the unit exists but is stopped.
sc stop "$UNIT"
cap 60 wa status
info "wa status with the unit stopped: exit $RC"
show
STATUS_OUT="$OUT"
sleep 3
strays=""
while read -r line; do
  [ -z "$line" ] && continue
  pid="${line%% *}"
  if ! grep -q "$UNIT.service" "/proc/$pid/cgroup" 2> /dev/null; then strays="$strays $line"; fi
done <<< "$(loose_daemons)"
if [ -z "$strays" ]; then pass "B10 every 'daemon run' process belongs to the systemd unit cgroup (no stray daemon)"; else
  fail "B10 a daemon process runs outside the unit:$strays"
fi
OUT="$STATUS_OUT"
has "B10b the message says systemd is asked to start the unit" "Asked systemd to start $UNIT"
info "observed: with the unit stopped, wa status asks systemd to start it (unit is now $(sc is-active "$UNIT" || true)); it does not leave the unit stopped"
cap 60 wa daemon start
if wait_active "$UNIT" 30; then pass "B10d wa daemon start brings the unit back"; else fail "B10d wa daemon start brings the unit back"; fi

# ---------------------------------------------------------------- D. secrets in files (daemon is up)
section "D. secrets in files"
EXP="$HOME/totp.exp"
cat > "$EXP" << 'EOF'
set timeout 60
log_user 1
spawn node $env(WA_ENTRY) totp setup
expect -re {key by hand: ([A-Z2-7]+)}
set seed $expect_out(1,string)
set fd [open "$env(HOME)/.seed-under-test" w 0600]
puts $fd $seed
close $fd
# RFC 6238 code from the seed (stdin, so the seed is never in argv).
set code [exec node -e {
  const s = require("node:fs").readFileSync(0, "utf8").trim();
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"; let bits = "";
  for (const c of s) bits += A.indexOf(c).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const ctr = Buffer.alloc(8); ctr.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = require("node:crypto").createHmac("sha1", key).update(ctr).digest();
  const o = h[19] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  process.stdout.write(String(n % 1000000).padStart(6, "0"));
} << $seed]
expect -re {6-digit code}
send "$code\r"
expect eof
catch wait result
exit [lindex $result 3]
EOF
cap 120 expect -f "$EXP"
TOTP_OUT="$OUT"
ok "D1 wa totp setup completes with the code computed from the shown seed"
SECRETS="$HOME/.wa-agent/secrets"
assert_eq "D2 seed file mode is 600" "$(stat -c %a "$SECRETS/totp.seed" 2> /dev/null || echo none)" "600"
assert_eq "D3 secrets directory mode is 700" "$(stat -c %a "$SECRETS" 2> /dev/null || echo none)" "700"
OUT="$TOTP_OUT"
has "D4 the not-encrypted notice is shown" "NOT encrypted"
if [ "$(wc -c < "$HOME/.seed-under-test")" -gt 10 ]; then
  SEED="$(tr -d '\n' < "$HOME/.seed-under-test")"
  stored="$(tr -d '\n' < "$SECRETS/totp.seed" 2> /dev/null || true)"
  assert_eq "D5 the file holds the shown seed (base32)" "$stored" "$SEED"
  if ps auxww | grep -F -- "$SEED" | grep -v grep > /dev/null; then fail "D6 the seed appears in ps"; else pass "D6 the seed is not in ps auxww"; fi
  leaks=0
  for f in "$HOME"/.wa-agent/*.log "$HOME"/.wa-agent/logs/*; do
    [ -f "$f" ] && grep -qF -- "$SEED" "$f" && { leaks=1; info "seed found in $f"; }
  done
  if [ "$leaks" -eq 0 ]; then pass "D7 the seed is not in the daemon log files"; else fail "D7 the seed is in a log file"; fi
  if journalctl --user -u "$UNIT" --no-pager 2> /dev/null | grep -qF -- "$SEED"; then fail "D8 the seed is in the journal"; else pass "D8 the seed is not in the unit journal"; fi
  # argv of every process, including the daemon and the expect/node children that ran.
  if grep -qaF -- "$SEED" /proc/[0-9]*/cmdline 2> /dev/null; then fail "D9 the seed is in some /proc/*/cmdline"; else pass "D9 the seed is in no /proc/*/cmdline"; fi
else
  fail "D5 no seed captured"
fi
info "wa totp setup output (seed redacted):"
printf '%s\n' "$TOTP_OUT" | sed "s/${SEED:-NOSEED}/<seed>/g; /otpauth/d" | sed 's/\x1b\[[0-9;]*[A-Za-z]//g' | grep -v '[█▄▀]' | sed 's/^/    | /'
if grep -qi "macOS Keychain" <<< "$TOTP_OUT"; then
  fail "D10 wa totp setup ends with 'The seed lives only in the macOS Keychain.' on Linux (cliCore.totp.enrolled; keychainFailed has the same wording)"
else pass "D10 setup output does not mention the macOS Keychain"; fi
rm -f "$HOME/.seed-under-test"

# ---------------------------------------------------------------- B (cont). doctor and uninstall
section "B (cont). doctor"
export LC_ALL=C
cap 120 wa doctor
info "wa doctor exit $RC (non-zero only because the WhatsApp session is not linked: awaiting_login)"
show
DOCTOR1="$OUT"
lacks "B11 doctor does not talk about launchd" "launchd"
lacks "B11b doctor does not talk about TCC" "TCC"
OUT="$DOCTOR1"
if grep -qiE "$UNIT|systemd" <<< "$OUT"; then pass "B12 doctor shows the supervisor (systemd)"; else fail "B12 doctor shows the supervisor (systemd)"; fi
if grep -qiE 'secret storage|secrets are kept in files' <<< "$OUT"; then pass "B13 doctor shows the secrets storage line (files)"; else fail "B13 doctor shows the secrets storage line"; fi
if grep -qE 'macOS Keychain|FileVault' <<< "$OUT"; then
  fail "B13b wa doctor on Linux still prints macOS-only lines (FileVault, 'no key in the macOS Keychain')"
  show
else pass "B13b wa doctor prints no macOS-only lines"; fi

# Enable the assistant in config.json (what install --with-assistant does, without needing the claude CLI) so the
# sandbox dependencies are a failure instead of a warning.
CONFIG="$HOME/.wa-agent/config.json"
node -e 'const f=process.argv[1],fs=require("node:fs");const c=JSON.parse(fs.readFileSync(f,"utf8"));c.assistant={...c.assistant,enabled:true};fs.writeFileSync(f,JSON.stringify(c,null,2)+"\n",{mode:0o600});' "$CONFIG"
cap 120 wa doctor
if grep -q 'brew install' <<< "$OUT"; then
  fail "B14b wa doctor on Linux suggests 'brew install' (ffmpeg, whisper-cpp, Piper) in the assistant checks"
  show
else pass "B14b wa doctor suggests no brew install on Linux"; fi
has "B14 with the assistant enabled doctor reports the sandbox dependencies found" "bwrap and socat found"
cap 120 sudo -n apt-get remove -y socat
ok "B15a apt-get remove -y socat"
cap 120 wa doctor
DOC_MISSING="$OUT"
printf '%s\n' "$OUT" | grep -iE 'sandbox|socat' | sed 's/^/    | /'
has "B15 doctor reports socat missing" "socat not found on the PATH"
has "B15b doctor prints the install command" "sudo apt install socat"
if grep -E 'sandbox' <<< "$DOC_MISSING" | grep -q '^\[FAIL\]'; then pass "B15c the missing socat is a [FAIL] while the assistant is enabled"; else fail "B15c the missing socat is not a [FAIL]"; fi
cap 180 bash -c 'sudo -n apt-get update -qq && sudo -n apt-get install -y --no-install-recommends socat'
ok "B16a socat reinstalled"
cap 120 wa doctor
has "B16 doctor is back to reporting the sandbox dependencies found" "bwrap and socat found"
node -e 'const f=process.argv[1],fs=require("node:fs");const c=JSON.parse(fs.readFileSync(f,"utf8"));c.assistant={...c.assistant,enabled:false};fs.writeFileSync(f,JSON.stringify(c,null,2)+"\n",{mode:0o600});' "$CONFIG"

cap 120 wa uninstall --no-mcp --yes
ok "B17 wa uninstall --no-mcp --yes"
test ! -e "$UNIT_DIR/$UNIT.service" && pass "B18 unit file removed" || fail "B18 unit file still exists"
assert_eq "B19 unit no longer active" "$(sc is-active "$UNIT" 2> /dev/null || true)" "inactive"
cap 20 systemctl --user list-unit-files "$UNIT.service" --no-legend
assert_eq "B20 systemd no longer knows the unit (daemon-reload ran)" "$OUT" ""

# ---------------------------------------------------------------- C. paths with a space
section "C. state and code directories with a space"
SPACE_CODE="$HOME/wa code"
SPACE_HOME="$HOME/wa home"
rm -rf "$SPACE_CODE" "$SPACE_HOME"
cp -a "$SRC" "$SPACE_CODE"
WA_ENTRY="$SPACE_CODE/dist/cli/main.js"
export WA_AGENT_HOME="$SPACE_HOME"
cap 120 wa install --no-mcp
ok "C1 wa install --no-mcp with WA_AGENT_HOME='$SPACE_HOME' and code in '$SPACE_CODE'"
show
if wait_active "$UNIT" 30; then pass "C2 unit active with spaces in the paths"; else
  fail "C2 unit not active with spaces in the paths ($(sc is-active "$UNIT" || true))"
  sc status "$UNIT" --no-pager 2>&1 | sed 's/^/    | /' || true
  journalctl --user -u "$UNIT" --no-pager -n 20 2>&1 | sed 's/^/    | /' || true
fi
info "unit file (spaces):"
sed 's/^/    | /' "$UNIT_DIR/$UNIT.service" || true
cap 20 systemctl --user show -p WorkingDirectory,ExecStart,StandardOutput --no-pager "$UNIT"
show
sleep 3
if [ -d "$SPACE_HOME" ] && ls "$SPACE_HOME" > /dev/null 2>&1; then
  pass "C3 the daemon wrote its state under the directory with a space"
  ls -la "$SPACE_HOME" | sed 's/^/    | /'
else fail "C3 no state under '$SPACE_HOME'"; fi
cap 120 wa uninstall --no-mcp --yes
ok "C4 wa uninstall with spaces"
test ! -e "$UNIT_DIR/$UNIT.service" && pass "C5 unit removed" || fail "C5 unit not removed"
unset WA_AGENT_HOME
WA_ENTRY="$SRC/dist/cli/main.js"
rm -rf "$SPACE_CODE" "$SPACE_HOME"

# ---------------------------------------------------------------- E. panel
section "E. panel"
export WA_PANEL_HOME="$HOME/panel-state"
cap 60 wa-panel setup
ok "E1 wa-panel setup (creates state, no Mongo needed)"
test -d "$WA_PANEL_HOME" && pass "E1b panel state directory created" || fail "E1b panel state directory created"
cap 60 wa-panel service install
ok "E2 wa-panel service install"
if grep -q 'XDG_RUNTIME_DIR=' <<< "$OUT"; then
  fail "E2b wa-panel service install prints the whole 'systemctl --user show-environment' output"
else pass "E2b wa-panel service install does not print the systemctl probe output"; fi
test -f "$UNIT_DIR/$PANEL_UNIT.service" && pass "E3 $PANEL_UNIT.service exists" || fail "E3 $PANEL_UNIT.service exists"
cap 60 systemd-analyze --user verify "$UNIT_DIR/$PANEL_UNIT.service"
info "systemd-analyze verify of the panel unit: exit $RC"
show
ok "E4 systemd-analyze --user verify (panel unit) has no errors"
# The daemon unit is removed by section B; reinstall briefly to verify it too.
cap 120 wa install --no-mcp
cap 60 systemd-analyze --user verify "$UNIT_DIR/$UNIT.service"
info "systemd-analyze verify of the daemon unit: exit $RC"
show
ok "E5 systemd-analyze --user verify (daemon unit) has no errors"
cap 120 wa uninstall --no-mcp --yes
cap 30 wa-panel service status
ok "E6 wa-panel service status ($OUT)"
sleep 5
info "panel service active state after 5 s: $(sc is-active "$PANEL_UNIT" || true)"
panel_log="$WA_PANEL_HOME/logs"
[ -d "$panel_log" ] && for f in "$panel_log"/*; do info "panel log $f:"; tail -n 5 "$f" | sed 's/^/    | /'; done
cap 60 wa-panel remote set --host x.example.ts.net:10000
ok "E8 wa-panel remote set (unit installed)"
has "E8b the hint tells to restart the panel unit" "systemctl --user restart wa-panel"
cap 60 wa-panel service uninstall
ok "E7 wa-panel service uninstall"
test ! -e "$UNIT_DIR/$PANEL_UNIT.service" && pass "E7b panel unit removed" || fail "E7b panel unit removed"
cap 60 wa-panel remote set --host x.example.ts.net:10000
has "E8c without the unit the hint says to restart wa-panel serve by hand" "stop wa-panel serve and start it again"
cap 60 wa-panel open --print
ok "E9 wa-panel open --print"
case "$OUT" in http*://*) pass "E9b open --print prints a URL" ;; *) fail "E9b open --print prints a URL: $OUT" ;; esac
PRINTED_URL="$OUT"
OWNER_TOKEN="$(sed -n 's/.*[?&]token=\([^&]*\).*/\1/p' <<< "$PRINTED_URL")"
cap 60 env WSL_DISTRO_NAME=Ubuntu wa-panel open
info "wa-panel open under WSL_DISTRO_NAME=Ubuntu without openers: exit $RC"
show
if [ "$RC" -ne 0 ]; then pass "E10 open fails when no opener exists"; else fail "E10 open should fail without wslview/explorer.exe/xdg-open"; fi
has "E10b the error points to --print" "--print"
if [ -n "$OWNER_TOKEN" ] && grep -qF -- "$OWNER_TOKEN" <<< "$OUT"; then fail "E10c the error output leaks the owner token"; else pass "E10c the error output does not contain the owner token"; fi
unset WA_PANEL_HOME
info "panel serve with health but no Mongo: not covered (needs the MongoDB container)"

# ---------------------------------------------------------------- F. notifications
section "F. notifications"
NOTIFY_JS="$SRC/dist/daemon/os-notify.js"
NOTIFY_RUN='const { notifyOwnerOs } = await import("file://" + process.argv[1]); const r = await notifyOwnerOs(process.env.T ?? "title", process.env.B ?? "body"); console.log("OUTCOME=" + r);'
cap 30 env -u WSL_DISTRO_NAME -u WSL_INTEROP node --input-type=module -e "$NOTIFY_RUN" "$NOTIFY_JS"
has "F1 Linux without a notifier degrades to a log line (no throw)" "OUTCOME=logged"
has "F1b the log line says no notifier is available" "no notifier available"
cap 30 env WSL_DISTRO_NAME=Ubuntu node --input-type=module -e "$NOTIFY_RUN" "$NOTIFY_JS"
has "F2 WSL without powershell.exe or notify-send degrades to a log line" "OUTCOME=logged"
FAKEBIN="$HOME/fakebin"
mkdir -p "$FAKEBIN"
cat > "$FAKEBIN/notify-send" << 'EOF'
#!/bin/sh
# Records one argument per NUL-terminated record.
: > "$NOTIFY_ARGV_FILE"
for a in "$@"; do printf '%s\0' "$a" >> "$NOTIFY_ARGV_FILE"; done
EOF
chmod +x "$FAKEBIN/notify-send"
HOSTILE_TITLE='--urgency=critical "quoted" $(touch '"$HOME"'/pwned-title) `touch '"$HOME"'/pwned-tick`; x'
HOSTILE_BODY="it's \"q\" \$(touch $HOME/pwned-body) --option & <b>bold</b>"
export NOTIFY_ARGV_FILE="$HOME/notify-argv.bin"
cap 30 env PATH="$FAKEBIN:$PATH" T="$HOSTILE_TITLE" B="$HOSTILE_BODY" node --input-type=module -e "$NOTIFY_RUN" "$NOTIFY_JS"
has "F3 with a fake notify-send the outcome is notify-send" "OUTCOME=notify-send"
CHECK_JS='
const fs = require("node:fs");
const parts = fs.readFileSync(process.env.NOTIFY_ARGV_FILE, "utf8").split("\0"); parts.pop();
const bad = [];
if (parts.length !== 4) bad.push("argc=" + parts.length);
if (parts[1] !== "--") bad.push("argv[1] is not --: " + parts[1]);
if (!parts[0]?.startsWith("--app-name=")) bad.push("argv[0]=" + parts[0]);
if (parts[2] !== process.env.T) bad.push("title changed: " + parts[2]);
const wantBody = process.env.B.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
if (parts[3] !== wantBody) bad.push("body changed: " + parts[3]);
if (bad.length) { console.log(bad.join("; ")); process.exit(1); }
console.log("argv ok: " + JSON.stringify(parts));
'
cap 30 env T="$HOSTILE_TITLE" B="$HOSTILE_BODY" node -e "$CHECK_JS"
ok "F4 the hostile title and body arrive as single arguments after --"
show
if ls "$HOME"/pwned-* > /dev/null 2>&1; then fail "F5 a hostile command substitution ran"; else pass "F5 no injected command ran (no pwned-* files)"; fi
rm -rf "$FAKEBIN" "$HOME/notify-argv.bin"
unset NOTIFY_ARGV_FILE

# ---------------------------------------------------------------- G. sandbox
section "G. sandbox prerequisite (informational)"
cap 30 bwrap --unshare-all --ro-bind / / true
if [ "$RC" -eq 0 ]; then
  pass "G1 bwrap --unshare-all --ro-bind / / true works in this container"
else
  info "G1 bwrap --unshare-all --ro-bind / / true failed (exit $RC): the Claude Code sandbox is not usable here"
  show
fi

section "result"
echo "IN_CONTAINER_PASS=$PASS FAIL=$FAIL"
echo "IN_CONTAINER_DONE"
[ "$FAIL" -eq 0 ]
