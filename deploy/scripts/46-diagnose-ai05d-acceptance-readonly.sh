#!/usr/bin/env bash
# Fixed original QA scope; two phases only, no writes or provider calls.
# @package @vxture/repo
# @layer Infrastructure
# @category deployment-script
# @author AI-Generated
# @date 2026-12-15
set -euo pipefail
# --- Fixed-scope input validation ---------------------------------------------
print_only=false
if [ "${1:-}" = --print-sql ]; then print_only=true; shift; fi
if [ "$#" -ne 2 ]; then echo AI05_ARGUMENT_REFUSED >&2; exit 2; fi
phase="$1"
inferences="$2"
cases=(transport-unknown fallback partial-usage receipt-loss carry-1 carry-2)
case "$phase" in
  baseline)
    test -z "$inferences" || { echo AI05_BASELINE_INPUT_REFUSED >&2; exit 2; }
    expected_rows='SELECT NULL::int,NULL::text,NULL::int WHERE false'
    ;;
  reconcile)
    IFS=, read -r -a ids <<< "$inferences"
    test "${#ids[@]}" -eq 6 || { echo AI05_ID_COUNT_REFUSED >&2; exit 2; }
    expected_rows='VALUES '
    separator=''
    for i in "${!cases[@]}"; do
      inference="${ids[$i]}"
      [[ "$inference" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$ ]] || { echo AI05_ID_REFUSED >&2; exit 2; }
      logical="$(printf '%s' "ai05d-production-20261215:${cases[$i]}" | sha256sum | cut -d' ' -f1)"
      physical="$(printf '["atlas:yucer:chat:1","00000000-0000-4000-a000-000000000200","00000000-0000-4000-a000-000000000210","usr_00000000-0000-4000-a000-000000000100","a9ff5773-ba6b-4960-9f9e-b55207a78e52","%s","%s"]' "$logical" "$inference" | sha256sum | cut -d' ' -f1)"
      for attempt in 0 1; do
        ordinal=$((i*2+attempt))
        expected_rows+="$separator($ordinal,'$physical',$attempt)"
        separator=','
      done
    done
    ;;
  *) echo AI05_PHASE_REFUSED >&2; exit 2 ;;
esac
readonly expected_rows
# --- Read-only query ----------------------------------------------------------
readonly_query() {
  sed "s/__EXPECTED_ROWS__/$expected_rows/" <<'AI05_SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '15000ms';
SET LOCAL lock_timeout = '1000ms';
SELECT current_user = 'reporting_ro'
   AND current_setting('transaction_read_only') = 'on' AS readonly_role_ok \gset
\if :readonly_role_ok
WITH expected(ordinal, request_id, attempt_index) AS (
  __EXPECTED_ROWS__
), scope AS (
  SELECT w.id AS workspace_id, p.id AS product_id
    FROM tenancy.workspaces w CROSS JOIN product.products p
   WHERE w.id = '00000000-0000-4000-a000-000000000210'::uuid
     AND w.tenant_id = '00000000-0000-4000-a000-000000000200'::uuid
     AND w.deleted_at IS NULL
     AND p.product_code = 'yucer' AND p.deleted_at IS NULL
), facts AS (
  SELECT x.ordinal, x.request_id, x.attempt_index,
         ti.request_id IS NOT NULL AS idempotency_present,
         ti.token_event_created_at::text AS reference_created_at,
         ti.token_event_id IS NOT NULL AS raw_backlink_present,
         rf.fact_count > 0 AS raw_fact_present, rf.fact_count AS raw_fact_count,
         te.id IS NOT NULL AS raw_backlink_matches,
         rf.input_tokens, rf.output_tokens, rf.cache_write_tokens, rf.cache_read_tokens,
         rf.raw_facts, rf.raw_id_matches, all_attempts.attempt_count,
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
     AND ti.request_id = x.request_id AND ti.attempt_index = x.attempt_index
    LEFT JOIN metering.token_usage_events te
      ON te.id = ti.token_event_id AND te.created_at = ti.token_event_created_at
     AND te.workspace_id = s.workspace_id AND te.product_id = s.product_id
     AND te.request_id = x.request_id AND te.attempt_index = x.attempt_index
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS fact_count,
             CASE WHEN count(*) = 1 THEN min(raw.input_tokens) END AS input_tokens,
             CASE WHEN count(*) = 1 THEN min(raw.output_tokens) END AS output_tokens,
             CASE WHEN count(*) = 1 THEN min(raw.cache_write_tokens) END AS cache_write_tokens,
             CASE WHEN count(*) = 1 THEN min(raw.cache_read_tokens) END AS cache_read_tokens,
             CASE WHEN count(*) = 1 THEN min(raw.credits_micro) END AS credits_micro,
             CASE WHEN count(*) = 1 THEN min(raw.credit_skip_reason) END AS credit_skip_reason,
             coalesce(bool_or(raw.id = ti.token_event_id), false) AS raw_id_matches,
             coalesce(jsonb_agg(jsonb_build_object(
               'attemptIndex', raw.attempt_index,
               'outcome', CASE WHEN raw.outcome IN ('served','failed') THEN raw.outcome ELSE 'unknown' END,
               'occurredAt', raw.occurred_at, 'rawCreatedAt',raw.created_at::text,
               'input', raw.input_tokens::text, 'output', raw.output_tokens::text,
               'cacheRead', raw.cache_read_tokens::text, 'cacheWrite', raw.cache_write_tokens::text,
               'creditsMicro', raw.credits_micro::text,
               'ratePresent', rate.id IS NOT NULL,
               'rateWindowMatches', raw.occurred_at >= rate.effective_from
                 AND (rate.effective_to IS NULL OR raw.occurred_at < rate.effective_to),
               'rateScopeMatches', (rate.provider_code IS NULL OR rate.provider_code=raw.provider_code)
                 AND (rate.model_code IS NULL OR rate.model_code=raw.model_code),
               'rateInput', rate.input_micro_per_1k::text,
               'rateOutput', rate.output_micro_per_1k::text,
               'rateCacheRead', rate.cache_read_micro_per_1k::text,
               'rateCacheWrite', rate.cache_write_micro_per_1k::text,
               'extraUnitsPresent', coalesce(raw.rerank_candidates,0)<>0 OR coalesce(raw.parse_pages,0)<>0,
               'computedMicro', trunc((raw.input_tokens::numeric*rate.input_micro_per_1k
                 +raw.output_tokens::numeric*rate.output_micro_per_1k
                 +raw.cache_read_tokens::numeric*rate.cache_read_micro_per_1k
                 +raw.cache_write_tokens::numeric*rate.cache_write_micro_per_1k)/1000
                 +coalesce(raw.rerank_candidates,0)::numeric*rate.rerank_micro_per_candidate
                 +coalesce(raw.parse_pages,0)::numeric*rate.parse_micro_per_page)::text
             ) ORDER BY raw.created_at, raw.id), '[]'::jsonb) AS raw_facts
        FROM metering.token_usage_events raw
        LEFT JOIN metering.token_credit_rates rate ON rate.id=raw.rate_id
       WHERE raw.workspace_id = s.workspace_id AND raw.product_id = s.product_id
         AND raw.request_id = x.request_id AND raw.attempt_index = x.attempt_index
    ) rf ON true
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS attempt_count FROM metering.token_usage_idempotencies all_ti
       WHERE all_ti.workspace_id=s.workspace_id AND all_ti.product_id=s.product_id
         AND all_ti.request_id=x.request_id
    ) all_attempts ON true
    LEFT JOIN metering.usage_idempotencies ci
      ON ci.workspace_id = s.workspace_id AND ci.product_id = s.product_id
     AND ci.idempotency_key = 'tok:' || x.request_id || ':' || x.attempt_index::text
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
         AND (ue.idempotency_key = 'tok:' || x.request_id || ':' || x.attempt_index::text
              OR ue.id = ti.usage_event_id OR ue.id = ci.event_id)
    ) ce ON true
)
SELECT jsonb_build_object(
  'diagnostic', 'ai05d-controlled-token-reconciliation/1',
  'readOnly', current_setting('transaction_read_only') = 'on',
  'scopeMatched', (SELECT count(*) FROM scope) = 1,
  'snapshotAt', transaction_timestamp(),
  'effectiveRates', (SELECT jsonb_agg(jsonb_build_object('model',m.model,'provider',m.provider,
    'rateId',r.id,'input',r.input_micro_per_1k::text,'output',r.output_micro_per_1k::text,
    'cacheRead',r.cache_read_micro_per_1k::text,'cacheWrite',r.cache_write_micro_per_1k::text))
    FROM (VALUES ('deepseek-v4-flash','deepseek'),('doubao-seed-2-0-lite-260428','doubao')) m(model,provider)
    LEFT JOIN LATERAL (SELECT * FROM metering.token_credit_rates r
      WHERE r.effective_from<=transaction_timestamp() AND (r.effective_to IS NULL OR r.effective_to>transaction_timestamp())
        AND (r.model_code IS NULL OR r.model_code=m.model) AND (r.provider_code IS NULL OR r.provider_code=m.provider)
      ORDER BY (r.model_code IS NOT NULL) DESC,(r.provider_code IS NOT NULL) DESC,r.effective_from DESC LIMIT 1) r ON true),
  'carryAggregate', (SELECT jsonb_build_object(
    'ledgerRowCount',count(*),'boundedComplete',count(*)<10001,
    'creditsMicro',CASE WHEN count(*)<10001 THEN sum(ledger.credits_micro)::text END,
    'wholeDue',CASE WHEN count(*)<10001 THEN sum(ledger.whole_due)::text END,
    'currentCarryMicro',(SELECT c.carry_micro::text FROM metering.token_credit_carry c JOIN scope s
      ON c.workspace_id=s.workspace_id AND c.product_id=s.product_id),
    'sumMinusWholeMicro',CASE WHEN count(*)<10001 THEN
      (sum(coalesce(ledger.credits_micro,0)::numeric)-sum(ledger.whole_due::numeric)*1000000)::text END,
    'pendingSettlementCount',CASE WHEN count(*)<10001 THEN
      count(*) FILTER(WHERE ledger.whole_due>0 AND ledger.usage_event_id IS NULL) END
  ) FROM (SELECT i.credits_micro,i.whole_due,i.usage_event_id
    FROM metering.token_usage_idempotencies i JOIN scope s
      ON i.workspace_id=s.workspace_id AND i.product_id=s.product_id LIMIT 10001) ledger),
  'requests', coalesce(jsonb_agg(jsonb_build_object(
    'ordinal', ordinal, 'requestId', request_id, 'attemptIndex', attempt_index,
    'idempotencyPresent', idempotency_present,
    'referenceCreatedAt', reference_created_at,
    'rawBacklinkPresent', raw_backlink_present, 'rawFactPresent', raw_fact_present,
    'rawFactCount', raw_fact_count, 'rawBacklinkMatches', raw_backlink_matches,
    'rawIdOnlyMatches', raw_id_matches, 'idempotencyAttemptCount', attempt_count, 'rawFacts', raw_facts,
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
  ) ORDER BY ordinal), '[]'::jsonb)
)
FROM facts;
\else
-- ON_ERROR_STOP makes a failed role guard exit nonzero without reading facts.
SELECT 1 / 0;
\endif
ROLLBACK;
AI05_SQL
}
# --- Restricted remote execution --------------------------------------------
if [ "$print_only" = true ]; then readonly_query; exit 0; fi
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
if ! result="$(readonly_query | timeout --kill-after=5s 40s docker run --rm --pull=never -i --read-only \
  --network vxture-prod --cap-drop ALL --security-opt no-new-privileges \
  --memory 64m --cpus 0.5 --pids-limit 32 \
  --env-file /srv/vxture/runtime/secrets/platform-app.env \
  --env 'PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=15000 -c lock_timeout=1000' \
  postgres:18-alpine sh -c '
    set +x
    test -n "${REPORTING_RO_DATABASE_URL:-}" || exit 2
    exec psql "$REPORTING_RO_DATABASE_URL" -X --no-password -v ON_ERROR_STOP=1 -q -A -t
  ' 2>/dev/null)"; then
  echo AI05_READONLY_QUERY_FAILED >&2
  exit 1
fi

printf '%s\n' "$result"
