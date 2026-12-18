#!/usr/bin/env bash
# Verify PostgreSQL DEFAULT partition alert handling without a host or database.
# @package @vxture/repo
# @layer Infrastructure
# @category test
# @author AI-Generated
# @date 2026-12-18

set -euo pipefail
lib_dir="$(cd "$(dirname "$0")" && pwd)"
. "$lib_dir/env-values.sh"
. "$lib_dir/partition-defaults.sh"

fixture="$(mktemp -d "${TMPDIR:-/tmp}/vx-partition-defaults.XXXXXXXX")"
trap 'rm -f -- "$fixture/platform-app.env" "$fixture/probe.sql"; rmdir -- "$fixture"' EXIT
env_file="$fixture/platform-app.env"
readonly reporting_url='postgresql://reporting_ro@localhost/probe'
printf 'DATABASE_URL=owner-only\nREPORTING_RO_DATABASE_URL="%s"\n' "$reporting_url" > "$env_file"
empty=$'session|reporting_ro|on\nmetering.token_usage_events_default|empty\nmetering.usage_event_pools_default|empty\nmetering.usage_events_default|empty\nsupport.audit_logs_default|empty'
assertions=0

high() { printf '[HIGH] %s\n' "$1"; }
ok() { printf '[OK] %s\n' "$1"; }
timeout() { shift 2; "$@"; }

docker() {
  [ "${REPORTING_RO_DATABASE_URL:-}" = "$reporting_url" ] || return 60
  case " $* " in
    *' --pull=never '*" --read-only "*' --env REPORTING_RO_DATABASE_URL '*) ;;
    *) return 61 ;;
  esac
  case " $* " in *' --env-file '*|*'owner-only'*) return 62 ;; esac
  cat > "$fixture/probe.sql"
  printf '%s\n' "$reply"
  printf 'unsanitized-client-diagnostics\n' >&2
  return "$database_status"
}

assert_alert() {
  local expected_high="$1" expected_ok="$2" message="$3" output line
  local highs=0 oks=0
  output="$(check_partition_defaults "$env_file" 2>&1)"
  while IFS= read -r line; do
    case "$line" in
      '[HIGH] '*) highs=$((highs + 1)) ;;
      '[OK] '*) oks=$((oks + 1)) ;;
      *) echo "Unexpected output for $message" >&2; exit 1 ;;
    esac
  done <<< "$output"
  if [ "$highs" -ne "$expected_high" ] || [ "$oks" -ne "$expected_ok" ] || [[ "$output" != *"$message"* ]]; then
    printf 'Assertion failed for %s\n%s\n' "$message" "$output" >&2
    exit 1
  fi
  assertions=$((assertions + 1))
}

# --- Complete database responses -------------------------------------------
reply="$empty"
database_status=0
assert_alert 0 4 'DEFAULT 分区为空：support.audit_logs_default'
grep -Fxq 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;' "$fixture/probe.sql"
grep -Fxq 'ROLLBACK;' "$fixture/probe.sql"
for partition in metering.token_usage_events_default metering.usage_event_pools_default metering.usage_events_default support.audit_logs_default; do
  reply="${empty/"$partition|empty"/"$partition|nonempty"}"
  assert_alert 1 3 "DEFAULT 分区有数据：$partition"
done
reply="${empty/support.audit_logs_default|empty/support.audit_logs_default|invalid}"
assert_alert 1 3 'DEFAULT 分区挂接异常：support.audit_logs_default'

# --- Failed or incomplete probes -------------------------------------------
reply="$empty"
database_status=1
assert_alert 1 0 '无法完成只读查询'
database_status=124
assert_alert 1 0 '无法完成只读查询'
database_status=0
reply="${empty%$'\n'*}"
assert_alert 1 0 '查询结果不完整'
reply="${empty/reporting_ro/platform_svc}"
assert_alert 1 0 '只读身份不符'
reply="${empty/|on/|off}"
assert_alert 1 0 '只读身份不符'
reply="${empty/support.audit_logs_default|empty/metering.usage_events_default|empty}"
assert_alert 1 0 '分区状态与预期格式不符'
reply="${empty/support.audit_logs_default|empty/support.audit_logs_default|unknown}"
assert_alert 1 0 '分区状态与预期格式不符'

reply="$empty"
env_file="$fixture/missing.env"
assert_alert 1 0 '无法完成只读查询'

# Keep the production entry point wired to the existing alert counters.
grep -Fxq 'check_partition_defaults "$RUNTIME_DIR/secrets/platform-app.env"' "$lib_dir/../51-check-platform-alerts.sh"
printf 'DEFAULT partition alert checks passed (%s cases)\n' "$assertions"
