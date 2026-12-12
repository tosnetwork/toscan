#!/bin/sh
# Coordinator-only: publisher command is reviewed locally, never sent to the host.
set -eu
: "${PUBLISH_COMMAND:?path to a coordinator-owned executable which runs signer-tally.py publish}"
: "${PUBLICATION:?absolute path to validators-uptime.v1.json}"
: "${PUBLISH_HOST:?SSH host alias for the restricted publisher account, or several separated by spaces}"
: "${PUBLISH_KEY:?dedicated private key file}"
: "${KNOWN_HOSTS:?pinned SSH known_hosts file}"
"$PUBLISH_COMMAND"
test "$(basename "$PUBLICATION")" = validators-uptime.v1.json
# Remote authorized_keys forces receive-uptime; no remote path or shell command.
# Every explorer host gets the file (a primary and its standby): a host that
# fails is reported and the others are still published to.
status=0
for host in $PUBLISH_HOST; do
  if ! ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$KNOWN_HOSTS" -o IdentitiesOnly=yes -i "$PUBLISH_KEY" "$host" < "$PUBLICATION"; then
    echo "publish to $host failed" >&2
    status=1
  fi
done
exit "$status"
