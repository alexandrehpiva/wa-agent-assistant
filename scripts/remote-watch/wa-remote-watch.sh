#!/bin/zsh
# Remote watchdog for the WhatsApp assistant. Runs on ANOTHER Mac every 5 minutes, through launchd, and checks over
# the agent mesh (`amesh`) that the host Mac is on the mesh and that the wa daemon is connected to WhatsApp.
# It covers what the local watchdog cannot: host Mac powered off, offline, frozen, or with the daemon stopped.
# It raises a macOS notification on this Mac after 3 bad checks in a row (10 to 15 min), repeats every hour,
# and says so when the host recovers. It only reads state (wa status); it never restarts anything there.
set -u
HOST_NODE="${WA_WATCH_NODE:-host-mac}"
AMESH="${AMESH_BIN:-$HOME/.local/bin/amesh}"
NODE_BIN="/opt/homebrew/bin/node"
STATE_DIR="$HOME/.wa-remote-watch"
BAD_BEFORE_ALERT=3
RENOTIFY_SEC=3600
mkdir -p "$STATE_DIR" && chmod 700 "$STATE_DIR"
STATE_FILE="$STATE_DIR/state"
LOG_FILE="$STATE_DIR/watch.log"
now=$(date +%s)

log() { print -r -- "$(date '+%Y-%m-%d %H:%M:%S') $*" >>"$LOG_FILE"; }
notify() {
  local title=$1 body=$2
  /usr/bin/osascript -e "display notification \"${body//\"/'}\" with title \"${title//\"/'}\" sound name \"Basso\"" >/dev/null 2>&1
}

# Previous state: bad_count bad_since last_notified
bad_count=0 bad_since=0 last_notified=0
[[ -r $STATE_FILE ]] && read -r bad_count bad_since last_notified <"$STATE_FILE"

# 1) Is the host Mac on the mesh? (no task is created if it is not, so nothing piles up in the queue)
connected=$("$AMESH" nodes --json 2>/dev/null | "$NODE_BIN" -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    try { const p = JSON.parse(s).peers.find((x) => x.name === process.argv[1]); console.log(p && p.connected ? "yes" : "no"); }
    catch { console.log("error"); }
  });' "$HOST_NODE")

problem=""
if [[ $connected == error ]]; then
  problem="could not query the mesh from this Mac (amesh)"
elif [[ $connected != yes ]]; then
  problem="the host Mac is off the mesh (powered off, offline or frozen)"
else
  # 2) Is the wa daemon connected to WhatsApp?
  out=$("$AMESH" shell -n "$HOST_NODE" -w --timeout 30 --wait-timeout 90 \
    '/opt/homebrew/bin/node $HOME/Projects/wa-agent-assistant/dist/cli/main.js status --json' 2>&1)
  state=$(print -r -- "$out" | sed -n 's/.*"state": *"\([a-z_]*\)".*/\1/p' | head -1)
  if [[ -z $state ]]; then
    problem="the WhatsApp daemon on the host Mac did not answer"
  elif [[ $state != connected ]]; then
    problem="WhatsApp on the host Mac is $state"
  fi
fi

if [[ -z $problem ]]; then
  if (( bad_count >= BAD_BEFORE_ALERT && last_notified > 0 )); then
    mins=$(( (now - bad_since) / 60 ))
    notify "WhatsApp assistant back" "The host Mac is responding again after about $mins min."
    log "back after ${mins} min"
  fi
  print -r -- "0 0 0" >"$STATE_FILE"
  exit 0
fi

(( bad_count == 0 )) && bad_since=$now
bad_count=$(( bad_count + 1 ))
log "bad #$bad_count: $problem"
if (( bad_count >= BAD_BEFORE_ALERT )) && (( last_notified == 0 || now - last_notified >= RENOTIFY_SEC )); then
  mins=$(( (now - bad_since) / 60 ))
  notify "WhatsApp assistant down" "For about $mins min: $problem."
  last_notified=$now
fi
print -r -- "$bad_count $bad_since $last_notified" >"$STATE_FILE"
exit 0
