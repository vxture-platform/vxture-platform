-- Operations inventory reuses the existing gauge table and tenant unique key.
-- @package @vxture/platform-database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-11-30
BEGIN;
SET LOCAL lock_timeout='1s';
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
-- Inventory maintenance cannot alter identity keys or execute capability attempts.
REVOKE ALL ON admin.operations_metering_profiles FROM PUBLIC,reporting_ro,svc_console_bff,svc_admin_bff,svc_auth_bff,svc_platform_api,platform_svc;
GRANT SELECT ON admin.operations_metering_profiles TO svc_auth_bff,svc_platform_api;
GRANT SELECT,INSERT ON admin.operations_metering_profiles TO platform_svc;
GRANT UPDATE(enabled,metrics,revision,updated_at) ON admin.operations_metering_profiles TO platform_svc;
REVOKE UPDATE ON metering.usage_gauges FROM platform_svc,svc_platform_api;
GRANT SELECT,INSERT ON metering.usage_gauges TO svc_platform_api;
GRANT SELECT ON metering.usage_gauges TO svc_auth_bff;
GRANT UPDATE(value,observed_at,received_at,updated_at) ON metering.usage_gauges TO platform_svc,svc_platform_api;
GRANT SELECT(client_id,product_id,realm,client_kind,release_channel,status,token_endpoint_auth_method) ON appoidc.oidc_clients TO svc_platform_api;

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
GRANT EXECUTE ON FUNCTION admin.lock_inventory_reporter(text,uuid,text,uuid,bigint) TO svc_auth_bff,svc_platform_api;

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
GRANT EXECUTE ON FUNCTION admin.inventory_admission(uuid,text) TO platform_svc,svc_auth_bff,svc_platform_api;
COMMIT;

-- Keep ordinary tenant writes available during index construction.
SET lock_timeout='1s';
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_gauge_cost_subject ON metering.usage_gauges(cost_subject_id,metric_key);
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_index WHERE indexrelid='metering.uq_gauge_cost_subject'::regclass AND indisvalid) THEN
  RAISE EXCEPTION 'Inventory unique index is invalid; stop deployment and review concurrent-index recovery';
 END IF;
END $$;
RESET lock_timeout;
