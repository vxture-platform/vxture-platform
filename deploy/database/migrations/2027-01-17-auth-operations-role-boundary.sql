-- Limit Auth operations writes to the boundaries exercised by its runtime.
-- @package @vxture/database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-23
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '20s';

-- Auth operations consumes the facts below through its own connection.
-- The owning Billing, Metering, and Provisioning paths retain their existing writers.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE
  billing.orders, billing.invoices, billing.invoice_items, billing.order_events,
  metering.usage_events, metering.usage_event_pools,
  metering.usage_summary_hours, metering.usage_summary_days,
  metering.usage_summary_weeks, metering.usage_summary_months,
  metering.usage_summary_years, provisioning.background_jobs
  FROM svc_auth_bff;
REVOKE UPDATE (status, closed_at, close_reason, updated_at)
  ON billing.orders FROM svc_auth_bff;
REVOKE UPDATE (bill_status, updated_at)
  ON billing.invoices FROM svc_auth_bff;
REVOKE UPDATE (deleted_at, updated_at)
  ON billing.invoice_items FROM svc_auth_bff;

-- The legacy schema grants also reach existing partitions directly.
DO $auth_operations_partitions$
DECLARE
  child regclass;
BEGIN
  FOR child IN
    SELECT relid FROM pg_partition_tree('metering.usage_events')
      WHERE level > 0
    UNION ALL
    SELECT relid FROM pg_partition_tree('metering.usage_event_pools')
      WHERE level > 0
  LOOP
    EXECUTE format(
      'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE %s FROM svc_auth_bff', child
    );
  END LOOP;
END
$auth_operations_partitions$;

-- New metering and provisioning relations must opt in to Auth operations writes.
ALTER DEFAULT PRIVILEGES IN SCHEMA metering, provisioning
  REVOKE INSERT, UPDATE, DELETE ON TABLES FROM svc_auth_bff;

COMMIT;
