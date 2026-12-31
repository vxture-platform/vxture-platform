#!/usr/bin/env bash
# Exercise Nginx portal validation and rendering without host configuration writes.
# @package @vxture/repo
# @layer Infrastructure
# @category test
# @author AI-Generated
# @date 2026-11-17
set -euo pipefail

LIB_DIR="$(cd "$(dirname "$0")" && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
mkdir -p "$fixture/scripts/lib" "$fixture/nginx/templates" "$fixture/runtime/customer-portal-releases" "$fixture/nginxconf/sites-enabled"
cp "$LIB_DIR/../20-sync-nginx-config.sh" "$fixture/scripts/"
cp "$LIB_DIR/compose-env.sh" "$LIB_DIR/env-values.sh" "$LIB_DIR/site-takeover.sh" "$fixture/scripts/lib/"
cp "$LIB_DIR/product-edge-verify.sh" "$fixture/scripts/lib/"
release="$fixture/runtime/product-edge-releases/fixture"
mkdir -p "$release"
export FIXTURE_EDGE_IMAGE="registry.test/platform/product-edge-controller@sha256:$(printf 'a%.0s' {1..64})"
printf 'PRODUCT_EDGE_CONTROLLER_IMAGE=%s\n' "$FIXTURE_EDGE_IMAGE" > "$release/images.env"
touch "$release/compose.yml" "$fixture/runtime/product-edge.env"
ln -s "$release" "$fixture/runtime/product-edge-current"

touch "$fixture/nginx/nginx.conf" "$fixture/compose.nginx.yml"
touch "$fixture/nginx/templates/customer-portal.vhost.template"

# Stop after all portal validation, before the first configuration mutation.
cat > "$fixture/scripts/lib/nginx-idp-port.sh" <<'SH'
idp_alias_sync() { echo 'PREFLIGHT_ACCEPTED'; exit 0; }
SH
# The real script prepares directories before validation; contain those writes.
mkdir() { echo MUTATION_REACHED; }
# No test may reach a real Docker daemon, including unexpected invocations.
docker() {
  if [ "$1" = inspect ] && [ "${*: -1}" = vx-product-edge-controller ]; then
    printf '%s\n' "${EDGE_RUNNING_IMAGE:-$FIXTURE_EDGE_IMAGE}"
    return
  fi
  case "$*" in
    compose*'--profile verify run -T --interactive=false --rm --no-deps --pull never product-edge-verifier') ;;
    # Model the previous invocation: Compose reads the rest of the caller's script.
    compose*'--profile verify run -T --rm --no-deps --pull never product-edge-verifier') cat >/dev/null ;;
    *) echo UNEXPECTED_DOCKER_CALL; return 1 ;;
  esac
  [ "${EDGE_VERIFY_FAIL:-0}" != 1 ] || { echo EDGE_VERIFY_REJECTED; return 1; }
  echo EDGE_VERIFY_ACCEPTED
}
export -f mkdir docker
export RUNTIME_DIR="$fixture/runtime"
export NGINX_CONFIG_DIR="$fixture/nginxconf"
export CUSTOMER_PORTAL_ENV_FILE="$fixture/runtime/.env.tenant-bff"
export VX_WORKER01_TAILNET_IP=127.0.0.1 VX_WORKER02_TAILNET_IP=127.0.0.2

# Run the actual release helper under a script being read from stdin.
VERIFY_HELPER="$fixture/scripts/lib/product-edge-verify.sh" bash -se <<'EDGE_RELEASE'
. "$VERIFY_HELPER"
product_edge_verify_current "$RUNTIME_DIR"
printf 'completed\n' > "$RUNTIME_DIR/fixture-edge-release"
EDGE_RELEASE
grep -Fxq 'completed' "$RUNTIME_DIR/fixture-edge-release"
echo 'PASS: the gateway check leaves subsequent release commands intact'

run_check() {
  local expected="$1" label="$2" result
  if result="$(bash "$fixture/scripts/20-sync-nginx-config.sh" 2>&1)"; then
    [ "$expected" = accept ] && [[ "$result" == *PREFLIGHT_ACCEPTED* ]] || {
      echo "FAIL: $label unexpectedly passed" >&2; exit 1;
    }
  else
    [ "$expected" = reject ] && [[ "$result" != *PREFLIGHT_ACCEPTED* ]] || {
      echo "FAIL: $label: $result" >&2; exit 1;
    }
  fi
  [[ "$result" != *'invalid regular expression'* ]] || {
    echo "FAIL: $label used an unsupported Bash regular expression" >&2; exit 1;
  }
  [[ "$result" != *UNEXPECTED_DOCKER_CALL* ]]
  if [ "$expected" = accept ]; then [[ "$result" == *EDGE_VERIFY_ACCEPTED* ]]; fi
  if [ "${EDGE_VERIFY_FAIL:-0}" = 1 ]; then
    [[ "$result" == *EDGE_VERIFY_REJECTED* && "$result" != *MUTATION_REACHED* ]]
  fi
  echo "PASS: $label"
}
check() {
  printf '%b' "$2" > "$CUSTOMER_PORTAL_ENV_FILE"
  run_check "$1" "$3"
}

# ============================================================================
# Fresh hosts and host-list syntax remain supported without legacy env aliases.
# ============================================================================
run_check reject 'explicit env path cannot be silently ignored'
unset CUSTOMER_PORTAL_ENV_FILE
export EDGE_VERIFY_FAIL=1
run_check reject 'unavailable dynamic gateway rejects before configuration mutation'
unset EDGE_VERIFY_FAIL
export EDGE_RUNNING_IMAGE=registry.test/unexpected
run_check reject 'running controller digest mismatch rejects before rendering'
unset EDGE_RUNNING_IMAGE
run_check accept 'fresh host without a portal remains supported'
export CUSTOMER_PORTAL_ENV_FILE="$fixture/runtime/.env.tenant-bff"

check accept 'CUSTOMER_PORTAL_HOSTS=a.ruyin.work\n' 'plain production host'
check accept "CUSTOMER_PORTAL_HOSTS='a.ruyin.work'\n" 'single-quoted production host'
check accept 'CUSTOMER_PORTAL_HOSTS="a.ruyin.work"\n' 'double-quoted host'
check accept ' CUSTOMER_PORTAL_HOSTS = "a.ruyin.work" \r\n' 'surrounding whitespace and CRLF'
check accept 'CUSTOMER_PORTAL_HOSTS=a.ruyin.work,studio.ruyin.work\n' 'multiple exact hosts'
check accept 'CUSTOMER_PORTAL_HOSTS=old.invalid\nCUSTOMER_PORTAL_HOSTS=a.ruyin.work\n' 'last assignment wins'
check accept 'CUSTOMER_PORTAL_HOSTS=""\n' 'empty host list on a fresh host'
check reject 'CUSTOMER_PORTAL_HOSTS=admin.ruyin.work\n' 'reserved host remains rejected'
check reject 'CUSTOMER_PORTAL_HOSTS=api123.ruyin.work\n' 'reserved numeric family remains rejected'
check reject 'CUSTOMER_PORTAL_HOSTS=auth123.ruyin.work\n' 'authentication numeric family remains rejected'
check accept 'CUSTOMER_PORTAL_HOSTS=studio12.ruyin.work\n' 'non-reserved numeric suffix remains supported'
check reject 'CUSTOMER_PORTAL_HOSTS=a.ruyin.work,a.ruyin.work\n' 'duplicate host remains rejected'
check reject 'CUSTOMER_PORTAL_HOSTS=a.ruyin.work;echo injected\n' 'shell content remains rejected'
check reject 'CUSTOMER_PORTAL_HOSTS=a.ruyin.work.evil.example\n' 'foreign suffix remains rejected'

# ============================================================================
# Existing routes and managed release records prevent silent portal removal.
# ============================================================================
printf 'existing-route\n' > "$NGINX_CONFIG_DIR/sites-enabled/customer-portal-a.conf"
rm "$CUSTOMER_PORTAL_ENV_FILE"
unset CUSTOMER_PORTAL_ENV_FILE
run_check reject 'installed route requires the default Tenant env'
export CUSTOMER_PORTAL_ENV_FILE="$fixture/runtime/.env.tenant-bff"
check reject '# missing host key\n' 'installed route requires the host key'
check reject 'CUSTOMER_PORTAL_HOSTS=""\n' 'installed route rejects an empty host list'
check accept 'CUSTOMER_PORTAL_HOSTS=a.ruyin.work\n' 'installed portal with a complete config passes'
[[ "$(cat "$NGINX_CONFIG_DIR/sites-enabled/customer-portal-a.conf")" == existing-route ]]
rm "$NGINX_CONFIG_DIR/sites-enabled/customer-portal-a.conf"
printf 'managed-release\n' > "$RUNTIME_DIR/customer-portal-releases/current"
rm "$CUSTOMER_PORTAL_ENV_FILE"
unset CUSTOMER_PORTAL_ENV_FILE
run_check reject 'managed release requires config even when the vhost is already missing'
export CUSTOMER_PORTAL_ENV_FILE="$fixture/runtime/.env.tenant-bff"
check reject 'CUSTOMER_PORTAL_HOSTS=\n' 'managed release rejects an empty host list'
check accept 'CUSTOMER_PORTAL_HOSTS=a.ruyin.work\n' 'managed release with exact hosts passes'
[[ "$(cat "$RUNTIME_DIR/customer-portal-releases/current")" == managed-release ]]
rm "$fixture/nginx/templates/customer-portal.vhost.template"
check reject 'CUSTOMER_PORTAL_HOSTS=a.ruyin.work\n' 'missing template remains rejected'

# ============================================================================
# Execute portal rendering after preflight with no retired product map available.
# ============================================================================
command -v envsubst >/dev/null || { echo 'FAIL: rendering regression requires envsubst' >&2; exit 1; }
command mkdir -p "$fixture/nginx/conf.d" "$fixture/nginx/snippets" "$fixture/nginx/sites-enabled" \
  "$NGINX_CONFIG_DIR/conf.d" "$NGINX_CONFIG_DIR/snippets"
touch "$fixture/nginx/conf.d/fixture.conf" "$fixture/nginx/snippets/fixture.conf"
printf 'server {\n    server_name fixture.example.test;\n}\n' > "$fixture/nginx/sites-enabled/fixture.conf"
cp "$LIB_DIR/../../nginx/templates/"{admin,agents,customer-portal}.vhost.template "$fixture/nginx/templates/"
printf 'ADMIN_BASE_URL=https://ops.example.test\n' > "$fixture/runtime/.env.admin-bff"
printf 'WORKBENCH_DESKTOP_ENABLED=0\n' > "$fixture/runtime/.env.workbench-bff"
printf 'a.ruyin.work off\n' > "$fixture/nginx/site-takeover.defaults"
export ADMIN_ENV_FILE="$fixture/runtime/.env.admin-bff"
export OPERA_ENV_FILE="$fixture/runtime/.env.opera-bff"
export ARCHE_ENV_FILE="$fixture/runtime/.env.arche-bff"
export TAKEOVER_STATE_FILE="$fixture/runtime/site-takeover.state"
unset AGENT_MAP

# The daemon-facing alias helper must return so the real rendering path executes.
cat > "$fixture/scripts/lib/nginx-idp-port.sh" <<'SH'
idp_alias_sync() { echo IDP_SYNC_ISOLATED; }
SH
# Stop only after the real portal loop, before unrelated page copies or reloads.
cat >> "$fixture/scripts/lib/site-takeover.sh" <<'SH'
takeover_render_map() { echo PORTAL_RENDERING_COMPLETE; exit 0; }
SH

render_check() {
  local label="$1"
  if ! render_output="$(env -u AGENT_MAP bash "$fixture/scripts/20-sync-nginx-config.sh" 2>&1)"; then
    echo "FAIL: $label: $render_output" >&2; exit 1
  fi
  [[ "$render_output" == *EDGE_VERIFY_ACCEPTED* && "$render_output" == *IDP_SYNC_ISOLATED* &&
     "$render_output" == *PORTAL_RENDERING_COMPLETE* && "$render_output" != *UNEXPECTED_DOCKER_CALL* ]] || {
    echo "FAIL: $label did not complete the isolated rendering path" >&2; exit 1;
  }
  [ ! -e "$NGINX_CONFIG_DIR/conf.d/agents-upstream.map" ]
  echo "PASS: $label"
}

printf 'CUSTOMER_PORTAL_HOSTS=a.ruyin.work\n' > "$CUSTOMER_PORTAL_ENV_FILE"
printf 'previous-route\n' > "$NGINX_CONFIG_DIR/sites-enabled/customer-portal-a.conf"
render_check 'installed portal renders without AGENT_MAP or a legacy map'
grep -Fq 'server_name a.ruyin.work;' "$NGINX_CONFIG_DIR/sites-enabled/customer-portal-a.conf"
grep -Fq 'return 308 https://a.ruyin.work$request_uri;' "$NGINX_CONFIG_DIR/sites-enabled/customer-portal-a.conf"
grep -Fq 'server_name *.vxture.com;' "$NGINX_CONFIG_DIR/sites-enabled/agents.conf"
! grep -Fq '${VX_CUSTOMER_PORTAL_HOST}' "$NGINX_CONFIG_DIR/sites-enabled/customer-portal-a.conf"

printf 'CUSTOMER_PORTAL_HOSTS=a.ruyin.work,studio.ruyin.work\n' > "$CUSTOMER_PORTAL_ENV_FILE"
render_check 'each configured portal host renders after the dynamic gateway'
grep -Fq 'server_name a.ruyin.work;' "$NGINX_CONFIG_DIR/sites-enabled/customer-portal-a.conf"
grep -Fq 'server_name studio.ruyin.work;' "$NGINX_CONFIG_DIR/sites-enabled/customer-portal-studio.conf"

printf 'server {\n    server_name a.ruyin.work;\n    return 410;\n}\n' > "$fixture/nginx/sites-enabled/exact.conf"
render_check 'an existing exact site keeps precedence without suppressing other portals'
[[ "$render_output" == *'Skipping customer portal host already routed to a site: a.ruyin.work'* ]]
[ ! -e "$NGINX_CONFIG_DIR/sites-enabled/customer-portal-a.conf" ]
cmp "$fixture/nginx/sites-enabled/exact.conf" "$NGINX_CONFIG_DIR/sites-enabled/exact.conf"
grep -Fq 'server_name studio.ruyin.work;' "$NGINX_CONFIG_DIR/sites-enabled/customer-portal-studio.conf"

rm -f "$RUNTIME_DIR/customer-portal-releases/current" "$NGINX_CONFIG_DIR/sites-enabled/"customer-portal-*.conf
printf 'CUSTOMER_PORTAL_HOSTS=\n' > "$CUSTOMER_PORTAL_ENV_FILE"
render_check 'a fresh host with no portal completes rendering'
! compgen -G "$NGINX_CONFIG_DIR/sites-enabled/customer-portal-*.conf" >/dev/null
