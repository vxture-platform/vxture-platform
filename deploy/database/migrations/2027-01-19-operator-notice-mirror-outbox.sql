-- Persist operator notice snapshots when the customer inbox insert commits.
-- @package @vxture/database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-25

BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '20s';

CREATE TABLE IF NOT EXISTS support.operator_mirror_outbox (
    reference_id varchar(128) PRIMARY KEY,
    severity varchar(16) NOT NULL CHECK (severity IN ('info', 'warning')),
    title varchar(256) NOT NULL,
    body text NOT NULL,
    link varchar(512),
    expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    available_at timestamptz NOT NULL DEFAULT now(),
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_operator_mirror_outbox_due
    ON support.operator_mirror_outbox (available_at, reference_id)
    WHERE completed_at IS NULL;

REVOKE ALL ON support.operator_mirror_outbox
    FROM svc_auth_bff, svc_admin_bff, svc_console_bff, svc_platform_api;
GRANT USAGE ON SCHEMA support TO svc_platform_api;
GRANT SELECT ON support.operator_mirror_outbox TO reporting_ro, svc_platform_api;
GRANT INSERT (reference_id, severity, title, body, link, expires_at)
    ON support.operator_mirror_outbox TO svc_admin_bff, svc_console_bff, svc_platform_api;

REVOKE UPDATE ON support.operator_mirror_outbox FROM platform_svc;
REVOKE INSERT, DELETE ON support.operator_mirror_outbox FROM platform_svc;
GRANT SELECT ON support.operator_mirror_outbox TO platform_svc;
GRANT INSERT (reference_id, severity, title, body, link, expires_at)
    ON support.operator_mirror_outbox TO platform_svc;
GRANT UPDATE (available_at, attempt_count, completed_at) ON support.operator_mirror_outbox TO platform_svc;
GRANT UPDATE (available_at, attempt_count, completed_at) ON support.operator_mirror_outbox TO svc_platform_api;

COMMIT;
