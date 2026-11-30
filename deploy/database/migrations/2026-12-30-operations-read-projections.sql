-- Auth serves client-bound operations history without governance write access.
-- @package @vxture/platform-database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-11-30
BEGIN;
SET LOCAL lock_timeout='1s';
GRANT SELECT ON metering.operations_attempts,metering.operations_attempt_items,
  metering.operations_attempt_facts,metering.operations_attempt_events,
  metering.operations_settlements,metering.operations_cost_entries,
  metering.usage_events,metering.operations_quota_periods,metering.quota_pools TO svc_auth_bff;
-- A singleton insert initializes a shared signing key; updates/deletes remain denied.
GRANT SELECT,INSERT ON metering.operations_cost_cursor_key TO svc_auth_bff;
GRANT SELECT,INSERT ON admin.operations_execution_commands TO platform_svc;
GRANT INSERT ON admin.operations_execution_events TO platform_svc;
COMMIT;
