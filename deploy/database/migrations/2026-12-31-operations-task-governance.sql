-- Governance can revoke existing tasks without creating product authority.
-- @package @vxture/platform-database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-11-30
BEGIN;
SET LOCAL lock_timeout='1s';
GRANT UPDATE(revoked_at,revision) ON admin.operations_task_grants TO platform_svc;
COMMIT;
