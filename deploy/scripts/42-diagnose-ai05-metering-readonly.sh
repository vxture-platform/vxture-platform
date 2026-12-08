#!/usr/bin/env bash
# Fixed five-request AI05 token/Credit reconciliation; no business write/replay.
# @package @vxture/repo
# @layer Infrastructure
# @category deployment-script
# @author AI-Generated
# @date 2026-12-08
set -euo pipefail

# --- Fixed query -------------------------------------------------------------
# The query deliberately has no user-supplied scope, SQL, request or URL input.
readonly_query() {
  cat <<'AI05_SQL'
BEGIN READ ONLY;
SET LOCAL statement_timeout = '15000ms';
SET LOCAL lock_timeout = '1000ms';
SELECT current_user = 'reporting_ro'
   AND current_setting('transaction_read_only') = 'on' AS readonly_role_ok \gset
\if :readonly_role_ok
WITH expected(ordinal, request_id) AS (
  VALUES
    (1, '149cd4d1148cde040e689bdca375309a678e71f1602eef10b05936b17fa91748'),
    (2, '8573ce4e4be3476141284fe50308249371051284c64fbfc173d94426de96f926'),
    (3, '40f8d55274ca352f2d551dbe1054db9a85ee760751cfe80396beed62d49c9066'),
    (4, 'e8f98f06754c8d2e7b029d2039e9de83b43cace87c8a579ec07e02ee1940aea5'),
    (5, 'ad4ed80197bada189ddd8f62160bf8876bd30230aa1abc8ecde8b161fed4905d')
), scope AS (
  SELECT w.id AS workspace_id, p.id AS product_id
    FROM tenancy.workspaces w CROSS JOIN product.products p
   WHERE w.id = '00000000-0000-4000-a000-000000000210'::uuid
     AND w.tenant_id = '00000000-0000-4000-a000-000000000200'::uuid
     AND w.deleted_at IS NULL
     AND p.product_code = 'yucer' AND p.deleted_at IS NULL
), facts AS (
  SELECT x.ordinal, x.request_id,
         ti.request_id IS NOT NULL AS idempotency_present,
         ti.token_event_id IS NOT NULL AS raw_backlink_present,
         rf.fact_count > 0 AS raw_fact_present, rf.fact_count AS raw_fact_count,
         te.id IS NOT NULL AS raw_backlink_matches,
         rf.input_tokens, rf.output_tokens, rf.cache_write_tokens, rf.cache_read_tokens,
         ti.credits_micro, ti.credit_skip_reason, ti.whole_due,
         ti.usage_event_id IS NOT NULL AS commercial_backlink_present,
         ci.event_id IS NOT NULL AS commercial_receipt_present,
         rf.fact_count = 1 AND ti.request_id IS NOT NULL
           AND rf.credits_micro IS NOT DISTINCT FROM ti.credits_micro
           AND rf.credit_skip_reason IS NOT DISTINCT FROM ti.credit_skip_reason
           AS raw_conversion_matches,
         ce.event_count, ce.reported_credit_amount, ce.pool_covered_amount,
         ce.backlink_matches, ce.receipt_matches
    FROM expected x LEFT JOIN scope s ON true
    LEFT JOIN metering.token_usage_idempotencies ti
      ON ti.workspace_id = s.workspace_id AND ti.product_id = s.product_id
     AND ti.request_id = x.request_id AND ti.attempt_index = 0
    LEFT JOIN metering.token_usage_events te
      ON te.id = ti.token_event_id AND te.created_at = ti.token_event_created_at
     AND te.workspace_id = s.workspace_id AND te.product_id = s.product_id
     AND te.request_id = x.request_id AND te.attempt_index = 0
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS fact_count,
             CASE WHEN count(*) = 1 THEN min(raw.input_tokens) END AS input_tokens,
             CASE WHEN count(*) = 1 THEN min(raw.output_tokens) END AS output_tokens,
             CASE WHEN count(*) = 1 THEN min(raw.cache_write_tokens) END AS cache_write_tokens,
             CASE WHEN count(*) = 1 THEN min(raw.cache_read_tokens) END AS cache_read_tokens,
             CASE WHEN count(*) = 1 THEN min(raw.credits_micro) END AS credits_micro,
             CASE WHEN count(*) = 1 THEN min(raw.credit_skip_reason) END AS credit_skip_reason
        FROM metering.token_usage_events raw
       WHERE raw.workspace_id = s.workspace_id AND raw.product_id = s.product_id
         AND raw.request_id = x.request_id AND raw.attempt_index = 0
    ) rf ON true
    LEFT JOIN metering.usage_idempotencies ci
      ON ci.workspace_id = s.workspace_id AND ci.product_id = s.product_id
     AND ci.idempotency_key = 'tok:' || x.request_id || ':0'
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS event_count,
             coalesce(sum(ue.total_amount), 0)::text AS reported_credit_amount,
             coalesce(sum(pools.covered), 0)::text AS pool_covered_amount,
             coalesce(bool_or(ue.id = ti.usage_event_id), false) AS backlink_matches,
             coalesce(bool_or(ue.id = ci.event_id), false) AS receipt_matches
        FROM metering.usage_events ue
        LEFT JOIN LATERAL (
          SELECT coalesce(sum(up.took), 0) AS covered
            FROM metering.usage_event_pools up
           WHERE up.event_id = ue.id AND up.event_created_at = ue.created_at
        ) pools ON true
       WHERE ue.workspace_id = s.workspace_id AND ue.product_id = s.product_id
         AND ue.request_id = x.request_id AND ue.metric_key = 'ai.credit'
         AND (ue.idempotency_key = 'tok:' || x.request_id || ':0'
              OR ue.id = ti.usage_event_id OR ue.id = ci.event_id)
    ) ce ON true
)
SELECT jsonb_build_object(
  'diagnostic', 'ai05-fixed-token-reconciliation/1',
  'readOnly', current_setting('transaction_read_only') = 'on',
  'scopeMatched', (SELECT count(*) FROM scope) = 1,
  'requests', jsonb_agg(jsonb_build_object(
    'ordinal', ordinal, 'requestId', request_id, 'attemptIndex', 0,
    'idempotencyPresent', idempotency_present,
    'rawBacklinkPresent', raw_backlink_present, 'rawFactPresent', raw_fact_present,
    'rawFactCount', raw_fact_count, 'rawBacklinkMatches', raw_backlink_matches,
    'tokens', jsonb_build_object('input', input_tokens::text, 'output', output_tokens::text,
      'cacheWrite', cache_write_tokens::text, 'cacheRead', cache_read_tokens::text),
    'creditsMicro', credits_micro::text,
    'creditSkipReason', CASE WHEN credit_skip_reason IN ('pre_cutover', 'failed_attempt', 'no_rate')
      THEN credit_skip_reason WHEN credit_skip_reason IS NULL THEN NULL ELSE 'unknown' END,
    'wholeDue', whole_due::text, 'rawConversionMatches', raw_conversion_matches,
    'commercialBacklinkPresent', commercial_backlink_present,
    'commercialReceiptPresent', commercial_receipt_present,
    'commercialEventCount', event_count,
    'reportedCreditAmount', reported_credit_amount, 'poolCoveredAmount', pool_covered_amount,
    'commercialBacklinkMatches', backlink_matches, 'commercialReceiptMatches', receipt_matches
  ) ORDER BY ordinal)
)
FROM facts;
\else
-- ON_ERROR_STOP makes a failed role guard exit nonzero without reading facts.
SELECT 1 / 0;
\endif
ROLLBACK;
AI05_SQL
}

# --- Execution --------------------------------------------------------------
# This offline mode lets the exact production SQL run against isolated fixtures.
if [ "$#" -eq 1 ] && [ "$1" = --print-sql ]; then
  readonly_query
  exit 0
fi
if [ "$#" -ne 0 ]; then
  echo AI05_READONLY_ARGUMENT_REFUSED >&2
  exit 2
fi
if [ "$(hostname -s)" != vx-worker-01 ]; then
  echo AI05_READONLY_HOST_REFUSED >&2
  exit 2
fi
if [ ! -r /srv/vxture/runtime/secrets/platform-app.env ]; then
  echo AI05_READONLY_CONFIGURATION_UNAVAILABLE >&2
  exit 2
fi

# Credentials are resolved inside the client container. No owner fallback, env
# inspection, shell tracing, raw DB error or arbitrary query reaches the log.
if ! readonly_query | timeout --kill-after=5s 40s docker run --rm --pull=never -i --read-only \
  --network vxture-prod --cap-drop ALL --security-opt no-new-privileges \
  --memory 64m --cpus 0.5 --pids-limit 32 \
  --env-file /srv/vxture/runtime/secrets/platform-app.env \
  --env 'PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=15000 -c lock_timeout=1000' \
  postgres:18-alpine sh -c '
    set +x
    test -n "${REPORTING_RO_DATABASE_URL:-}" || exit 2
    exec psql "$REPORTING_RO_DATABASE_URL" -X --no-password -v ON_ERROR_STOP=1 -q -A -t
  ' 2>/dev/null; then
  echo AI05_READONLY_QUERY_FAILED >&2
  exit 1
fi
