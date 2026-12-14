/**
 * Customer-facing C2/C3 projections and absolute inventory in an isolated PG.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-13
 */
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// ⚠️ 跨层引用: Only the public domain service type describes the unused writer.
import type { ConsumeService } from "@vxture/service-subscription";
import { PlatformEntitlementsService } from "./platform-entitlements.service";
import { PlatformUsageService } from "./platform-usage.service";

// ============================================================================
// Fixture identities are local to the runner-owned database.
// ============================================================================
const connection = process.env.PRODUCT_CONTRACT_TEST_DATABASE_URL;
const run = process.env.CI === "true" && Boolean(connection);
const user = randomUUID(),
  tenant = randomUUID(),
  workspace = randomUUID(),
  workspaceB = randomUUID();
const product = randomUUID(),
  host = randomUUID();
const metric = "contract.api";
describe.runIf(run)("product contracts: customer read and inventory", () => {
  let pool: Pool;
  let c2: PlatformEntitlementsService;
  let c3: PlatformUsageService;
  let standalone: string;
  let bundle: string;
  beforeAll(async () => {
    const url = new URL(connection!);
    if (
      !/^\/product_contract_[a-f0-9]{32}$/.test(url.pathname) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    )
      throw new Error("Dedicated loopback contract database required");
    pool = new Pool({ connectionString: connection, max: 1 });
    c2 = new PlatformEntitlementsService(pool);
    // The read/gauge paths must never call the consume dependency.
    const unused = {
      consume: () => {
        throw new Error("Read or inventory unexpectedly consumed quota");
      },
    } as unknown as ConsumeService;
    c3 = new PlatformUsageService(pool, unused);
    await pool.query(
      `INSERT INTO account.users(id,account,phone,phone_verified_at,source)
      VALUES($1,'contract-reader','+8613800000761',now(),'web')`,
      [user],
    );
    await pool.query(
      `INSERT INTO tenancy.tenants(id,name,type,owner_user_id) VALUES($1,'Contract reader','organization',$2)`,
      [tenant, user],
    );
    for (const id of [workspace, workspaceB])
      await pool.query(
        `INSERT INTO tenancy.workspaces(id,tenant_id,name,is_default) VALUES($1::uuid,$2::uuid,$1::text,false)`,
        [id, tenant],
      );
    const tenantRole = randomUUID();
    const workspaceRole = randomUUID();
    await pool.query(
      `INSERT INTO access.roles(id,role_code,scope)
      VALUES($1,'contract-reader','tenant'),($2,'contract-reader','workspace')`,
      [tenantRole, workspaceRole],
    );
    await pool.query(
      `INSERT INTO tenancy.tenant_memberships(tenant_id,user_id,role_id,role_scope,status)
      VALUES($1,$2,$3,'tenant','active')`,
      [tenant, user, tenantRole],
    );
    for (const id of [workspace, workspaceB])
      await pool.query(
        `INSERT INTO tenancy.workspace_memberships(workspace_id,tenant_id,user_id,role_id,role_scope,status)
        VALUES($1,$2,$3,$4,'workspace','active')`,
        [id, tenant, user, workspaceRole],
      );
    for (const [id, code] of [
      [product, "contract-reader"],
      [host, "contract-reader-host"],
    ]) {
      await pool.query(
        `INSERT INTO product.products(id,product_code,product_name,product_type,status,standalone_subscribable)
        VALUES($1,$2,$2,'agent','active',true)`,
        [id, code],
      );
      await pool.query(
        `INSERT INTO product.product_metrics(product_id,metric_key,merge_strategy,consume_mode,metric_unit,reset_period,cost_class)
        VALUES($1,$2,'pool','divisible','calls','none','cost_bearing'),($1,'seat.max','max',NULL,'seats','none',NULL)`,
        [id, metric],
      );
    }
    await pool.query(
      `INSERT INTO product.platform_metrics(metric_key,kind,reset_period,status) VALUES('storage.bytes','gauge','none','active') ON CONFLICT DO NOTHING`,
    );
    bundle = await coverage(host, true, 7);
  });
  afterAll(async () => {
    await pool?.end();
  });

  async function coverage(primary: string, withBundle: boolean, limit: number) {
    const plan = randomUUID(),
      version = randomUUID(),
      subscription = randomUUID();
    await pool.query(
      `INSERT INTO product.plans(id,plan_code,plan_name) VALUES($1::uuid,$1::text,$1::text)`,
      [plan],
    );
    await pool.query(
      `INSERT INTO product.plan_versions(id,plan_id,version_no) VALUES($1,$2,1)`,
      [version, plan],
    );
    await pool.query(
      `INSERT INTO product.plan_components(plan_version_id,product_id,tier,component_role,priority,quota)
      VALUES($1,$2,'business','primary',100,$3::jsonb)`,
      [
        version,
        primary,
        JSON.stringify({ [metric]: limit, "seat.max": limit }),
      ],
    );
    if (withBundle)
      await pool.query(
        `INSERT INTO product.plan_components(plan_version_id,product_id,tier,component_role,priority,quota)
      VALUES($1,$2,NULL,'bundled',10,$3::jsonb)`,
        [
          version,
          product,
          JSON.stringify({ [metric]: limit, "seat.max": limit }),
        ],
      );
    await pool.query(
      `UPDATE product.plan_versions SET status='published',is_locked=true WHERE id=$1`,
      [version],
    );
    await pool.query(
      `UPDATE product.plans SET current_version_id=$2 WHERE id=$1`,
      [plan, version],
    );
    await pool.query(
      `INSERT INTO metering.subscriptions(id,tenant_id,workspace_id,plan_version_id,subscription_kind,cycle_unit,cycle_count,status,start_at,created_by_type,created_by_id)
      VALUES($1,$2,$3,$4,'paid','year',1,'active',now(),'customer',$5)`,
      [subscription, tenant, workspace, version, user],
    );
    await pool.query(
      `INSERT INTO metering.quota_pools(workspace_id,subscription_id,product_id,metric_key,quota_limit,quota_used,priority,component_role,pool_source,reset_period,status)
      VALUES($1,$2,$3,$4,$5,0,$6,$7,'subscription','none','active')`,
      [
        workspace,
        subscription,
        product,
        metric,
        limit,
        withBundle ? 10 : 100,
        withBundle ? "bundled" : "primary",
      ],
    );
    return subscription;
  }
  const view = async () =>
    (await c2.resolve(workspace, ["contract-reader"]))["contract-reader"]!;

  // ============================================================================
  // One product may have bundled and independent coverage without replacement.
  // ============================================================================
  it("projects bundled-only, coexisting and standalone-only coverage without inventing a tier", async () => {
    expect(await view()).toMatchObject({
      tier: null,
      bundled: true,
      limits: { "seat.max": 7 },
    });
    standalone = await coverage(product, false, 11);
    expect(await view()).toMatchObject({
      tier: "business",
      bundled: true,
      limits: { "seat.max": 11 },
    });
    expect(
      (await c3.readPools(workspace, product, metric)).map(
        (p) => p.view.remaining,
      ),
    ).toEqual([7, 11]);
    await pool.query(
      `UPDATE metering.subscriptions SET status='cancelled' WHERE id=$1`,
      [bundle],
    );
    expect(await view()).toMatchObject({
      tier: "business",
      bundled: false,
      limits: { "seat.max": 11 },
    });
  });
  it("keeps C2 and C3 pools for future expiring coverage", async () => {
    await pool.query(
      `UPDATE metering.subscriptions SET status='expiring',end_at=now()+interval '1 day',auto_renew=false WHERE id=$1`,
      [standalone],
    );
    const entitlement = await view();
    expect(entitlement).toMatchObject({
      status: "expiring",
      tier: "business",
      cancel_at_period_end: true,
    });
    expect(
      entitlement.quota_pools.find((p) => p.metric === metric)?.remaining,
    ).toBe(11);
    expect(
      (await c3.readPools(workspace, product, metric)).map(
        (p) => p.view.remaining,
      ),
    ).toEqual([11]);
  });
  it.each([
    "null",
    "past",
    "boundary",
    "deleted",
    "cancelled",
    "expired",
    "overdue",
    "suspended",
  ])("excludes %s coverage identically in C2 and C3", async (condition) => {
    // A one-connection transaction gives NOW() the exact same expiry boundary.
    await pool.query("BEGIN");
    try {
      await pool.query(
        `UPDATE metering.subscriptions SET status='expiring',end_at=now()+interval '1 day',deleted_at=NULL WHERE id=$1`,
        [standalone],
      );
      if (condition === "null")
        await pool.query(
          `UPDATE metering.subscriptions SET end_at=NULL WHERE id=$1`,
          [standalone],
        );
      else if (condition === "past")
        await pool.query(
          `UPDATE metering.subscriptions SET end_at=now()-interval '1 second' WHERE id=$1`,
          [standalone],
        );
      else if (condition === "boundary")
        await pool.query(
          `UPDATE metering.subscriptions SET end_at=now() WHERE id=$1`,
          [standalone],
        );
      else if (condition === "deleted")
        await pool.query(
          `UPDATE metering.subscriptions SET deleted_at=now() WHERE id=$1`,
          [standalone],
        );
      else
        await pool.query(
          `UPDATE metering.subscriptions SET status=$2 WHERE id=$1`,
          [standalone, condition],
        );
      expect(
        (await view()).quota_pools.filter((p) => p.metric === metric),
      ).toEqual([]);
      expect(await c3.readPools(workspace, product, metric)).toEqual([]);
    } finally {
      await pool.query("ROLLBACK");
    }
  });

  // ============================================================================
  // Inventory is an ordered absolute snapshot, independent of paid AI events.
  // ============================================================================
  it("applies newer inventory, rejects timestamp conflicts and isolates products/workspaces without AI deductions", async () => {
    const eventCounts = async () =>
      (
        await pool.query(`SELECT
        (SELECT count(*) FROM metering.usage_events)::text events,
        (SELECT count(*) FROM metering.token_usage_events)::text ai_events`)
      ).rows[0];
    const before = await eventCounts();
    const base = {
      workspaceId: workspace,
      productId: product,
      metricKey: "storage.bytes",
      value: "100",
      observedAt: new Date("2032-01-01T00:00:00Z"),
    };
    expect(await c3.recordGauge(base)).toMatchObject({
      applied: true,
      value: "100",
    });
    expect(await c3.recordGauge(base)).toMatchObject({
      applied: false,
      value: "100",
    });
    expect(
      await c3.recordGauge({
        ...base,
        value: "90",
        observedAt: new Date("2031-12-31T00:00:00Z"),
      }),
    ).toMatchObject({ applied: false, value: "100" });
    await expect(
      c3.recordGauge({ ...base, value: "101" }),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      await c3.recordGauge({
        ...base,
        value: "200",
        observedAt: new Date("2032-01-02T00:00:00Z"),
      }),
    ).toMatchObject({ applied: true, value: "200" });
    await c3.recordGauge({ ...base, workspaceId: workspaceB, value: "30" });
    await c3.recordGauge({ ...base, productId: host, value: "40" });
    const snapshots = await pool.query(
      `SELECT g.value::text FROM metering.usage_gauges g WHERE workspace_id=ANY($1::uuid[]) ORDER BY g.value`,
      [[workspace, workspaceB]],
    );
    expect(snapshots.rows.map((r) => r.value)).toEqual(["30", "40", "200"]);
    expect(await eventCounts()).toEqual(before);
  });
});
