-- Persist subscription cancellation settlement before any asynchronous processing.
-- @package @vxture/bff-platform-api
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-16

-- ============================================================================
-- Durable settlement for explicit subscription cancellation.
-- ============================================================================
CREATE TABLE IF NOT EXISTS billing.subscription_cancellation_settlements (
    subscription_id     uuid PRIMARY KEY,
    order_id            uuid NOT NULL REFERENCES billing.orders(id),
    actor_type          varchar(16) NOT NULL CHECK (actor_type IN ('customer', 'operator')),
    actor_id            uuid NOT NULL,
    client_ip           varchar(64),
    cancelled_at        timestamptz NOT NULL,
    window_hours        double precision NOT NULL CHECK (window_hours > 0 AND window_hours < 'Infinity'::double precision),
    usage_ratio         double precision NOT NULL CHECK (usage_ratio BETWEEN 0 AND 1),
    consumable_share    double precision NOT NULL CHECK (consumable_share BETWEEN 0 AND 1),
    first_purchase      boolean NOT NULL,
    had_refund          boolean NOT NULL,
    outcome             varchar(32) NOT NULL DEFAULT 'pending' CHECK (outcome IN (
        'pending', 'refund_requested', 'voucher_reversed', 'no_charge', 'window_elapsed',
        'not_eligible', 'existing_refund', 'manual_review'
    )),
    refund_id           uuid REFERENCES billing.refunds(id),
    failure_code        varchar(48),
    retry_at            timestamptz NOT NULL DEFAULT now(),
    settled_at          timestamptz,
    notification_attempted_at timestamptz,
    CONSTRAINT chk_cancellation_settlement_result CHECK (
        (outcome = 'pending') = (settled_at IS NULL)
        AND (outcome = 'refund_requested') = (refund_id IS NOT NULL)
    )
);
CREATE INDEX IF NOT EXISTS idx_subscription_cancellation_settlements_pending
    ON billing.subscription_cancellation_settlements (retry_at, subscription_id)
    WHERE outcome = 'pending';
CREATE INDEX IF NOT EXISTS idx_subscription_cancellation_settlements_notifications
    ON billing.subscription_cancellation_settlements (settled_at, subscription_id)
    WHERE notification_attempted_at IS NULL
      AND outcome IN ('refund_requested', 'voucher_reversed', 'no_charge', 'window_elapsed');

DO $$ BEGIN
  ALTER TABLE billing.subscription_cancellation_settlements
    ADD CONSTRAINT fk_cancellation_settlements_subscription
    FOREIGN KEY (subscription_id) REFERENCES metering.subscriptions(id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Keep the cancellation inputs immutable. Only the recovery worker advances the record.
REVOKE UPDATE, DELETE ON billing.subscription_cancellation_settlements
  FROM platform_svc, svc_platform_api, svc_admin_bff, svc_console_bff;
GRANT SELECT, INSERT ON billing.subscription_cancellation_settlements
  TO platform_svc, svc_admin_bff, svc_console_bff;
REVOKE INSERT ON billing.subscription_cancellation_settlements FROM svc_platform_api;
GRANT SELECT ON billing.subscription_cancellation_settlements TO svc_platform_api, reporting_ro;
GRANT UPDATE (outcome, refund_id, failure_code, retry_at, settled_at, notification_attempted_at)
  ON billing.subscription_cancellation_settlements TO platform_svc, svc_platform_api;
