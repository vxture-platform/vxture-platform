-- Product operations admission belongs to workforce; product references stay bare.
-- @package @vxture/platform-database
-- @layer Infrastructure
-- @category schema
-- @author AI-Generated
-- @date 2026-11-29

CREATE UNIQUE INDEX IF NOT EXISTS uq_oidc_product_realm_channel
    ON appoidc.oidc_clients(product_id,realm,release_channel) WHERE client_kind='product';

CREATE TABLE IF NOT EXISTS admin.product_operations (
    product_id uuid PRIMARY KEY,
    enabled boolean NOT NULL DEFAULT false,
    revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS admin.product_operations_members (
    product_id uuid NOT NULL REFERENCES admin.product_operations(product_id),
    operator_id uuid NOT NULL REFERENCES admin.operator_account(id),
    role varchar(16) NOT NULL CHECK (role IN ('owner','member')),
    revoked_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (product_id, operator_id)
);
CREATE INDEX IF NOT EXISTS idx_product_operations_operator
    ON admin.product_operations_members(operator_id) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS admin.product_operations_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    product_id uuid NOT NULL REFERENCES admin.product_operations(product_id),
    revision bigint NOT NULL,
    actor_id uuid,
    actor_console varchar(64),
    action varchar(64) NOT NULL,
    subject_id uuid,
    reason varchar(500) NOT NULL,
    data jsonb NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (product_id, revision)
);
CREATE TABLE IF NOT EXISTS admin.product_operations_commands (
    product_id uuid NOT NULL REFERENCES admin.product_operations(product_id),
    actor_id uuid NOT NULL,
    idempotency_key varchar(128) NOT NULL,
    request_hash varchar(64) NOT NULL,
    response jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(product_id, actor_id, idempotency_key)
);

-- ============================================================================
-- Employee disable is never vetoed by ownership. Version changes are durable.
-- ============================================================================
CREATE OR REPLACE FUNCTION admin.invalidate_product_operations_employee()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE item record; next_revision bigint;
BEGIN
  IF OLD.status IS NOT DISTINCT FROM NEW.status
     AND OLD.deleted_at IS NOT DISTINCT FROM NEW.deleted_at
     AND OLD.is_workforce_visible IS NOT DISTINCT FROM NEW.is_workforce_visible THEN RETURN NEW; END IF;
  FOR item IN
    SELECT product_id FROM admin.product_operations_members
      WHERE operator_id=NEW.id AND revoked_at IS NULL ORDER BY product_id
  LOOP
    -- Use the same configuration-before-membership lock order as mutations.
    UPDATE admin.product_operations SET revision=revision+1,updated_at=now()
      WHERE product_id=item.product_id RETURNING revision INTO next_revision;
    IF NEW.status <> 'active' OR NEW.deleted_at IS NOT NULL OR NOT NEW.is_workforce_visible THEN
      UPDATE admin.product_operations_members SET revoked_at=now(),updated_at=now()
        WHERE product_id=item.product_id AND operator_id=NEW.id AND revoked_at IS NULL;
    END IF;
    INSERT INTO admin.product_operations_events
      (product_id,revision,actor_id,action,subject_id,reason,data)
      VALUES(item.product_id,next_revision,NEW.updated_by,'employee.status_changed',
        NEW.id,'Central employee lifecycle changed',
        jsonb_build_object('status',NEW.status,'deleted',NEW.deleted_at IS NOT NULL));
  END LOOP;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION admin.invalidate_product_operations_employee() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_product_operations_employee ON admin.operator_account;
CREATE TRIGGER trg_product_operations_employee
  AFTER UPDATE OF status,deleted_at,is_workforce_visible ON admin.operator_account
  FOR EACH ROW EXECUTE FUNCTION admin.invalidate_product_operations_employee();

CREATE OR REPLACE FUNCTION admin.protect_product_operations_history()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Product operations history is immutable'; END $$;
REVOKE ALL ON FUNCTION admin.protect_product_operations_history() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_product_operations_events_immutable ON admin.product_operations_events;
CREATE TRIGGER trg_product_operations_events_immutable
  BEFORE UPDATE OR DELETE OR TRUNCATE ON admin.product_operations_events
  FOR EACH STATEMENT EXECUTE FUNCTION admin.protect_product_operations_history();
DROP TRIGGER IF EXISTS trg_product_operations_commands_immutable ON admin.product_operations_commands;
CREATE TRIGGER trg_product_operations_commands_immutable
  BEFORE UPDATE OR DELETE OR TRUNCATE ON admin.product_operations_commands
  FOR EACH STATEMENT EXECUTE FUNCTION admin.protect_product_operations_history();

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


-- Operations metering is created after execution authority.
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
 period_id uuid REFERENCES metering.operations_quota_periods(id),
 metric_key varchar(64) NOT NULL,
 authorized_max bigint NOT NULL CHECK(authorized_max>0),
 metric_unit varchar(32),
 quota_policy varchar(16) NOT NULL DEFAULT 'hard' CHECK (quota_policy IN ('observe','hard')),
 CHECK(period_id IS NOT NULL OR quota_policy='observe'),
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


CREATE TABLE IF NOT EXISTS metering.operations_attempt_rates (
 attempt_id uuid PRIMARY KEY REFERENCES metering.operations_attempts(id),
 rate_id uuid NOT NULL REFERENCES metering.token_credit_rates(id),
 snapshot jsonb NOT NULL
);
CREATE OR REPLACE TRIGGER trg_operations_rate_immutable BEFORE UPDATE OR DELETE ON metering.operations_attempt_rates FOR EACH ROW EXECUTE FUNCTION admin.guard_operations_execution_history();
CREATE OR REPLACE FUNCTION admin.lock_operations_execution(execution_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE e record; g record; v_product uuid; v_environment text;
BEGIN
 SELECT x.*,s.product_id,s.environment INTO e
 FROM metering.operations_executions x JOIN metering.cost_subjects s ON s.id=x.subject_id
 WHERE x.id=execution_id AND x.expires_at>clock_timestamp() AND s.kind='product_operations' AND s.enabled;
 IF NOT FOUND THEN RETURN false; END IF;
 v_product:=e.product_id; v_environment:=e.environment;
 PERFORM c.client_id FROM appoidc.oidc_clients c
 JOIN product.products p ON p.id=c.product_id
 JOIN admin.product_operations o ON o.product_id=p.id
 JOIN admin.operations_execution_profiles x ON x.client_id=c.client_id
 WHERE c.client_id=e.client_id AND c.status='active' AND c.client_kind='product'
 AND c.realm='workforce' AND c.token_endpoint_auth_method='client_secret_basic'
 AND c.product_id=v_product AND c.release_channel=v_environment
 AND p.layer IN ('L2','L3') AND p.status='active' AND p.deleted_at IS NULL
 AND o.enabled AND x.enabled
 FOR SHARE OF c,p,o,x;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM p.audience FROM admin.operations_provider_profiles p
 JOIN appoidc.oidc_clients c ON c.client_id=p.audience
 WHERE p.audience=e.audience AND p.enabled AND p.profile='cost-subject-v1'
 AND c.status='active' AND c.client_kind='platform' FOR SHARE OF p,c;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM m.operator_id FROM admin.product_operations_members m
 JOIN admin.operator_account a ON a.id=m.operator_id
 WHERE m.product_id=v_product AND m.role='owner' AND m.revoked_at IS NULL
 AND a.status='active' AND a.deleted_at IS NULL AND a.is_workforce_visible
 ORDER BY m.operator_id LIMIT 1 FOR SHARE OF m,a;
 IF NOT FOUND THEN RETURN false; END IF;
 IF e.task_grant_id IS NOT NULL THEN
  SELECT * INTO g FROM admin.operations_task_grants
  WHERE id=e.task_grant_id AND client_id=e.client_id AND product_id=v_product
  AND operations_task_grants.environment=v_environment AND kind=e.actor_kind
  AND revoked_at IS NULL AND expires_at>clock_timestamp()
  AND e.audience=ANY(audiences) AND (task_id IS NULL OR task_id=e.task_id) FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF e.actor_kind='employee_delegated' AND
    (g.employee_id IS DISTINCT FROM e.employee_id OR g.session_id IS DISTINCT FROM e.session_id)
    THEN RETURN false; END IF;
 END IF;
 IF e.actor_kind IN ('employee','employee_delegated') THEN
  PERFORM m.operator_id FROM admin.product_operations_members m
  JOIN admin.operator_account a ON a.id=m.operator_id
  WHERE m.product_id=v_product AND m.operator_id=e.employee_id AND m.revoked_at IS NULL
  AND a.status='active' AND a.deleted_at IS NULL AND a.is_workforce_visible FOR SHARE OF m,a;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM s.sid FROM session.auth_sessions s JOIN session.oidc_session_clients b ON b.sid=s.sid
  WHERE s.sid=e.session_id AND s.user_id=e.employee_id AND s.realm='workforce'
  AND s.status='active' AND s.expires_at>clock_timestamp()
  AND b.client_id=e.client_id AND b.release_channel=v_environment FOR SHARE OF s,b;
  IF NOT FOUND THEN RETURN false; END IF;
 END IF;
 -- This row lock also serializes disabling the cost subject with dispatch.
 PERFORM id FROM metering.cost_subjects WHERE id=e.subject_id AND enabled FOR SHARE;
 RETURN FOUND;
END $$;

CREATE INDEX IF NOT EXISTS idx_operations_held_expiry ON metering.operations_attempts(expires_at,id) WHERE state='held';

-- Independent supplier evidence review provenance.
CREATE TABLE IF NOT EXISTS metering.operations_evidence_reviews (
  receipt_ref varchar(128) PRIMARY KEY REFERENCES metering.operations_cost_evidence(receipt_ref),
  source_uri varchar(2048) NOT NULL,
  source_sha256 varchar(64) NOT NULL CHECK(source_sha256 ~ '^[a-f0-9]{64}$'),
  provider_request_id varchar(128) NOT NULL,
  reason varchar(500) NOT NULL CHECK(length(trim(reason))>0),
  request_hash varchar(64) NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE TRIGGER trg_operations_evidence_review_immutable BEFORE UPDATE OR DELETE ON metering.operations_evidence_reviews FOR EACH ROW EXECUTE FUNCTION admin.guard_operations_execution_history();

ALTER TABLE metering.usage_gauges ALTER COLUMN workspace_id DROP NOT NULL;
ALTER TABLE metering.usage_gauges ADD COLUMN IF NOT EXISTS cost_subject_id uuid;
ALTER TABLE metering.usage_gauges ADD COLUMN IF NOT EXISTS received_at timestamptz NOT NULL DEFAULT now();
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='metering.usage_gauges'::regclass AND conname='chk_gauge_scope') THEN
  ALTER TABLE metering.usage_gauges ADD CONSTRAINT chk_gauge_scope CHECK ((workspace_id IS NULL) <> (cost_subject_id IS NULL));
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='metering.usage_gauges'::regclass AND conname='fk_gauge_cost_subject') THEN
  ALTER TABLE metering.usage_gauges ADD CONSTRAINT fk_gauge_cost_subject FOREIGN KEY(cost_subject_id) REFERENCES metering.cost_subjects(id);
 END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS uq_gauge_cost_subject ON metering.usage_gauges(cost_subject_id,metric_key);
CREATE TABLE IF NOT EXISTS admin.operations_metering_profiles (
 product_id uuid NOT NULL REFERENCES product.products(id),
 environment varchar(16) NOT NULL CHECK(environment IN ('stable','beta')),
 enabled boolean NOT NULL DEFAULT false,
 metrics text[] NOT NULL DEFAULT ARRAY['storage.bytes']::text[] CHECK(metrics=ARRAY['storage.bytes']::text[]),
 revision bigint NOT NULL CHECK(revision>0),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(product_id,environment)
);
CREATE OR REPLACE FUNCTION metering.guard_gauge_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND (NEW.id,NEW.workspace_id,NEW.product_id,NEW.metric_key,NEW.cost_subject_id,NEW.created_at)
  IS DISTINCT FROM (OLD.id,OLD.workspace_id,OLD.product_id,OLD.metric_key,OLD.cost_subject_id,OLD.created_at) THEN
  RAISE EXCEPTION 'Gauge identity is immutable';
 END IF;
 IF TG_OP='UPDATE' THEN
  IF NEW.observed_at<OLD.observed_at THEN RETURN NULL; END IF;
  IF NEW.observed_at=OLD.observed_at AND NEW.value<>OLD.value THEN
   RAISE EXCEPTION 'Gauge snapshot conflict' USING ERRCODE='23514';
  END IF;
 END IF;
 IF NEW.cost_subject_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM metering.cost_subjects
  WHERE id=NEW.cost_subject_id AND kind='product_operations' AND product_id=NEW.product_id) THEN
  RAISE EXCEPTION 'Gauge cost subject mismatch';
 END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_gauge_identity BEFORE INSERT OR UPDATE ON metering.usage_gauges
 FOR EACH ROW EXECUTE FUNCTION metering.guard_gauge_identity();
INSERT INTO product.platform_metrics(metric_key,kind,consume_mode,metric_unit,reset_period,status) VALUES
 ('runos.call','counter','atomic','call','month','active'),
 ('runos.sandbox_mb_ms','counter','atomic','mb_ms','month','active')
 ON CONFLICT(metric_key) DO UPDATE SET kind=EXCLUDED.kind,consume_mode=EXCLUDED.consume_mode,
 metric_unit=EXCLUDED.metric_unit,reset_period=EXCLUDED.reset_period,status=EXCLUDED.status
 WHERE product.platform_metrics.status='reserved';
DO $$ BEGIN
 IF (SELECT count(*) FROM product.platform_metrics WHERE metric_key IN ('runos.call','runos.sandbox_mb_ms')
 AND kind='counter' AND consume_mode IS NOT NULL AND status='active'
 AND ((metric_key='runos.call' AND metric_unit='call') OR (metric_key='runos.sandbox_mb_ms' AND metric_unit='mb_ms')))<>2 THEN
 RAISE EXCEPTION 'Existing Runos metrics conflict with inventory release contract';
 END IF;
END $$;


-- Lock live authority until the inventory transaction commits; no employee session is involved.
CREATE OR REPLACE FUNCTION admin.lock_inventory_reporter(p_client text,p_product uuid,p_environment text,p_subject uuid,p_revision bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM c.client_id FROM appoidc.oidc_clients c JOIN product.products p ON p.id=c.product_id
 JOIN admin.operations_metering_profiles m ON m.product_id=p.id AND m.environment=c.release_channel
 JOIN metering.cost_subjects s ON s.product_id=p.id AND s.environment=c.release_channel
 WHERE c.client_id=p_client AND c.product_id=p_product AND c.release_channel=p_environment
 AND c.realm='workforce' AND c.client_kind='product' AND c.status='active'
 AND c.token_endpoint_auth_method='client_secret_basic' AND p.layer IN ('L2','L3') AND p.status='active' AND p.deleted_at IS NULL
 AND m.enabled AND m.revision=p_revision AND s.id=p_subject AND s.kind='product_operations'
 FOR SHARE OF c,p,m,s;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM metric_key FROM product.platform_metrics WHERE metric_key='storage.bytes' AND kind='gauge' AND status='active' FOR SHARE;
 RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION admin.lock_inventory_reporter(text,uuid,text,uuid,bigint) FROM PUBLIC;

-- Return only an admission decision; the metering role cannot read employee records.
CREATE OR REPLACE FUNCTION admin.inventory_admission(p_product uuid,p_environment text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM admin.product_operations o JOIN product.products p ON p.id=o.product_id
 WHERE o.product_id=p_product AND o.enabled AND p.status='active' AND p.deleted_at IS NULL)
 AND EXISTS(SELECT 1 FROM admin.product_operations_members m JOIN admin.operator_account a ON a.id=m.operator_id
 WHERE m.product_id=p_product AND m.role='owner' AND m.revoked_at IS NULL AND a.status='active' AND a.deleted_at IS NULL AND a.is_workforce_visible)
 AND EXISTS(SELECT 1 FROM admin.operations_metering_profiles m JOIN appoidc.oidc_clients c ON c.product_id=m.product_id AND c.release_channel=m.environment
 WHERE m.product_id=p_product AND m.environment=p_environment AND m.enabled AND c.status='active' AND c.realm='workforce'
 AND c.client_kind='product' AND c.token_endpoint_auth_method='client_secret_basic');
$$;
REVOKE ALL ON FUNCTION admin.inventory_admission(uuid,text) FROM PUBLIC;

-- Registry policy applies equally to tenant and operations callers.
UPDATE product.platform_metrics SET quota_policy='observe',provider_audience='runos' WHERE metric_key='runos.call';
UPDATE product.platform_metrics SET provider_audience='runos' WHERE metric_key='runos.sandbox_mb_ms';
UPDATE product.platform_metrics SET provider_audience='atlas' WHERE metric_key='ai.credit';
CREATE INDEX IF NOT EXISTS idx_usage_operations_subject_metric ON metering.usage_events(cost_subject_id,metric_key) INCLUDE(total_amount) WHERE cost_subject_id IS NOT NULL;
