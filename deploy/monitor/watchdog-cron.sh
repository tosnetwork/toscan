#!/bin/sh
# Runs the monitor watchdog (watchdog.mjs, next to this script) from cron on
# the machine that dispatches the monitor. GitHub has not run new scheduled
# workflows in this repository, so monitor-watchdog.yml cannot be relied on
# to fire by itself. This catches monitor runs that are created but never
# execute, or a disabled monitor workflow; it cannot catch this machine
# itself going down.
#
#   23 * * * * /path/to/watchdog-cron.sh
#
# Needs node 22+ and an authenticated gh. TOSCAN_MONITOR_NODE overrides the
# node executable, TOSCAN_MONITOR_GH the gh executable used here,
# TOSCAN_MONITOR_REPO the repository and
# TOSCAN_MONITOR_WATCHDOG_LOG the log, which keeps its last 2,000 lines.
# Exits with the watchdog's status.
set -u
here=$(cd "$(dirname "$0")" && pwd)
log=${TOSCAN_MONITOR_WATCHDOG_LOG:-$HOME/toscan-monitor/watchdog.log}
node=${TOSCAN_MONITOR_NODE:-node}
gh=${TOSCAN_MONITOR_GH:-gh}
export PATH=/usr/local/bin:/usr/bin:/bin:$HOME/.local/bin:$PATH
export GH_REPO=${TOSCAN_MONITOR_REPO:-tosnetwork/toscan}
export RUN_URL="external cron"
# The same people the workflow notifies; an unreadable variable notifies no one
# but still opens the issue.
TOSCAN_MONITOR_NOTIFY=$("$gh" variable get TOSCAN_MONITOR_NOTIFY 2>/dev/null || true)
export TOSCAN_MONITOR_NOTIFY
mkdir -p "$(dirname "$log")" || exit 1
ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
out=$("$node" "$here/watchdog.mjs" 2>&1)
status=$?
printf '%s rc=%s %s\n' "$ts" "$status" "$(printf '%s' "$out" | tr '\r\n' '  ' | cut -c1-500)" >> "$log" || exit 1
tail -n 2000 "$log" > "$log.tmp" && mv "$log.tmp" "$log" || exit 1
exit "$status"
