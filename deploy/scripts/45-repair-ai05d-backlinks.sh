#!/usr/bin/env bash
# One-time fixed four-reference correction; no raw event or billing mutation.
# @package @vxture/repo
# @layer Infrastructure
# @category deployment-script
# @author AI-Generated
# @date 2026-12-13
set -euo pipefail

# --- Fixed query -------------------------------------------------------------
# The query deliberately has no user-supplied scope, SQL, request or URL input.
fixed_repair_sql() {
  cat <<'AI05_SQL'
-- Repair only four fixed QA idempotency partition references, never raw facts.
-- @package @vxture/repo
-- @layer Infrastructure
-- @category data-repair
-- @author AI-Generated
-- @date 2026-12-13
-- Candidate only. No production execution or historical repair authorization.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ;
SET LOCAL statement_timeout='15000ms';
SET LOCAL lock_timeout='1000ms';
SET LOCAL application_name='ai05d-fixed-backlink-repair';

-- One transaction refuses any unknown, partial, nontruncated or changed record.
DO $AI05_REPAIR$
DECLARE
  keys text[] := ARRAY[
    '9ff7b54055e36f711bc3060886d2f577415872e253d45c217c9151c5b8f39f77',
    '3a6302a37fc80307cec0627b58f48f64c7db11933b17c39822be16cdb3fd4461',
    'd7fccd4744a0af7e95ffaed5686e8512913e6cf81476be963874e1f977bad7ba',
    '77029f0f146342b11df4c602c79856e819253fd055050697fce93c8837f0b624'
  ];
  ws constant uuid := '00000000-0000-4000-a000-000000000210';
  tenant constant uuid := '00000000-0000-4000-a000-000000000200';
  prod uuid;
  n integer;
  exact_n integer;
  truncated_n integer;
  changed_n integer := 0;
  before_fixed jsonb;
  after_fixed jsonb;
  before_carry jsonb;
  after_carry jsonb;
BEGIN
  IF current_user <> 'platform_svc' OR current_setting('transaction_read_only') <> 'off' THEN
    RAISE EXCEPTION 'AI05_REPAIR_ROLE_REFUSED';
  END IF;
  PERFORM 1 FROM tenancy.workspaces
   WHERE id=ws AND tenant_id=tenant AND deleted_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'AI05_REPAIR_TENANT_REFUSED'; END IF;
  SELECT id INTO STRICT prod FROM product.products WHERE product_code='yucer' AND deleted_at IS NULL;

  -- Keep the same claim -> carry lock order as normal token ingest.
  PERFORM 1 FROM metering.token_usage_idempotencies i
   WHERE i.workspace_id=ws AND i.product_id=prod AND i.request_id=ANY(keys)
   ORDER BY i.request_id,i.attempt_index FOR UPDATE;
  GET DIAGNOSTICS n=ROW_COUNT;
  IF n<>4 THEN RAISE EXCEPTION 'AI05_REPAIR_CLAIM_COUNT_REFUSED'; END IF;
  PERFORM 1 FROM metering.token_credit_carry c
   WHERE c.workspace_id=ws AND c.product_id=prod FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'AI05_REPAIR_CARRY_MISSING'; END IF;
  SELECT to_jsonb(c) INTO before_carry FROM metering.token_credit_carry c
   WHERE c.workspace_id=ws AND c.product_id=prod;

  WITH expected(request_id,input,output,read_tokens,micro,whole) AS (VALUES
    (keys[1],4941::bigint,1346::bigint,384::bigint,344420::bigint,1::bigint),
    (keys[2],1746::bigint,1::bigint,1024::bigint,59015::bigint,0::bigint),
    (keys[3],6030::bigint,201::bigint,384::bigint,228054::bigint,0::bigint),
    (keys[4],682::bigint,1::bigint,2560::bigint,24573::bigint,0::bigint)
  )
  SELECT count(*),count(*) FILTER(WHERE i.token_event_created_at=r.created_at),
    count(*) FILTER(WHERE i.token_event_created_at=date_trunc('milliseconds',r.created_at)
                           AND i.token_event_created_at<>r.created_at)
    INTO n,exact_n,truncated_n
    FROM expected e
    JOIN metering.token_usage_idempotencies i
      ON i.workspace_id=ws AND i.product_id=prod AND i.request_id=e.request_id AND i.attempt_index=0
    JOIN metering.token_usage_events r
      ON r.id=i.token_event_id AND r.workspace_id=ws AND r.product_id=prod
     AND r.request_id=e.request_id AND r.attempt_index=0
   WHERE r.outcome='served' AND r.model_code='deepseek-v4-flash' AND r.provider_code='deepseek'
     AND r.input_tokens=e.input AND r.output_tokens=e.output AND r.cache_read_tokens=e.read_tokens
     AND r.cache_write_tokens=0 AND r.credits_micro=e.micro AND r.credit_skip_reason IS NULL
     AND i.credits_micro=e.micro AND i.credit_skip_reason IS NULL AND i.whole_due=e.whole
     AND r.occurred_at>='2026-12-12T19:00:00Z' AND r.occurred_at<'2026-12-13T05:10:00Z';
  IF n<>4 OR NOT ((exact_n=0 AND truncated_n=4) OR exact_n=4) THEN
    RAISE EXCEPTION 'AI05_REPAIR_FIXED_FACTS_REFUSED';
  END IF;
  SELECT count(*) INTO n FROM metering.token_usage_events r
   WHERE r.workspace_id=ws AND r.product_id=prod AND r.request_id=ANY(keys);
  IF n<>4 THEN RAISE EXCEPTION 'AI05_REPAIR_RAW_COUNT_REFUSED'; END IF;

  -- Fingerprint immutable raw/rates and commercial facts, plus all claim columns
  -- except the one timestamp being repaired. No other request identity is read.
  SELECT jsonb_build_object(
    'raw',(SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.id,r.created_at),'[]')
      FROM metering.token_usage_events r WHERE r.workspace_id=ws AND r.product_id=prod AND r.request_id=ANY(keys)),
    'claims',(SELECT coalesce(jsonb_agg(to_jsonb(i)-'token_event_created_at' ORDER BY i.request_id,i.attempt_index),'[]')
      FROM metering.token_usage_idempotencies i WHERE i.workspace_id=ws AND i.product_id=prod AND i.request_id=ANY(keys)),
    'rates',(SELECT coalesce(jsonb_agg(to_jsonb(rt) ORDER BY rt.id),'[]') FROM metering.token_credit_rates rt
      WHERE rt.id IN(SELECT r.rate_id FROM metering.token_usage_events r
        WHERE r.workspace_id=ws AND r.product_id=prod AND r.request_id=ANY(keys))),
    'commercial',(SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.id,e.created_at),'[]')
      FROM metering.usage_events e WHERE e.workspace_id=ws AND e.product_id=prod AND e.request_id=ANY(keys)),
    'receipts',(SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.idempotency_key),'[]')
      FROM metering.usage_idempotencies c WHERE c.workspace_id=ws AND c.product_id=prod
        AND c.idempotency_key=ANY(SELECT 'tok:'||k||':0' FROM unnest(keys) k)),
    'pools',(SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.event_id,p.event_created_at,p.quota_pool_id),'[]')
      FROM metering.usage_event_pools p JOIN metering.usage_events e ON e.id=p.event_id AND e.created_at=p.event_created_at
      WHERE e.workspace_id=ws AND e.product_id=prod AND e.request_id=ANY(keys))
  ) INTO before_fixed;

  IF exact_n=0 THEN
    UPDATE metering.token_usage_idempotencies i SET token_event_created_at=r.created_at
     FROM metering.token_usage_events r
     WHERE i.workspace_id=ws AND i.product_id=prod AND i.request_id=ANY(keys) AND i.attempt_index=0
       AND r.id=i.token_event_id AND r.workspace_id=i.workspace_id AND r.product_id=i.product_id
       AND r.request_id=i.request_id AND r.attempt_index=i.attempt_index
       AND i.token_event_created_at=date_trunc('milliseconds',r.created_at)
       AND i.token_event_created_at<>r.created_at;
    GET DIAGNOSTICS changed_n=ROW_COUNT;
    IF changed_n<>4 THEN RAISE EXCEPTION 'AI05_REPAIR_UPDATE_COUNT_REFUSED'; END IF;
  END IF;

  SELECT count(*) INTO n FROM metering.token_usage_idempotencies i
   JOIN metering.token_usage_events r ON r.id=i.token_event_id AND r.created_at=i.token_event_created_at
    AND r.workspace_id=i.workspace_id AND r.product_id=i.product_id AND r.request_id=i.request_id AND r.attempt_index=i.attempt_index
   WHERE i.workspace_id=ws AND i.product_id=prod AND i.request_id=ANY(keys) AND i.attempt_index=0;
  IF n<>4 THEN RAISE EXCEPTION 'AI05_REPAIR_FINAL_JOIN_REFUSED'; END IF;

  SELECT jsonb_build_object(
    'raw',(SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.id,r.created_at),'[]')
      FROM metering.token_usage_events r WHERE r.workspace_id=ws AND r.product_id=prod AND r.request_id=ANY(keys)),
    'claims',(SELECT coalesce(jsonb_agg(to_jsonb(i)-'token_event_created_at' ORDER BY i.request_id,i.attempt_index),'[]')
      FROM metering.token_usage_idempotencies i WHERE i.workspace_id=ws AND i.product_id=prod AND i.request_id=ANY(keys)),
    'rates',(SELECT coalesce(jsonb_agg(to_jsonb(rt) ORDER BY rt.id),'[]') FROM metering.token_credit_rates rt
      WHERE rt.id IN(SELECT r.rate_id FROM metering.token_usage_events r
        WHERE r.workspace_id=ws AND r.product_id=prod AND r.request_id=ANY(keys))),
    'commercial',(SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.id,e.created_at),'[]')
      FROM metering.usage_events e WHERE e.workspace_id=ws AND e.product_id=prod AND e.request_id=ANY(keys)),
    'receipts',(SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.idempotency_key),'[]')
      FROM metering.usage_idempotencies c WHERE c.workspace_id=ws AND c.product_id=prod
        AND c.idempotency_key=ANY(SELECT 'tok:'||k||':0' FROM unnest(keys) k)),
    'pools',(SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.event_id,p.event_created_at,p.quota_pool_id),'[]')
      FROM metering.usage_event_pools p JOIN metering.usage_events e ON e.id=p.event_id AND e.created_at=p.event_created_at
      WHERE e.workspace_id=ws AND e.product_id=prod AND e.request_id=ANY(keys))
  ) INTO after_fixed;
  SELECT to_jsonb(c) INTO after_carry FROM metering.token_credit_carry c
   WHERE c.workspace_id=ws AND c.product_id=prod;
  IF before_fixed IS DISTINCT FROM after_fixed OR before_carry IS DISTINCT FROM after_carry THEN
    RAISE EXCEPTION 'AI05_REPAIR_UNRELATED_MUTATION_REFUSED';
  END IF;
  PERFORM set_config('ai05d.fixed_repair_receipt',jsonb_build_object(
    'operation','ai05d-fixed-backlink-repair/1','changed',changed_n,
    'exactBacklinks',4,'immutableFactsUnchanged',true,'carryUnchanged',true,
    'beforeFingerprint',md5(before_fixed::text),'afterFingerprint',md5(after_fixed::text)
  )::text,true);
END
$AI05_REPAIR$;
SELECT current_setting('ai05d.fixed_repair_receipt') AS repair_receipt \gset
COMMIT;
SELECT (:'repair_receipt'::jsonb || '{"committed":true}'::jsonb);
AI05_SQL
}

# --- Execution --------------------------------------------------------------
# Offline output for isolated validation only; production accepts no arguments.
if [ "$#" -eq 1 ] && [ "$1" = --print-sql ]; then
  fixed_repair_sql
  exit 0
fi
if [ "$#" -ne 0 ]; then
  echo AI05_REPAIR_ARGUMENT_REFUSED >&2
  exit 2
fi
if [ "$(hostname -s)" != vx-worker-01 ]; then
  echo AI05_REPAIR_HOST_REFUSED >&2
  exit 2
fi
if [ ! -r /srv/vxture/runtime/secrets/platform-app.env ]; then
  echo AI05_REPAIR_CONFIGURATION_UNAVAILABLE >&2
  exit 2
fi

# Resolve the existing non-owner platform_svc credential only inside the client.
# The SQL role guard refuses other users; no owner fallback or credential output.
if ! result="$(fixed_repair_sql | timeout --kill-after=5s 40s docker run --rm --pull=never -i --read-only \
  --network vxture-prod --cap-drop ALL --security-opt no-new-privileges \
  --memory 64m --cpus 0.5 --pids-limit 32 \
  --env-file /srv/vxture/runtime/secrets/platform-app.env \
  --env 'PGOPTIONS=-c default_transaction_read_only=off -c statement_timeout=15000 -c lock_timeout=1000' \
  postgres:18-alpine sh -c '
    set +x
    test -n "${DATABASE_URL:-}" || exit 2
    exec psql "$DATABASE_URL" -X --no-password -v ON_ERROR_STOP=1 -q -A -t
  ' 2>/dev/null)"; then
  echo AI05_REPAIR_QUERY_FAILED >&2
  exit 1
fi

printf '%s\n' "$result"
