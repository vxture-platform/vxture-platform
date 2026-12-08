-- @package @vxture/database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-06
-- Ordered after the already released 2027-01-10 migration.
BEGIN;
LOCK TABLE product.office_sessions,product.office_profiles IN ACCESS EXCLUSIVE MODE;
ALTER TABLE product.office_profiles ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1 CHECK (revision>0);
DROP TRIGGER IF EXISTS office_session_immutable ON product.office_sessions;
DROP TRIGGER IF EXISTS office_profile_revision ON product.office_profiles;
ALTER TABLE product.office_sessions ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz;
ALTER TABLE product.office_sessions ADD COLUMN IF NOT EXISTS edit_deadline timestamptz;
ALTER TABLE product.office_sessions ADD COLUMN IF NOT EXISTS profile_revision bigint NOT NULL DEFAULT 1 CHECK (profile_revision>0);
-- Preserve the old expiration. Existing sessions never gain a longer lifetime.
UPDATE product.office_sessions SET lease_expires_at=expires_at WHERE lease_expires_at IS NULL;
UPDATE product.office_sessions SET edit_deadline=expires_at WHERE edit_deadline IS NULL;
ALTER TABLE product.office_sessions ALTER COLUMN lease_expires_at SET NOT NULL;
ALTER TABLE product.office_sessions ALTER COLUMN edit_deadline SET NOT NULL;
ALTER TABLE product.office_sessions DROP CONSTRAINT IF EXISTS office_session_lifecycle;
ALTER TABLE product.office_sessions ADD CONSTRAINT office_session_lifecycle CHECK
 (lease_expires_at<=edit_deadline AND edit_deadline<=expires_at AND expires_at<=edit_deadline+interval '15 minutes');
CREATE OR REPLACE FUNCTION product.guard_office_session() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'OFFICE_SESSION_IMMUTABLE'; END IF;
 IF (to_jsonb(NEW)-'callback_events'-'lease_expires_at') IS DISTINCT FROM (to_jsonb(OLD)-'callback_events'-'lease_expires_at')
 OR NEW.lease_expires_at<OLD.lease_expires_at
 OR (NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at AND (OLD.lease_expires_at<=now() OR NEW.lease_expires_at>OLD.edit_deadline))
 OR jsonb_array_length(NEW.callback_events)<jsonb_array_length(OLD.callback_events)
 OR EXISTS(SELECT 1 FROM jsonb_array_elements(OLD.callback_events) WITH ORDINALITY old_event(value,pos)
 WHERE NEW.callback_events->(old_event.pos::integer-1) IS DISTINCT FROM old_event.value)
 THEN RAISE EXCEPTION 'OFFICE_SESSION_IMMUTABLE'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER office_session_immutable BEFORE UPDATE OR DELETE ON product.office_sessions
FOR EACH ROW EXECUTE FUNCTION product.guard_office_session();
REVOKE ALL ON FUNCTION product.guard_office_session() FROM PUBLIC;

-- ===========================================================================
-- Any enrollment change fences every session from the previous generation.
-- ===========================================================================
CREATE OR REPLACE FUNCTION product.guard_office_profile() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF (NEW.enabled,NEW.download_domain) IS DISTINCT FROM (OLD.enabled,OLD.download_domain)
 THEN NEW.revision:=OLD.revision+1;
 ELSE NEW.revision:=OLD.revision;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER office_profile_revision BEFORE UPDATE ON product.office_profiles
FOR EACH ROW EXECUTE FUNCTION product.guard_office_profile();
REVOKE ALL ON FUNCTION product.guard_office_profile() FROM PUBLIC;

-- Only the governed control plane may enroll products. No credentials are created.
GRANT SELECT ON product.office_profiles TO svc_opera_bff;
GRANT INSERT(product_id,release_channel,enabled,download_domain),UPDATE(enabled,download_domain) ON product.office_profiles TO svc_opera_bff;
GRANT UPDATE(callback_events,lease_expires_at) ON product.office_sessions TO svc_platform_api;
REVOKE UPDATE ON product.office_profiles FROM platform_svc;
GRANT UPDATE(enabled,download_domain,revision) ON product.office_profiles TO platform_svc;
REVOKE UPDATE ON product.office_sessions FROM platform_svc;
GRANT UPDATE(product_id,context,resource_id,resource_version,document_key,expires_at,lease_expires_at,edit_deadline,profile_revision,mode,acl_revision,callback_events) ON product.office_sessions TO platform_svc;
COMMIT;
