BEGIN;
-- @package @vxture/database
-- @layer Infrastructure
-- @category ddl
-- @author AI-Generated
-- @date 2026-12-01
-- Explicit empty-by-default transition enrollment, not a Runtime Registry.
CREATE TABLE IF NOT EXISTS product.runtime_gateway_profiles (
    product_id uuid NOT NULL REFERENCES product.products(id),
    release_channel varchar(8) NOT NULL CHECK (release_channel='stable'),
    capability varchar(128) NOT NULL CHECK (capability ~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$'),
    product_client_id varchar(64) NOT NULL,
    endpoint_code varchar(128) NOT NULL,
    enabled boolean NOT NULL DEFAULT false,
    PRIMARY KEY(product_id,release_channel,capability)
);

DO $runtime$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='svc_runtime_gateway') THEN CREATE ROLE svc_runtime_gateway NOLOGIN; END IF; END $runtime$;
GRANT USAGE ON SCHEMA product TO svc_runtime_gateway;
GRANT SELECT ON product.runtime_gateway_profiles TO svc_runtime_gateway,svc_auth_bff;
GRANT SELECT(id,product_code,status,deleted_at) ON product.products TO svc_runtime_gateway;
REVOKE INSERT,UPDATE,DELETE ON product.runtime_gateway_profiles FROM svc_runtime_gateway,svc_auth_bff,svc_console_bff,svc_platform_api;
REVOKE UPDATE ON product.runtime_gateway_profiles FROM platform_svc;
GRANT UPDATE(product_client_id,endpoint_code,enabled) ON product.runtime_gateway_profiles TO platform_svc;
COMMIT;
