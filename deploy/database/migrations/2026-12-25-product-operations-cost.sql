-- Product operations configuration; no usage migration or execution activation.
-- @package @vxture/platform-database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-11-29
BEGIN;
SET LOCAL lock_timeout = '1s';
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Configuration tables also form the clean baseline extension in 50_metering.sql.
CREATE TABLE IF NOT EXISTS metering.cost_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_type varchar(16) NOT NULL CHECK (account_type IN ('platform','partner')),
  display_name varchar(128) NOT NULL CHECK (length(trim(display_name)) > 0),
  external_reference varchar(128),
  enabled boolean NOT NULL DEFAULT true,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cost_account_external ON metering.cost_accounts(account_type,external_reference) WHERE external_reference IS NOT NULL;
CREATE TABLE IF NOT EXISTS metering.cost_subjects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind varchar(32) NOT NULL,
  workspace_id uuid,
  product_id uuid,
  environment varchar(16),
  enabled boolean NOT NULL DEFAULT false,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_cost_subject_variant CHECK (
    (kind='workspace' AND workspace_id IS NOT NULL AND product_id IS NULL AND environment IS NULL)
    OR (kind='product_operations' AND workspace_id IS NULL AND product_id IS NOT NULL AND environment IS NOT NULL AND environment IN ('stable','beta'))
  ),
  UNIQUE(product_id,environment), UNIQUE(workspace_id)
);
CREATE TABLE IF NOT EXISTS metering.cost_subject_account_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES metering.cost_subjects(id),
  account_id uuid NOT NULL REFERENCES metering.cost_accounts(id),
  effective_from timestamptz NOT NULL,
  effective_to timestamptz,
  actor_id uuid NOT NULL,
  reason varchar(500) NOT NULL,
  CHECK (effective_to IS NULL OR effective_to > effective_from),
  EXCLUDE USING gist(subject_id WITH =, tstzrange(effective_from,effective_to,'[)') WITH &&)
);
CREATE TABLE IF NOT EXISTS metering.operations_quota_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES metering.cost_subjects(id),
  metric_key varchar(64) NOT NULL,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  UNIQUE(subject_id,metric_key)
);
CREATE TABLE IF NOT EXISTS metering.operations_quota_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  setting_id uuid NOT NULL REFERENCES metering.operations_quota_settings(id),
  revision bigint NOT NULL CHECK (revision > 0),
  quota_limit bigint NOT NULL CHECK (quota_limit >= 0),
  amount_scale smallint NOT NULL CHECK (amount_scale IN (0,6)),
  reset_period varchar(16) NOT NULL CHECK (reset_period IN ('none','day','month')),
  effective_from timestamptz NOT NULL,
  superseded_at timestamptz,
  actor_id uuid NOT NULL,
  reason varchar(500) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(setting_id,revision)
);
CREATE TABLE IF NOT EXISTS metering.operations_cost_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource varchar(256) NOT NULL,
  revision bigint NOT NULL,
  actor_id uuid NOT NULL,
  reason varchar(500) NOT NULL,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(resource,revision)
);
CREATE TABLE IF NOT EXISTS metering.operations_cost_commands (
  actor_id uuid NOT NULL,
  resource varchar(256) NOT NULL,
  idempotency_key varchar(128) NOT NULL,
  request_hash varchar(64) NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(actor_id,resource,idempotency_key)
);

-- Existing tenant rows retain their original routing and integer scaling.
ALTER TABLE metering.quota_pools ADD COLUMN IF NOT EXISTS cost_subject_id uuid REFERENCES metering.cost_subjects(id);
ALTER TABLE metering.quota_pools ADD COLUMN IF NOT EXISTS amount_scale smallint NOT NULL DEFAULT 0;
ALTER TABLE metering.quota_pools ALTER COLUMN workspace_id DROP NOT NULL;
ALTER TABLE metering.quota_pools DROP CONSTRAINT IF EXISTS chk_quota_pools_pool_source;
ALTER TABLE metering.quota_pools ADD CONSTRAINT chk_quota_pools_pool_source CHECK(pool_source IN ('subscription','manual_override','ws_base','addon_purchase','operations_config')) NOT VALID;
DO $$ BEGIN
  ALTER TABLE metering.quota_pools ADD CONSTRAINT chk_quota_pools_cost_subject CHECK (
    (pool_source='operations_config' AND cost_subject_id IS NOT NULL AND workspace_id IS NULL AND subscription_id IS NULL AND product_id IS NOT NULL AND amount_scale IN (0,6) AND quota_limit >= 0)
    OR (pool_source<>'operations_config' AND workspace_id IS NOT NULL AND cost_subject_id IS NULL AND amount_scale=0)
  ) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Cross-schema references are mirrored in 90_cross_schema_fk.sql.
DO $$ BEGIN
  ALTER TABLE metering.cost_subjects ADD CONSTRAINT fk_cost_subject_product FOREIGN KEY(product_id) REFERENCES product.products(id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE metering.cost_subjects ADD CONSTRAINT fk_cost_subject_workspace FOREIGN KEY(workspace_id) REFERENCES tenancy.workspaces(id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Match the final privilege pass in 98_column_locks.sql.
REVOKE ALL ON metering.cost_accounts,metering.cost_subjects,metering.cost_subject_account_bindings,metering.operations_quota_settings,metering.operations_quota_versions,metering.operations_cost_events,metering.operations_cost_commands FROM PUBLIC,svc_console_bff,svc_admin_bff,svc_auth_bff,svc_platform_api;
GRANT SELECT,INSERT ON metering.cost_accounts,metering.cost_subjects,metering.cost_subject_account_bindings,metering.operations_quota_settings,metering.operations_quota_versions,metering.operations_cost_events,metering.operations_cost_commands TO platform_svc;
REVOKE UPDATE,DELETE,TRUNCATE ON metering.cost_accounts,metering.cost_subjects,metering.cost_subject_account_bindings,metering.operations_quota_settings,metering.operations_quota_versions,metering.operations_cost_events,metering.operations_cost_commands FROM platform_svc;
GRANT UPDATE(enabled,revision,updated_at) ON metering.cost_subjects TO platform_svc;
GRANT UPDATE(effective_to) ON metering.cost_subject_account_bindings TO platform_svc;
GRANT UPDATE(revision) ON metering.operations_quota_settings TO platform_svc;
GRANT UPDATE(superseded_at) ON metering.operations_quota_versions TO platform_svc;

-- Shared cursor authentication survives process restarts and multiple replicas.
CREATE TABLE IF NOT EXISTS metering.operations_cost_cursor_key (
  id smallint PRIMARY KEY CHECK(id=1),
  secret varchar(64) NOT NULL CHECK(secret ~ '^[0-9a-f]{64}$')
);
REVOKE ALL ON metering.operations_cost_cursor_key FROM PUBLIC,reporting_ro,svc_console_bff,svc_admin_bff,svc_auth_bff,svc_platform_api;
REVOKE UPDATE,DELETE,TRUNCATE ON metering.operations_cost_cursor_key FROM platform_svc;
GRANT SELECT,INSERT ON metering.operations_cost_cursor_key TO platform_svc;

-- Keep operations pools pinned to the same product as their independent subject.
CREATE UNIQUE INDEX IF NOT EXISTS uq_cost_subject_id_product ON metering.cost_subjects(id,product_id);
DO $$ BEGIN
  ALTER TABLE metering.quota_pools ADD CONSTRAINT fk_quota_pool_cost_product
    FOREIGN KEY(cost_subject_id,product_id) REFERENCES metering.cost_subjects(id,product_id) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Configuration history can only be closed prospectively, never rewritten.
CREATE OR REPLACE FUNCTION metering.guard_operations_cost_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'operations cost history is immutable' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME='cost_subject_account_bindings' THEN
    IF (to_jsonb(NEW)-'effective_to') IS DISTINCT FROM (to_jsonb(OLD)-'effective_to')
      OR OLD.effective_to IS NOT NULL OR NEW.effective_to IS NULL
      OR NEW.effective_to < transaction_timestamp() OR NEW.effective_to <= OLD.effective_from
    THEN RAISE EXCEPTION 'historical responsibility cannot be rewritten' USING ERRCODE='23514'; END IF;
  ELSIF TG_TABLE_NAME='operations_quota_versions' THEN
    IF (to_jsonb(NEW)-'superseded_at') IS DISTINCT FROM (to_jsonb(OLD)-'superseded_at')
      OR OLD.superseded_at IS NOT NULL OR NEW.superseded_at IS NULL
      OR OLD.effective_from <= transaction_timestamp() OR NEW.superseded_at < transaction_timestamp()
    THEN RAISE EXCEPTION 'historical quota cannot be rewritten' USING ERRCODE='23514'; END IF;
  ELSE RAISE EXCEPTION 'operations cost record is append-only' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
DO $$ DECLARE tab text; BEGIN
  FOREACH tab IN ARRAY ARRAY['cost_subject_account_bindings','operations_quota_versions','operations_cost_events','operations_cost_commands'] LOOP
    IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid=('metering.'||tab)::regclass AND tgname='trg_operations_cost_history') THEN
      EXECUTE format('CREATE TRIGGER trg_operations_cost_history BEFORE UPDATE OR DELETE ON metering.%I FOR EACH ROW EXECUTE FUNCTION metering.guard_operations_cost_history()',tab);
    END IF;
  END LOOP;
END $$;
COMMIT;
