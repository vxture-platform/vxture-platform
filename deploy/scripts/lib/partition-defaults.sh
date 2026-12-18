#!/usr/bin/env bash
# Read the four DEFAULT partitions monitored by platform alerts.
# @package @vxture/repo
# @layer Infrastructure
# @category deployment-script
# @author AI-Generated
# @date 2026-12-18

# --- Read-only database probe -----------------------------------------------
partition_defaults_sql() {
  cat <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path TO pg_catalog;
SELECT format('session|%s|%s', current_user, current_setting('transaction_read_only'));

WITH targets(parent, child, has_rows) AS (
  VALUES
    ('metering.token_usage_events'::regclass, 'metering.token_usage_events_default'::regclass,
      EXISTS (SELECT FROM ONLY metering.token_usage_events_default)),
    ('metering.usage_event_pools'::regclass, 'metering.usage_event_pools_default'::regclass,
      EXISTS (SELECT FROM ONLY metering.usage_event_pools_default)),
    ('metering.usage_events'::regclass, 'metering.usage_events_default'::regclass,
      EXISTS (SELECT FROM ONLY metering.usage_events_default)),
    ('support.audit_logs'::regclass, 'support.audit_logs_default'::regclass,
      EXISTS (SELECT FROM ONLY support.audit_logs_default))
)
SELECT format('%s|%s', t.child::text,
         CASE WHEN p.partdefid IS DISTINCT FROM t.child::oid THEN 'invalid'
              WHEN t.has_rows THEN 'nonempty'
              ELSE 'empty' END)
FROM targets t
LEFT JOIN pg_partitioned_table p ON p.partrelid=t.parent
ORDER BY t.child::text COLLATE "C";

ROLLBACK;
SQL
}

query_partition_defaults() (
  set +x
  set -o pipefail
  REPORTING_RO_DATABASE_URL="$(env_value "$1" REPORTING_RO_DATABASE_URL)"
  [ -n "$REPORTING_RO_DATABASE_URL" ] || return 1
  export REPORTING_RO_DATABASE_URL
  partition_defaults_sql | timeout --kill-after=5s 25s docker run --rm --pull=never -i --read-only \
    --network vxture-prod --cap-drop ALL --security-opt no-new-privileges \
    --memory 64m --cpus 0.5 --pids-limit 32 \
    --env REPORTING_RO_DATABASE_URL \
    --env 'PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=10000 -c lock_timeout=1000' \
    postgres:18-alpine sh -ec '
      exec psql "$REPORTING_RO_DATABASE_URL" -X --no-password -qAt -v ON_ERROR_STOP=1
    '
)

# --- Alerts ----------------------------------------------------------------
check_partition_defaults() {
  local result i status
  local -a rows statuses=() partitions=(
    metering.token_usage_events_default
    metering.usage_event_pools_default
    metering.usage_events_default
    support.audit_logs_default
  )
  # A failed client can still emit partial stdout, and libpq errors can contain
  # connection details. Only report the fixed messages below.
  if ! result="$(query_partition_defaults "$1" 2>/dev/null)"; then
    high 'DEFAULT 分区巡检失败：无法完成只读查询'
    return
  fi
  mapfile -t rows <<< "$result"
  if [ "${#rows[@]}" -ne 5 ] || [ "${rows[0]}" != 'session|reporting_ro|on' ]; then
    high 'DEFAULT 分区巡检失败：查询结果不完整或只读身份不符'
    return
  fi

  for i in "${!partitions[@]}"; do
    case "${rows[i+1]}" in
      "${partitions[i]}|empty") statuses[i]=empty ;;
      "${partitions[i]}|nonempty") statuses[i]=nonempty ;;
      "${partitions[i]}|invalid") statuses[i]=invalid ;;
      *) high 'DEFAULT 分区巡检失败：分区状态与预期格式不符'; return ;;
    esac
  done
  for i in "${!partitions[@]}"; do
    status="${statuses[i]}"
    case "$status" in
      empty) ok "DEFAULT 分区为空：${partitions[i]}" ;;
      nonempty) high "DEFAULT 分区有数据：${partitions[i]}" ;;
      invalid) high "DEFAULT 分区挂接异常：${partitions[i]}" ;;
    esac
  done
}
