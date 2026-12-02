-- Workspace resource read permissions.
-- @package @vxture/database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-01
BEGIN;
DO $grant$ BEGIN
IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='svc_platform_api') THEN
-- Workspace resource OBO reads: no secret, identity writes or operator authority.
GRANT USAGE ON SCHEMA access, appoidc TO svc_platform_api;
GRANT SELECT(id,status) ON access.roles TO svc_platform_api;
GRANT SELECT(role_id,permission_id) ON access.role_permissions TO svc_platform_api;
GRANT SELECT(id,perm_code,is_active) ON access.permissions TO svc_platform_api;
GRANT SELECT(client_id,product_id,status,realm,client_kind,release_channel,token_endpoint_auth_method)
  ON appoidc.oidc_clients TO svc_platform_api;
END IF;
END $grant$;
COMMIT;
