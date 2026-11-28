BEGIN;
ALTER TABLE support.audit_logs ALTER COLUMN actor_console TYPE varchar(64);
-- Product operations admission belongs to workforce; product references stay bare.
-- @package @vxture/platform-database
-- @layer Infrastructure
-- @category schema
-- @author AI-Generated
-- @date 2026-11-29

CREATE UNIQUE INDEX IF NOT EXISTS uq_oidc_product_realm_channel
    ON appoidc.oidc_clients(product_id,realm,release_channel) WHERE client_kind='product';

CREATE TABLE IF NOT EXISTS admin.product_operations (
    product_id uuid PRIMARY KEY,
    enabled boolean NOT NULL DEFAULT false,
    revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS admin.product_operations_members (
    product_id uuid NOT NULL REFERENCES admin.product_operations(product_id),
    operator_id uuid NOT NULL REFERENCES admin.operator_account(id),
    role varchar(16) NOT NULL CHECK (role IN ('owner','member')),
    revoked_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (product_id, operator_id)
);
CREATE INDEX IF NOT EXISTS idx_product_operations_operator
    ON admin.product_operations_members(operator_id) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS admin.product_operations_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    product_id uuid NOT NULL REFERENCES admin.product_operations(product_id),
    revision bigint NOT NULL,
    actor_id uuid,
    actor_console varchar(64),
    action varchar(64) NOT NULL,
    subject_id uuid,
    reason varchar(500) NOT NULL,
    data jsonb NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (product_id, revision)
);
CREATE TABLE IF NOT EXISTS admin.product_operations_commands (
    product_id uuid NOT NULL REFERENCES admin.product_operations(product_id),
    actor_id uuid NOT NULL,
    idempotency_key varchar(128) NOT NULL,
    request_hash varchar(64) NOT NULL,
    response jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(product_id, actor_id, idempotency_key)
);

-- ============================================================================
-- Employee disable is never vetoed by ownership. Version changes are durable.
-- ============================================================================
CREATE OR REPLACE FUNCTION admin.invalidate_product_operations_employee()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE item record; next_revision bigint;
BEGIN
  IF OLD.status IS NOT DISTINCT FROM NEW.status
     AND OLD.deleted_at IS NOT DISTINCT FROM NEW.deleted_at
     AND OLD.is_workforce_visible IS NOT DISTINCT FROM NEW.is_workforce_visible THEN RETURN NEW; END IF;
  FOR item IN
    SELECT product_id FROM admin.product_operations_members
      WHERE operator_id=NEW.id AND revoked_at IS NULL ORDER BY product_id
  LOOP
    -- Use the same configuration-before-membership lock order as mutations.
    UPDATE admin.product_operations SET revision=revision+1,updated_at=now()
      WHERE product_id=item.product_id RETURNING revision INTO next_revision;
    IF NEW.status <> 'active' OR NEW.deleted_at IS NOT NULL OR NOT NEW.is_workforce_visible THEN
      UPDATE admin.product_operations_members SET revoked_at=now(),updated_at=now()
        WHERE product_id=item.product_id AND operator_id=NEW.id AND revoked_at IS NULL;
    END IF;
    INSERT INTO admin.product_operations_events
      (product_id,revision,actor_id,action,subject_id,reason,data)
      VALUES(item.product_id,next_revision,NEW.updated_by,'employee.status_changed',
        NEW.id,'Central employee lifecycle changed',
        jsonb_build_object('status',NEW.status,'deleted',NEW.deleted_at IS NOT NULL));
  END LOOP;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION admin.invalidate_product_operations_employee() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_product_operations_employee ON admin.operator_account;
CREATE TRIGGER trg_product_operations_employee
  AFTER UPDATE OF status,deleted_at,is_workforce_visible ON admin.operator_account
  FOR EACH ROW EXECUTE FUNCTION admin.invalidate_product_operations_employee();

CREATE OR REPLACE FUNCTION admin.protect_product_operations_history()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Product operations history is immutable'; END $$;
REVOKE ALL ON FUNCTION admin.protect_product_operations_history() FROM PUBLIC;
DROP TRIGGER IF EXISTS trg_product_operations_events_immutable ON admin.product_operations_events;
CREATE TRIGGER trg_product_operations_events_immutable
  BEFORE UPDATE OR DELETE OR TRUNCATE ON admin.product_operations_events
  FOR EACH STATEMENT EXECUTE FUNCTION admin.protect_product_operations_history();
DROP TRIGGER IF EXISTS trg_product_operations_commands_immutable ON admin.product_operations_commands;
CREATE TRIGGER trg_product_operations_commands_immutable
  BEFORE UPDATE OR DELETE OR TRUNCATE ON admin.product_operations_commands
  FOR EACH STATEMENT EXECUTE FUNCTION admin.protect_product_operations_history();

-- Restrict operations records after the legacy schema-wide role grants.
REVOKE ALL ON admin.product_operations,admin.product_operations_members,admin.product_operations_events,admin.product_operations_commands FROM svc_console_bff,svc_admin_bff;
REVOKE DELETE,TRUNCATE ON admin.product_operations,admin.product_operations_members FROM platform_svc,svc_auth_bff;
REVOKE UPDATE,DELETE,TRUNCATE ON admin.product_operations_events,admin.product_operations_commands FROM platform_svc,svc_auth_bff;
GRANT SELECT,INSERT,UPDATE ON admin.product_operations,admin.product_operations_members TO platform_svc,svc_auth_bff;
GRANT SELECT,INSERT ON admin.product_operations_events,admin.product_operations_commands TO platform_svc,svc_auth_bff;
COMMIT;