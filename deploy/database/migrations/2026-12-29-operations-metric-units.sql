-- Pin registered units to each immutable reservation item.
-- @package @vxture/platform-database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-11-30
BEGIN;
SET LOCAL lock_timeout='1s';
ALTER TABLE metering.operations_attempt_items ADD COLUMN IF NOT EXISTS metric_unit varchar(32);
CREATE INDEX IF NOT EXISTS idx_operations_held_expiry ON metering.operations_attempts(expires_at,id) WHERE state='held';
COMMIT;
