-- Restrict product identity notifications to their registered bound context.
-- @package @vxture/repo
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-01
-- Requires the existing customer/workforce identity event migrations first.
BEGIN;
SET LOCAL lock_timeout='5s';
CREATE OR REPLACE FUNCTION session.route_identity_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE target record; next_position bigint;
BEGIN
  -- Disabled streams retain changes too. Re-enable cannot silently skip facts.
  FOR target IN
    SELECT DISTINCT r.stream_id FROM session.identity_recovery_streams r
    JOIN session.identity_change_streams stream ON stream.stream_id=r.stream_id
    JOIN session.oidc_session_clients b ON b.client_id=r.client_id
      AND b.release_channel=r.release_channel AND b.logout_uri=r.logout_uri
    JOIN session.auth_sessions s ON s.sid=b.sid
    JOIN appoidc.oidc_clients c ON c.client_id=r.client_id AND c.realm=r.realm
    WHERE s.user_id=NEW.user_id AND s.realm=NEW.realm AND r.realm=NEW.realm AND s.status='active'
      AND s.expires_at>clock_timestamp() AND (NEW.sid IS NULL OR s.sid=NEW.sid)
      AND (c.client_kind='platform' OR (c.client_kind='product'
        AND (NEW.product_id IS NULL OR NEW.product_id=c.product_id)
        AND (NEW.org_id IS NULL OR NEW.org_id=s.active_org_id)
        AND (NEW.workspace_id IS NULL OR NEW.workspace_id=s.active_workspace_id)))
    ORDER BY r.stream_id
  LOOP
    UPDATE session.identity_change_streams SET last_sequence=last_sequence+1
      WHERE stream_id=target.stream_id RETURNING last_sequence INTO next_position;
    INSERT INTO session.identity_change_events(stream_id,sequence,event_id)
      VALUES(target.stream_id,next_position,NEW.event_id);
  END LOOP;
  -- Delivery workers may use this hint later; the outbox is the durable fact.
  PERFORM pg_notify('identity_fact_changed',NEW.event_id::text);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION session.route_identity_change() FROM PUBLIC;

-- Existing operator registration roles may manage explicit scopes, never event facts.
DO $$ DECLARE role_name text; BEGIN
  FOREACH role_name IN ARRAY ARRAY['platform_svc','svc_opera_bff'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
      EXECUTE format('GRANT USAGE ON SCHEMA session TO %I',role_name);
      EXECUTE format('GRANT SELECT,INSERT ON session.identity_recovery_streams,session.identity_change_streams,session.identity_change_receivers TO %I',role_name);
      EXECUTE format('GRANT UPDATE(enabled) ON session.identity_recovery_streams,session.identity_change_streams,session.identity_change_receivers TO %I',role_name);
    END IF;
  END LOOP;
END; $$;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='svc_auth_bff') THEN
  GRANT USAGE ON SCHEMA kyc TO svc_auth_bff;
  GRANT SELECT(user_id,status) ON kyc.user_kycs TO svc_auth_bff;
 END IF;
END; $$;
-- Existing session writers change only the validated context pair and its version.
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='platform_svc') THEN
  GRANT UPDATE(active_org_id,active_workspace_id,context_version) ON session.auth_sessions TO platform_svc;
 END IF;
END; $$;
COMMIT;
