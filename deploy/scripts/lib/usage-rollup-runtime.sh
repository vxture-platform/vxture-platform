#!/usr/bin/env bash
# Optional usage rollup worker lifecycle for the existing platform Compose stack.
# @package @vxture/repo
# @layer Infrastructure
# @category deployment-script
# @author AI-Generated
# @date 2026-12-24

# --- Compose settings -------------------------------------------------------
# Use the existing API and Opera env files without a duplicate credential file.
usage_rollup_load() {
  local settings errors=/dev/null
  if [[ "${1:-}" == --config-stderr ]]; then
    errors="$2"
    shift 2
  fi
  settings="$(COMPOSE_PROFILES='' docker compose "$@" config --format json 2>"$errors" | node -e '
    try {
      const {services} = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      const api = services["platform-api"].environment;
      const mode = api.USAGE_ROLLUP_SCHEDULER || "api";
      if (mode === "api") { console.log(mode); process.exit(0); }
      const url = api.USAGE_ROLLUP_DATABASE_URL?.trim();
      const reporter = services["opera-bff"].environment.REPORTING_RO_DATABASE_URL?.trim();
      function hasRole(value, role) {
        if (!value || /[\r\n\t]/.test(value)) return false;
        const parsed = new URL(value);
        return ["postgres:", "postgresql:"].includes(parsed.protocol)
          && decodeURIComponent(parsed.username) === role;
      }
      if (mode !== "worker" || !hasRole(url, "svc_usage_rollup")
          || !hasRole(reporter, "reporting_ro")) process.exit(1);
      const interval = api.USAGE_ROLLUP_INTERVAL_MS || "";
      if (/[\r\n]/.test(interval)) process.exit(1);
      console.log([mode, url, reporter, interval].join("\n"));
    } catch { process.exit(1); }
  ')" || {
    echo 'Cannot resolve usage rollup mode or dedicated database settings.' >&2
    return 1
  }

  local -a values
  mapfile -t values <<<"$settings"
  VX_ROLLUP_MODE="${values[0]}"
  # The deploy and verify entry points consume these Compose arguments.
  # shellcheck disable=SC2034
  VX_ROLLUP_STACK_ARGS=()
  VX_ROLLUP_WORKER_DATABASE_URL="${values[1]:-}"
  VX_ROLLUP_REPORTING_URL="${values[2]:-}"
  VX_ROLLUP_WORKER_INTERVAL_MS="${values[3]:-}"
  if [[ "$VX_ROLLUP_MODE" == worker ]]; then
    # shellcheck disable=SC2034
    VX_ROLLUP_STACK_ARGS=(--profile usage-rollup)
  fi
  export COMPOSE_PROFILES='' VX_ROLLUP_WORKER_DATABASE_URL VX_ROLLUP_WORKER_INTERVAL_MS
}

# --- Database probes --------------------------------------------------------
# Use the existing client image and pass the connection in its environment.
usage_rollup_sql() (
  export VX_ROLLUP_PROBE_URL="$1"
  printf '%s\n' "$2" | docker run --rm -i --pull never --network vxture-prod \
    --env VX_ROLLUP_PROBE_URL postgres:18-alpine sh -ec '
      export PGCONNECT_TIMEOUT=4
      export PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=5000 -c lock_timeout=1000"
      exec timeout 10 psql "$VX_ROLLUP_PROBE_URL" -XqAt --no-password -v ON_ERROR_STOP=1
    ' 2>/dev/null
)

usage_rollup_preflight() {
  [[ "$VX_ROLLUP_MODE" == worker ]] || return 0
  local ready
  ready="$(usage_rollup_sql "$VX_ROLLUP_WORKER_DATABASE_URL" "
    SELECT session_user = 'svc_usage_rollup' AND
      has_function_privilege('metering.start_usage_rollup_run(integer)', 'EXECUTE') AND
      has_function_privilege('metering.finish_usage_rollup_run(timestamptz,integer,integer,text)', 'EXECUTE');")" &&
    [[ "$ready" == t ]] &&
    ready="$(usage_rollup_sql "$VX_ROLLUP_REPORTING_URL" "
    SELECT session_user = 'reporting_ro' AND EXISTS
      (SELECT FROM provisioning.background_jobs WHERE job_name = 'usage-rollup');")" &&
    [[ "$ready" == t ]] || {
    echo 'Usage rollup database prerequisites failed. Verify heartbeat permissions and reporting access.' >&2
    return 1
  }
}

# --- Handoff and runtime verification --------------------------------------
usage_rollup_container() {
  docker compose "$@" --profile usage-rollup ps -a -q usage-rollup-worker 2>/dev/null
}

usage_rollup_stop() {
  local id state
  id="$(usage_rollup_container "$@")" || return 1
  [[ -n "$id" ]] || return 0
  state="$(docker inspect --format '{{.State.Status}}' "$id")" || return 1
  case "$state" in
    created|exited) ;;
    *) docker compose "$@" --profile usage-rollup stop usage-rollup-worker || return 1 ;;
  esac
  state="$(docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$id")" || return 1
  case "$state" in
    'created 0'|'exited 0') return 0 ;;
    'exited '*) echo 'Usage rollup worker exited with an error. The API can resume from committed usage data.' >&2; return 0 ;;
    *) echo 'Usage rollup worker is still active.' >&2; return 1 ;;
  esac
}

usage_rollup_api_mode() {
  docker compose "$@" exec -T platform-api node -e \
    'console.log(process.env.USAGE_ROLLUP_SCHEDULER || "api")' 2>/dev/null
}

usage_rollup_api_ready() {
  [[ "$(usage_rollup_api_mode "$@")" == worker ]] &&
    docker compose "$@" exec -T platform-api node -e '
      const port = process.env.PLATFORM_API_PORT || 8080;
      fetch("http://127.0.0.1:" + port + "/healthz", {signal: AbortSignal.timeout(5000)})
        .then(response => process.exit(response.ok ? 0 : 1), () => process.exit(1));
    ' >/dev/null 2>&1
}

usage_rollup_verify() {
  local id state api api_image image started heartbeat
  [[ "$(usage_rollup_api_mode "$@")" == "$VX_ROLLUP_MODE" ]] || return 1
  id="$(usage_rollup_container "$@")" || return 1
  if [[ "$VX_ROLLUP_MODE" == api ]]; then
    [[ -z "$id" ]] && return 0
    state="$(docker inspect --format '{{.State.Status}}' "$id" 2>/dev/null)" || return 1
    [[ "$state" == created || "$state" == exited ]]
    return
  fi

  [[ -n "$id" ]] || return 1
  state="$(docker inspect --format '{{.State.Status}} {{.Image}} {{.State.StartedAt}}' "$id" 2>/dev/null)" || return 1
  read -r state image started <<<"$state"
  [[ "$state" == running && "$started" =~ ^[0-9T:.-]+Z$ ]] || return 1
  api="$(docker compose "$@" ps -q platform-api 2>/dev/null)" || return 1
  api_image="$(docker inspect --format '{{.Image}}' "$api" 2>/dev/null)" || return 1
  [[ "$image" == "$api_image" ]] || return 1

  # Require a success from the current container and a recent heartbeat.
  heartbeat="$(usage_rollup_sql "$VX_ROLLUP_REPORTING_URL" "
    SELECT EXISTS (SELECT FROM provisioning.background_jobs
      WHERE job_name = 'usage-rollup' AND status IN ('running', 'success')
        AND last_error IS NULL AND run_count > 0
        AND last_started_at >= '$started'::timestamptz
        AND last_finished_at >= '$started'::timestamptz
        AND last_started_at >= clock_timestamp() -
          greatest(interval '5 minutes', interval_ms::bigint * interval '3 milliseconds'));")" || return 1
  [[ "$heartbeat" == t ]] || return 1
  # A container may have exited or restarted during the database probe.
  [[ "$(docker inspect --format '{{.State.Status}} {{.Image}} {{.State.StartedAt}}' "$id" 2>/dev/null)" == "running $image $started" ]]
}
