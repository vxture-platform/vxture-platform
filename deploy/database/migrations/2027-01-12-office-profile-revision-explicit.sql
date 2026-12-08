-- Require an explicit enrollment generation after the legacy session backfill.
-- @package @vxture/database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-08
BEGIN;
ALTER TABLE product.office_sessions ALTER COLUMN profile_revision DROP DEFAULT;
COMMIT;
