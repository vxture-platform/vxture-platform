#!/usr/bin/env bash
# Exercise native ingress validation before any host or Docker mutation.
# @package @vxture/repo
# @layer Infrastructure
# @category test
# @author AI-Generated
# @date 2026-11-23
set -euo pipefail
LIB_DIR="$(cd "$(dirname "$0")" && pwd)"
DEPLOY="$(cd "$LIB_DIR/../.." && pwd)"
fixture="$(mktemp -d)"
trap '[[ -n "$fixture" && -d "$fixture/scripts" ]] && rm -rf -- "$fixture"' EXIT
mkdir -p "$fixture/scripts/lib" "$fixture/guardrails" "$fixture/runtime" "$fixture/nginx/templates"
cp "$DEPLOY/scripts/20-sync-nginx-config.sh" "$fixture/scripts/"
cp "$DEPLOY/guardrails/39-audit-env.mjs" "$fixture/guardrails/"
cp "$LIB_DIR/compose-env.sh" "$LIB_DIR/env-values.sh" "$LIB_DIR/site-takeover.sh" "$fixture/scripts/lib/"
cp "$LIB_DIR/product-edge-verify.sh" "$fixture/scripts/lib/"
release="$fixture/runtime/product-edge-releases/fixture"
mkdir -p "$release"
export FIXTURE_EDGE_IMAGE="registry.test/platform/product-edge-controller@sha256:$(printf 'a%.0s' {1..64})"
printf 'PRODUCT_EDGE_CONTROLLER_IMAGE=%s\n' "$FIXTURE_EDGE_IMAGE" > "$release/images.env"
touch "$release/compose.yml" "$fixture/runtime/product-edge.env"
ln -s "$release" "$fixture/runtime/product-edge-current"

cp "$DEPLOY/compose.nginx.yml" "$fixture/"
cp "$DEPLOY/nginx/templates/ruyin-api.vhost.template" "$fixture/nginx/templates/"
touch "$fixture/nginx/nginx.conf"
printf 'idp_alias_sync() { echo PREFLIGHT_ACCEPTED; exit 0; }\n' > "$fixture/scripts/lib/nginx-idp-port.sh"
printf 'VX_WORKER01_TAILNET_IP=203.0.113.1\nVX_WORKER02_TAILNET_IP=203.0.113.2\n' > "$fixture/runtime/.env"
cat > "$fixture/runtime/.env.workbench-bff" <<'EOF'
WORKBENCH_DESKTOP_ENABLED=1
WORKBENCH_BFF_PORT=3061
WORKBENCH_BASE_URL=https://ruyin.work
OIDC_CLIENT_ID=workbench
OIDC_ISSUER=https://accounts.vxture.com
OIDC_CLIENT_SECRET=fixture-browser-secret
RUYIN_BFF_BASE=https://app.ruyin.work
RUYIN_DESKTOP_OIDC_CLIENT_SECRET=fixture-native-secret
EOF
printf 'OIDC_CLIENT_SECRET_HASH_RUYIN_DESKTOP=\x27$2b$12$%053d\x27\n' 1 > "$fixture/runtime/.env.auth-bff"
export RUNTIME_DIR="$fixture/runtime"
# Portal preflight must inspect this fixture, never an installed host route.
export NGINX_CONFIG_DIR="$fixture/nginxconf"
unset CUSTOMER_PORTAL_ENV_FILE
mkdir() { echo MUTATION_REACHED; }
docker() {
  if [ "$1" = inspect ] && [ "${*: -1}" = vx-product-edge-controller ]; then
    printf '%s\n' "${EDGE_RUNNING_IMAGE:-$FIXTURE_EDGE_IMAGE}"
    return
  fi
  if [ "$1" != compose ] || [[ "$*" != *'--profile verify run -T --interactive=false --rm --no-deps --pull never product-edge-verifier' ]]; then
    echo UNEXPECTED_DOCKER_CALL; return 1
  fi
  [ "${EDGE_VERIFY_FAIL:-0}" != 1 ] || { echo EDGE_VERIFY_REJECTED; return 1; }
  echo EDGE_VERIFY_ACCEPTED
}
export -f mkdir docker
check() {
  local expected="$1" output status=0
  output="$(bash "$fixture/scripts/20-sync-nginx-config.sh" 2>&1)" || status=$?
  if [ "$expected" = accept ]; then test "$status" = 0; [[ "$output" == *PREFLIGHT_ACCEPTED* ]];
  else test "$status" != 0; [[ "$output" != *PREFLIGHT_ACCEPTED* && "$output" != *MUTATION_REACHED* ]]; fi
  [[ "$output" != *fixture-native-secret* && "$output" != *fixture-browser-secret* ]]
  [[ "$output" != *UNEXPECTED_DOCKER_CALL* ]]
  if [ "$expected" = accept ]; then [[ "$output" == *EDGE_VERIFY_ACCEPTED* ]]; fi
  if [ "${EDGE_VERIFY_FAIL:-0}" = 1 ]; then [[ "$output" == *EDGE_VERIFY_REJECTED* ]]; fi
}
export EDGE_VERIFY_FAIL=1
check reject
unset EDGE_VERIFY_FAIL
export EDGE_RUNNING_IMAGE=registry.test/unexpected
check reject
unset EDGE_RUNNING_IMAGE
check accept
sed -i 's#^RUYIN_BFF_BASE=.*#RUYIN_BFF_BASE=https://api.ruyin.work#' "$fixture/runtime/.env.workbench-bff"
check reject
sed -i 's#^RUYIN_BFF_BASE=.*#RUYIN_BFF_BASE=https://app.ruyin.work#' "$fixture/runtime/.env.workbench-bff"
check accept
sed -i 's/^RUYIN_DESKTOP_OIDC_CLIENT_SECRET=.*/RUYIN_DESKTOP_OIDC_CLIENT_SECRET=/' "$fixture/runtime/.env.workbench-bff"
check reject
sed -i 's/^WORKBENCH_DESKTOP_ENABLED=.*/WORKBENCH_DESKTOP_ENABLED=0/' "$fixture/runtime/.env.workbench-bff"
check accept
printf 'PASS: enabled native ingress validates its own credentials before host writes; browser-only mode remains available\n'
