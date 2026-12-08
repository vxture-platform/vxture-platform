-- @package @vxture/database
-- @layer Infrastructure
-- @category ddl
-- @author AI-Generated
-- @date 2026-12-01

-- ===========================================================================
-- Explicit product/environment enrollment; empty on installation.
-- ===========================================================================
CREATE TABLE product.office_profiles (
    product_id uuid NOT NULL REFERENCES product.products(id),
    release_channel varchar(8) NOT NULL CHECK (release_channel IN ('stable','beta','canary')),
    enabled boolean NOT NULL DEFAULT false,
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    download_domain varchar(255) NOT NULL CHECK (download_domain ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'),
    PRIMARY KEY (product_id,release_channel)
);

-- ===========================================================================
-- Immutable session bindings; only bounded callback evidence may be appended.
-- ===========================================================================
CREATE TABLE product.office_sessions (
    id uuid PRIMARY KEY,
    product_id uuid NOT NULL REFERENCES product.products(id),
    context jsonb NOT NULL,
    resource_id varchar(128) NOT NULL,
    resource_version varchar(128) NOT NULL,
    document_key varchar(64) NOT NULL,
    expires_at timestamptz NOT NULL,
    lease_expires_at timestamptz NOT NULL,
    edit_deadline timestamptz NOT NULL,
    profile_revision bigint NOT NULL CHECK (profile_revision > 0),
    CONSTRAINT office_session_lifecycle CHECK (lease_expires_at <= edit_deadline AND edit_deadline <= expires_at AND expires_at <= edit_deadline + interval '15 minutes'),
    mode varchar(4) NOT NULL CHECK (mode IN ('view','edit')),
    acl_revision varchar(128) NOT NULL,
    callback_events jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(callback_events)='array' AND jsonb_array_length(callback_events)<=64),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_office_sessions_expiry ON product.office_sessions(expires_at);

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
