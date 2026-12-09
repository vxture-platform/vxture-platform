-- Replace unused Office enrollment with product-owned document sessions.
-- @package @vxture/database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-09
BEGIN;

-- ===========================================================================
-- Refuse legacy data before changing any object. Never clear enrollment data.
-- ===========================================================================
DO $office$
DECLARE legacy boolean;
BEGIN
 LOCK TABLE product.office_sessions IN ACCESS EXCLUSIVE MODE;
 legacy := to_regclass('product.office_profiles') IS NOT NULL
 OR EXISTS(SELECT 1 FROM information_schema.columns
   WHERE table_schema='product' AND table_name='office_sessions'
   AND column_name IN ('expires_at','lease_expires_at','edit_deadline','profile_revision','acl_revision'))
 OR NOT EXISTS(SELECT 1 FROM information_schema.columns
   WHERE table_schema='product' AND table_name='office_sessions' AND column_name='save_callback_url');
 IF to_regclass('product.office_profiles') IS NOT NULL THEN
  LOCK TABLE product.office_profiles IN ACCESS EXCLUSIVE MODE;
  IF EXISTS(SELECT 1 FROM product.office_profiles) THEN
   RAISE EXCEPTION 'OFFICE_LEGACY_PROFILES_NOT_EMPTY';
  END IF;
 END IF;
 IF legacy THEN
  IF EXISTS(SELECT 1 FROM product.office_sessions) THEN
   RAISE EXCEPTION 'OFFICE_LEGACY_SESSIONS_NOT_EMPTY';
  END IF;
  -- Recreate only the proven-empty legacy table; do not cascade dependencies.
  DROP TABLE product.office_sessions;
  DROP TABLE IF EXISTS product.office_profiles;
  DROP FUNCTION IF EXISTS product.guard_office_profile();
 END IF;
END $office$;

-- ===========================================================================
-- Match fresh-install columns and constraints; preserve populated final tables.
-- ===========================================================================
CREATE TABLE IF NOT EXISTS product.office_sessions (
    id uuid PRIMARY KEY,
    product_id uuid NOT NULL REFERENCES product.products(id),
    context jsonb NOT NULL,
    resource_id varchar(128) NOT NULL,
    resource_version varchar(128) NOT NULL,
    document_key varchar(64) NOT NULL,
    mode varchar(4) NOT NULL CHECK (mode IN ('view','edit')),
    save_callback_url varchar(4096) NOT NULL,
    callback_events jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(callback_events)='array'),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION product.guard_office_session() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'OFFICE_SESSION_IMMUTABLE'; END IF;
 IF (to_jsonb(NEW)-'callback_events') IS DISTINCT FROM (to_jsonb(OLD)-'callback_events')
 OR jsonb_typeof(NEW.callback_events) IS DISTINCT FROM 'array'
 OR jsonb_array_length(NEW.callback_events)<jsonb_array_length(OLD.callback_events)
 OR EXISTS(SELECT 1 FROM jsonb_array_elements(OLD.callback_events) WITH ORDINALITY old_event(value,pos)
 WHERE NEW.callback_events->(old_event.pos::integer-1) IS DISTINCT FROM old_event.value)
 THEN RAISE EXCEPTION 'OFFICE_SESSION_IMMUTABLE'; END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS office_session_immutable ON product.office_sessions;
CREATE TRIGGER office_session_immutable BEFORE UPDATE OR DELETE ON product.office_sessions
FOR EACH ROW EXECUTE FUNCTION product.guard_office_session();
REVOKE ALL ON FUNCTION product.guard_office_session() FROM PUBLIC;

-- ===========================================================================
-- Remove table and column grants before granting the runtime's narrow writes.
-- ===========================================================================
GRANT USAGE ON SCHEMA product TO svc_platform_api;
GRANT USAGE ON SCHEMA appoidc TO svc_platform_api;
GRANT SELECT(redirect_uris) ON appoidc.oidc_clients TO svc_platform_api;
REVOKE ALL ON product.office_sessions FROM PUBLIC,svc_auth_bff,svc_admin_bff,svc_opera_bff,svc_console_bff,svc_platform_api,platform_svc;
REVOKE ALL(id,product_id,context,resource_id,resource_version,document_key,mode,save_callback_url,callback_events,created_at)
 ON product.office_sessions FROM PUBLIC,svc_auth_bff,svc_admin_bff,svc_opera_bff,svc_console_bff,svc_platform_api,platform_svc;
GRANT SELECT,INSERT ON product.office_sessions TO svc_platform_api,platform_svc;
GRANT UPDATE(callback_events) ON product.office_sessions TO svc_platform_api;
GRANT UPDATE(product_id,context,resource_id,resource_version,document_key,mode,save_callback_url,callback_events)
 ON product.office_sessions TO platform_svc;
COMMIT;
