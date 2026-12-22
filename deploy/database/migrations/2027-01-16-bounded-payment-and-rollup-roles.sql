-- Isolate independent invoice settlement and the usage projection.
-- @package @vxture/database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-22
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '20s';

-- Dedicated runtime roles carry no password or role membership. Provision credentials separately.
DO $bounded_roles$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['svc_billing_settlement', 'svc_usage_rollup']
  LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format(
        'CREATE ROLE %I LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
        role_name
      );
    END IF;
    IF EXISTS (
      SELECT FROM pg_roles
      WHERE rolname = role_name
        AND (NOT rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
    ) OR EXISTS (
      SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
      WHERE r.rolname = role_name
    ) THEN
      RAISE EXCEPTION '% must be an isolated unprivileged login role', role_name;
    END IF;
  END LOOP;
END
$bounded_roles$;

-- Independent invoice payment commands need reads to keep orders and add-ons in their own flows.
GRANT USAGE ON SCHEMA billing, metering TO svc_billing_settlement;
GRANT SELECT (id, tenant_id, bill_id, pay_status, pay_source, pay_channel, total_amount,
              paid_amount, currency, pay_order_no, operate_remark, status_msg)
  ON billing.payments TO svc_billing_settlement;
GRANT UPDATE (pay_status, paid_amount, paid_at, transaction_id, actor_type, actor_id,
              operate_remark, status_msg, closed_at, updated_at)
  ON billing.payments TO svc_billing_settlement;
GRANT SELECT (id, order_id, deleted_at, payable_amount, paid_amount, bill_status, paid_at)
  ON billing.invoices TO svc_billing_settlement;
GRANT UPDATE (paid_amount, bill_status, paid_at, updated_at)
  ON billing.invoices TO svc_billing_settlement;
GRANT SELECT (id, order_no, status) ON billing.orders TO svc_billing_settlement;
GRANT SELECT (invoice_id, order_no) ON metering.addon_purchases TO svc_billing_settlement;
GRANT SELECT (tenant_id, balance) ON billing.credits TO svc_billing_settlement;
GRANT INSERT (tenant_id, bill_id, transaction_no, trade_type, source_method, amount,
              currency, balance_before, balance_after, trade_status,
              related_no, remark, actor_type, actor_id), SELECT (id)
  ON billing.transactions TO svc_billing_settlement;

-- The job reads raw facts and writes only the derived projection. Its heartbeat keeps the existing pool.
GRANT USAGE ON SCHEMA metering TO svc_usage_rollup;
GRANT SELECT (workspace_id, product_id, metric_key, total_amount, created_at)
  ON metering.usage_events TO svc_usage_rollup;
GRANT SELECT (workspace_id, product_id, metric_key, period_hour, total_amount),
  INSERT (workspace_id, product_id, metric_key, period_hour, total_amount, created_at, updated_at),
  UPDATE (total_amount, updated_at)
  ON metering.usage_summary_hours TO svc_usage_rollup;
GRANT SELECT (workspace_id, product_id, metric_key, period_day, total_amount),
  INSERT (workspace_id, product_id, metric_key, period_day, total_amount, created_at, updated_at),
  UPDATE (total_amount, updated_at)
  ON metering.usage_summary_days TO svc_usage_rollup;
GRANT SELECT (workspace_id, product_id, metric_key, period_week, total_amount),
  INSERT (workspace_id, product_id, metric_key, period_week, total_amount, created_at, updated_at),
  UPDATE (total_amount, updated_at)
  ON metering.usage_summary_weeks TO svc_usage_rollup;
GRANT SELECT (workspace_id, product_id, metric_key, period_month, total_amount),
  INSERT (workspace_id, product_id, metric_key, period_month, total_amount, created_at, updated_at),
  UPDATE (total_amount, updated_at)
  ON metering.usage_summary_months TO svc_usage_rollup;
GRANT SELECT (workspace_id, product_id, metric_key, period_year, total_amount),
  INSERT (workspace_id, product_id, metric_key, period_year, total_amount, created_at, updated_at),
  UPDATE (total_amount, updated_at)
  ON metering.usage_summary_years TO svc_usage_rollup;

COMMIT;
