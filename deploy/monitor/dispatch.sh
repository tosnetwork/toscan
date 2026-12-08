#!/bin/sh
# Starts the public monitor workflow. GitHub has not run monitor.yml on its
# own cron schedule, so an always-on machine with an authenticated `gh` runs
# this from cron every ten minutes instead.
#
#   2-59/10 * * * * /path/to/dispatch.sh
#
# The workflow runs one check at a time and keeps at most one waiting: a new
# dispatch replaces a waiting one. An `ok` line means GitHub accepted the
# dispatch, not that a check ran or passed; read the run list for that.
#
# TOSCAN_MONITOR_REPO overrides the repository, TOSCAN_MONITOR_GH the gh
# executable, and TOSCAN_MONITOR_DISPATCH_LOG the log, which keeps its last
# 2,000 lines. Exits non-zero when the dispatch
# or the log write fails.
set -u
repo=${TOSCAN_MONITOR_REPO:-tosnetwork/toscan}
log=${TOSCAN_MONITOR_DISPATCH_LOG:-$HOME/toscan-monitor/dispatch.log}
gh=${TOSCAN_MONITOR_GH:-gh}
export PATH=/usr/local/bin:/usr/bin:/bin:$HOME/.local/bin:$PATH
mkdir -p "$(dirname "$log")" || exit 1
ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
if out=$("$gh" workflow run monitor.yml -R "$repo" 2>&1); then
  status=0
  printf '%s ok\n' "$ts" >> "$log" || exit 1
else
  status=$?
  detail=$(printf '%s' "$out" | tr '\r\n' '  ' | cut -c1-300)
  printf '%s FAIL %s\n' "$ts" "$detail" >> "$log" || exit 1
fi
tail -n 2000 "$log" > "$log.tmp" && mv "$log.tmp" "$log" || exit 1
exit "$status"
