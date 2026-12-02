BEGIN;
-- Product-edge reconciliation: derived revisions, not a second routing registry.
-- @package @vxture/database
-- @layer Infrastructure
-- @category edge
-- @author AI-Generated
-- @date 2026-12-01

-- Control policy is provisioned separately from product operators. Empty = deny.
CREATE TABLE IF NOT EXISTS product.edge_route_control (
 singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
 revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
 enabled boolean NOT NULL DEFAULT false,
 allowed_networks cidr[] NOT NULL DEFAULT '{}',
 allowed_ports int4range[] NOT NULL DEFAULT '{}',
 updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO product.edge_route_control(singleton) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS product.edge_route_nodes (
 node_id text PRIMARY KEY,
 database_role name NOT NULL UNIQUE,
 enabled boolean NOT NULL DEFAULT false,
 applied_revision bigint,
 applied_digest text,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','applied','failed','disabled')),
 error_code text,
 heartbeat_at timestamptz,
 probe_ok boolean,
 probe_at timestamptz,
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK(applied_revision IS NULL OR applied_revision>0),
 CHECK(applied_digest IS NULL OR applied_digest ~ '^[0-9a-f]{64}$')
);

-- All mutations of the routing registry share this transaction lock. Validation
-- runs after the row change, so conflicts roll back the entire onboarding save.
CREATE OR REPLACE FUNCTION product.edge_target_allowed(target text,networks cidr[],ports int4range[]) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $edge$
DECLARE address inet; port integer;
BEGIN
 IF target !~ '^([0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$' THEN RETURN false; END IF;
 address:=split_part(target,':',1)::inet; port:=split_part(target,':',2)::integer;
 RETURN port BETWEEN 1024 AND 65535 AND address <<= '100.64.0.0/10'::cidr
  AND EXISTS(SELECT 1 FROM unnest(networks) n WHERE address <<= n)
  AND EXISTS(SELECT 1 FROM unnest(ports) p WHERE p @> port);
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN RETURN false;
END $edge$;

CREATE OR REPLACE FUNCTION product.validate_edge_registry() RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,product AS $edge$
DECLARE bad text; ctl product.edge_route_control;
BEGIN
 SELECT * INTO STRICT ctl FROM product.edge_route_control WHERE singleton FOR UPDATE;
 SELECT domain INTO bad FROM (
  SELECT coalesce(nullif(w.edge_domain,''),p.product_code||'.vxture.com') domain
  FROM product.product_webhooks w JOIN product.products p ON p.id=w.product_id
  WHERE p.deleted_at IS NULL AND nullif(w.edge_upstream,'') IS NOT NULL
 ) r GROUP BY domain HAVING count(*)>1 LIMIT 1;
 IF bad IS NOT NULL THEN RAISE EXCEPTION 'EDGE_DOMAIN_CONFLICT' USING ERRCODE='23505'; END IF;
 SELECT domain INTO bad FROM (
  SELECT coalesce(nullif(w.edge_domain,''),p.product_code||'.vxture.com') domain
  FROM product.product_webhooks w JOIN product.products p ON p.id=w.product_id
  WHERE p.deleted_at IS NULL AND nullif(w.edge_upstream,'') IS NOT NULL
 ) r WHERE domain ~ '^(www|accounts|api|console|admin|opera|arche|office|atlas|runos|x|y|g)\.(vxture\.com|ruyin\.work)$'
 OR domain IN ('vxture.com','ruyin.work') LIMIT 1;
 IF bad IS NOT NULL THEN RAISE EXCEPTION 'EDGE_RESERVED_DOMAIN' USING ERRCODE='23514'; END IF;
 IF ctl.enabled THEN
  SELECT w.edge_upstream INTO bad FROM product.product_webhooks w JOIN product.products p ON p.id=w.product_id
  WHERE p.deleted_at IS NULL AND nullif(w.edge_upstream,'') IS NOT NULL
    AND coalesce(nullif(w.edge_domain,''),p.product_code||'.vxture.com') ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?\.(vxture\.com|ruyin\.work)$'
    AND NOT product.edge_target_allowed(w.edge_upstream,ctl.allowed_networks,ctl.allowed_ports)
  LIMIT 1;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'EDGE_UPSTREAM_POLICY_DENIED' USING ERRCODE='23514'; END IF;
 END IF;
END $edge$;

CREATE OR REPLACE FUNCTION product.edge_registry_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,product AS $edge$
BEGIN
 IF TG_TABLE_NAME='product_webhooks' AND TG_OP='UPDATE' THEN
  IF NEW.edge_domain IS NOT DISTINCT FROM OLD.edge_domain AND NEW.edge_upstream IS NOT DISTINCT FROM OLD.edge_upstream THEN RETURN NULL; END IF;
 END IF;
 PERFORM product.validate_edge_registry();
 UPDATE product.edge_route_control SET revision=revision+1,updated_at=now() WHERE singleton;
 RETURN NULL;
END $edge$;
DROP TRIGGER IF EXISTS product_edge_webhook_revision ON product.product_webhooks;
CREATE TRIGGER product_edge_webhook_revision AFTER INSERT OR DELETE OR UPDATE OF edge_domain,edge_upstream ON product.product_webhooks
 FOR EACH ROW EXECUTE FUNCTION product.edge_registry_changed();
DROP TRIGGER IF EXISTS product_edge_catalog_revision ON product.products;
CREATE TRIGGER product_edge_catalog_revision AFTER UPDATE OF product_code,deleted_at ON product.products
 FOR EACH ROW WHEN(OLD.product_code IS DISTINCT FROM NEW.product_code OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
 EXECUTE FUNCTION product.edge_registry_changed();

-- The function reads both generation and rows within one statement snapshot.
CREATE OR REPLACE FUNCTION product.read_edge_snapshot() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,product AS $edge$
 SELECT jsonb_build_object('revision',c.revision::text,'enabled',c.enabled,
  'networks',to_jsonb(c.allowed_networks),'ports',(SELECT coalesce(jsonb_agg(jsonb_build_array(lower(p),upper(p)-1)),'[]') FROM unnest(c.allowed_ports) p),
  'routes',coalesce((SELECT jsonb_agg(jsonb_build_object('product_id',p.id,'domain',coalesce(nullif(w.edge_domain,''),p.product_code||'.vxture.com'),'upstream',w.edge_upstream) ORDER BY p.id)
    FROM product.product_webhooks w JOIN product.products p ON p.id=w.product_id
    WHERE p.deleted_at IS NULL AND nullif(w.edge_upstream,'') IS NOT NULL
     AND coalesce(nullif(w.edge_domain,''),p.product_code||'.vxture.com') ~ '\.(vxture\.com|ruyin\.work)$'),'[]'::jsonb))
 FROM product.edge_route_control c WHERE singleton
$edge$;

CREATE OR REPLACE FUNCTION product.edge_policy_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,product AS $edge$
BEGIN
 PERFORM product.validate_edge_registry();
 RETURN NULL;
END $edge$;
DROP TRIGGER IF EXISTS product_edge_policy_validation ON product.edge_route_control;
CREATE TRIGGER product_edge_policy_validation AFTER UPDATE OF enabled,allowed_networks,allowed_ports ON product.edge_route_control
 FOR EACH ROW EXECUTE FUNCTION product.edge_policy_changed();
CREATE OR REPLACE FUNCTION product.edge_policy_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $edge$
BEGIN NEW.revision:=OLD.revision+1;NEW.updated_at:=now();RETURN NEW;END $edge$;
DROP TRIGGER IF EXISTS product_edge_policy_revision ON product.edge_route_control;
CREATE TRIGGER product_edge_policy_revision BEFORE UPDATE OF enabled,allowed_networks,allowed_ports ON product.edge_route_control
 FOR EACH ROW EXECUTE FUNCTION product.edge_policy_revision();

ALTER TABLE product.edge_route_nodes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS edge_node_own_read ON product.edge_route_nodes;
CREATE POLICY edge_node_own_read ON product.edge_route_nodes FOR SELECT USING(database_role=current_user OR pg_has_role(current_user,'reporting_ro','member') OR pg_has_role(current_user,'platform_svc','member') OR pg_has_role(current_user,'svc_opera_bff','member'));
DROP POLICY IF EXISTS edge_node_own_update ON product.edge_route_nodes;
CREATE POLICY edge_node_own_update ON product.edge_route_nodes FOR UPDATE USING(database_role=current_user AND enabled) WITH CHECK(database_role=current_user AND enabled);
REVOKE ALL ON FUNCTION product.edge_registry_changed(),product.edge_policy_changed(),product.edge_policy_revision() FROM PUBLIC;
REVOKE ALL ON FUNCTION product.read_edge_snapshot(),product.validate_edge_registry() FROM PUBLIC;

-- Product-edge agent is an infrastructure role, never a product credential.
-- Reserve the Opera grant recipient without provisioning runtime credentials.
DO $edge$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='svc_opera_bff') THEN CREATE ROLE svc_opera_bff NOLOGIN; END IF; END $edge$;
DO $edge$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='svc_product_edge') THEN CREATE ROLE svc_product_edge NOLOGIN; END IF; END $edge$;
GRANT USAGE ON SCHEMA product TO svc_product_edge;
GRANT SELECT ON product.edge_route_control TO svc_product_edge;
GRANT EXECUTE ON FUNCTION product.read_edge_snapshot() TO svc_product_edge,svc_opera_bff,platform_svc,reporting_ro;
GRANT SELECT ON product.edge_route_nodes TO svc_product_edge,svc_opera_bff,platform_svc,reporting_ro;
GRANT UPDATE(applied_revision,applied_digest,status,error_code,heartbeat_at,probe_ok,probe_at,updated_at)
 ON product.edge_route_nodes TO svc_product_edge;
-- Opera cannot enroll nodes, enable reconciliation or widen target policy.
REVOKE INSERT,UPDATE,DELETE ON product.edge_route_control,product.edge_route_nodes FROM platform_svc,svc_opera_bff;
GRANT SELECT ON product.edge_route_control TO svc_opera_bff,platform_svc,reporting_ro;


CREATE OR REPLACE FUNCTION product.guard_edge_report() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $edge$
BEGIN
 IF NEW.node_id<>OLD.node_id OR NEW.database_role<>OLD.database_role THEN RAISE EXCEPTION 'EDGE_NODE_IDENTITY_IMMUTABLE'; END IF;
 IF OLD.applied_revision IS NOT NULL AND (NEW.applied_revision IS NULL OR NEW.applied_revision<OLD.applied_revision) THEN RAISE EXCEPTION 'EDGE_GENERATION_REGRESSION'; END IF;
 IF OLD.applied_revision IS NOT NULL AND NEW.applied_revision=OLD.applied_revision AND NEW.applied_digest IS DISTINCT FROM OLD.applied_digest THEN RAISE EXCEPTION 'EDGE_GENERATION_CONFLICT'; END IF;
 RETURN NEW;
END $edge$;
DROP TRIGGER IF EXISTS product_edge_report_guard ON product.edge_route_nodes;
CREATE TRIGGER product_edge_report_guard BEFORE UPDATE ON product.edge_route_nodes FOR EACH ROW EXECUTE FUNCTION product.guard_edge_report();
REVOKE ALL ON FUNCTION product.guard_edge_report() FROM PUBLIC;

-- Product-edge identities and control policy are infrastructure-only, not API writes.
REVOKE INSERT,UPDATE,DELETE ON product.edge_route_control,product.edge_route_nodes FROM platform_svc,svc_opera_bff,svc_admin_bff,svc_console_bff,svc_platform_api,svc_auth_bff;
REVOKE UPDATE ON product.edge_route_control FROM platform_svc;
REVOKE UPDATE ON product.edge_route_nodes FROM platform_svc;
GRANT UPDATE(applied_revision,applied_digest,status,error_code,heartbeat_at,probe_ok,probe_at,updated_at) ON product.edge_route_nodes TO svc_product_edge;

COMMIT;
