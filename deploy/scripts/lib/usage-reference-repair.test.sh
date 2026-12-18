#!/usr/bin/env bash
# Verify the fixed-scope usage reference repair.
# @package @vxture/repo
# @layer Infrastructure
# @category test
# @author AI-Generated
# @date 2026-12-18
set -euo pipefail

script="$(cd "$(dirname "$0")/.." && pwd)/47-repair-usage-event-references.sh"
inspection="$("$BASH" "$script" --print-inspection-sql)"
repair="$("$BASH" "$script" --print-repair-sql)"

expect_refused() {
  local error="$1" output
  shift
  if output="$("$@" 2>&1)"; then
    echo "Expected refusal: $error" >&2
    exit 1
  fi
  grep -Fq "$error" <<< "$output" || { printf '%s\n' "$output" >&2; exit 1; }
}

# --- Offline entry points ---------------------------------------------------
"$BASH" -n "$script"
grep -Fq 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;' <<< "$inspection"
if grep -Eq '^[[:space:]]*(UPDATE|INSERT|DELETE|COMMIT)' <<< "$inspection"; then
  echo 'Inspection SQL has a write statement' >&2
  exit 1
fi
grep -Fq 'WHERE ordinary_count=493 AND token_count=536' <<< "$repair"
expect_refused N06_REFERENCE_REPAIR_ARGUMENT_REFUSED "$BASH" "$script"
expect_refused N06_REFERENCE_REPAIR_ARGUMENT_REFUSED "$BASH" "$script" --apply extra
(
  hostname() { printf '%s\n' fixture-host; }
  export -f hostname
  expect_refused N06_REFERENCE_REPAIR_HOST_REFUSED "$BASH" "$script" --apply
)
echo 'Usage reference repair offline checks passed'

# --- Optional disposable PostgreSQL fixture ---------------------------------
if [ -z "${N06_REPAIR_TEST_URL:-}" ]; then exit 0; fi
if ! [[ "$N06_REPAIR_TEST_URL" =~ ^postgresql://postgres@127\.0\.0\.1:[0-9]+/n06_reference_[a-f0-9]{16}$ ]]; then
  echo 'A dedicated loopback fixture database is required' >&2
  exit 2
fi
psql_fixture() {
  "${N06_REPAIR_TEST_PSQL:-psql}" "$N06_REPAIR_TEST_URL" -X --no-password -qAt -v ON_ERROR_STOP=1 "$@" | tr -d '\r'
}
test "$(psql_fixture -c "select shobj_description(oid,'pg_database') from pg_database where datname=current_database()")" = codex-n06-reference-test
psql_fixture <<'SQL'
SET TIME ZONE 'UTC';
INSERT INTO account.users (id,account,phone,phone_verified_at,source)
VALUES ('00000000-0000-4000-8000-000000000081','n06-reference-test','+8613800000382',now(),'web');
INSERT INTO tenancy.tenants (id,name,type,owner_user_id)
VALUES ('00000000-0000-4000-8000-000000000082','N06 Reference Test','organization','00000000-0000-4000-8000-000000000081');
INSERT INTO tenancy.workspaces (id,tenant_id,name,is_default)
VALUES ('00000000-0000-4000-8000-000000000083','00000000-0000-4000-8000-000000000082','N06 Reference Test',true);
INSERT INTO product.products (id,product_code,product_name,product_type,status,standalone_subscribable)
VALUES ('00000000-0000-4000-8000-000000000084','n06-reference-test','N06 Reference Test','agent','active',true);
INSERT INTO metering.quota_pools (id,workspace_id,product_id,metric_key,quota_limit,quota_used,pool_source)
VALUES ('00000000-0000-4000-8000-000000000085','00000000-0000-4000-8000-000000000083',
        '00000000-0000-4000-8000-000000000084','ai.credit',1000,493,'manual_override');
WITH source AS (
  INSERT INTO metering.usage_events (id,workspace_id,product_id,metric_key,total_amount,idempotency_key,created_at)
  SELECT md5('n06-usage-'||n)::uuid,'00000000-0000-4000-8000-000000000083','00000000-0000-4000-8000-000000000084',
         'ai.credit',1,'tok:n06-token-'||n||':0',timestamptz '2026-12-09 00:00:00.123456+00'+n*interval '1 second'
  FROM generate_series(1,493) n RETURNING *
), details AS (
  INSERT INTO metering.usage_event_pools (event_id,event_created_at,quota_pool_id,took)
  SELECT id,created_at,'00000000-0000-4000-8000-000000000085',1 FROM source
)
INSERT INTO metering.usage_idempotencies (workspace_id,product_id,idempotency_key,event_id,consumed,per_pool,created_at)
SELECT workspace_id,product_id,idempotency_key,id,total_amount,
       '[{"poolId":"00000000-0000-4000-8000-000000000085","took":"1"}]',created_at
FROM source;
WITH source AS (
  INSERT INTO metering.token_usage_events (id,workspace_id,product_id,request_id,occurred_at,credits_micro,created_at)
  SELECT md5('n06-token-'||n)::uuid,'00000000-0000-4000-8000-000000000083','00000000-0000-4000-8000-000000000084',
         'n06-token-'||n,'2026-12-09 00:00:00+00',1000000,timestamptz '2026-12-09 00:00:00.456789+00'+n*interval '1 second'
  FROM generate_series(1,536) n RETURNING *
)
INSERT INTO metering.token_usage_idempotencies (workspace_id,product_id,request_id,attempt_index,
  token_event_id,token_event_created_at,credits_micro,whole_due,usage_event_id)
SELECT source.workspace_id,source.product_id,source.request_id,source.attempt_index,source.id,
       date_trunc('milliseconds',source.created_at),source.credits_micro,
       CASE WHEN u.id IS NULL THEN 0 ELSE 1 END,u.id
FROM source LEFT JOIN metering.usage_events u ON u.idempotency_key='tok:'||source.request_id||':0';
WITH source AS (
  INSERT INTO metering.usage_events (workspace_id,product_id,metric_key,total_amount,idempotency_key,created_at)
  VALUES ('00000000-0000-4000-8000-000000000083','00000000-0000-4000-8000-000000000084',
          'ai.credit',1,'n06-outside','2026-12-18 02:08:05.123456+00') RETURNING *
)
INSERT INTO metering.usage_idempotencies (workspace_id,product_id,idempotency_key,event_id,consumed,per_pool,created_at)
SELECT workspace_id,product_id,idempotency_key,id,total_amount,'[]',created_at FROM source;
WITH source AS (
  INSERT INTO metering.token_usage_events (workspace_id,product_id,request_id,occurred_at,credits_micro,created_at)
  VALUES ('00000000-0000-4000-8000-000000000083','00000000-0000-4000-8000-000000000084',
          'n06-outside','2026-12-11 00:00:00+00',1,'2026-12-11 00:00:00.456789+00') RETURNING *
)
INSERT INTO metering.token_usage_idempotencies (workspace_id,product_id,request_id,token_event_id,token_event_created_at,credits_micro)
SELECT workspace_id,product_id,request_id,id,date_trunc('milliseconds',created_at),credits_micro FROM source;
SQL

# The fixture uses the same candidate counts and different identities.
fixture_database="${N06_REPAIR_TEST_URL##*/}"
fixture_repair="${repair/vxturestudio_platform_main/$fixture_database}"
run_repair() { printf 'SET ROLE platform_svc;\n%s\n' "$1" | psql_fixture; }
expect_refused N06_REFERENCE_REPAIR_TARGET_REFUSED run_repair "$repair"
expect_refused N06_REFERENCE_REPAIR_TARGET_REFUSED psql_fixture <<< "$fixture_repair"
expect_refused N06_REFERENCE_REPAIR_SCOPE_REFUSED run_repair "$fixture_repair"

get_sha() {
  grep -oE "\"$1\"[[:space:]]*:[[:space:]]*\"[a-f0-9]{64}\"" | cut -d '"' -f 4
}
fixture_evidence="$(psql_fixture <<< "$inspection")"
ordinary_sha="$(get_sha ordinary_sha <<< "$fixture_evidence")"
token_sha="$(get_sha token_sha <<< "$fixture_evidence")"
[[ "$ordinary_sha" =~ ^[a-f0-9]{64}$ && "$token_sha" =~ ^[a-f0-9]{64}$ ]]
fixture_repair="$(sed -E \
  -e "s/^      '[a-f0-9]{64}',$/      '$ordinary_sha',/" \
  -e "s/^      '[a-f0-9]{64}'$/      '$token_sha'/" <<< "$fixture_repair")"

# --- Atomicity and reruns ---------------------------------------------------
begin='BEGIN ISOLATION LEVEL REPEATABLE READ;'
assert_refused_and_rolled_back() {
  local injection="$1" refusal="${2:-N06_REFERENCE_REPAIR_SCOPE_REFUSED}"
  expect_refused "$refusal" run_repair "${fixture_repair/"$begin"/"$begin
$injection"}"
  test "$(psql_fixture <<< "$inspection")" = "$fixture_evidence"
}
assert_refused_and_rolled_back "UPDATE metering.usage_idempotencies SET consumed=2 WHERE idempotency_key='tok:n06-token-1:0';"
assert_refused_and_rolled_back "UPDATE metering.token_usage_idempotencies SET credits_micro=1 WHERE request_id='n06-token-1';"
assert_refused_and_rolled_back "UPDATE metering.token_usage_idempotencies SET usage_event_id=NULL WHERE request_id='n06-token-1';"
assert_refused_and_rolled_back "INSERT INTO metering.usage_events (id,workspace_id,product_id,metric_key,total_amount,idempotency_key,created_at)
 SELECT id,workspace_id,product_id,metric_key,total_amount,idempotency_key,created_at+interval '1 day'
 FROM metering.usage_events WHERE idempotency_key='tok:n06-token-1:0';"
assert_refused_and_rolled_back "INSERT INTO metering.token_usage_events (id,workspace_id,product_id,request_id,occurred_at,credits_micro,created_at)
 SELECT id,workspace_id,product_id,request_id,occurred_at,credits_micro,created_at+interval '1 month'
 FROM metering.token_usage_events WHERE request_id='n06-token-1';"
assert_refused_and_rolled_back "UPDATE metering.usage_idempotencies i SET event_created_at=e.created_at
 FROM metering.usage_events e WHERE e.id=i.event_id AND i.idempotency_key='tok:n06-token-1:0';"

psql_fixture <<'SQL'
CREATE FUNCTION metering.n06_fixture_reject_token_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'N06_FIXTURE_UPDATE_FAILED';
END
$$;
CREATE TRIGGER n06_fixture_reject BEFORE UPDATE ON metering.token_usage_idempotencies
FOR EACH ROW EXECUTE FUNCTION metering.n06_fixture_reject_token_update();
SQL
expect_refused N06_FIXTURE_UPDATE_FAILED run_repair "$fixture_repair"
test "$(psql_fixture <<< "$inspection")" = "$fixture_evidence"
psql_fixture -c 'DROP TRIGGER n06_fixture_reject ON metering.token_usage_idempotencies'

snapshot() {
  psql_fixture <<'SQL'
SELECT md5(string_agg(to_jsonb(e)::text,E'\n' ORDER BY e.id,e.created_at)) FROM metering.usage_events e;
SELECT md5(string_agg(to_jsonb(e)::text,E'\n' ORDER BY e.id,e.created_at)) FROM metering.token_usage_events e;
SELECT md5(string_agg(to_jsonb(p)::text,E'\n' ORDER BY p.event_id,p.event_created_at,p.quota_pool_id)) FROM metering.usage_event_pools p;
SELECT md5(string_agg(to_jsonb(p)::text,E'\n' ORDER BY p.id)) FROM metering.quota_pools p;
SELECT md5(string_agg((to_jsonb(i)-'event_created_at')::text,E'\n' ORDER BY i.idempotency_key)) FROM metering.usage_idempotencies i;
SELECT md5(string_agg((to_jsonb(i)-'token_event_created_at')::text,E'\n' ORDER BY i.request_id)) FROM metering.token_usage_idempotencies i;
SQL
}

before="$(snapshot)"
initial="$(run_repair "$fixture_repair")"
grep -qE '"ordinary_changed"[[:space:]]*:[[:space:]]*493' <<< "$initial"
grep -qE '"token_changed"[[:space:]]*:[[:space:]]*536' <<< "$initial"
test "$(snapshot)" = "$before"
test "$(psql_fixture -c "select count(*) from metering.usage_idempotencies i join metering.usage_events e on e.id=i.event_id and e.created_at=i.event_created_at")" = 493
test "$(psql_fixture -c "select count(*) from metering.token_usage_idempotencies i join metering.token_usage_events e on e.id=i.token_event_id and e.created_at=i.token_event_created_at")" = 536
test "$(psql_fixture -c "select event_created_at is null from metering.usage_idempotencies where idempotency_key='n06-outside'")" = t
test "$(psql_fixture -c "select token_event_created_at='2026-12-11 00:00:00.456+00' from metering.token_usage_idempotencies where request_id='n06-outside'")" = t
repeated="$(run_repair "$fixture_repair")"
grep -qE '"ordinary_changed"[[:space:]]*:[[:space:]]*0' <<< "$repeated"
grep -qE '"token_changed"[[:space:]]*:[[:space:]]*0' <<< "$repeated"
test "$(snapshot)" = "$before"
echo 'Usage reference repair PostgreSQL checks passed (493 ordinary, 536 Token)'
