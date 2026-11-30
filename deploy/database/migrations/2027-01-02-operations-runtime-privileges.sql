-- Match clean and upgraded installations even under legacy default grants.
-- @package @vxture/platform-database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-11-30
BEGIN;
SET LOCAL lock_timeout='1s';
REVOKE ALL ON metering.operations_quota_periods,metering.operations_attempts,metering.operations_attempt_items,metering.operations_attempt_facts,metering.operations_attempt_commands,metering.operations_attempt_events,metering.operations_dispatch_outbox,metering.operations_settlements,metering.operations_cost_entries,metering.operations_cost_evidence,metering.operations_attempt_rates FROM platform_svc;
GRANT SELECT ON metering.operations_quota_periods,metering.operations_attempts,metering.operations_attempt_items,metering.operations_attempt_facts,metering.operations_attempt_events,metering.operations_settlements,metering.operations_cost_entries,metering.operations_cost_evidence,metering.operations_attempt_rates TO platform_svc;
GRANT INSERT ON metering.operations_cost_evidence TO platform_svc;
REVOKE ALL ON metering.cost_accounts,metering.cost_subjects,metering.cost_subject_account_bindings,metering.operations_quota_settings,metering.operations_quota_versions,metering.operations_cost_events,metering.operations_cost_commands,metering.operations_cost_cursor_key,metering.operations_executions,metering.operations_quota_periods,metering.operations_attempts,metering.operations_attempt_items,metering.operations_attempt_facts,metering.operations_attempt_commands,metering.operations_attempt_events,metering.operations_dispatch_outbox,metering.operations_settlements,metering.operations_cost_entries,metering.operations_cost_evidence,metering.operations_attempt_rates,metering.operations_evidence_reviews,admin.operations_execution_commands,admin.operations_execution_events,admin.operations_execution_profiles,admin.operations_provider_profiles,admin.operations_task_grants FROM reporting_ro;

-- Parent validation may leave inherited child CHECKs unvalidated on PostgreSQL.
DO $$ DECLARE item record; BEGIN
  FOR item IN SELECT n.nspname,c.relname,k.conname FROM pg_constraint k
    JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='metering' AND k.conname='chk_usage_cost_identity' AND NOT k.convalidated
    ORDER BY (c.relkind='p'),c.relname
  LOOP
    EXECUTE format('ALTER TABLE %I.%I VALIDATE CONSTRAINT %I',item.nspname,item.relname,item.conname);
  END LOOP;
END $$;
COMMIT;
