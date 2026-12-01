#!/bin/sh
# Run on an unprivileged build machine, not on the validator host.
set -eu
: "${VITE_PUBLIC_ORIGIN:?canonical HTTPS explorer origin}"
case "$VITE_PUBLIC_ORIGIN" in https://*) ;; *) exit 1 ;; esac
PIN=60cd8be8c6f40201e70c3a457e3ebb035810dfbf
git merge-base --is-ancestor "$PIN" HEAD
test -z "$(git status --porcelain)"
export VITE_TOS_NETWORK=testnet VITE_ENABLE_PREVIEW=false
export VITE_TOS_RPC_URL=/tos-rpc VITE_TOS_RPC_TRANSPORT=rest
export VITE_TOS_SERVICE_API_URL=/tos-service-api
export VITE_VALIDATORS_UPTIME_URL=/data/validators-uptime.v1.json
corepack pnpm@9.15.4 install --frozen-lockfile
corepack pnpm@9.15.4 build
corepack pnpm@9.15.4 query:build
mkdir -p .local
git rev-parse HEAD > .local/BUILD-COMMIT
node --version > .local/BUILD-NODE
# Keep the locked node_modules tree, including AJV used by the forced receiver.
# No build-machine configuration or untracked files are included.
tar -czf "../toscan-$(cat .local/BUILD-COMMIT).tar.gz" --transform='flags=rh;s,^,toscan/,' \
  --exclude='*/.bin' --exclude='node_modules/.modules.yaml' --exclude='node_modules/.pnpm-workspace-state-v1.json' \
  package.json pnpm-lock.yaml node_modules services/query/dist dist deploy src/data/uptime/validators-uptime.v1.schema.json -C .local BUILD-COMMIT BUILD-NODE
python3 deploy/node1/test-package.py "../toscan-$(cat .local/BUILD-COMMIT).tar.gz"
sha256sum "../toscan-$(cat .local/BUILD-COMMIT).tar.gz"
