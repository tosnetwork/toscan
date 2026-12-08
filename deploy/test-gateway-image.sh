#!/bin/sh
# Asks nginx inside a built gateway image to parse the configuration that the
# image's own start-up renders, for each supported form of the optional wallet
# upstream, and checks that an unsupported form stops the start-up with a
# reason. Nothing is served and no upstream is contacted.
set -eu
image="${1:?usage: test-gateway-image.sh <image>}"

run() {
  docker run --rm \
    -e TOS_RPC_UPSTREAM=http://127.0.0.1:8011 -e TOS_RPC_API_KEY=node-key \
    -e TOS_SERVICE_UPSTREAM=http://127.0.0.1:8081 "$@"
}

# accept <rendered wallet proxy target> [docker run options...]
accept() {
  expected="$1"; shift
  if ! rendered=$(run "$@" "$image" nginx -T 2>&1); then
    echo "FAIL: gateway refused a supported configuration ($*)" >&2
    echo "$rendered" >&2
    exit 1
  fi
  if ! printf '%s\n' "$rendered" | grep -A12 'getAccountTokens|getAccountNfts|getAccountEvents)\$' | grep -qF "proxy_pass $expected;"; then
    echo "FAIL: wallet index reads are not proxied to $expected ($*)" >&2
    exit 1
  fi
  echo "ok: accepted ($*) -> $expected"
}

# refuse <docker run options...>
refuse() {
  if output=$(run "$@" "$image" nginx -t 2>&1); then
    echo "FAIL: gateway started with an unsupported wallet upstream ($*)" >&2
    exit 1
  fi
  if ! printf '%s\n' "$output" | grep -qF 'TOS_WALLET_RPC_UPSTREAM must be a bare origin'; then
    echo "FAIL: start-up stopped without the reason ($*)" >&2
    echo "$output" >&2
    exit 1
  fi
  echo "ok: refused ($*)"
}

accept http://127.0.0.1:8011
accept http://127.0.0.1:8011 -e TOS_WALLET_RPC_UPSTREAM=
accept http://127.0.0.1:19081 -e TOS_WALLET_RPC_UPSTREAM=http://127.0.0.1:19081
accept http://127.0.0.1:19081 -e TOS_WALLET_RPC_UPSTREAM=http://127.0.0.1:19081/ -e TOS_WALLET_RPC_API_KEY=wallet-key
refuse -e TOS_WALLET_RPC_UPSTREAM=http://127.0.0.1:19081/rpc
refuse -e TOS_WALLET_RPC_UPSTREAM=http://127.0.0.1:19081/rpc/
refuse -e TOS_WALLET_RPC_UPSTREAM=http://127.0.0.1:19081/?a=1
refuse -e TOS_WALLET_RPC_UPSTREAM=127.0.0.1:19081
