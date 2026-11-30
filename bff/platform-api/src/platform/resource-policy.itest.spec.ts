/**
 * Resource policy projection without commercial seed dependencies.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PlatformEntitlementsService } from "./platform-entitlements.service";

const url = process.env.OPERATIONS_COST_TEST_URL;
describe.skipIf(!url)("tenant resource policy PostgreSQL", () => {
  let pool: Pool, workspace: string, product: string, code: string;
  beforeAll(async () => {
    const parsed = new URL(url!);
    if (
      parsed.hostname !== "127.0.0.1" ||
      !parsed.pathname.startsWith("/p2_cost_")
    )
      throw Error("Dedicated local test database required");
    pool = new Pool({ connectionString: url });
    const user = randomUUID(),
      tenant = randomUUID();
    workspace = randomUUID();
    product = randomUUID();
    code = `resource-${product.slice(0, 8)}`;
    await pool.query(
      "INSERT INTO account.users(id,account,phone,phone_verified_at,source) VALUES($1,$2,$3,now(),'web')",
      [
        user,
        user,
        `+8613${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`,
      ],
    );
    await pool.query(
      "INSERT INTO tenancy.tenants(id,name,type,owner_user_id) VALUES($1,'Resource fixture','organization',$2)",
      [tenant, user],
    );
    await pool.query(
      "INSERT INTO tenancy.workspaces(id,tenant_id,name,is_default) VALUES($1,$2,'Resource fixture',true)",
      [workspace, tenant],
    );
    await pool.query(
      "INSERT INTO product.products(id,product_code,product_name,product_type,layer) VALUES($1,$2,'Resource fixture','undefined','L2')",
      [product, code],
    );
  });
  afterAll(async () => {
    await pool?.end();
  });
  it("exposes observation without a quota while preserving the absence of a subscription", async () => {
    const view = (
      await new PlatformEntitlementsService(pool).resolve(workspace, [code])
    )[code]!;
    expect(view).toMatchObject({
      status: null,
      tier: null,
      bundled: false,
      quota_pools: [],
    });
    expect(view.resource_policies).toContainEqual({
      metric: "runos.call",
      kind: "counter",
      unit: "call",
      quota_policy: "observe",
      provider_audience: "runos",
    });
    expect(view.resource_policies).toContainEqual({
      metric: "runos.sandbox_mb_ms",
      kind: "counter",
      unit: "mb_ms",
      quota_policy: "hard",
      provider_audience: "runos",
    });
    expect(
      view.resource_policies?.some((p) => p.metric === "compute.gpu"),
    ).toBe(false);
  });
  it("projects legacy lightweight pools as soft rather than granting hard quota authority", async () => {
    await pool.query(
      "INSERT INTO metering.quota_pools(workspace_id,product_id,metric_key,quota_limit,quota_used,pool_source) VALUES($1,$2,'runos.call',10,3,'manual_override')",
      [workspace, product],
    );
    const view = (
      await new PlatformEntitlementsService(pool).resolve(workspace, [code])
    )[code]!;
    expect(
      view.quota_pools.find((p) => p.metric === "runos.call"),
    ).toMatchObject({ enforcement: "soft", limit: 10, remaining: 7 });
  });
});
