#!/usr/bin/env bash
# Exercise usage rollup deployment with a Docker test double.
# @package @vxture/repo
# @layer Infrastructure
# @category test
# @author AI-Generated
# @date 2026-12-24

set -euo pipefail
source "$(dirname "$0")/usage-rollup-runtime.sh"
fixture="$(mktemp -d "${TMPDIR:-/tmp}/vx-usage-rollup-test.XXXXXXXX")"
trap '[[ -n "$fixture" && -f "$fixture/state" ]] && rm -rf -- "$fixture"' EXIT
printf 'running\n' > "$fixture/state"
mode=api api_mode=api worker_id=worker fixture_api_image=image worker_image=image db_ready=t fixture_heartbeat=t
worker_url=postgresql://svc_usage_rollup@db.example.test/fixture
reporting_url=postgresql://reporting_ro@db.example.test/fixture
fixture_started=2026-12-24T03:05:00.000000000Z
count=0

# --- Docker and database fixtures -------------------------------------------
docker() {
  case "$*" in
    'compose config --format json')
      printf '{"services":{"platform-api":{"environment":{"USAGE_ROLLUP_SCHEDULER":"%s","USAGE_ROLLUP_DATABASE_URL":"%s","USAGE_ROLLUP_INTERVAL_MS":"9000"}},"opera-bff":{"environment":{"REPORTING_RO_DATABASE_URL":"%s"}}}}\n' "$mode" "$worker_url" "$reporting_url"
      ;;
    'compose --profile usage-rollup ps -a -q usage-rollup-worker') printf '%s\n' "$worker_id" ;;
    'compose ps -q platform-api') printf 'api\n' ;;
    'compose exec -T platform-api node -e '*fetch*) return 0 ;;
    'compose exec -T platform-api node -e '*) printf '%s\n' "$api_mode" ;;
    'compose --profile usage-rollup stop usage-rollup-worker') printf 'exited\n' > "$fixture/state" ;;
    'inspect --format {{.State.Status}} worker') cat "$fixture/state" ;;
    'inspect --format {{.State.Status}} {{.State.ExitCode}} worker') printf '%s 0\n' "$(cat "$fixture/state")" ;;
    'inspect --format {{.State.Status}} {{.Image}} {{.State.StartedAt}} worker')
      printf '%s %s %s\n' "$(cat "$fixture/state")" "$worker_image" "$fixture_started"
      ;;
    'inspect --format {{.Image}} api') printf '%s\n' "$fixture_api_image" ;;
    'run '*)
      [[ "$*" == *'--pull never'* && "$*" == *'--env VX_ROLLUP_PROBE_URL'* && "$*" != *'postgresql://'* ]] || return 95
      local query
      query="$(cat)"
      case "$query" in
        *last_finished_at*)
          [[ "$VX_ROLLUP_PROBE_URL" == "$reporting_url" && "$query" == *"$fixture_started"* ]] || return 96
          [[ "${fail_during_probe:-}" != yes ]] || printf 'exited\n' > "$fixture/state"
          printf '%s\n' "$fixture_heartbeat"
          ;;
        *'has_function_privilege'*)
          [[ "$VX_ROLLUP_PROBE_URL" == "$worker_url" ]] || return 96
          printf '%s\n' "$db_ready"
          ;;
        *'FROM provisioning.background_jobs'*)
          [[ "$VX_ROLLUP_PROBE_URL" == "$reporting_url" ]] || return 96
          printf 't\n'
          ;;
        *) return 96 ;;
      esac
      ;;
    *) printf 'Unexpected Docker invocation\n' >&2; return 97 ;;
  esac
}

pass() { count=$((count + 1)); printf 'ok %d - %s\n' "$count" "$1"; }
reject() {
  if "$@"; then
    printf 'Expected rejection: %s\n' "$1" >&2
    exit 1
  fi
}

# --- Scheduler selection and handoff checks ---------------------------------
usage_rollup_load
[[ "$VX_ROLLUP_MODE" == api && "${#VX_ROLLUP_STACK_ARGS[@]}" == 0 ]]
usage_rollup_preflight
reject usage_rollup_verify
pass 'API mode rejects an active worker'
usage_rollup_stop
usage_rollup_verify
pass 'rollback waits until the worker is stopped'
worker_id=
usage_rollup_verify
usage_rollup_stop
pass 'default mode works with no worker container'

mode=worker worker_id=worker
usage_rollup_load
[[ "$VX_ROLLUP_MODE" == worker && "${VX_ROLLUP_STACK_ARGS[*]}" == '--profile usage-rollup' ]]
[[ "$VX_ROLLUP_WORKER_DATABASE_URL" == "$worker_url" && "$VX_ROLLUP_WORKER_INTERVAL_MS" == 9000 ]]
usage_rollup_preflight
pass 'worker mode selects the profile and validates both restricted logins'

worker_url=postgresql://platform_svc@db.example.test/fixture
reject usage_rollup_load 2>/dev/null
worker_url=postgresql://svc_usage_rollup@db.example.test/fixture
db_ready=f
reject usage_rollup_preflight 2>/dev/null
db_ready=t
pass 'shared identity or missing migration blocks worker mode'

reject usage_rollup_api_ready
reject usage_rollup_verify
api_mode=worker
usage_rollup_api_ready
pass 'worker waits for the API to release the timer and become healthy'

reject usage_rollup_verify
printf 'running\n' > "$fixture/state"
worker_image=different
reject usage_rollup_verify
worker_image=image
pass 'exited worker or different running image cannot pass'

fixture_heartbeat=f
reject usage_rollup_verify
fixture_heartbeat=t
usage_rollup_verify
pass 'readiness requires a current successful heartbeat through the Opera reader'

fail_during_probe=yes reject usage_rollup_verify
pass 'worker exit during the PostgreSQL probe invalidates readiness'
