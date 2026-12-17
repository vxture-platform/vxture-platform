-- Persist operator subscription notices with the committed lifecycle action.
-- @package vxture
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-17

BEGIN;

CREATE TABLE IF NOT EXISTS metering.operator_subscription_notices (
    history_id          uuid PRIMARY KEY REFERENCES metering.subscription_histories(id) ON DELETE CASCADE,
    position            bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    subscription_id     uuid NOT NULL,
    tenant_id           uuid NOT NULL,
    action              varchar(16) NOT NULL CHECK (action IN ('renewed', 'suspended', 'resumed')),
    product_name        text NOT NULL,
    plan_name           text NOT NULL,
    end_at              timestamptz,
    created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
    available_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
    attempt_count       integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    outcome             varchar(24) NOT NULL DEFAULT 'pending' CHECK (
        outcome IN ('pending', 'delivered', 'preference_skipped', 'no_recipients')
    ),
    completed_at        timestamptz,
    CONSTRAINT chk_operator_subscription_notice_result CHECK (
        (outcome = 'pending') = (completed_at IS NULL)
    ),
    CONSTRAINT chk_operator_subscription_notice_term CHECK (action <> 'renewed' OR end_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_operator_subscription_notices_due
    ON metering.operator_subscription_notices (available_at, position) WHERE outcome = 'pending';
CREATE INDEX IF NOT EXISTS idx_operator_subscription_notices_order
    ON metering.operator_subscription_notices (subscription_id, position) WHERE outcome = 'pending';

-- Admin records the snapshot. The worker may only advance the delivery state.
REVOKE UPDATE ON metering.operator_subscription_notices FROM platform_svc;
REVOKE DELETE ON metering.operator_subscription_notices FROM platform_svc;
REVOKE ALL ON metering.operator_subscription_notices
  FROM svc_auth_bff, svc_console_bff, svc_admin_bff, svc_platform_api;
REVOKE ALL ON SEQUENCE metering.operator_subscription_notices_position_seq
  FROM svc_auth_bff, svc_console_bff, svc_admin_bff, svc_platform_api, platform_svc;
GRANT SELECT, INSERT ON metering.operator_subscription_notices TO platform_svc;
GRANT INSERT ON metering.operator_subscription_notices TO svc_admin_bff;
GRANT SELECT ON metering.operator_subscription_notices TO svc_platform_api, reporting_ro;
GRANT UPDATE (available_at, attempt_count, outcome, completed_at) ON metering.operator_subscription_notices TO platform_svc;
GRANT UPDATE (available_at, attempt_count, outcome, completed_at) ON metering.operator_subscription_notices TO svc_platform_api;

COMMIT;
