#!/usr/bin/env bash
# Exercise the N05 host orchestration with a bounded Docker double.
# @package @vxture/repo
# @layer Infrastructure
# @category test
# @author AI-Generated
# @date 2026-12-16
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
T=$(mktemp -d "${TMPDIR:-/tmp}/vx-n05-test.XXXXXXXX")
cleanup() { [[ "$T" == "${TMPDIR:-/tmp}/vx-n05-test."* && -d "$T" && ! -L "$T" ]] && rm -rf -- "$T"; }
trap 'result=$?; if ((result)); then cat "$T/output" "$T/events" 2>/dev/null || true; fi; cleanup' EXIT
mkdir -p "$T"/{bin,backups,runtime/secrets,deploy/database/{ddl,migrations,verify},deploy/scripts/lib}
cp "$ROOT/scripts/"28{d-apply-migrations,e-n05-cutover}.sh "$T/deploy/scripts/"
cp "$ROOT/scripts/lib/migration-plan.sh" "$T/deploy/scripts/lib/"
cp "$ROOT/database/verify/migration-cutover-preflight.sql" "$T/deploy/database/verify/"
printf 'SELECT 1;\n' > "$T/deploy/database/ddl/98_column_locks.sql"
printf 'SELECT 1;\n' > "$T/deploy/database/migrations/2026-12-16-subscription-cancellation-settlement.sql"
printf 'SELECT 2;\n' > "$T/deploy/database/migrations/2026-12-17-other.sql"
printf 'SELECT 3;\n' > "$T/deploy/database/migrations/2026-12-17-operator-subscription-renewal-idempotency.sql"
printf 'SELECT 4;\n' > "$T/deploy/database/migrations/2026-12-17-subscription-operator-notice-outbox.sql"
cp "$ROOT/database/migrations/"2027-01-{16-bounded-payment-and-rollup-roles,17-auth-operations-role-boundary}.sql "$T/deploy/database/migrations/"
cp "$ROOT/database/migrations/2027-01-19-operator-notice-mirror-outbox.sql" "$T/deploy/database/migrations/"
printf 'DATABASE_URL=fixture-secret-never-print\n' > "$T/runtime/secrets/platform.env"

# ===========================================================================
# Model only the effects needed to test phase order and failure recovery.
# ===========================================================================
cat > "$T/bin/sudo" <<'SH'
#!/usr/bin/env bash
set -eu
[[ "$1" == -n ]]
shift
exec "$@"
SH
cat > "$T/bin/docker" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
event() { printf '%s\n' "$1" >> "$FIXTURE/events"; }
source_counts() {
  printf 'billing.orders|5\n'
  if [[ "$N05_CUTOVER_SCOPE" != cancellation-settlement ]]; then
    printf 'billing.subscription_cancellation_settlements|0\n'
  fi
}
role_grants() {
  printf 'bounded|"svc_billing_settlement"\nbounded|"svc_usage_rollup"\n'
}
existing_grants() {
  printf 'existing|platform_svc\n'
}
auth_grants() {
  printf 'keep|platform_svc\n'
  if [[ "${1:-}" == original ]]; then printf 'remove|svc_auth_bff\n'; fi
}
id=$(printf 'a%.0s' {1..64})
second=$(printf 'b%.0s' {1..64})
rollup_id=$(printf 'c%.0s' {1..64})
case "$1 $2" in
  'image inspect') printf 'sha256:%s\n' "$id"; exit ;;
  'inspect --format')
    if [[ "$3" == *HostConfig.NetworkMode* ]]; then echo none; exit; fi
    if [[ "$3" == *Config.Labels* ]]; then echo "$N05_RUN_ID"; exit; fi
    state=true; [[ ! -e "$FIXTURE/stopped" ]] || state=false
    if [[ "$3" == '{{.State.Running}}' ]]; then
      if [[ "$4" == "$rollup_id" ]]; then
        state=true; [[ ! -e "$FIXTURE/rollup-stopped" ]] || state=false
      fi
      echo "$state"
      exit
    fi
    if [[ "$3" != *'index .State "Health"'* ]]; then
      printf 'template: map has no entry for key "Health"\n' >&2
      exit 1
    fi
    writer_number=0
    for container in "${@:4}"; do
      writer_number=$((writer_number + 1))
      status=healthy
      if [[ "$writer_number" == 9 || "$container" == "$rollup_id" ]]; then
        status=none
      elif [[ "$writer_number" == 1 && "${FAIL_PHASE:-}" == unhealthy ]]; then
        status=unhealthy
      fi
      printf '%s %s %s\n' "$container" "$state" "$status"
    done
    exit ;;
  'stop -t')
    if [[ "$3" == 2 ]]; then event sandbox-stopped; exit; fi
    event stop-writers
    : > "$FIXTURE/stopped"
    if [[ " $* " == *" $rollup_id "* ]]; then
      event stop-rollup-worker
      : > "$FIXTURE/rollup-stopped"
    fi
    [[ "${FAIL_PHASE:-}" != stop ]]
    exit ;;
esac
case "$1" in
  ps)
    [[ "$*" == 'ps --filter name=^/vx-platform-usage-rollup-worker$ --format {{.Names}}' ]]
    if [[ "${ROLLUP_RUNNING:-}" == yes ]]; then
      printf 'vx-platform-usage-rollup-worker\n'
    fi
    ;;
  inspect)
    if [[ "$2" == vx-platform-usage-rollup-worker ]]; then
      [[ "${ROLLUP_RUNNING:-}" == yes && "$4" == *Id* ]]
      printf 'true %s\n' "$rollup_id"
    elif [[ "$2" == "$rollup_id" ]]; then
      if [[ -e "$FIXTURE/rollup-stopped" ]]; then echo false; else echo true; fi
    elif [[ "$4" == *Id* ]]; then printf 'true %s\n' "$id"
    elif [[ -e "$FIXTURE/stopped" ]]; then echo false
    else echo true; fi ;;
  start)
    if [[ "$2" == "$rollup_id" ]]; then
      [[ -e "$FIXTURE/rollup-stopped" ]]
      event restart-rollup-worker
      rm -f -- "$FIXTURE/rollup-stopped"
    else
      event restart-writer
      rm -f -- "$FIXTURE/stopped"
    fi
    ;;
  port) : ;;
  exec)
    case "$*" in
      *'pg_isready'*) : ;;
      *'pg_restore'*) event restore; [[ "${FAIL_PHASE:-}" != restore ]] ;;
      *'/evidence/roles.sql'*) : ;;
      *'/evidence/count.sql'*)
        source_counts
        if [[ -e "$FIXTURE/mirror-rehearsed" ]]; then
          rows=0; [[ "${FAIL_PHASE:-}" != rehearsal-count ]] || rows=1
          printf 'support.operator_mirror_outbox|%s\n' "$rows"
        fi
        ;;
      *'/evidence/rehearsal.sql'*)
        event rehearsal
        [[ "${FAIL_PHASE:-}" != rehearsal ]]
        if [[ "$N05_CUTOVER_SCOPE" == auth-operations-role-boundary ]]; then
          : > "$FIXTURE/auth-narrowed"
        elif [[ "$N05_CUTOVER_SCOPE" == operator-notice-mirror-outbox ]]; then
          [[ "$*" == *'/evidence/mirror-owner.sql'* && "$*" == *'/evidence/verify.sql'* ]]
          : > "$FIXTURE/mirror-rehearsed"
          printf 'N08_MIRROR_CATALOG=["fixture"]\nN08_SCHEMA_AND_ACL_OK\n'
        fi
        ;;
      *'/evidence/auth-rollback.sql'*)
        event auth-rollback-rehearsal
        [[ "${FAIL_PHASE:-}" != auth-rollback ]]
        rm -f -- "$FIXTURE/auth-narrowed"
        ;;
      *'/evidence/auth-acl.sql'*)
        if [[ -e "$FIXTURE/auth-narrowed" ]]; then auth_grants
        else auth_grants original; fi
        ;;
      *'/evidence/verify.sql'*) : ;;
      *'/evidence/acl.sql'*) role_grants; existing_grants ;;
      *) exit 90 ;;
    esac ;;
  run)
    case "$*" in
      *'/evidence/backup.sql'*)
        event backup
        [[ "${FAIL_PHASE:-}" != backup ]]
        mount_pattern='src=([^,]+),dst=/evidence'
        [[ "$*" =~ $mount_pattern ]]
        dest="${BASH_REMATCH[1]}"
        grep -Fxq '\i /evidence/target.sql' "$dest/backup.sql"
        [[ "$*" == *"N05_SCOPE=${N05_CUTOVER_SCOPE}"* ]]
        for item in platform.dump roles.sql; do printf 'fixture\n' > "$dest/$item"; done
        source_counts > "$dest/source-counts.txt"
        if [[ "$N05_CUTOVER_SCOPE" == bounded-payment-and-rollup-roles ]]; then
          grep -Fxq '  \i /evidence/acl.sql' "$dest/backup.sql"
          cmp -s "$dest/rehearsal.sql" "$FIXTURE/deploy/database/migrations/$FIXTURE_MIGRATION"
          existing_grants > "$dest/source-acl.txt"
        elif [[ "$N05_CUTOVER_SCOPE" == auth-operations-role-boundary ]]; then
          grep -Fq "AS capture_auth_acl" "$dest/backup.sql"
          cmp -s "$dest/rehearsal.sql" "$FIXTURE/deploy/database/migrations/$FIXTURE_MIGRATION"
          auth_grants original > "$dest/source-auth-acl.txt"
        elif [[ "$N05_CUTOVER_SCOPE" == operator-notice-mirror-outbox ]]; then
          grep -Fxq '\o /evidence/mirror-owner.sql' <(sed 's/^[[:space:]]*//' "$dest/backup.sql")
          cmp -s "$dest/rehearsal.sql" "$FIXTURE/deploy/database/migrations/$FIXTURE_MIGRATION"
        fi
        ;;
      *'--network none'*)
        event sandbox-started
        echo "$second"
        ;;
      *'dst=/migrations'*|*':/migrations:ro'*)
        event migrate
        [[ -e "$FIXTURE/stopped" ]]
        [[ "${MIGRATE_RESTORE_VERIFIED}" == yes ]]
        [[ "${MIGRATE_BACKUP_SHA256}" =~ ^[a-f0-9]{64}$ ]]
        if [[ "$N05_CUTOVER_SCOPE" == bounded-payment-and-rollup-roles ]]; then
          grep -Fxq rehearsal "$FIXTURE/events"
          [[ "$MIGRATE_RESTORE_EVIDENCE" == "n08-cutover-$N05_RUN_ID.restore-receipt" ]]
        elif [[ "$N05_CUTOVER_SCOPE" == auth-operations-role-boundary ]]; then
          grep -Fxq auth-rollback-rehearsal "$FIXTURE/events"
        elif [[ "$N05_CUTOVER_SCOPE" == operator-notice-mirror-outbox ]]; then
          [[ -e "$FIXTURE/mirror-rehearsed" ]]
          [[ "$MIGRATE_RESTORE_EVIDENCE" == "n08-cutover-$N05_RUN_ID.restore-receipt" ]]
        fi
        sql=$(cat)
        [[ "$(grep '^\\i /migrations/' <<<"$sql")" == "\\i /migrations/$FIXTURE_MIGRATION" ]] || exit 91
        case "${FAIL_PHASE:-}" in
          migration) exit 82 ;;
          signal) sleep 2 ;;
        esac
        grep '^\\echo MIGRATION_\(DONE\|CHANNEL_COMPLETE\)=' <<<"$sql" | sed 's/^\\echo //'
        ;;
      *)
        sql=$(cat)
        case "$sql" in
          *"'DRAIN='"*)
            event target-probe
            grep -Fxq '\i /target.sql' <<<"$sql"
            [[ "$*" == *"N05_SCOPE=${N05_CUTOVER_SCOPE}"* ]]
            [[ "${FAIL_PHASE:-}" != target ]]
            if [[ ! -e "$FIXTURE/stopped" ]] || [[ "${FAIL_PHASE:-}" == drain ]]; then echo DRAIN=9:0:0
            else echo DRAIN=0:0:0; fi
            ;;
          *'N08_SCHEMA_AND_ACL_OK'*)
            event verify
            if [[ "$N05_CUTOVER_SCOPE" == auth-operations-role-boundary ]]; then
              grep -Fq N08_AUTH_OUT_OF_SCOPE_WRITE <<<"$sql"
            elif [[ "$N05_CUTOVER_SCOPE" == operator-notice-mirror-outbox ]]; then
              grep -Fq N08_MIRROR_COLUMN_ACL_MISMATCH <<<"$sql"
              if [[ "${FAIL_PHASE:-}" == catalog ]]; then
                printf 'N08_MIRROR_CATALOG=["unexpected"]\n'
              else
                printf 'N08_MIRROR_CATALOG=["fixture"]\n'
              fi
            else
              grep -Fq 'N08_ROLE_ATTRIBUTES_OR_MEMBERSHIPS_MISMATCH' <<<"$sql"
            fi
            [[ "${FAIL_PHASE:-}" != verify ]]
            echo N08_SCHEMA_AND_ACL_OK
            ;;
          *'column_targets(relation, name) AS ('*)
            auth_grants
            if [[ "${FAIL_PHASE:-}" == auth-acl ]]; then echo 'keep|unexpected_grant'; fi
            ;;
          *'WITH grants AS ('*)
            role_grants
            if [[ "${FAIL_PHASE:-}" == acl ]]; then echo 'bounded|unexpected_grant'; fi
            if [[ "${FAIL_PHASE:-}" != existing-acl ]]; then existing_grants; fi
            ;;
          *'N05_SCHEMA_AND_ACL_OK'*)
            event verify
            if [[ "$N05_CUTOVER_SCOPE" == operator-renewal ]]; then
              grep -Fq 'N05_RENEWAL_SCHEMA_MISMATCH' <<<"$sql"
            elif [[ "$N05_CUTOVER_SCOPE" == operator-notice-outbox ]]; then
              grep -Fq 'N05_NOTICE_SCHEMA_MISMATCH' <<<"$sql"
              grep -Fq 'N05_NOTICE_COLUMN_ACL_MISMATCH' <<<"$sql"
            fi
            [[ "${FAIL_PHASE:-}" != verify ]]
            echo N05_SCHEMA_AND_ACL_OK
            ;;
          *'count(*) FROM ONLY'*)
            source_counts
            if [[ "$N05_CUTOVER_SCOPE" == cancellation-settlement ]]; then
              printf 'billing.subscription_cancellation_settlements|0\n'
            elif [[ "$N05_CUTOVER_SCOPE" == operator-notice-outbox ]]; then
              rows=0; [[ "${FAIL_PHASE:-}" != count ]] || rows=1
              printf 'metering.operator_subscription_notices|%s\n' "$rows"
            elif [[ "$N05_CUTOVER_SCOPE" == operator-notice-mirror-outbox ]]; then
              rows=0; [[ "${FAIL_PHASE:-}" != count ]] || rows=1
              printf 'support.operator_mirror_outbox|%s\n' "$rows"
            elif [[ "${FAIL_PHASE:-}" == count ]]; then
              printf 'metering.subscription_histories|1\n'
            fi
            ;;
          *) exit 92 ;;
        esac ;;
    esac ;;
  *) exit 93 ;;
esac
SH
cat > "$T/bin/sleep" <<'SH'
#!/usr/bin/env bash
[[ "$1" != 2 || "${FAIL_PHASE:-}" == signal ]] || exit 0
exec /bin/sleep 0.2
SH
chmod +x "$T/bin/"*
export PATH="$T/bin:$PATH" RUNTIME_DIR="$T/runtime" FIXTURE="$T"
export MIGRATE_TARGET_SHA256="$(printf 'a%.0s' {1..64})"
export MIGRATE_TIMEOUT_SECONDS=60 MIGRATE_RUN_TIMEOUT_SECONDS=180
export N05_CUTOVER_SCOPE=cancellation-settlement
export FIXTURE_MIGRATION=2026-12-16-subscription-cancellation-settlement.sql
export MIGRATE_PLAN_SHA256
plan_hash() {
  MIGRATE_FROM="$FIXTURE_MIGRATION" MIGRATE_UNTIL="$FIXTURE_MIGRATION" \
    bash "$T/deploy/scripts/28d-apply-migrations.sh" --plan | sed -n 's/^MIGRATION_PLAN_SHA256=//p'
}
MIGRATE_PLAN_SHA256=$(plan_hash)
SCRIPT="$T/deploy/scripts/28e-n05-cutover.sh"

# ===========================================================================
# Preview cannot touch Docker, and failed windows restart the old containers.
# ===========================================================================
bash "$SCRIPT" --plan | grep -Fxq 'N05_MIGRATION_FILE=2026-12-16-subscription-cancellation-settlement.sql'
env -u N05_CUTOVER_SCOPE bash "$SCRIPT" --plan
[[ ! -e "$T/events" ]]
if MIGRATE_PLAN_SHA256="$(printf '0%.0s' {1..64})" bash "$SCRIPT" --plan; then exit 1; fi
if N05_CUTOVER_SCOPE=operator-renewal bash "$SCRIPT" --plan; then exit 1; fi
if N05_CUTOVER_SCOPE=2026-12-17-other.sql bash "$SCRIPT" --plan; then exit 1; fi
[[ ! -e "$T/events" ]]
printf 'ok - offline plan rejects an unknown scope and a hash from another scope\n'

run_case() {
  local phase=$1 number=$2 batch=N05 expected_writers=10
  [[ "${ROLLUP_RUNNING:-}" != yes ]] || expected_writers=11
  case "$N05_CUTOVER_SCOPE" in
    bounded-payment-and-rollup-roles|auth-operations-role-boundary|operator-notice-mirror-outbox) batch=N08 ;;
  esac
  rm -f -- "$T/auth-narrowed" "$T/mirror-rehearsed"
  : > "$T/events"
  export N05_RUN_ID="$number-1" FAIL_PHASE="$phase"
  if bash "$SCRIPT" >"$T/output" 2>&1; then
    [[ "$phase" == success ]] || { echo "Unexpected success: $phase"; exit 1; }
  else
    [[ "$phase" != success ]] || { cat "$T/output"; exit 1; }
  fi
  [[ ! -e "$T/stopped" && ! -e "$T/rollup-stopped" ]]
  if grep -q 'fixture-secret-never-print' "$T/output"; then echo 'Secret leaked'; exit 1; fi
  reject_events() {
    if grep -Eq "$1" "$T/events"; then printf 'Unexpected event: %s\n' "$1"; return 1; fi
  }
  case "$phase" in
    target) reject_events '^(stop-writers|migrate)$' ;;
    unhealthy)
      grep -Fxq "$batch cutover failed: existing services are not healthy" "$T/output"
      reject_events '^(stop-writers|backup|migrate|restart-writer)$'
      ;;
    stop|drain|backup|restore|rehearsal|rehearsal-count|auth-rollback)
      grep -Fxq restart-writer "$T/events"
      reject_events "^migrate$" ;;
    migration|verify|count|acl|existing-acl|auth-acl|catalog)
      grep -Fxq migrate "$T/events"
      grep -Fxq restart-writer "$T/events"
      if grep -q "${batch}_MIGRATION_VERIFIED" "$T/output"; then exit 1; fi ;;
    success)
      diff -u <(printf 'stop-writers\nbackup\nrestore\nmigrate\nverify\nrestart-writer\n') \
        <(grep -E '^(stop-writers|backup|restore|migrate|verify|restart-writer)$' "$T/events")
      grep -Fxq "${batch}_MIGRATION_VERIFIED" "$T/output"
      grep -Fxq "${batch}_EXISTING_SERVICES_HEALTHY=$expected_writers" "$T/output"
      if [[ "$N05_CUTOVER_SCOPE" == operator-notice-mirror-outbox ]]; then
        cmp -s "$T/backups/n08-cutover-$N05_RUN_ID/rehearsed-mirror-catalog.txt" "$T/backups/n08-cutover-$N05_RUN_ID/installed-mirror-catalog.txt"
        diff -u <(printf 'restore\nrehearsal\nmigrate\n') <(grep -E '^(restore|rehearsal|migrate)$' "$T/events")
      elif [[ "$batch" == N08 ]]; then
        cmp -s "$T/backups/n08-cutover-$N05_RUN_ID/expected-acl.txt" "$T/backups/n08-cutover-$N05_RUN_ID/after-acl.txt"
      fi
      if [[ "$N05_CUTOVER_SCOPE" == auth-operations-role-boundary ]]; then
        grep -Fxq 'N08_AUTH_ACL_ROLLBACK_REHEARSED' "$T/output"
      fi
      ;;
  esac
  printf 'ok - %s %s window behavior\n' "$N05_CUTOVER_SCOPE" "$phase"
}
run_case target 1
run_case stop 2
run_case drain 3
run_case backup 4
run_case restore 5
run_case migration 6
run_case verify 7
run_case success 8
run_case unhealthy 10

run_interrupted() {
  local pid
  : > "$T/events"
  export N05_RUN_ID="$1-1" FAIL_PHASE=signal
  bash "$SCRIPT" >"$T/output" 2>&1 &
  pid=$!
  for ((i=0;i<200;i++)); do grep -Fxq migrate "$T/events" && break; /bin/sleep 0.05; done
  grep -Fxq migrate "$T/events"
  kill -TERM "$pid"
  if wait "$pid"; then echo 'TERM must fail the operation'; exit 1; else [[ "$?" == 143 ]]; fi
  [[ ! -e "$T/stopped" ]]
  grep -Fxq restart-writer "$T/events"
  if grep -q '_MIGRATION_VERIFIED' "$T/output"; then exit 1; fi
  printf 'ok - interrupted %s migration resumes existing services\n' "$N05_CUTOVER_SCOPE"
}
run_interrupted 9

export N05_CUTOVER_SCOPE=operator-renewal
export FIXTURE_MIGRATION=2026-12-17-operator-subscription-renewal-idempotency.sql
MIGRATE_PLAN_SHA256=$(plan_hash)
bash "$SCRIPT" --plan | grep -Fxq 'N05_MIGRATION_FILE=2026-12-17-operator-subscription-renewal-idempotency.sql'
run_case target 11
run_case restore 12
run_case migration 13
run_case verify 14
run_case success 15
run_case count 16

export N05_CUTOVER_SCOPE=operator-notice-outbox
export FIXTURE_MIGRATION=2026-12-17-subscription-operator-notice-outbox.sql
MIGRATE_PLAN_SHA256=$(plan_hash)
bash "$SCRIPT" --plan | grep -Fxq 'N05_MIGRATION_FILE=2026-12-17-subscription-operator-notice-outbox.sql'
if N05_CUTOVER_SCOPE=operator-renewal bash "$SCRIPT" --plan; then exit 1; fi
run_case target 17
run_case restore 18
run_case migration 19
run_case verify 20
run_case count 21
run_case success 22

export N05_CUTOVER_SCOPE=bounded-payment-and-rollup-roles
export FIXTURE_MIGRATION=2027-01-16-bounded-payment-and-rollup-roles.sql
legacy_hash=$MIGRATE_PLAN_SHA256
MIGRATE_PLAN_SHA256=$(plan_hash)
bash "$SCRIPT" --plan | grep -Fxq 'N08_MIGRATION_FILE=2027-01-16-bounded-payment-and-rollup-roles.sql'
if MIGRATE_PLAN_SHA256="$legacy_hash" bash "$SCRIPT" --plan; then exit 1; fi
run_case target 23
run_case unhealthy 24
run_case drain 25
run_case backup 26
run_case restore 27
run_case rehearsal 28
run_case migration 29
run_case verify 30
run_case acl 31
run_case existing-acl 32
run_case count 33
run_case success 34
run_interrupted 35

export N05_CUTOVER_SCOPE=auth-operations-role-boundary
export FIXTURE_MIGRATION=2027-01-17-auth-operations-role-boundary.sql
bounded_hash=$MIGRATE_PLAN_SHA256
MIGRATE_PLAN_SHA256=$(plan_hash)
bash "$SCRIPT" --plan | grep -Fxq 'N08_MIGRATION_FILE=2027-01-17-auth-operations-role-boundary.sql'
if MIGRATE_PLAN_SHA256="$bounded_hash" bash "$SCRIPT" --plan; then exit 1; fi
run_case target 36
run_case rehearsal 37
run_case auth-rollback 38
run_case migration 39
run_case verify 40
run_case auth-acl 41
run_case success 42
run_interrupted 43

ROLLUP_RUNNING=yes run_case success 44
diff -u <(printf 'stop-rollup-worker\nmigrate\nrestart-rollup-worker\n') \
  <(grep -E '^(stop-rollup-worker|migrate|restart-rollup-worker)$' "$T/events")
ROLLUP_RUNNING=yes run_case restore 45
diff -u <(printf 'stop-rollup-worker\nrestore\nrestart-rollup-worker\n') \
  <(grep -E '^(stop-rollup-worker|restore|restart-rollup-worker)$' "$T/events")
printf 'ok - an existing rollup worker pauses for migration and resumes even if restore fails\n'

export N05_CUTOVER_SCOPE=operator-notice-mirror-outbox
export FIXTURE_MIGRATION=2027-01-19-operator-notice-mirror-outbox.sql
auth_hash=$MIGRATE_PLAN_SHA256
MIGRATE_PLAN_SHA256=$(plan_hash)
bash "$SCRIPT" --plan | grep -Fxq 'N08_MIGRATION_FILE=2027-01-19-operator-notice-mirror-outbox.sql'
if MIGRATE_PLAN_SHA256="$auth_hash" bash "$SCRIPT" --plan; then exit 1; fi
run_case target 46
run_case restore 47
run_case rehearsal 48
run_case rehearsal-count 49
run_case migration 50
run_case verify 51
run_case catalog 52
run_case count 53
ROLLUP_RUNNING=yes run_case success 54
diff -u <(printf 'stop-rollup-worker\nmigrate\nrestart-rollup-worker\n') \
  <(grep -E '^(stop-rollup-worker|migrate|restart-rollup-worker)$' "$T/events")
