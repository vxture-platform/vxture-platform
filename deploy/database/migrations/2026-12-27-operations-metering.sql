-- Operations attempts use the existing quota pool and settled usage ledger.
-- @package @vxture/platform-database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-11-30
BEGIN;
SET LOCAL lock_timeout='1s';
ALTER TABLE metering.usage_events ADD COLUMN IF NOT EXISTS cost_subject_id uuid REFERENCES metering.cost_subjects(id);
ALTER TABLE metering.usage_events ADD COLUMN IF NOT EXISTS amount_scale smallint NOT NULL DEFAULT 0;
ALTER TABLE metering.usage_events ALTER COLUMN workspace_id DROP NOT NULL;
DO $$ BEGIN
 ALTER TABLE metering.usage_events ADD CONSTRAINT chk_usage_cost_identity CHECK(
  (workspace_id IS NOT NULL AND cost_subject_id IS NULL AND amount_scale=0)
  OR (workspace_id IS NULL AND cost_subject_id IS NOT NULL AND amount_scale IN (0,6))) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS metering.operations_quota_periods (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 setting_id uuid NOT NULL REFERENCES metering.operations_quota_settings(id),
 pool_id uuid NOT NULL UNIQUE REFERENCES metering.quota_pools(id),
 period_start timestamptz NOT NULL,
 period_end timestamptz,
 reserved bigint NOT NULL DEFAULT 0 CHECK(reserved>=0),
 config_revision bigint NOT NULL CHECK(config_revision>0),
 UNIQUE(setting_id,period_start),
 CHECK(period_end IS NULL OR period_end>period_start)
);
CREATE TABLE IF NOT EXISTS metering.operations_attempts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 execution_id uuid NOT NULL REFERENCES metering.operations_executions(id),
 reporter varchar(64) NOT NULL,
 call_id varchar(128) NOT NULL,
 attempt_index integer NOT NULL CHECK(attempt_index BETWEEN 0 AND 65535),
 capability_ref varchar(128) NOT NULL,
 estimate_version varchar(128) NOT NULL,
 account_binding_id uuid NOT NULL REFERENCES metering.cost_subject_account_bindings(id),
 state varchar(16) NOT NULL DEFAULT 'held' CHECK(state IN ('held','dispatched','unknown','settled','released')),
 revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
 expires_at timestamptz NOT NULL DEFAULT now()+interval '15 minutes',
 dispatched_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(execution_id,reporter,call_id,attempt_index)
);
CREATE TABLE IF NOT EXISTS metering.operations_attempt_items (
 attempt_id uuid NOT NULL REFERENCES metering.operations_attempts(id),
 period_id uuid NOT NULL REFERENCES metering.operations_quota_periods(id),
 metric_key varchar(64) NOT NULL,
 authorized_max bigint NOT NULL CHECK(authorized_max>0),
 PRIMARY KEY(attempt_id,metric_key)
);
CREATE TABLE IF NOT EXISTS metering.operations_attempt_facts (
 source_event_id uuid PRIMARY KEY,
 attempt_id uuid NOT NULL UNIQUE REFERENCES metering.operations_attempts(id),
 fact_hash varchar(64) NOT NULL,
 fact jsonb NOT NULL,
 occurred_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS metering.operations_attempt_commands (
 reporter varchar(64) NOT NULL,
 resource varchar(256) NOT NULL,
 idempotency_key varchar(128) NOT NULL,
 request_hash varchar(64) NOT NULL,
 response jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(reporter,resource,idempotency_key)
);
CREATE TABLE IF NOT EXISTS metering.operations_attempt_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 attempt_id uuid NOT NULL REFERENCES metering.operations_attempts(id),
 revision bigint NOT NULL,
 action varchar(32) NOT NULL,
 snapshot jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(attempt_id,revision)
);
CREATE TABLE IF NOT EXISTS metering.operations_dispatch_outbox (
 attempt_id uuid PRIMARY KEY REFERENCES metering.operations_attempts(id),
 event_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
 payload jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS metering.operations_settlements (
 attempt_id uuid NOT NULL REFERENCES metering.operations_attempts(id),
 metric_key varchar(64) NOT NULL,
 usage_event_id uuid NOT NULL,
 usage_event_created_at timestamptz NOT NULL,
 PRIMARY KEY(attempt_id,metric_key),
 FOREIGN KEY(usage_event_id,usage_event_created_at) REFERENCES metering.usage_events(id,created_at)
);
CREATE TABLE IF NOT EXISTS metering.operations_cost_entries (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 attempt_id uuid NOT NULL REFERENCES metering.operations_attempts(id),
 source_event_id uuid NOT NULL UNIQUE,
 kind varchar(32) NOT NULL CHECK(kind IN ('billing_resolution','supplier_confirmation','supplier_adjustment')),
 currency varchar(3) NOT NULL CHECK(currency ~ '^[A-Z]{3}$'),
 amount numeric(24,6) NOT NULL CHECK(amount>=0),
 signed_delta numeric(24,6) NOT NULL,
 adjusts_entry_id uuid REFERENCES metering.operations_cost_entries(id),
 receipt_ref varchar(128) NOT NULL,
 evidence_hash varchar(64) NOT NULL,
 occurred_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
-- Monetary evidence is independently verified and pinned; arbitrary amounts are refused.
CREATE TABLE IF NOT EXISTS metering.operations_cost_evidence (
 receipt_ref varchar(128) PRIMARY KEY,
 reporter varchar(64) NOT NULL,
 attempt_id uuid NOT NULL REFERENCES metering.operations_attempts(id),
 billing_status varchar(16) NOT NULL CHECK(billing_status IN ('charged','not_charged')),
 currency varchar(3) NOT NULL,
 amount numeric(24,6) NOT NULL CHECK(amount>=0),
 verified_by uuid NOT NULL,
 verified_at timestamptz NOT NULL DEFAULT now()
);
DO $$ DECLARE tab text; BEGIN
 FOREACH tab IN ARRAY ARRAY['operations_attempt_items','operations_attempt_facts','operations_attempt_commands','operations_attempt_events','operations_dispatch_outbox','operations_settlements','operations_cost_entries','operations_cost_evidence'] LOOP
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid=('metering.'||tab)::regclass AND tgname='trg_operations_metering_history') THEN
   EXECUTE format('CREATE TRIGGER trg_operations_metering_history BEFORE UPDATE OR DELETE ON metering.%I FOR EACH ROW EXECUTE FUNCTION admin.guard_operations_execution_history()',tab);
  END IF;
 END LOOP;
END $$;

REVOKE ALL ON metering.operations_quota_periods,metering.operations_attempts,metering.operations_attempt_items,metering.operations_attempt_facts,metering.operations_attempt_commands,metering.operations_attempt_events,metering.operations_dispatch_outbox,metering.operations_settlements,metering.operations_cost_entries,metering.operations_cost_evidence FROM PUBLIC,svc_console_bff,svc_admin_bff,svc_auth_bff,svc_platform_api;
GRANT SELECT,INSERT ON metering.operations_quota_periods,metering.operations_attempts,metering.operations_attempt_items,metering.operations_attempt_facts,metering.operations_attempt_commands,metering.operations_attempt_events,metering.operations_dispatch_outbox,metering.operations_settlements,metering.operations_cost_entries TO svc_platform_api;
GRANT UPDATE(reserved,config_revision) ON metering.operations_quota_periods TO svc_platform_api;
GRANT UPDATE(state,revision,dispatched_at) ON metering.operations_attempts TO svc_platform_api;
GRANT SELECT ON metering.cost_subjects,metering.cost_accounts,metering.cost_subject_account_bindings,metering.operations_quota_settings,metering.operations_quota_versions,metering.operations_executions,metering.operations_cost_evidence TO svc_platform_api;
GRANT SELECT ON metering.operations_quota_periods,metering.operations_attempts,metering.operations_attempt_items,metering.operations_attempt_facts,metering.operations_attempt_events,metering.operations_settlements,metering.operations_cost_entries,metering.operations_cost_evidence TO platform_svc;
GRANT INSERT ON metering.operations_cost_evidence TO platform_svc;

CREATE TABLE IF NOT EXISTS metering.operations_attempt_rates (
 attempt_id uuid PRIMARY KEY REFERENCES metering.operations_attempts(id),
 rate_id uuid NOT NULL REFERENCES metering.token_credit_rates(id),
 snapshot jsonb NOT NULL
);
CREATE OR REPLACE TRIGGER trg_operations_rate_immutable BEFORE UPDATE OR DELETE ON metering.operations_attempt_rates FOR EACH ROW EXECUTE FUNCTION admin.guard_operations_execution_history();
REVOKE ALL ON metering.operations_attempt_rates FROM PUBLIC,svc_console_bff,svc_admin_bff,svc_auth_bff;
REVOKE UPDATE,DELETE,TRUNCATE ON metering.operations_attempt_rates FROM svc_platform_api,platform_svc;
GRANT SELECT,INSERT ON metering.operations_attempt_rates TO svc_platform_api;
GRANT SELECT ON metering.operations_attempt_rates TO platform_svc;
COMMIT;
