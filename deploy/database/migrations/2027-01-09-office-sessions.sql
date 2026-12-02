BEGIN;
-- @package @vxture/database
-- @layer Infrastructure
-- @category ddl
-- @author AI-Generated
-- @date 2026-12-01

-- ===========================================================================
-- Explicit product/environment enrollment; empty on installation.
-- ===========================================================================
CREATE TABLE IF NOT EXISTS product.office_profiles (
    product_id uuid NOT NULL REFERENCES product.products(id),
    release_channel varchar(8) NOT NULL CHECK (release_channel IN ('stable','beta','canary')),
    enabled boolean NOT NULL DEFAULT false,
    download_domain varchar(255) NOT NULL CHECK (download_domain ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'),
    PRIMARY KEY (product_id,release_channel)
);

-- ===========================================================================
-- Immutable session bindings; only bounded callback evidence may be appended.
-- ===========================================================================
CREATE TABLE IF NOT EXISTS product.office_sessions (
    id uuid PRIMARY KEY,
    product_id uuid NOT NULL REFERENCES product.products(id),
    context jsonb NOT NULL,
    resource_id varchar(128) NOT NULL,
    resource_version varchar(128) NOT NULL,
    document_key varchar(64) NOT NULL,
    expires_at timestamptz NOT NULL,
    mode varchar(4) NOT NULL CHECK (mode IN ('view','edit')),
    acl_revision varchar(128) NOT NULL,
    callback_events jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(callback_events)='array' AND jsonb_array_length(callback_events)<=64),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_office_sessions_expiry ON product.office_sessions(expires_at);

CREATE OR REPLACE FUNCTION product.guard_office_session() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'OFFICE_SESSION_IMMUTABLE'; END IF;
 IF (to_jsonb(NEW)-'callback_events') IS DISTINCT FROM (to_jsonb(OLD)-'callback_events')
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

REVOKE ALL ON product.office_profiles,product.office_sessions FROM PUBLIC;
GRANT USAGE ON SCHEMA product TO svc_platform_api;
REVOKE INSERT,UPDATE,DELETE ON product.office_profiles,product.office_sessions FROM svc_auth_bff,svc_admin_bff,svc_opera_bff,svc_console_bff,svc_platform_api;
GRANT SELECT ON product.office_profiles,product.office_sessions TO svc_platform_api;
GRANT INSERT ON product.office_sessions TO svc_platform_api;
GRANT UPDATE(callback_events) ON product.office_sessions TO svc_platform_api;
REVOKE UPDATE ON product.office_profiles FROM platform_svc;
GRANT UPDATE(enabled,download_domain) ON product.office_profiles TO platform_svc;
REVOKE UPDATE ON product.office_sessions FROM platform_svc;
GRANT UPDATE(product_id,context,resource_id,resource_version,document_key,expires_at,mode,acl_revision,callback_events) ON product.office_sessions TO platform_svc;
REVOKE DELETE ON product.office_sessions FROM platform_svc,svc_platform_api;
COMMIT;
