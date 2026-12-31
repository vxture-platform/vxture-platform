#!/usr/bin/env bash
# @package @vxture/repo
# @layer Infrastructure
# @category deployment-script
# @author AI-Generated
# @date 2026-12-31

# Lock the existing runtime directory so root and the deploy user share one lock.
product_edge_release_lock() {
  exec 8<"$1" || return 1
  flock -w 30 8 || {
    echo 'Product Edge release lock is busy.' >&2
    return 1
  }
}

product_edge_verify_current() {
  local release
  if [ "$EUID" -ne 0 ] &&
     { [ ! -r "$1/product-edge.env" ] || [ ! -r "$1/product-edge-current/images.env" ]; }; then
    sudo -n bash -euc '. "$1"; product_edge_verify_current "$2"' \
      product-edge-verify "${BASH_SOURCE[0]}" "$1"
    return
  fi
  release="$(readlink -f "$1/product-edge-current")" || {
    echo 'Product Edge current release is unavailable.' >&2
    return 1
  }
  product_edge_verify_release "$1" "$release"
}

product_edge_verify_release() (
  local runtime="$1" release="$2" expected running
  case "$release" in
    "$runtime"/product-edge-releases/*) ;;
    *) echo 'Product Edge release path is invalid.' >&2; return 1 ;;
  esac
  if [ ! -f "$release/compose.yml" ] || [ ! -f "$release/images.env" ] ||
     [ ! -f "$runtime/product-edge.env" ]; then
    echo 'Product Edge release or runtime configuration is missing.' >&2
    return 1
  fi
  expected="$(sed -n 's/^PRODUCT_EDGE_CONTROLLER_IMAGE=//p' "$release/images.env")"
  if [[ ! "$expected" =~ ^[a-z0-9./:_-]+/product-edge-controller@sha256:[0-9a-f]{64}$ ]]; then
    echo 'Product Edge release does not declare a pinned controller image.' >&2
    return 1
  fi
  running="$(docker inspect --format '{{if .State.Running}}{{.Config.Image}}{{end}}' vx-product-edge-controller)" || return 1
  if [ "$running" != "$expected" ]; then
    echo 'Product Edge running controller does not match the verified release.' >&2
    return 1
  fi
  unset PRODUCT_EDGE_CONTROLLER_IMAGE PRODUCT_EDGE_NODE_IMAGE PRODUCT_EDGE_TRAEFIK_IMAGE
  unset PRODUCT_EDGE_DATABASE_URL PRODUCT_EDGE_NODE_ID PRODUCT_EDGE_TRUSTED_PROXIES COMPOSE_PROFILES
  # Compose uses stdin even without a TTY unless interactive input is disabled.
  docker compose --project-name vx-product-edge --env-file "$runtime/product-edge.env" \
    --env-file "$release/images.env" -f "$release/compose.yml" --profile verify \
    run -T --interactive=false --rm --no-deps --pull never product-edge-verifier
)
