#!/usr/bin/env bash
# Repair the reviewed historical usage-event partition references.
# @package @vxture/repo
# @layer Infrastructure
# @category deployment-script
# @author AI-Generated
# @date 2026-12-18
set -euo pipefail

# --- Candidate scope --------------------------------------------------------
# Hash ordered identities with exact source timestamps. The mutable reference
# timestamp is excluded so an applied batch still has the same identity.
cohorts_sql() {
  cat <<'SQL'
WITH ordinary AS MATERIALIZED (
  SELECT i.workspace_id,i.product_id,i.idempotency_key,i.event_id,
         i.event_created_at AS stored_at,e.created_at AS source_at,
         jsonb_build_array(i.workspace_id,i.product_id,i.idempotency_key,i.event_id,e.created_at)::text AS entry,
         e.total_amount=i.consumed
           AND COALESCE((
             SELECT jsonb_agg(jsonb_build_object('poolId',p.quota_pool_id::text,'took',p.took::text)
                              ORDER BY p.quota_pool_id::text COLLATE "C")
             FROM metering.usage_event_pools p
             WHERE p.event_id=e.id AND p.event_created_at=e.created_at
           ),'[]'::jsonb)=(
             SELECT COALESCE(jsonb_agg(d ORDER BY (d->>'poolId') COLLATE "C"),'[]'::jsonb)
             FROM jsonb_array_elements(i.per_pool) d
           ) AS values_match
  FROM metering.usage_idempotencies i
  LEFT JOIN metering.usage_events e ON e.id=i.event_id AND e.workspace_id=i.workspace_id
     AND e.product_id=i.product_id AND e.idempotency_key=i.idempotency_key
  WHERE i.event_id IS NOT NULL AND i.created_at<TIMESTAMPTZ '2026-12-18T02:08:05Z'
), tokens AS MATERIALIZED (
  SELECT i.workspace_id,i.product_id,i.request_id,i.attempt_index,i.token_event_id,
         i.token_event_created_at AS stored_at,e.created_at AS source_at,
         jsonb_build_array(i.workspace_id,i.product_id,i.request_id,i.attempt_index,i.token_event_id,e.created_at)::text AS entry,
         e.credits_micro IS NOT DISTINCT FROM i.credits_micro
           AND e.credit_skip_reason IS NOT DISTINCT FROM i.credit_skip_reason
           AND (SELECT count(*) FROM metering.token_usage_events other WHERE other.id=e.id)=1
           AND ((i.whole_due=0 AND i.usage_event_id IS NULL) OR (i.whole_due>0 AND (
             SELECT count(*) FROM metering.usage_events u
             WHERE u.id=i.usage_event_id AND u.workspace_id=i.workspace_id AND u.product_id=i.product_id
               AND u.idempotency_key='tok:'||i.request_id||':'||i.attempt_index
               AND u.total_amount=i.whole_due
           )=1)) AS values_match
  FROM metering.token_usage_idempotencies i
  JOIN metering.token_usage_events e ON e.id=i.token_event_id AND e.workspace_id=i.workspace_id
     AND e.product_id=i.product_id AND e.request_id=i.request_id AND e.attempt_index=i.attempt_index
  WHERE e.created_at<=TIMESTAMPTZ '2026-12-10T14:15:32.191338Z'
    AND e.created_at<>date_trunc('milliseconds',e.created_at)
), evidence AS (
  SELECT
    (SELECT count(*) FROM ordinary) AS ordinary_count,
    (SELECT count(*) FROM ordinary WHERE stored_at IS NULL) AS ordinary_pending,
    (SELECT count(*) FROM ordinary WHERE source_at IS NULL OR values_match IS DISTINCT FROM true
       OR (stored_at IS NOT NULL AND stored_at<>source_at)) AS ordinary_invalid,
    (SELECT encode(sha256(convert_to(string_agg(entry,E'\n' ORDER BY entry COLLATE "C"),'UTF8')),'hex')
       FROM ordinary) AS ordinary_sha,
    (SELECT count(*) FROM tokens) AS token_count,
    (SELECT count(*) FROM tokens WHERE stored_at=date_trunc('milliseconds',source_at)) AS token_pending,
    (SELECT count(*) FROM tokens WHERE values_match IS DISTINCT FROM true OR stored_at IS NULL
       OR (stored_at<>source_at AND stored_at<>date_trunc('milliseconds',source_at))) AS token_invalid,
    (SELECT encode(sha256(convert_to(string_agg(entry,E'\n' ORDER BY entry COLLATE "C"),'UTF8')),'hex')
       FROM tokens) AS token_sha
)
SQL
}

inspection_sql() {
  cat <<'SQL'
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL DateStyle TO 'ISO, YMD';
SQL
  cohorts_sql
  cat <<'SQL'
SELECT to_jsonb(evidence) FROM evidence;
ROLLBACK;
SQL
}

# --- Transaction ------------------------------------------------------------
repair_sql() {
  cat <<'SQL'
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL DateStyle TO 'ISO, YMD';
SET LOCAL search_path TO pg_catalog;
SET LOCAL statement_timeout TO '15s';
SET LOCAL lock_timeout TO '1s';

DO $target$
BEGIN
  IF current_database()<>'vxturestudio_platform_main' OR current_user<>'platform_svc'
     OR current_setting('transaction_read_only')<>'off' THEN
    RAISE EXCEPTION 'N06_REFERENCE_REPAIR_TARGET_REFUSED';
  END IF;
END
$target$;
SQL
  cohorts_sql
  cat <<'SQL'
, approved AS MATERIALIZED (
  SELECT ordinary_pending,token_pending FROM evidence
  WHERE ordinary_count=493 AND token_count=536 AND ordinary_invalid=0 AND token_invalid=0
    AND (ordinary_sha,token_sha)=(
      '2f86ce9be5f4b3c785770873b2224a827ad7ad0e31a168ba5bcb245d775b26cc',
      '93cc5ecd0a2614b4b05ddbd865a3e4f2a042a4d7a02f835eb130c5c01ca97c31'
    )
    AND ((ordinary_pending=493 AND token_pending=536) OR (ordinary_pending=0 AND token_pending=0))
), ordinary_updates AS (
  UPDATE metering.usage_idempotencies i SET event_created_at=e.source_at
  FROM ordinary e CROSS JOIN approved
  WHERE i.workspace_id=e.workspace_id AND i.product_id=e.product_id AND i.idempotency_key=e.idempotency_key
    AND i.event_id=e.event_id AND i.event_created_at IS NULL
  RETURNING i.event_created_at=e.source_at AS exact
), token_updates AS (
  UPDATE metering.token_usage_idempotencies i SET token_event_created_at=e.source_at
  FROM tokens e CROSS JOIN approved
  WHERE i.workspace_id=e.workspace_id AND i.product_id=e.product_id
    AND i.request_id=e.request_id AND i.attempt_index=e.attempt_index
    AND i.token_event_id=e.token_event_id
    AND i.token_event_created_at=date_trunc('milliseconds',e.source_at)
  RETURNING i.token_event_created_at=e.source_at AS exact
), actual AS (
  SELECT (SELECT count(*) FROM ordinary_updates WHERE exact) AS ordinary_changed,
         (SELECT count(*) FROM token_updates WHERE exact) AS token_changed,
         (SELECT count(*) FROM ordinary_updates) AS ordinary_updated,
         (SELECT count(*) FROM token_updates) AS token_updated
)
SELECT EXISTS (
         SELECT FROM approved
         WHERE ordinary_pending=ordinary_changed AND ordinary_changed=ordinary_updated
           AND token_pending=token_changed AND token_changed=token_updated
       ) AS verified,
       ordinary_changed,token_changed
FROM actual
\gset result_
\if :result_verified
  COMMIT;
  SELECT json_build_object('operation','n06-usage-reference-repair/1',
                           'ordinary_changed',:result_ordinary_changed,
                           'token_changed',:result_token_changed);
\else
  ROLLBACK;
  DO $$ BEGIN RAISE EXCEPTION 'N06_REFERENCE_REPAIR_SCOPE_REFUSED'; END $$;
\endif
SQL
}

# --- Production entry point -------------------------------------------------
case "$#:$*" in
  1:--print-inspection-sql) inspection_sql; exit 0 ;;
  1:--print-repair-sql) repair_sql; exit 0 ;;
  1:--apply) ;;
  *) echo N06_REFERENCE_REPAIR_ARGUMENT_REFUSED >&2; exit 2 ;;
esac

if [ "$(hostname -s)" != vx-worker-01 ]; then
  echo N06_REFERENCE_REPAIR_HOST_REFUSED >&2
  exit 2
fi
if [ ! -r /srv/vxture/runtime/secrets/platform-app.env ]; then
  echo N06_REFERENCE_REPAIR_CONFIGURATION_UNAVAILABLE >&2
  exit 2
fi

if ! receipt="$(repair_sql | timeout --kill-after=5s 40s docker run --rm --pull=never -i --read-only \
  --network vxture-prod --cap-drop ALL --security-opt no-new-privileges \
  --memory 64m --cpus 0.5 --pids-limit 32 \
  --env-file /srv/vxture/runtime/secrets/platform-app.env \
  postgres:18-alpine sh -ec '
    test -n "${DATABASE_URL:-}"
    exec psql "$DATABASE_URL" -X --no-password -v ON_ERROR_STOP=1 -qAt
  ' 2>/dev/null)"; then
  echo N06_REFERENCE_REPAIR_QUERY_FAILED >&2
  exit 1
fi
printf '%s\n' "$receipt"
