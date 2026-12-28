#!/usr/bin/env bash
# Run the approved database maintenance window independently of the SSH session.
# @package @vxture/repo
# @layer Infrastructure
# @category deployment-script
# @author AI-Generated
# @date 2026-12-16
set -euo pipefail
umask 077

# ===========================================================================
# The same offline scope check runs before approval and on worker-01.
# ===========================================================================
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
batch=N05
fail() { printf '%s cutover failed: %s\n' "$batch" "$*" >&2; exit 1; }
scope="${N05_CUTOVER_SCOPE-cancellation-settlement}"
added_relation=
case "$scope" in
  cancellation-settlement)
    migration=2026-12-16-subscription-cancellation-settlement.sql
    added_relation=billing.subscription_cancellation_settlements
    ;;
  operator-renewal)
    migration=2026-12-17-operator-subscription-renewal-idempotency.sql
    ;;
  operator-notice-outbox)
    migration=2026-12-17-subscription-operator-notice-outbox.sql
    added_relation=metering.operator_subscription_notices
    ;;
  bounded-payment-and-rollup-roles)
    batch=N08
    migration=2027-01-16-bounded-payment-and-rollup-roles.sql
    ;;
  auth-operations-role-boundary)
    batch=N08
    migration=2027-01-17-auth-operations-role-boundary.sql
    ;;
  usage-rollup-heartbeat)
    batch=N08
    migration=2027-01-18-usage-rollup-heartbeat.sql
    ;;
  operator-notice-mirror-outbox)
    batch=N08
    migration=2027-01-19-operator-notice-mirror-outbox.sql
    added_relation=support.operator_mirror_outbox
    ;;
  workforce-avatar)
    batch=N09
    migration=2027-01-20-workforce-avatar.sql
    added_relation=admin.operator_avatar
    ;;
  *) fail 'unknown cutover scope' ;;
esac
cutover="${batch,,}-cutover"
database=vxturestudio_platform_main
export MIGRATE_FROM="$migration" MIGRATE_UNTIL="$migration"
export MIGRATE_TIMEOUT_SECONDS=60 MIGRATE_RUN_TIMEOUT_SECONDS=180

check_plan() {
  [[ "${MIGRATE_PLAN_SHA256:-}" =~ ^[a-f0-9]{64}$ ]] || fail 'reviewed plan hash required'
  [[ "${MIGRATE_TARGET_SHA256:-}" =~ ^[a-f0-9]{64}$ ]] || fail 'target fingerprint required'
  local plan
  plan=$(bash "$SCRIPT_DIR/28d-apply-migrations.sh" --plan)
  grep -Fxq "MIGRATION_PLAN_SHA256=$MIGRATE_PLAN_SHA256" <<<"$plan" || fail 'plan hash changed'
  grep -Fxq 'MIGRATION_SELECTED_COUNT=1' <<<"$plan" || fail 'expected one migration'
  awk -v file="migrations/$migration" '$1=="run" && $3==file {ok=1} END {exit !ok}' <<<"$plan" || fail 'wrong migration selected'
  printf '%s_CUTOVER_SCOPE=%s\n%s_MIGRATION_FILE=%s\n' "$batch" "$scope" "$batch" "$migration"
  printf '%s_PLAN_OK=%s\n' "$batch" "$MIGRATE_PLAN_SHA256"
}
check_plan
case "${1:-apply}" in
  --plan) exit 0 ;;
  apply) ;;
  *) fail 'expected --plan or apply' ;;
esac
[[ "${N05_RUN_ID:-}" =~ ^[0-9]+-[0-9]+$ ]] || fail 'missing workflow run and attempt'
export RUNTIME_DIR="${RUNTIME_DIR:-/srv/vxture/runtime}"
envfile="$RUNTIME_DIR/secrets/rds-owner.env"
[[ -f "$envfile" ]] || envfile="$RUNTIME_DIR/secrets/platform.env"
[[ -f "$envfile" && ! -L "$envfile" && -r "$envfile" ]] || fail 'database owner environment unavailable'
image=$(docker image inspect postgres:18-alpine --format '{{.Id}}')
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || fail 'PostgreSQL image not locally available'
backup_root="$(dirname "$RUNTIME_DIR")/backups"
evidence="$backup_root/$cutover-$N05_RUN_ID"
sudo -n test -d "$backup_root" && sudo -n test ! -L "$backup_root" || fail 'backup directory unavailable'
[[ "$(df -Pk "$backup_root" | awk 'NR==2 {print $4}')" -ge 1048576 ]] || fail 'backup disk space too low'
# Keep all database cutovers under the same host lock.
exec 9>"$RUNTIME_DIR/.n05-cutover.lock"
flock -n 9 || fail 'another database cutover is active'
sudo -n mkdir -m 0700 -- "$evidence"
printf '%s_EVIDENCE=%s\n' "$batch" "$evidence"

writers=(vx-platform-auth-bff vx-platform-api vx-platform-admin-bff vx-platform-console-bff
  vx-platform-opera-bff vx-platform-arche-bff vx-platform-website-bff vx-platform-workbench-bff
  vx-product-edge-controller vx-customer-portal-bff-1)
rollup_writer=$(docker ps --filter name=^/vx-platform-usage-rollup-worker$ --format '{{.Names}}')
if [[ -n "$rollup_writer" ]]; then
  [[ "$rollup_writer" == vx-platform-usage-rollup-worker ]] || fail 'unexpected usage rollup container'
  writers+=("$rollup_writer")
fi
writer_ids=()
for writer in "${writers[@]}"; do
  record=$(docker inspect "$writer" --format '{{.State.Running}} {{.Id}}')
  [[ "$record" =~ ^true[[:space:]]([a-f0-9]{64})$ ]] || fail "writer unavailable: $writer"
  writer_ids+=("${BASH_REMATCH[1]}")
done

# ===========================================================================
# Store production evidence only on the worker. Resume the captured containers.
# ===========================================================================
save() {
  sudo -n tee "$evidence/$1" >/dev/null
  sudo -n chmod 0600 "$evidence/$1"
}
health() {
  # Batch inspect can omit the Health key for containers without a health check.
  docker inspect --format '{{.Id}} {{.State.Running}} {{with index .State "Health"}}{{.Status}}{{else}}none{{end}}' "${writer_ids[@]}" |
    awk -v total="${#writer_ids[@]}" '($2!="true" || ($3!="healthy" && $3!="none")) {bad=1} END {exit bad || NR!=total}'
}
stopping=no
restore_id=
cleanup() {
  local result=$? writer rc=0
  trap - EXIT
  trap '' HUP INT TERM
  set +e
  if [[ -n "$restore_id" ]] &&
      [[ "$(docker inspect --format '{{index .Config.Labels "vx.n05.cutover"}}' "$restore_id" 2>/dev/null)" == "$N05_RUN_ID" ]]; then
    docker stop -t 2 "$restore_id" >/dev/null || rc=1
  fi
  if [[ "$stopping" == yes ]]; then
    for writer in "${writer_ids[@]}"; do
      if [[ "$(docker inspect --format '{{.State.Running}}' "$writer")" != true ]]; then
        docker start "$writer" >/dev/null || rc=1
      fi
    done
    for ((i=0;i<40;i++)); do
      health && break
      sleep 3
    done
    if health; then
      printf '%s_EXISTING_SERVICES_HEALTHY=%s\n' "$batch" "${#writer_ids[@]}"
    else
      printf '%s_SERVICE_RESTART_NEEDS_ATTENTION\n' "$batch" >&2
      rc=1
    fi
  fi
  if (( rc )); then exit "$rc"; fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

production_sql() {
  docker run --rm -i --pull=never --network vxture-prod --env-file "$envfile" \
    --env 'PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=15000 -c lock_timeout=1500' \
    --env "N05_TARGET=$MIGRATE_TARGET_SHA256" --env "N05_SCOPE=$scope" \
    --mount "type=bind,src=$evidence/target.sql,dst=/target.sql,readonly" \
    --entrypoint sh "$image" -eu -c \
    'exec timeout 25 psql "$DATABASE_URL" -X --no-password -qAt -v ON_ERROR_STOP=1 -v target="$N05_TARGET" -v scope="$N05_SCOPE"'
}

check_target() {
  production_sql 2>&1 <<'SQL'
BEGIN READ ONLY;
\i /target.sql
SELECT 'DRAIN=' ||
 count(*) FILTER (WHERE usename NOT IN ('reporting_ro','svc_identity_observer')) || ':' ||
 count(*) FILTER (WHERE state IS DISTINCT FROM 'idle' OR xact_start IS NOT NULL) || ':' ||
 (SELECT count(*) FROM pg_prepared_xacts WHERE database=current_database())
 FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid();
ROLLBACK;
SQL
}
require_target() {
  local probe
  probe=$(check_target) || { save target.log <<<"$probe"; fail 'target or migration state mismatch'; }
  grep -E '^DRAIN=[0-9]+:[0-9]+:[0-9]+$' <<<"$probe"
}

# ===========================================================================
# The live preflight and backup snapshot enforce the same target and scope.
# ===========================================================================
save target.sql <<'SQL'
SELECT 1 / CASE WHEN current_database()='vxturestudio_platform_main'
 AND encode(sha256(convert_to(current_database() || E'\n' || coalesce(inet_server_addr()::text,'local') ||
 E'\n' || coalesce(inet_server_port()::text,'local') || E'\n' || current_user,'UTF8')),'hex') = :'target'
 AND ((SELECT rolsuper FROM pg_roles WHERE rolname=current_user) OR pg_has_role(current_user,'pg_read_all_stats','USAGE'))
 AND CASE :'scope'
   WHEN 'cancellation-settlement' THEN to_regclass('billing.subscription_cancellation_settlements') IS NULL
   WHEN 'operator-renewal' THEN to_regclass('metering.subscription_histories') IS NOT NULL
     AND NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('metering.subscription_histories')
                     AND attname='renewal_request_id' AND NOT attisdropped)
     AND to_regclass('metering.uidx_subscription_histories_renewal_request') IS NULL
   WHEN 'operator-notice-outbox' THEN to_regclass('metering.subscription_histories') IS NOT NULL
     AND to_regclass('metering.operator_subscription_notices') IS NULL
     AND to_regclass('metering.operator_subscription_notices_position_seq') IS NULL
   WHEN 'bounded-payment-and-rollup-roles' THEN NOT pg_is_in_recovery()
     AND EXISTS (SELECT FROM pg_roles WHERE rolname=current_user
       AND (rolsuper OR (rolcreaterole AND current_setting('createrole_self_grant') = '')))
     AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('svc_billing_settlement','svc_usage_rollup'))
   WHEN 'auth-operations-role-boundary' THEN NOT pg_is_in_recovery()
     AND has_column_privilege('svc_auth_bff','billing.orders','status','UPDATE')
   WHEN 'usage-rollup-heartbeat' THEN NOT pg_is_in_recovery()
     AND has_schema_privilege(current_user,to_regnamespace('metering'),'CREATE')
     AND EXISTS (SELECT FROM pg_roles WHERE rolname='svc_usage_rollup' AND rolcanlogin AND NOT rolsuper)
     AND to_regprocedure('metering.start_usage_rollup_run(integer)') IS NULL
     AND to_regprocedure('metering.finish_usage_rollup_run(timestamptz,integer,integer,text)') IS NULL
     AND EXISTS (SELECT FROM pg_class WHERE oid=to_regclass('provisioning.background_jobs')
       AND relowner=current_user::regrole)
   WHEN 'operator-notice-mirror-outbox' THEN NOT pg_is_in_recovery()
     AND to_regclass('support.inbox_messages') IS NOT NULL
     AND to_regclass('support.operator_mirror_outbox') IS NULL
     AND has_schema_privilege(current_user,to_regnamespace('support'),'CREATE')
   WHEN 'workforce-avatar' THEN NOT pg_is_in_recovery()
     AND to_regclass('admin.operator_account') IS NOT NULL
     AND to_regclass('admin.operator_avatar') IS NULL
     AND has_schema_privilege(current_user,to_regnamespace('admin'),'CREATE')
     AND has_table_privilege(current_user,to_regclass('admin.operator_account'),'REFERENCES')
   ELSE false
 END
 THEN 1 ELSE 0 END AS target_ok \gset
SELECT :'scope'='auth-operations-role-boundary' AS check_auth_baseline \gset
\if :check_auth_baseline
  SELECT 1 / CASE WHEN (SELECT ddl_hash FROM public.vx_ddl_baseline WHERE id=1)='ccad5de1a40fb24f64f25224917951da'
    THEN 1 ELSE 0 END AS auth_baseline_ok \gset
\endif
SELECT :'scope'='workforce-avatar' AS check_avatar_baseline \gset
\if :check_avatar_baseline
  SELECT 1 / CASE WHEN (SELECT ddl_hash FROM public.vx_ddl_baseline WHERE id=1)='f03040fd75fdbe2d583c8dc56d90222c'
    THEN 1 ELSE 0 END AS avatar_baseline_ok \gset
\endif
SQL

# ===========================================================================
# Fresh logical backup from one database snapshot and disconnected restore.
# ===========================================================================
save count.sql <<'SQL'
SELECT format('SELECT %L, count(*) FROM ONLY %I.%I;', n.nspname || '.' || c.relname, n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE c.relkind IN ('r','p') AND n.nspname NOT LIKE 'pg\_%' ESCAPE '\' AND n.nspname <> 'information_schema'
ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"
\gexec
SQL

save rollup-heartbeats.sql <<'SQL'
SET TIME ZONE 'UTC';
SELECT to_jsonb(job)::text FROM provisioning.background_jobs job ORDER BY job_name COLLATE "C";
SQL

save backup.sql <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
\i /evidence/target.sql
SELECT pg_export_snapshot() AS backup_snapshot \gset
\setenv N05_BACKUP_SNAPSHOT :backup_snapshot
\! pg_dump "$DATABASE_URL" --no-password --format=custom --lock-wait-timeout=5000 --snapshot="$N05_BACKUP_SNAPSHOT" --file=/evidence/platform.dump
\if :SHELL_ERROR
  SELECT 1/0;
\endif
\o /evidence/roles.sql
SELECT 'CREATE ROLE n05_rds_superuser NOLOGIN;';
SELECT format('CREATE ROLE %I NOLOGIN %s;', rolname, CASE WHEN rolinherit THEN 'INHERIT' ELSE 'NOINHERIT' END)
FROM pg_roles WHERE rolname NOT LIKE 'pg\_%' ESCAPE '\' AND rolname <> 'postgres' ORDER BY rolname;
SELECT format('GRANT %I TO %I WITH ADMIN %s, INHERIT %s, SET %s;',
              CASE parent.rolname WHEN 'pg_rds_superuser' THEN 'n05_rds_superuser' ELSE parent.rolname END,
              member.rolname, bool_or(m.admin_option)::text, bool_or(m.inherit_option)::text, bool_or(m.set_option)::text)
FROM pg_auth_members m JOIN pg_roles parent ON parent.oid=m.roleid JOIN pg_roles member ON member.oid=m.member
WHERE member.rolname NOT LIKE 'pg\_%' ESCAPE '\' AND member.rolname <> 'postgres'
GROUP BY parent.rolname, member.rolname ORDER BY parent.rolname, member.rolname;
\o
\o /evidence/source-counts.txt
\i /evidence/count.sql
\o
SELECT :'scope'='bounded-payment-and-rollup-roles' AS capture_acl \gset
\if :capture_acl
  \o /evidence/source-acl.txt
  \i /evidence/acl.sql
  \o
\endif
SELECT :'scope'='auth-operations-role-boundary' AS capture_auth_acl \gset
\if :capture_auth_acl
  \o /evidence/auth-owner.sql
  SELECT format('SET ROLE %I;',current_user);
  \o /evidence/source-auth-acl.txt
  \i /evidence/auth-acl.sql
  \o /evidence/auth-rollback.sql
  SELECT 'BEGIN; SET LOCAL lock_timeout = ''5s''; SET LOCAL statement_timeout = ''20s'';';
  \set auth_inverse true
  \i /evidence/auth-acl.sql
  SELECT 'COMMIT;';
  \o
\endif
SELECT :'scope'='usage-rollup-heartbeat' AS capture_rollup \gset
\if :capture_rollup
  \o /evidence/rollup-owner.sql
  SELECT format('SET ROLE %I;',current_user);
  \o /evidence/source-rollup-heartbeats.txt
  \i /evidence/rollup-heartbeats.sql
  \o
\endif
SELECT :'scope'='operator-notice-mirror-outbox' AS capture_mirror_owner \gset
\if :capture_mirror_owner
  \o /evidence/mirror-owner.sql
  SELECT format('SET ROLE %I;',current_user);
  \o
\endif
SELECT :'scope'='workforce-avatar' AS capture_avatar_owner \gset
\if :capture_avatar_owner
  \o /evidence/avatar-owner.sql
  SELECT format('SET ROLE %I;',current_user);
  \o
\endif
ROLLBACK;
SQL

# ===========================================================================
# Verify the database effects of the selected migration before resuming writes.
# ===========================================================================
if [[ "$scope" == bounded-payment-and-rollup-roles ]]; then
  save rehearsal.sql < "$SCRIPT_DIR/../database/migrations/$migration"
  save acl.sql <<'ACL_SQL'
WITH grants AS (
  SELECT n.nspname AS schema_name, NULL::name AS relation_name, NULL::name AS column_name, acl.*
  FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) acl
  UNION ALL
  SELECT n.nspname, c.relname, NULL::name, acl.*
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
  UNION ALL
  SELECT n.nspname, c.relname, a.attname, acl.*
  FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    CROSS JOIN LATERAL aclexplode(a.attacl) acl
  WHERE a.attnum>0 AND NOT a.attisdropped
), names AS (
  SELECT *, coalesce(r.rolname::text,'PUBLIC') AS grantee_name,
    coalesce(r.rolname IN ('svc_billing_settlement','svc_usage_rollup'),false) AS bounded
  FROM grants LEFT JOIN pg_roles r ON r.oid=grants.grantee
), lines AS (
  SELECT CASE WHEN bounded THEN 'bounded' ELSE 'existing' END AS category,
    jsonb_build_array(schema_name,relation_name,column_name,grantee_name,privilege_type,is_grantable,
      CASE WHEN NOT bounded THEN pg_get_userbyid(grantor) END)::text AS acl
  FROM names
)
SELECT category, acl FROM lines ORDER BY category COLLATE "C", acl COLLATE "C";
ACL_SQL
  save verify.sql <<'ROLES_SQL'
BEGIN READ ONLY;
SET LOCAL search_path = pg_catalog;
DO $verify$
BEGIN
  IF (SELECT count(*) FROM pg_roles r
      WHERE r.rolname IN ('svc_billing_settlement','svc_usage_rollup')
        AND r.rolcanlogin AND NOT (r.rolinherit OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR
          r.rolreplication OR r.rolbypassrls)
        -- PostgreSQL gives a non-superuser creator ADMIN without SET or INHERIT.
        AND NOT EXISTS (SELECT FROM pg_auth_members m
          WHERE m.member=r.oid OR (m.roleid=r.oid
            AND (m.member<>current_user::regrole OR NOT m.admin_option OR m.set_option OR m.inherit_option)))) <> 2 THEN
    RAISE EXCEPTION 'N08_ROLE_ATTRIBUTES_OR_MEMBERSHIPS_MISMATCH';
  END IF;
END
$verify$;
SELECT 'N08_SCHEMA_AND_ACL_OK';
ROLLBACK;
ROLES_SQL
elif [[ "$scope" == auth-operations-role-boundary ]]; then
  save rehearsal.sql < "$SCRIPT_DIR/../database/migrations/$migration"
  # Compare application ACLs across the managed source and the logical restore.
  save auth-acl.sql <<'AUTH_ACL_SQL'
\if :{?auth_inverse}
\else
  \set auth_inverse false
\endif
WITH application_schemas AS (
  SELECT oid,nspname,nspacl FROM pg_namespace
  WHERE nspname NOT LIKE 'pg\_%' ESCAPE '\' AND nspname <> 'information_schema'
), affected AS (
  SELECT unnest(ARRAY[
    'billing.orders','billing.invoices','billing.invoice_items','billing.order_events',
    'metering.usage_events','metering.usage_event_pools','metering.usage_summary_hours',
    'metering.usage_summary_days','metering.usage_summary_weeks','metering.usage_summary_months',
    'metering.usage_summary_years','provisioning.background_jobs'
  ]::regclass[])::oid AS oid
  UNION ALL SELECT relid::oid FROM pg_partition_tree('metering.usage_events') WHERE level>0
  UNION ALL SELECT relid::oid FROM pg_partition_tree('metering.usage_event_pools') WHERE level>0
), column_targets(relation, name) AS (
  VALUES ('billing.orders'::regclass,'status'), ('billing.orders','closed_at'),
    ('billing.orders','close_reason'), ('billing.orders','updated_at'),
    ('billing.invoices','bill_status'), ('billing.invoices','updated_at'),
    ('billing.invoice_items','deleted_at'), ('billing.invoice_items','updated_at')
), entries(kind, namespace, object, subobject, grantee, grantor, privilege, grantable, inverse) AS (
  SELECT 'schema',n.nspname,NULL::name,NULL::name,a.grantee,a.grantor,a.privilege_type,a.is_grantable,NULL::text
  FROM application_schemas n CROSS JOIN LATERAL aclexplode(n.nspacl) a
  UNION ALL
  SELECT 'relation',n.nspname,c.relname,NULL::name,a.grantee,a.grantor,a.privilege_type,a.is_grantable,
    CASE WHEN p.oid IS NOT NULL AND a.grantee='svc_auth_bff'::regrole
      AND a.privilege_type IN ('INSERT','UPDATE','DELETE','TRUNCATE')
      THEN format('GRANT %s ON TABLE %I.%I TO svc_auth_bff%s;',a.privilege_type,n.nspname,c.relname,
                  CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) END
  FROM pg_class c JOIN application_schemas n ON n.oid=c.relnamespace
  LEFT JOIN affected p ON p.oid=c.oid
  -- pg_restore can represent a sequence's explicit owner defaults as a NULL ACL.
  CROSS JOIN LATERAL aclexplode(
    CASE WHEN c.relkind='S' THEN coalesce(c.relacl,acldefault('s',c.relowner)) ELSE c.relacl END
  ) a
  UNION ALL
  SELECT 'column',n.nspname,c.relname,k.attname,a.grantee,a.grantor,a.privilege_type,a.is_grantable,
    CASE WHEN t.relation IS NOT NULL AND a.grantee='svc_auth_bff'::regrole AND a.privilege_type='UPDATE'
      THEN format('GRANT UPDATE (%I) ON TABLE %I.%I TO svc_auth_bff%s;',k.attname,n.nspname,c.relname,
                  CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) END
  FROM pg_attribute k JOIN pg_class c ON c.oid=k.attrelid JOIN application_schemas n ON n.oid=c.relnamespace
  LEFT JOIN column_targets t ON t.relation=c.oid AND t.name=k.attname
  CROSS JOIN LATERAL aclexplode(k.attacl) a WHERE k.attnum>0 AND NOT k.attisdropped
  UNION ALL
  SELECT 'default',n.nspname,pg_get_userbyid(d.defaclrole),d.defaclobjtype::text,
    a.grantee,a.grantor,a.privilege_type,a.is_grantable,
    CASE WHEN d.defaclrole=current_user::regrole AND d.defaclobjtype='r' AND n.nspname IN ('metering','provisioning')
      AND a.grantee='svc_auth_bff'::regrole AND a.privilege_type IN ('INSERT','UPDATE','DELETE')
      THEN format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT %s ON TABLES TO svc_auth_bff%s;',
                  current_user,n.nspname,a.privilege_type,
                  CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) END
  FROM pg_default_acl d LEFT JOIN application_schemas n ON n.oid=d.defaclnamespace
  CROSS JOIN LATERAL aclexplode(d.defaclacl) a
  WHERE d.defaclnamespace=0 OR n.oid IS NOT NULL
), lines AS (
  SELECT CASE WHEN inverse IS NULL THEN 'keep|' ELSE 'remove|' END ||
    jsonb_build_array(kind,namespace,object,subobject,
      CASE WHEN grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(grantee) END,
      pg_get_userbyid(grantor),privilege,grantable)::text AS acl, inverse
  FROM entries
)
SELECT item FROM (
  SELECT CASE WHEN :'auth_inverse'::boolean THEN inverse ELSE acl END AS item
  FROM lines WHERE NOT :'auth_inverse'::boolean OR inverse IS NOT NULL
) snapshot ORDER BY item COLLATE "C";
AUTH_ACL_SQL
  save verify.sql <<'AUTH_VERIFY_SQL'
BEGIN READ ONLY;
DO $verify$
DECLARE
  auth regrole := 'svc_auth_bff';
  target regclass;
BEGIN
  FOR target IN
    SELECT unnest(ARRAY[
      'billing.orders','billing.invoices','billing.invoice_items','billing.order_events',
      'metering.usage_events','metering.usage_event_pools','metering.usage_summary_hours',
      'metering.usage_summary_days','metering.usage_summary_weeks','metering.usage_summary_months',
      'metering.usage_summary_years','provisioning.background_jobs'
    ]::regclass[])
    UNION ALL SELECT relid FROM pg_partition_tree('metering.usage_events') WHERE level>0
    UNION ALL SELECT relid FROM pg_partition_tree('metering.usage_event_pools') WHERE level>0
  LOOP
    IF has_any_column_privilege(auth,target,'INSERT,UPDATE')
      OR has_table_privilege(auth,target,'DELETE,TRUNCATE') THEN
      RAISE EXCEPTION 'N08_AUTH_OUT_OF_SCOPE_WRITE: %', target;
    END IF;
  END LOOP;
  IF NOT has_column_privilege(auth,'admin.operations_task_grants','revoked_at','UPDATE')
     OR NOT has_column_privilege(auth,'admin.operations_task_grants','revision','UPDATE')
     OR NOT has_table_privilege(auth,'admin.operations_metering_profiles','SELECT')
     OR NOT has_table_privilege(auth,'metering.operations_cost_cursor_key','INSERT')
     OR NOT has_table_privilege(auth,'metering.usage_events','SELECT') THEN
    RAISE EXCEPTION 'N08_AUTH_REQUIRED_GRANT_MISSING';
  END IF;
  IF EXISTS (
    SELECT FROM pg_default_acl d JOIN pg_namespace n ON n.oid=d.defaclnamespace
    CROSS JOIN LATERAL aclexplode(d.defaclacl) a
    WHERE d.defaclobjtype='r' AND n.nspname IN ('metering','provisioning')
      AND a.grantee=auth AND a.privilege_type IN ('INSERT','UPDATE','DELETE')
  ) THEN
    RAISE EXCEPTION 'N08_AUTH_DEFAULT_WRITES_REMAIN';
  END IF;
END
$verify$;
SELECT 'N08_SCHEMA_AND_ACL_OK';
ROLLBACK;
AUTH_VERIFY_SQL
elif [[ "$scope" == usage-rollup-heartbeat ]]; then
  save rehearsal.sql < "$SCRIPT_DIR/../database/migrations/$migration"
  save verify.sql <<'ROLLUP_VERIFY_SQL'
BEGIN READ ONLY;
SET LOCAL search_path = pg_catalog;
DO $verify$
DECLARE
  worker oid := 'svc_usage_rollup'::regrole;
  heartbeat oid := 'provisioning.background_jobs'::regclass;
  start_run oid := 'metering.start_usage_rollup_run(integer)'::regprocedure;
  finish_run oid := 'metering.finish_usage_rollup_run(timestamptz,integer,integer,text)'::regprocedure;
BEGIN
  IF has_table_privilege(worker,heartbeat,'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     OR has_any_column_privilege(worker,heartbeat,'SELECT, INSERT, UPDATE, REFERENCES')
     OR NOT has_schema_privilege(worker,'metering','USAGE') THEN
    RAISE EXCEPTION 'N08_ROLLUP_TABLE_ACL_MISMATCH';
  END IF;
  IF (SELECT count(*) FROM pg_proc p WHERE p.oid IN (start_run, finish_run)
        AND p.proowner = current_user::regrole AND p.prosecdef
        AND p.prolang=(SELECT oid FROM pg_language WHERE lanname='sql')
        AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
        AND p.prorettype = CASE WHEN p.oid=start_run THEN 'text'::regtype ELSE 'boolean'::regtype END) <> 2
     OR EXISTS (SELECT FROM pg_proc p
        CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) AS a
        WHERE p.oid IN (start_run, finish_run) AND a.grantee<>p.proowner
          AND (a.grantee<>worker OR a.is_grantable OR a.privilege_type<>'EXECUTE'))
     OR NOT has_function_privilege(worker,start_run,'EXECUTE')
     OR NOT has_function_privilege(worker,finish_run,'EXECUTE') THEN
    RAISE EXCEPTION 'N08_ROLLUP_FUNCTION_SCOPE_MISMATCH';
  END IF;
END
$verify$;
SELECT 'N08_SCHEMA_AND_ACL_OK';
ROLLBACK;
ROLLUP_VERIFY_SQL
  save rollup-routines.sql <<'ROLLUP_ROUTINES_SQL'
SELECT pg_get_functiondef(oid) FROM pg_proc
WHERE oid IN ('metering.start_usage_rollup_run(integer)'::regprocedure,
  'metering.finish_usage_rollup_run(timestamptz,integer,integer,text)'::regprocedure)
ORDER BY proname COLLATE "C";
ROLLUP_ROUTINES_SQL
elif [[ "$scope" == operator-renewal ]]; then
  save verify.sql <<'SQL'
BEGIN READ ONLY;
DO $verify$
DECLARE
  history regclass := 'metering.subscription_histories'::regclass;
  receipt_index regclass := 'metering.uidx_subscription_histories_renewal_request'::regclass;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid=history AND attnum>0
      AND attname='renewal_request_id' AND atttypid='uuid'::regtype
      AND NOT attnotnull AND NOT attisdropped)
     OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid=history
       AND conname='chk_subscription_histories_renewal_request' AND contype='c' AND convalidated
       AND pg_get_constraintdef(oid) =
         $check$CHECK (((renewal_request_id IS NULL) OR (((actor_type)::text = 'operator'::text) AND ((change_type)::text = 'renewed'::text) AND (actor_id IS NOT NULL))))$check$)
     OR NOT EXISTS (SELECT FROM pg_index WHERE indexrelid=receipt_index AND indrelid=history
       AND indisvalid AND indisready AND indisunique AND indnatts=3 AND indnkeyatts=3
       AND pg_get_indexdef(indexrelid,1,true)='subscription_id'
       AND pg_get_indexdef(indexrelid,2,true)='actor_id'
       AND pg_get_indexdef(indexrelid,3,true)='renewal_request_id'
       AND pg_get_expr(indpred,indrelid)='(renewal_request_id IS NOT NULL)')
     OR NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid=history
       AND tgname='trg_subscription_histories_append_only' AND tgenabled IN ('O','A'))
     OR EXISTS (SELECT FROM metering.subscription_histories WHERE renewal_request_id IS NOT NULL) THEN
    RAISE EXCEPTION 'N05_RENEWAL_SCHEMA_MISMATCH';
  END IF;
  IF NOT has_column_privilege('svc_admin_bff',history,'renewal_request_id','SELECT')
     OR NOT has_column_privilege('svc_admin_bff',history,'renewal_request_id','INSERT')
     OR has_column_privilege('platform_svc',history,'renewal_request_id','UPDATE') THEN
    RAISE EXCEPTION 'N05_RENEWAL_COLUMN_ACL_MISMATCH';
  END IF;
END
$verify$;
SELECT 'N05_SCHEMA_AND_ACL_OK';
ROLLBACK;
SQL
elif [[ "$scope" == operator-notice-outbox ]]; then
  save verify.sql <<'OUTBOX_SQL'
BEGIN READ ONLY;
SET LOCAL search_path = pg_catalog;
DO $verify$
DECLARE
  relation regclass := 'metering.operator_subscription_notices'::regclass;
  expected record;
  col text;
  changeable text[] := ARRAY['available_at','attempt_count','outcome','completed_at'];
BEGIN
  IF (SELECT count(*) FROM pg_attribute WHERE attrelid=relation AND attnum>0 AND NOT attisdropped) <> 13
     OR NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid=relation AND attname='position'
       AND atttypid='bigint'::regtype AND attidentity='a' AND attnotnull AND NOT attisdropped)
     OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid=relation AND contype='f'
       AND convalidated AND confrelid='metering.subscription_histories'::regclass
       AND pg_get_constraintdef(oid) = 'FOREIGN KEY (history_id) REFERENCES metering.subscription_histories(id) ON DELETE CASCADE')
     OR (SELECT count(*) FROM pg_constraint WHERE conrelid=relation AND contype='c' AND convalidated) <> 5
     OR EXISTS (SELECT FROM metering.operator_subscription_notices) THEN
    RAISE EXCEPTION 'N05_NOTICE_SCHEMA_MISMATCH';
  END IF;

  FOR expected IN SELECT * FROM (VALUES
    ('operator_subscription_notices_pkey', ARRAY['history_id'], true, true, NULL::text),
    ('operator_subscription_notices_position_key', ARRAY['position'], true, false, NULL::text),
    ('idx_operator_subscription_notices_due', ARRAY['available_at','position'], false, false, 'outcome::text = ''pending''::text'),
    ('idx_operator_subscription_notices_order', ARRAY['subscription_id','position'], false, false, 'outcome::text = ''pending''::text')
  ) AS indexes(name, columns, is_unique, is_primary, predicate) LOOP
    IF NOT EXISTS (
      SELECT FROM pg_index i
      WHERE i.indrelid=relation AND i.indexrelid=to_regclass('metering.' || expected.name)
        AND i.indisvalid AND i.indisready AND i.indnkeyatts=cardinality(expected.columns)
        AND i.indisunique=expected.is_unique AND i.indisprimary=expected.is_primary
        AND pg_get_expr(i.indpred,i.indrelid,true) IS NOT DISTINCT FROM expected.predicate
        AND ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY AS key(attnum, position)
          JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=key.attnum ORDER BY key.position)=expected.columns
    ) THEN
      RAISE EXCEPTION 'N05_NOTICE_INDEX_MISMATCH index=%', expected.name;
    END IF;
  END LOOP;

  FOR expected IN SELECT * FROM (VALUES
    ('platform_svc',true,true,true), ('svc_admin_bff',false,true,false),
    ('svc_platform_api',true,false,true), ('reporting_ro',true,false,false),
    ('svc_console_bff',false,false,false), ('svc_auth_bff',false,false,false),
    ('svc_website_bff',false,false,false)
  ) AS roles(name, can_select, can_insert, can_update) LOOP
    IF has_table_privilege(expected.name,relation,'SELECT') <> expected.can_select
       OR has_table_privilege(expected.name,relation,'INSERT') <> expected.can_insert
       OR has_table_privilege(expected.name,relation,'UPDATE, DELETE, TRUNCATE') THEN
      RAISE EXCEPTION 'N05_NOTICE_TABLE_ACL_MISMATCH role=%', expected.name;
    END IF;
    FOR col IN SELECT attname::text FROM pg_attribute WHERE attrelid=relation AND attnum>0 AND NOT attisdropped LOOP
      IF has_column_privilege(expected.name,relation,col,'SELECT') <> expected.can_select
         OR has_column_privilege(expected.name,relation,col,'INSERT') <> expected.can_insert
         OR has_column_privilege(expected.name,relation,col,'UPDATE') <> (expected.can_update AND col=ANY(changeable)) THEN
        RAISE EXCEPTION 'N05_NOTICE_COLUMN_ACL_MISMATCH role=% column=%', expected.name, col;
      END IF;
    END LOOP;
  END LOOP;
END
$verify$;
SELECT 'N05_SCHEMA_AND_ACL_OK';
ROLLBACK;
OUTBOX_SQL
elif [[ "$scope" == operator-notice-mirror-outbox ]]; then
  save rehearsal.sql < "$SCRIPT_DIR/../database/migrations/$migration"
  save verify.sql <<'MIRROR_VERIFY_SQL'
BEGIN READ ONLY;
SET LOCAL search_path = pg_catalog;
DO $verify$
DECLARE
  relation regclass := 'support.operator_mirror_outbox'::regclass;
  expected record;
  col text;
  snapshot_columns constant text[] := ARRAY['reference_id','severity','title','body','link','expires_at'];
  delivery_columns constant text[] := ARRAY['available_at','attempt_count','completed_at'];
BEGIN
  IF NOT EXISTS (SELECT FROM pg_class WHERE oid=relation AND relkind='r' AND relpersistence='p'
      AND relowner=current_user::regrole AND NOT relrowsecurity)
     OR (SELECT count(*) FROM pg_attribute WHERE attrelid=relation AND attnum>0 AND NOT attisdropped) <> 10
     OR (SELECT count(*) FROM pg_constraint WHERE conrelid=relation AND contype='c' AND convalidated) <> 2
     OR EXISTS (SELECT FROM support.operator_mirror_outbox) THEN
    RAISE EXCEPTION 'N08_MIRROR_SCHEMA_MISMATCH';
  END IF;

  IF (SELECT count(*) FROM pg_index WHERE indrelid=relation) <> 2
     OR EXISTS (SELECT FROM pg_index WHERE indrelid=relation AND (NOT indisvalid OR NOT indisready))
     OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid=relation AND contype='p'
          AND convalidated AND pg_get_constraintdef(oid)='PRIMARY KEY (reference_id)')
     OR NOT EXISTS (SELECT FROM pg_index WHERE indrelid=relation AND indisvalid AND indisready
          AND indexrelid=to_regclass('support.idx_operator_mirror_outbox_due')
          AND pg_get_indexdef(indexrelid)='CREATE INDEX idx_operator_mirror_outbox_due ON support.operator_mirror_outbox USING btree (available_at, reference_id) WHERE (completed_at IS NULL)') THEN
    RAISE EXCEPTION 'N08_MIRROR_INDEX_MISMATCH';
  END IF;

  IF EXISTS (
    SELECT FROM (
      SELECT acl.* FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl WHERE c.oid=relation
      UNION ALL
      SELECT acl.* FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) acl
        WHERE a.attrelid=relation AND a.attnum>0 AND NOT a.attisdropped
    ) grants LEFT JOIN pg_roles r ON r.oid=grants.grantee
    WHERE grants.grantee<>current_user::regrole AND (grants.is_grantable
      OR coalesce(r.rolname,'PUBLIC') NOT IN ('platform_svc','reporting_ro','svc_admin_bff','svc_console_bff','svc_platform_api'))
  ) THEN
    RAISE EXCEPTION 'N08_MIRROR_UNEXPECTED_GRANT';
  END IF;

  FOR expected IN SELECT * FROM (VALUES
    ('platform_svc',true,true,true), ('svc_platform_api',true,true,true),
    ('svc_admin_bff',false,true,false), ('svc_console_bff',false,true,false),
    ('reporting_ro',true,false,false), ('svc_auth_bff',false,false,false)
  ) AS roles(name, can_select, can_insert, can_update) LOOP
    IF ((expected.can_select OR expected.can_insert) AND NOT has_schema_privilege(expected.name,'support','USAGE'))
       OR has_table_privilege(expected.name,relation,'SELECT') <> expected.can_select
       OR has_table_privilege(expected.name,relation,'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN') THEN
      RAISE EXCEPTION 'N08_MIRROR_TABLE_ACL_MISMATCH role=%', expected.name;
    END IF;
    FOR col IN SELECT attname::text FROM pg_attribute WHERE attrelid=relation AND attnum>0 AND NOT attisdropped LOOP
      IF has_column_privilege(expected.name,relation,col,'SELECT') <> expected.can_select
         OR has_column_privilege(expected.name,relation,col,'INSERT') <> (expected.can_insert AND col=ANY(snapshot_columns))
         OR has_column_privilege(expected.name,relation,col,'UPDATE') <> (expected.can_update AND col=ANY(delivery_columns))
         OR has_column_privilege(expected.name,relation,col,'REFERENCES') THEN
        RAISE EXCEPTION 'N08_MIRROR_COLUMN_ACL_MISMATCH role=% column=%', expected.name, col;
      END IF;
    END LOOP;
  END LOOP;
END
$verify$;

-- Compare definitions and grants using stable names rather than database OIDs.
WITH target AS (SELECT 'support.operator_mirror_outbox'::regclass AS relation), catalog AS (
  SELECT jsonb_build_array('table', pg_get_userbyid(c.relowner)) AS entry
    FROM pg_class c, target WHERE c.oid=target.relation
  UNION ALL
  SELECT jsonb_build_array('column', a.attnum, a.attname, format_type(a.atttypid,a.atttypmod), a.attnotnull,
    pg_get_expr(d.adbin,d.adrelid))
    FROM pg_attribute a JOIN target ON a.attrelid=target.relation
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attnum>0 AND NOT a.attisdropped
  UNION ALL
  SELECT jsonb_build_array('constraint', c.conname,pg_get_constraintdef(c.oid))
    FROM pg_constraint c, target WHERE c.conrelid=target.relation
  UNION ALL
  SELECT jsonb_build_array('index', pg_get_indexdef(i.indexrelid)) FROM pg_index i, target WHERE i.indrelid=target.relation
), grants AS (
  SELECT NULL::name AS column_name, acl.* FROM pg_class c JOIN target ON c.oid=target.relation
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
  UNION ALL
  SELECT a.attname, acl.* FROM pg_attribute a JOIN target ON a.attrelid=target.relation
    CROSS JOIN LATERAL aclexplode(a.attacl) acl WHERE a.attnum>0 AND NOT a.attisdropped
), evidence AS (
  SELECT entry FROM catalog
  UNION ALL
  SELECT jsonb_build_array('grant',column_name,pg_get_userbyid(grantor),coalesce(r.rolname,'PUBLIC'),privilege_type,is_grantable)
    FROM grants LEFT JOIN pg_roles r ON r.oid=grants.grantee
)
SELECT 'N08_MIRROR_CATALOG=' || jsonb_agg(entry ORDER BY entry::text COLLATE "C")::text FROM evidence;
SELECT 'N08_SCHEMA_AND_ACL_OK';
ROLLBACK;
MIRROR_VERIFY_SQL
elif [[ "$scope" == workforce-avatar ]]; then
  save rehearsal.sql < "$SCRIPT_DIR/../database/migrations/$migration"
  save verify.sql <<'AVATAR_VERIFY_SQL'
BEGIN READ ONLY;
SET LOCAL search_path = pg_catalog;
DO $verify$
DECLARE
  relation regclass := 'admin.operator_avatar'::regclass;
  checked_role text;
  can_manage boolean;
  col text;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_class WHERE oid=relation AND relkind='r' AND relpersistence='p'
      AND relowner=current_user::regrole AND NOT relrowsecurity)
     OR (SELECT array_agg(attname::text ORDER BY attnum) FROM pg_attribute
           WHERE attrelid=relation AND attnum>0 AND NOT attisdropped AND attnotnull)
          IS DISTINCT FROM ARRAY['operator_id','public_id','content_type','bytes','updated_at']
     OR EXISTS (SELECT FROM admin.operator_avatar) THEN
    RAISE EXCEPTION 'N09_AVATAR_SCHEMA_MISMATCH';
  END IF;

  IF (SELECT count(*) FROM pg_index WHERE indrelid=relation) <> 2
     OR EXISTS (SELECT FROM pg_index WHERE indrelid=relation AND (NOT indisvalid OR NOT indisready))
     OR (SELECT count(*) FROM pg_constraint WHERE conrelid=relation AND contype IN ('p','u','f','c') AND convalidated) <> 5
     OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid=relation AND contype='p'
          AND convalidated AND pg_get_constraintdef(oid)='PRIMARY KEY (operator_id)')
     OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid=relation AND contype='u'
          AND convalidated AND pg_get_constraintdef(oid)='UNIQUE (public_id)')
     OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid=relation AND contype='f'
          AND convalidated AND pg_get_constraintdef(oid)=
            'FOREIGN KEY (operator_id) REFERENCES admin.operator_account(id) ON DELETE CASCADE') THEN
    RAISE EXCEPTION 'N09_AVATAR_CONSTRAINT_MISMATCH';
  END IF;

  IF EXISTS (
    SELECT FROM (
      SELECT acl.* FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl WHERE c.oid=relation
      UNION ALL
      SELECT acl.* FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) acl
        WHERE a.attrelid=relation AND a.attnum>0 AND NOT a.attisdropped
    ) grants LEFT JOIN pg_roles r ON r.oid=grants.grantee
    WHERE grants.grantee<>current_user::regrole AND (grants.is_grantable
      OR grants.grantor<>current_user::regrole
      OR coalesce(r.rolname,'PUBLIC') NOT IN ('svc_auth_bff','platform_svc'))
  ) THEN
    RAISE EXCEPTION 'N09_AVATAR_UNEXPECTED_GRANT';
  END IF;

  FOREACH checked_role IN ARRAY ARRAY['svc_auth_bff','platform_svc','reporting_ro',
      'svc_admin_bff','svc_console_bff','svc_opera_bff','svc_platform_api'] LOOP
    can_manage := checked_role IN ('svc_auth_bff','platform_svc');
    IF (can_manage AND NOT has_schema_privilege(checked_role,'admin','USAGE'))
       OR has_table_privilege(checked_role,relation,'SELECT') <> can_manage
       OR has_table_privilege(checked_role,relation,'INSERT') <> can_manage
       OR has_table_privilege(checked_role,relation,'DELETE') <> can_manage
       OR has_table_privilege(checked_role,relation,'UPDATE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN') THEN
      RAISE EXCEPTION 'N09_AVATAR_TABLE_ACL_MISMATCH role=%', checked_role;
    END IF;
    FOR col IN SELECT attname::text FROM pg_attribute WHERE attrelid=relation AND attnum>0 AND NOT attisdropped LOOP
      IF has_column_privilege(checked_role,relation,col,'SELECT') <> can_manage
         OR has_column_privilege(checked_role,relation,col,'INSERT') <> can_manage
         OR has_column_privilege(checked_role,relation,col,'UPDATE') <> (can_manage AND col<>'operator_id')
         OR has_column_privilege(checked_role,relation,col,'REFERENCES') THEN
        RAISE EXCEPTION 'N09_AVATAR_COLUMN_ACL_MISMATCH role=% column=%', checked_role, col;
      END IF;
    END LOOP;
  END LOOP;
END
$verify$;

-- Use stable names so the restore catalog and live catalog can be compared.
WITH target AS (SELECT 'admin.operator_avatar'::regclass AS relation), grants AS (
  SELECT NULL::name AS column_name, acl.* FROM pg_class c JOIN target ON c.oid=target.relation
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
  UNION ALL
  SELECT a.attname, acl.* FROM pg_attribute a JOIN target ON a.attrelid=target.relation
    CROSS JOIN LATERAL aclexplode(a.attacl) acl WHERE a.attnum>0 AND NOT a.attisdropped
), entries AS (
  SELECT jsonb_build_array('table',pg_get_userbyid(c.relowner)) AS entry
    FROM pg_class c, target WHERE c.oid=target.relation
  UNION ALL
  SELECT jsonb_build_array('column',a.attnum,a.attname,format_type(a.atttypid,a.atttypmod),
      a.attnotnull,pg_get_expr(d.adbin,d.adrelid))
    FROM pg_attribute a JOIN target ON a.attrelid=target.relation
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attnum>0 AND NOT a.attisdropped
  UNION ALL
  SELECT jsonb_build_array('constraint',c.conname,pg_get_constraintdef(c.oid))
    FROM pg_constraint c, target WHERE c.conrelid=target.relation
  UNION ALL
  SELECT jsonb_build_array('index',pg_get_indexdef(i.indexrelid))
    FROM pg_index i, target WHERE i.indrelid=target.relation
  UNION ALL
  SELECT jsonb_build_array('grant',column_name,pg_get_userbyid(grantor),
      coalesce(r.rolname,'PUBLIC'),privilege_type,is_grantable)
    FROM grants LEFT JOIN pg_roles r ON r.oid=grants.grantee
)
SELECT 'N09_AVATAR_CATALOG=' || jsonb_agg(entry ORDER BY entry::text COLLATE "C")::text FROM entries;
SELECT 'N09_SCHEMA_AND_ACL_OK';
ROLLBACK;
AVATAR_VERIFY_SQL
else
  save verify.sql <<'SQL'
BEGIN READ ONLY;
DO $$
DECLARE
  relation regclass := 'billing.subscription_cancellation_settlements'::regclass;
  item record;
  col text;
  changeable text[] := ARRAY['failure_code','notification_attempted_at','outcome','refund_id','retry_at','settled_at'];
BEGIN
  IF (SELECT count(*) FROM pg_attribute WHERE attrelid=relation AND attnum>0 AND NOT attisdropped) <> 17
     OR (SELECT count(*) FROM pg_index WHERE indrelid=relation AND indisvalid) <> 3
     OR (SELECT count(*) FROM pg_constraint WHERE conrelid=relation AND contype='f' AND convalidated
           AND confrelid IN ('billing.orders'::regclass,'billing.refunds'::regclass,'metering.subscriptions'::regclass)) <> 3
     OR EXISTS (SELECT FROM billing.subscription_cancellation_settlements) THEN
    RAISE EXCEPTION 'N05_SCHEMA_MISMATCH';
  END IF;
  FOR item IN SELECT * FROM (VALUES
    ('platform_svc',true,true,true), ('svc_admin_bff',true,true,false),
    ('svc_console_bff',true,true,false), ('svc_platform_api',true,false,true),
    ('reporting_ro',true,false,false), ('svc_auth_bff',false,false,false),
    ('svc_website_bff',false,false,false)
  ) AS expected(role_name,can_select,can_insert,can_update) LOOP
    IF has_table_privilege(item.role_name,relation,'SELECT') <> item.can_select
       OR has_table_privilege(item.role_name,relation,'INSERT') <> item.can_insert
       OR has_table_privilege(item.role_name,relation,'DELETE') OR has_table_privilege(item.role_name,relation,'UPDATE') THEN
      RAISE EXCEPTION 'N05_TABLE_ACL_MISMATCH role=%', item.role_name;
    END IF;
    FOR col IN SELECT attname::text FROM pg_attribute WHERE attrelid=relation AND attnum>0 AND NOT attisdropped LOOP
      IF has_column_privilege(item.role_name,relation,col,'UPDATE') <> (item.can_update AND col=ANY(changeable)) THEN
        RAISE EXCEPTION 'N05_COLUMN_ACL_MISMATCH role=% column=%', item.role_name, col;
      END IF;
    END LOOP;
  END LOOP;
END $$;
SELECT 'N05_SCHEMA_AND_ACL_OK';
ROLLBACK;
SQL
fi

require_target >/dev/null
health || fail 'existing services are not healthy'
printf '%s\n' "${writer_ids[@]}" | save writers.txt
stopping=yes
docker stop -t 12 "${writer_ids[@]}" >/dev/null
for writer in "${writer_ids[@]}"; do
  [[ "$(docker inspect --format '{{.State.Running}}' "$writer")" == false ]] || fail 'writer did not stop'
done
drain=
for ((i=0;i<6;i++)); do
  drain=$(require_target)
  [[ "$drain" == DRAIN=0:0:0 ]] && break
  sleep 2
done
[[ "$drain" == DRAIN=0:0:0 ]] || fail 'write connections, transactions or prepared transactions remain'
MIGRATE_QUIESCED_AT=$(date +%s)
printf '%s\nQUIESCED_AT=%s\n' "$drain" "$MIGRATE_QUIESCED_AT" | save cutover.txt
printf '%s_WRITERS_DRAINED\n' "$batch"

if ! docker run --rm --pull=never --network vxture-prod --env-file "$envfile" \
  --env 'PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=90000 -c lock_timeout=5000' \
  --env "N05_TARGET=$MIGRATE_TARGET_SHA256" --env "N05_SCOPE=$scope" \
  --mount "type=bind,src=$evidence,dst=/evidence" \
  --entrypoint sh "$image" -eu -c 'umask 077; exec timeout 120 psql "$DATABASE_URL" -X --no-password -qAt -v ON_ERROR_STOP=1 -v target="$N05_TARGET" -v scope="$N05_SCOPE" -f /evidence/backup.sql' \
  </dev/null 2>&1 | save backup.log; then fail 'fresh backup failed; see private backup.log'; fi
sudo -n test -s "$evidence/platform.dump"
sudo -n test -s "$evidence/source-counts.txt"
sudo -n sha256sum "$evidence/platform.dump" | save platform.dump.sha256
sudo -n sha256sum -c "$evidence/platform.dump.sha256" >/dev/null
MIGRATE_BACKUP_SHA256=$(sudo -n awk '{print $1}' "$evidence/platform.dump.sha256")

restore_id=$(docker run -d --rm --pull=never --network none --cpus 1.5 --memory 768m \
  --name "vx-${batch,,}-restore-$N05_RUN_ID" --label "vx.n05.cutover=$N05_RUN_ID" \
  --env "POSTGRES_DB=$database" --env POSTGRES_HOST_AUTH_METHOD=trust \
  --mount "type=bind,src=$evidence,dst=/evidence,readonly" "$image")
[[ "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$restore_id")" == none ]]
[[ -z "$(docker port "$restore_id")" ]]
for ((i=0;i<40;i++)); do docker exec "$restore_id" pg_isready -q -h 127.0.0.1 -U postgres -d "$database" && break; sleep 1; done
docker exec "$restore_id" pg_isready -q -h 127.0.0.1 -U postgres -d "$database"
restore_psql() { docker exec "$restore_id" timeout 45 psql -U postgres -d "$database" -X -qAt -v ON_ERROR_STOP=1 "$@"; }
if ! {
  restore_psql -f /evidence/roles.sql &&
  docker exec "$restore_id" timeout 135 pg_restore -U postgres -d "$database" \
    --no-password --exit-on-error --single-transaction /evidence/platform.dump
} 2>&1 | save restore.log; then fail 'fresh restore failed; see private restore.log'; fi
restore_psql -f /evidence/count.sql | save restored-counts.txt
sudo -n cmp -s "$evidence/source-counts.txt" "$evidence/restored-counts.txt" || fail 'restored counts differ'
if [[ "$scope" == bounded-payment-and-rollup-roles ]]; then
  # Compare the live grant delta with the reviewed SQL replay on the restored snapshot.
  if ! { restore_psql -f /evidence/rehearsal.sql && restore_psql -f /evidence/verify.sql; } 2>&1 | save rehearsal.log; then
    fail 'role migration rehearsal failed; see private rehearsal.log'
  fi
  restore_psql -f /evidence/acl.sql | grep '^bounded|' | save expected-role-grants.txt
  sudo -n grep -q '"svc_billing_settlement"' "$evidence/expected-role-grants.txt"
  sudo -n grep -q '"svc_usage_rollup"' "$evidence/expected-role-grants.txt"
  sudo -n test -s "$evidence/source-acl.txt"
  sudo -n cat "$evidence/expected-role-grants.txt" "$evidence/source-acl.txt" | save expected-acl.txt
elif [[ "$scope" == auth-operations-role-boundary ]]; then
  sudo -n grep -q '^remove|' "$evidence/source-auth-acl.txt" || fail 'no Auth grants to contract'
  sudo -n grep '^keep|' "$evidence/source-auth-acl.txt" | save expected-acl.txt
  restore_psql -f /evidence/auth-owner.sql -f /evidence/auth-acl.sql | save restored-auth-acl.txt
  sudo -n cmp -s "$evidence/source-auth-acl.txt" "$evidence/restored-auth-acl.txt" || fail 'restored ACL differs from source'
  if ! {
    restore_psql -f /evidence/auth-owner.sql -f /evidence/rehearsal.sql -f /evidence/verify.sql
  } 2>&1 | save rehearsal.log; then fail 'Auth ACL migration rehearsal failed'; fi
  restore_psql -f /evidence/auth-owner.sql -f /evidence/auth-acl.sql | save rehearsal-auth-acl.txt
  sudo -n cmp -s "$evidence/expected-acl.txt" "$evidence/rehearsal-auth-acl.txt" || fail 'unexpected rehearsal ACL change'
  if ! {
    restore_psql -f /evidence/auth-owner.sql -f /evidence/auth-rollback.sql
  } 2>&1 | save auth-rollback.log; then fail 'Auth ACL rollback rehearsal failed'; fi
  restore_psql -f /evidence/auth-owner.sql -f /evidence/auth-acl.sql | save rollback-auth-acl.txt
  sudo -n cmp -s "$evidence/source-auth-acl.txt" "$evidence/rollback-auth-acl.txt" || fail 'rollback did not restore the original grants'
  printf '%s_AUTH_ACL_ROLLBACK_REHEARSED\n' "$batch"
elif [[ "$scope" == usage-rollup-heartbeat ]]; then
  restore_psql -f /evidence/rollup-heartbeats.sql | save restored-rollup-heartbeats.txt
  sudo -n cmp -s "$evidence/source-rollup-heartbeats.txt" "$evidence/restored-rollup-heartbeats.txt" ||
    fail 'restored job heartbeats differ from source'
  if ! {
    restore_psql -f /evidence/rollup-owner.sql -f /evidence/rehearsal.sql -f /evidence/verify.sql
  } 2>&1 | save rehearsal.log; then fail 'usage rollup migration rehearsal failed'; fi
  restore_psql -f /evidence/rollup-heartbeats.sql | save rehearsed-rollup-heartbeats.txt
  sudo -n cmp -s "$evidence/source-rollup-heartbeats.txt" "$evidence/rehearsed-rollup-heartbeats.txt" ||
    fail 'migration rehearsal changed existing job heartbeats'
  restore_psql -f /evidence/rollup-routines.sql | save rehearsed-rollup-routines.txt
elif [[ "$scope" == operator-notice-mirror-outbox ]]; then
  if ! {
    restore_psql -f /evidence/mirror-owner.sql -f /evidence/rehearsal.sql -f /evidence/verify.sql
  } 2>&1 | save rehearsal.log; then fail 'operator notice mirror migration rehearsal failed'; fi
  sudo -n grep -Fxq 'N08_SCHEMA_AND_ACL_OK' "$evidence/rehearsal.log"
  sudo -n grep '^N08_MIRROR_CATALOG=' "$evidence/rehearsal.log" | save rehearsed-mirror-catalog.txt
  restore_psql -f /evidence/count.sql | awk -v added="$added_relation" '$0 != (added "|0")' | save rehearsed-counts.txt
  sudo -n cmp -s "$evidence/source-counts.txt" "$evidence/rehearsed-counts.txt" ||
    fail 'notice mirror rehearsal changed existing table counts'
elif [[ "$scope" == workforce-avatar ]]; then
  if ! {
    restore_psql -f /evidence/avatar-owner.sql -f /evidence/rehearsal.sql -f /evidence/verify.sql
  } 2>&1 | save rehearsal.log; then fail 'workforce avatar migration rehearsal failed'; fi
  sudo -n grep -Fxq 'N09_SCHEMA_AND_ACL_OK' "$evidence/rehearsal.log"
  sudo -n grep '^N09_AVATAR_CATALOG=' "$evidence/rehearsal.log" | save rehearsed-avatar-catalog.txt
  restore_psql -f /evidence/count.sql | awk -v added="$added_relation" '$0 != (added "|0")' | save rehearsed-counts.txt
  sudo -n cmp -s "$evidence/source-counts.txt" "$evidence/rehearsed-counts.txt" ||
    fail 'workforce avatar rehearsal changed existing table counts'
fi
printf 'BACKUP_SHA256=%s\n' "$MIGRATE_BACKUP_SHA256" | save restore-receipt.txt
printf '%s_RESTORE_VERIFIED_TABLES=%s\n' "$batch" "$(sudo -n awk 'END {print NR}' "$evidence/restored-counts.txt")"

# ===========================================================================
# Reuse the guarded migration entry and verify before restoring service.
# ===========================================================================
[[ "$(require_target)" == DRAIN=0:0:0 ]] || fail 'write connections returned during restore'
export CONFIRM_MIGRATE=yes MIGRATE_QUIESCED_AT MIGRATE_BACKUP_SHA256
export MIGRATE_WRITES_STOPPED=yes MIGRATE_RESTORE_VERIFIED=yes
export MIGRATE_CUTOVER_EVIDENCE="$cutover-$N05_RUN_ID.cutover"
export MIGRATE_RESTORE_EVIDENCE="$cutover-$N05_RUN_ID.restore-receipt"
if ! bash "$SCRIPT_DIR/28d-apply-migrations.sh" 2>&1 | save migration.log; then fail 'migration did not complete; see private migration.log'; fi
sudo -n grep -Fxq "MIGRATION_DONE=$migration" "$evidence/migration.log"
sudo -n grep -Fxq "MIGRATION_CHANNEL_COMPLETE=$MIGRATE_PLAN_SHA256" "$evidence/migration.log"
sudo -n cat "$evidence/verify.sql" | production_sql 2>&1 | save verification.log
sudo -n grep -Fxq "${batch}_SCHEMA_AND_ACL_OK" "$evidence/verification.log"
if [[ "$scope" == bounded-payment-and-rollup-roles ]]; then
  sudo -n cat "$evidence/acl.sql" | production_sql | save after-acl.txt
  sudo -n cmp -s "$evidence/expected-acl.txt" "$evidence/after-acl.txt" || fail 'dedicated or existing grants differ from the reviewed replay'
elif [[ "$scope" == auth-operations-role-boundary ]]; then
  sudo -n cat "$evidence/auth-acl.sql" | production_sql | save after-acl.txt
  sudo -n cmp -s "$evidence/expected-acl.txt" "$evidence/after-acl.txt" || fail 'Auth ACL differs from the reviewed replay'
elif [[ "$scope" == usage-rollup-heartbeat ]]; then
  sudo -n cat "$evidence/rollup-routines.sql" | production_sql | save installed-rollup-routines.txt
  sudo -n cmp -s "$evidence/rehearsed-rollup-routines.txt" "$evidence/installed-rollup-routines.txt" ||
    fail 'production routines differ from the reviewed replay'
  sudo -n cat "$evidence/rollup-heartbeats.sql" | production_sql | save after-rollup-heartbeats.txt
  sudo -n cmp -s "$evidence/source-rollup-heartbeats.txt" "$evidence/after-rollup-heartbeats.txt" ||
    fail 'production migration changed existing job heartbeats'
elif [[ "$scope" == operator-notice-mirror-outbox ]]; then
  sudo -n grep '^N08_MIRROR_CATALOG=' "$evidence/verification.log" | save installed-mirror-catalog.txt
  sudo -n cmp -s "$evidence/rehearsed-mirror-catalog.txt" "$evidence/installed-mirror-catalog.txt" ||
    fail 'production notice mirror catalog differs from the reviewed replay'
elif [[ "$scope" == workforce-avatar ]]; then
  sudo -n grep '^N09_AVATAR_CATALOG=' "$evidence/verification.log" | save installed-avatar-catalog.txt
  sudo -n cmp -s "$evidence/rehearsed-avatar-catalog.txt" "$evidence/installed-avatar-catalog.txt" ||
    fail 'production workforce avatar catalog differs from the reviewed replay'
fi
sudo -n cat "$evidence/count.sql" | production_sql 2>&1 |
  awk -v added="$added_relation" '!/^NOTICE:/ && (!length(added) || $0 != (added "|0"))' | save after-counts.txt
sudo -n cmp -s "$evidence/source-counts.txt" "$evidence/after-counts.txt" || fail 'existing table counts changed'
printf '%s_MIGRATION_VERIFIED\n' "$batch"
