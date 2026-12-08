#!/bin/sh
# Starts the public monitor workflow. GitHub has not run monitor.yml on its
# own cron schedule, so an always-on machine with an authenticated `gh` runs
# this from cron every ten minutes instead. The workflow serializes runs, so
# an extra run from GitHub's own schedule is harmless.
#
#   2-59/10 * * * * /path/to/dispatch.sh
#
# TOSCAN_MONITOR_REPO overrides the repository; the log keeps 2,000 lines.
set -u
repo=${TOSCAN_MONITOR_REPO:-tosnetwork/toscan}
log=${TOSCAN_MONITOR_DISPATCH_LOG:-$HOME/toscan-monitor/dispatch.log}
export PATH=/usr/local/bin:/usr/bin:/bin:$HOME/.local/bin:$PATH
mkdir -p "$(dirname "$log")"
ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
if out=$(gh workflow run monitor.yml -R "$repo" 2>&1); then
  echo "$ts ok" >> "$log"
else
  echo "$ts FAIL $(printf '%s' "$out" | tr '\n' ' ' | cut -c1-300)" >> "$log"
fi
tail -n 2000 "$log" > "$log.tmp" && mv "$log.tmp" "$log"
