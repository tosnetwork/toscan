#!/bin/sh
# Coordinator-only: publisher command is reviewed locally, never sent to the host.
set -eu
: "${PUBLISH_COMMAND:?path to a coordinator-owned executable which runs signer-tally.py publish}"
: "${PUBLICATION:?absolute path to validators-uptime.v1.json}"
: "${PUBLISH_HOST:?SSH host alias for the restricted publisher account, or several separated by spaces}"
: "${PUBLISH_KEY:?dedicated private key file}"
: "${KNOWN_HOSTS:?pinned SSH known_hosts file}"
# Each host gets at most this long, so a host that stalls cannot keep the
# others from being published to within the unit's start timeout.
PUBLISH_TIMEOUT_SECONDS="${PUBLISH_TIMEOUT_SECONDS:-60}"
# 0 would turn the bound off; above 80 two hosts no longer fit the unit's
# 180 s start timeout.
case "$PUBLISH_TIMEOUT_SECONDS" in
  [1-9]|[1-7][0-9]|80) ;;
  *) echo "PUBLISH_TIMEOUT_SECONDS must be a whole number from 1 to 80" >&2; exit 2 ;;
esac
set -f
set -- $PUBLISH_HOST
set +f
[ "$#" -gt 0 ] || { echo "PUBLISH_HOST names no host" >&2; exit 2; }
"$PUBLISH_COMMAND"
test "$(basename "$PUBLICATION")" = validators-uptime.v1.json
# Remote authorized_keys forces receive-uptime; no remote path or shell command.
# Every explorer host gets the file (a primary and its standby): a host that
# fails is reported and the others are still published to.
status=0
for host in "$@"; do
  if ! timeout "$PUBLISH_TIMEOUT_SECONDS" ssh -T -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=10 -o ServerAliveCountMax=3 -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$KNOWN_HOSTS" -o IdentitiesOnly=yes -i "$PUBLISH_KEY" "$host" < "$PUBLICATION"; then
    echo "publish to $host failed" >&2
    status=1
  fi
done
exit "$status"
