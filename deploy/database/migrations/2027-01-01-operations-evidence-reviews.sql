-- Independent supplier receipt provenance is immutable and governance-only.
-- @package @vxture/platform-database
-- @layer Infrastructure
-- @category migration
-- @author AI-Generated
-- @date 2026-11-30
BEGIN;
SET LOCAL lock_timeout='1s';
CREATE TABLE IF NOT EXISTS metering.operations_evidence_reviews (
  receipt_ref varchar(128) PRIMARY KEY REFERENCES metering.operations_cost_evidence(receipt_ref),
  source_uri varchar(2048) NOT NULL,
  source_sha256 varchar(64) NOT NULL CHECK(source_sha256 ~ '^[a-f0-9]{64}$'),
  provider_request_id varchar(128) NOT NULL,
  reason varchar(500) NOT NULL CHECK(length(trim(reason))>0),
  request_hash varchar(64) NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE TRIGGER trg_operations_evidence_review_immutable BEFORE UPDATE OR DELETE ON metering.operations_evidence_reviews FOR EACH ROW EXECUTE FUNCTION admin.guard_operations_execution_history();
REVOKE ALL ON metering.operations_evidence_reviews FROM PUBLIC,svc_console_bff,svc_admin_bff,svc_auth_bff,svc_platform_api;
REVOKE UPDATE,DELETE,TRUNCATE ON metering.operations_evidence_reviews FROM platform_svc;
GRANT SELECT,INSERT ON metering.operations_evidence_reviews TO platform_svc;
COMMIT;
