-- Record the request ID for each operator-confirmed subscription renewal.
-- @package vxture
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-17

BEGIN;

ALTER TABLE metering.subscription_histories
    ADD COLUMN IF NOT EXISTS renewal_request_id uuid
    CONSTRAINT chk_subscription_histories_renewal_request CHECK (
        renewal_request_id IS NULL OR (actor_type = 'operator' AND change_type = 'renewed' AND actor_id IS NOT NULL)
    );

CREATE UNIQUE INDEX IF NOT EXISTS uidx_subscription_histories_renewal_request
    ON metering.subscription_histories (subscription_id, actor_id, renewal_request_id)
    WHERE renewal_request_id IS NOT NULL;

COMMIT;
