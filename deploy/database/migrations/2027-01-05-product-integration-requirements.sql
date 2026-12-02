-- @package @vxture/repo
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-01
-- Nullable declarations preserve unknown applicability for existing products.
BEGIN;
ALTER TABLE product.products ADD COLUMN IF NOT EXISTS integration_requirements jsonb;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'product.products'::regclass AND conname = 'chk_products_integration_requirements') THEN
    ALTER TABLE product.products ADD CONSTRAINT chk_products_integration_requirements CHECK (
      integration_requirements IS NULL OR (
        jsonb_typeof(integration_requirements) = 'object'
        AND integration_requirements - 'atlas' - 'runos' = '{}'::jsonb
        AND coalesce(jsonb_typeof(integration_requirements->'atlas'), 'null') IN ('boolean','null')
        AND coalesce(jsonb_typeof(integration_requirements->'runos'), 'null') IN ('boolean','null')
      )
    );
  END IF;
END $$;
GRANT UPDATE (integration_requirements) ON product.products TO platform_svc;
COMMIT;
