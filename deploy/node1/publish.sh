#!/bin/sh
# Coordinator-only: publisher command is reviewed locally, never sent to the host.
set -eu
: "${PUBLISH_COMMAND:?path to a coordinator-owned executable which runs signer-tally.py publish}"
: "${PUBLICATION:?absolute path to validators-uptime.v1.json}"
: "${PUBLISH_HOST:?SSH host alias for the restricted publisher account}"
: "${PUBLISH_KEY:?dedicated private key file}"
: "${KNOWN_HOSTS:?pinned SSH known_hosts file}"
"$PUBLISH_COMMAND"
test "$(basename "$PUBLICATION")" = validators-uptime.v1.json
# Remote authorized_keys forces receive-uptime; no remote path or shell command.
exec ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$KNOWN_HOSTS" -o IdentitiesOnly=yes -i "$PUBLISH_KEY" "$PUBLISH_HOST" < "$PUBLICATION"
