-- Explicit operations execution authority; profiles are disabled until verification.
-- @package @vxture/platform-database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-11-30
BEGIN;
SET LOCAL lock_timeout='1s';
CREATE TABLE IF NOT EXISTS admin.operations_execution_profiles (
  client_id varchar(64) PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  audiences text[] NOT NULL DEFAULT '{}',
  revision bigint NOT NULL DEFAULT 1 CHECK(revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK(cardinality(audiences) BETWEEN 0 AND 32)
);
CREATE TABLE IF NOT EXISTS admin.operations_provider_profiles (
  audience varchar(64) PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  profile varchar(32) NOT NULL DEFAULT 'cost-subject-v1' CHECK(profile='cost-subject-v1'),
  revision bigint NOT NULL DEFAULT 1 CHECK(revision > 0)
);
CREATE TABLE IF NOT EXISTS admin.operations_task_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL,
  client_id varchar(64) NOT NULL,
  environment varchar(16) NOT NULL CHECK(environment IN ('stable','beta')),
  kind varchar(32) NOT NULL CHECK(kind IN ('employee_delegated','product_service')),
  employee_id uuid,
  session_id varchar(64),
  created_by uuid NOT NULL,
  task_id varchar(128),
  task_type varchar(128) NOT NULL,
  audiences text[] NOT NULL CHECK(cardinality(audiences) BETWEEN 1 AND 32),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revision bigint NOT NULL DEFAULT 1 CHECK(revision > 0),
  reason varchar(500) NOT NULL CHECK(length(trim(reason))>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK(expires_at > created_at),
  CHECK((kind='employee_delegated' AND employee_id IS NOT NULL AND session_id IS NOT NULL AND task_id IS NOT NULL)
     OR (kind='product_service' AND employee_id IS NULL AND session_id IS NULL))
);
CREATE TABLE IF NOT EXISTS admin.operations_execution_commands (
  client_id varchar(64) NOT NULL,
  actor_id uuid NOT NULL,
  command varchar(256) NOT NULL,
  idempotency_key varchar(128) NOT NULL,
  request_hash varchar(64) NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(client_id,actor_id,command,idempotency_key)
);
CREATE TABLE IF NOT EXISTS admin.operations_execution_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource varchar(256) NOT NULL,
  revision bigint NOT NULL,
  actor_id uuid NOT NULL,
  reason varchar(500) NOT NULL,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(resource,revision)
);
CREATE TABLE IF NOT EXISTS metering.operations_executions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  authz_ref uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  client_id varchar(64) NOT NULL,
  subject_id uuid NOT NULL REFERENCES metering.cost_subjects(id),
  actor_kind varchar(32) NOT NULL CHECK(actor_kind IN ('employee','employee_delegated','product_service')),
  employee_id uuid,
  session_id varchar(64),
  task_grant_id uuid,
  task_id varchar(128) NOT NULL,
  run_id varchar(128) NOT NULL,
  call_id varchar(128) NOT NULL,
  audience varchar(64) NOT NULL,
  request_hash varchar(64) NOT NULL,
  authorization_snapshot jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(client_id,call_id),
  CHECK((actor_kind='employee' AND employee_id IS NOT NULL AND session_id IS NOT NULL AND task_grant_id IS NULL)
     OR (actor_kind='employee_delegated' AND employee_id IS NOT NULL AND session_id IS NOT NULL AND task_grant_id IS NOT NULL)
     OR (actor_kind='product_service' AND employee_id IS NULL AND session_id IS NULL AND task_grant_id IS NOT NULL))
);
-- Cross-schema identity references stay in the final FK pass for clean bootstrap.
DO $$ BEGIN
 ALTER TABLE admin.operations_execution_profiles ADD CONSTRAINT fk_ops_profile_client FOREIGN KEY(client_id) REFERENCES appoidc.oidc_clients(client_id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
 ALTER TABLE admin.operations_task_grants ADD CONSTRAINT fk_ops_grant_product FOREIGN KEY(product_id) REFERENCES product.products(id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
 ALTER TABLE admin.operations_task_grants ADD CONSTRAINT fk_ops_grant_client FOREIGN KEY(client_id) REFERENCES appoidc.oidc_clients(client_id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
 ALTER TABLE metering.operations_executions ADD CONSTRAINT fk_ops_execution_grant FOREIGN KEY(task_grant_id) REFERENCES admin.operations_task_grants(id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
 ALTER TABLE metering.operations_executions ADD CONSTRAINT fk_ops_execution_client FOREIGN KEY(client_id) REFERENCES appoidc.oidc_clients(client_id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE OR REPLACE FUNCTION admin.guard_operations_execution_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND TG_TABLE_NAME='operations_task_grants'
    AND (to_jsonb(NEW)-'revoked_at'-'revision')=(to_jsonb(OLD)-'revoked_at'-'revision')
    AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL AND NEW.revision=OLD.revision+1
 THEN RETURN NEW; END IF;
 RAISE EXCEPTION 'execution authority history is immutable' USING ERRCODE='23514';
END $$;
DO $$ DECLARE tab text; BEGIN
 FOREACH tab IN ARRAY ARRAY['operations_task_grants','operations_execution_events','operations_execution_commands'] LOOP
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid=('admin.'||tab)::regclass AND tgname='trg_operations_execution_history') THEN
   EXECUTE format('CREATE TRIGGER trg_operations_execution_history BEFORE UPDATE OR DELETE ON admin.%I FOR EACH ROW EXECUTE FUNCTION admin.guard_operations_execution_history()',tab);
  END IF;
 END LOOP;
 IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='metering.operations_executions'::regclass AND tgname='trg_operations_execution_history') THEN
  CREATE TRIGGER trg_operations_execution_history BEFORE UPDATE OR DELETE ON metering.operations_executions FOR EACH ROW EXECUTE FUNCTION admin.guard_operations_execution_history();
 END IF;
END $$;

-- Profiles are explicit governance configuration, never enabled by migration.
REVOKE ALL ON admin.operations_execution_profiles,admin.operations_provider_profiles,admin.operations_task_grants,admin.operations_execution_events,admin.operations_execution_commands,metering.operations_executions FROM PUBLIC,svc_console_bff,svc_admin_bff,svc_platform_api;
REVOKE ALL ON admin.operations_execution_profiles,admin.operations_provider_profiles,admin.operations_task_grants,admin.operations_execution_events,admin.operations_execution_commands,metering.operations_executions FROM platform_svc,svc_auth_bff;
GRANT SELECT ON admin.operations_execution_profiles,admin.operations_provider_profiles TO svc_auth_bff;
GRANT SELECT,INSERT ON admin.operations_task_grants,admin.operations_execution_events,admin.operations_execution_commands,metering.operations_executions TO svc_auth_bff;
GRANT UPDATE(revoked_at,revision) ON admin.operations_task_grants TO svc_auth_bff;
GRANT SELECT,INSERT ON admin.operations_execution_profiles,admin.operations_provider_profiles TO platform_svc;
GRANT UPDATE(enabled,audiences,revision,updated_at) ON admin.operations_execution_profiles TO platform_svc;
GRANT UPDATE(enabled,revision) ON admin.operations_provider_profiles TO platform_svc;
GRANT SELECT ON admin.operations_task_grants,admin.operations_execution_events,metering.operations_executions TO platform_svc;
GRANT SELECT ON metering.cost_subjects,metering.cost_accounts,metering.cost_subject_account_bindings,metering.operations_quota_settings,metering.operations_quota_versions TO svc_auth_bff;
COMMIT;
