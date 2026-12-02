-- @package @vxture/database
-- @layer Infrastructure
-- @category ddl
-- @author AI-Generated
-- @date 2026-12-01
-- Explicit empty-by-default transition enrollment, not a Runtime Registry.
CREATE TABLE product.runtime_gateway_profiles (
    product_id uuid NOT NULL REFERENCES product.products(id),
    release_channel varchar(8) NOT NULL CHECK (release_channel='stable'),
    capability varchar(128) NOT NULL CHECK (capability ~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$'),
    product_client_id varchar(64) NOT NULL,
    endpoint_code varchar(128) NOT NULL,
    enabled boolean NOT NULL DEFAULT false,
    PRIMARY KEY(product_id,release_channel,capability)
);
