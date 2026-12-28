-- Store the signed-in employee's avatar separately from customer avatars.
-- @package @vxture/database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-12-28
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '20s';

CREATE TABLE IF NOT EXISTS admin.operator_avatar (
    operator_id uuid PRIMARY KEY REFERENCES admin.operator_account(id) ON DELETE CASCADE,
    public_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    content_type varchar(16) NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
    bytes bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 1048576),
    updated_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON admin.operator_avatar FROM PUBLIC, reporting_ro, svc_admin_bff,
    svc_console_bff, svc_opera_bff, svc_platform_api;
REVOKE UPDATE ON admin.operator_avatar FROM platform_svc;
REVOKE UPDATE ON admin.operator_avatar FROM svc_auth_bff;
GRANT SELECT, INSERT, DELETE ON admin.operator_avatar TO svc_auth_bff, platform_svc;
GRANT UPDATE (public_id, content_type, bytes, updated_at) ON admin.operator_avatar TO platform_svc;
GRANT UPDATE (public_id, content_type, bytes, updated_at) ON admin.operator_avatar TO svc_auth_bff;

COMMIT;
