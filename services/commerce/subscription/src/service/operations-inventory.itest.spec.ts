/**
 * Real database inventory isolation, authority and ordered snapshot acceptance.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { beforeAll, afterAll, beforeEach, describe, it, expect } from "vitest";
import {
  OperationsInventoryService,
  inventoryIdentity,
  type InventoryIdentity,
} from "./operations-inventory.service";
import { InventoryRepository } from "../repository/inventory.repository";
import { OperationsCostService } from "./operations-cost.service";
const url = process.env.OPERATIONS_COST_TEST_URL;

// ============================================================================
// Only isolated local M2 acceptance databases can receive these fixtures.
// ============================================================================
describe.skipIf(!url)("operations inventory PostgreSQL", () => {
  let pool: Pool,
    service: OperationsInventoryService,
    identity: InventoryIdentity,
    actor: string;
  beforeAll(async () => {
    const u = new URL(url!);
    if (
      !["localhost", "127.0.0.1"].includes(u.hostname) ||
      !u.pathname.startsWith("/p2_cost_m2_")
    )
      throw Error("Dedicated local M2 database required");
    pool = new Pool({ connectionString: url, max: 8 });
    service = new OperationsInventoryService(pool);
    await pool.query(
      "INSERT INTO product.platform_metrics(metric_key,kind,metric_unit,status) VALUES('storage.bytes','gauge','bytes','active') ON CONFLICT DO NOTHING",
    );
  });
  beforeEach(async () => {
    const product = randomUUID(),
      subject = randomUUID(),
      client = `inventory-${randomUUID()}`;
    actor = randomUUID();
    await pool.query(
      "INSERT INTO product.products(id,product_code,product_type,product_name,layer) VALUES($1,$2,'undefined','Inventory test','L3')",
      [product, product],
    );
    await pool.query(
      "INSERT INTO metering.cost_subjects(id,kind,product_id,environment) VALUES($1,'product_operations',$2,'stable')",
      [subject, product],
    );
    await pool.query(
      "INSERT INTO appoidc.oidc_clients(client_id,product_id,realm,release_channel,redirect_uris) VALUES($1,$2,'workforce','stable','{}')",
      [client, product],
    );
    await pool.query(
      "INSERT INTO admin.operations_metering_profiles(product_id,environment,enabled,revision) VALUES($1,'stable',true,1)",
      [product],
    );
    identity = {
      client_id: client,
      product_id: product,
      environment: "stable",
      cost_subject_id: subject,
      profile_revision: "1",
    };
  });
  afterAll(async () => {
    await pool?.end();
  });
  const body = (
    value = "123",
    time = new Date(Date.now() - 1000).toISOString(),
  ) => ({ metric: "storage.bytes", value, observed_at: time });
  it("preserves exact integers, duplicates, conflicts and superseded receipts", async () => {
    const input = body("9007199254740993");
    const first = await service.write(identity, input);
    expect(first.status).toBe("applied");
    expect(first.current.value).toBe(input.value);
    expect(await service.write(identity, input)).toEqual({
      ...first,
      status: "duplicate",
    });
    await expect(
      service.write(identity, { ...input, value: "2" }),
    ).rejects.toMatchObject({ code: "GAUGE_SNAPSHOT_CONFLICT" });
    const stale = await service.write(
      identity,
      body("1", new Date(Date.parse(input.observed_at) - 1).toISOString()),
    );
    expect(stale).toMatchObject({
      status: "superseded",
      current: first.current,
      received_at: first.received_at,
    });
  });
  it("accepts maintenance while execution disabled and isolates environments", async () => {
    expect((await service.write(identity, body())).status).toBe("applied");
    expect(
      (await service.read(identity.product_id, "stable")).items[0],
    ).toMatchObject({ value: "123", admission: "subject_disabled" });
    expect(
      (await service.read(identity.product_id, "beta")).items[0]!.value,
    ).toBeNull();
    await expect(
      service.write({ ...identity, environment: "beta" }, body()),
    ).rejects.toMatchObject({ code: "REPORTER_REVOKED" });
    await expect(
      service.write({ ...identity, product_id: randomUUID() }, body()),
    ).rejects.toMatchObject({ status: 403 });
  });
  it("rejects revoked profile, stale revision and inactive client", async () => {
    await pool.query(
      "UPDATE admin.operations_metering_profiles SET revision=2 WHERE product_id=$1",
      [identity.product_id],
    );
    await expect(service.write(identity, body())).rejects.toMatchObject({
      status: 403,
    });
    identity.profile_revision = "2";
    await service.write(identity, body());
    await pool.query(
      "UPDATE appoidc.oidc_clients SET status='inactive' WHERE client_id=$1",
      [identity.client_id],
    );
    await expect(service.own(identity)).rejects.toMatchObject({ status: 403 });
  });
  it("blocks future, negative, overflowing, fractional and forged scopes", async () => {
    for (const value of ["-1", "1.5", "9223372036854775808"])
      await expect(service.write(identity, body(value))).rejects.toMatchObject({
        code: "INVALID_GAUGE_VALUE",
      });
    await expect(
      service.write(
        identity,
        body("1", new Date(Date.now() + 600000).toISOString()),
      ),
    ).rejects.toMatchObject({ code: "FUTURE_OBSERVATION" });
    await expect(
      service.write(identity, { ...body(), workspace_id: randomUUID() }),
    ).rejects.toMatchObject({ status: 400 });
  });
  it("serializes concurrent snapshots without losing the newest watermark", async () => {
    const start = Date.now() - 10000;
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        service.write(
          identity,
          body(String(i), new Date(start + i).toISOString()),
        ),
      ),
    );
    expect((await service.own(identity)).items[0]!.value).toBe("11");
  });
  it("does not present unreported or stale inventory as zero", async () => {
    expect((await service.own(identity)).items[0]).toMatchObject({
      value: null,
      freshness: "unreported",
    });
    await service.write(
      identity,
      body("5", new Date(Date.now() - 1000000).toISOString()),
    );
    expect((await service.own(identity)).items[0]).toMatchObject({
      value: "5",
      freshness: "stale",
    });
  });
  it("stores gauge quota without a monthly counter or synthetic usage events", async () => {
    await pool.query(
      "INSERT INTO product.platform_metrics(metric_key,kind,metric_unit,status) VALUES('storage.bytes','gauge','bytes','active') ON CONFLICT DO NOTHING",
    );
    const costs = new OperationsCostService(pool);
    const input = {
      limit: "100",
      period: "none",
      effective_from: "immediate",
      reason: "Inventory acceptance",
    };
    const condition = { revision: "0", idempotencyKey: randomUUID() };
    await expect(
      costs.putQuota(
        actor,
        identity.product_id,
        "stable",
        "storage.bytes",
        { ...input, period: "month" },
        condition,
      ),
    ).rejects.toMatchObject({ status: 400 });
    const saved = await costs.putQuota(
      actor,
      identity.product_id,
      "stable",
      "storage.bytes",
      input,
      condition,
    );
    expect(saved.value).toMatchObject({
      kind: "gauge",
      value: null,
      current: { limit: "100", period: "none" },
    });
    await service.write(identity, body("150"));
    const result = (await service.read(identity.product_id, "stable"))
      .items[0]!;
    expect(result.quota).toMatchObject({
      limit: "100",
      remaining: "0",
      overage: "50",
    });
    const counts = await pool.query(
      "SELECT (SELECT count(*) FROM metering.operations_quota_periods p JOIN metering.operations_quota_settings s ON s.id=p.setting_id WHERE s.subject_id=$1)::int periods,(SELECT count(*) FROM metering.usage_events WHERE cost_subject_id=$1)::int events",
      [identity.cost_subject_id],
    );
    expect(counts.rows[0]).toEqual({ periods: 0, events: 0 });
  });
  it("enforces actual runtime column grants and immutable identity", async () => {
    const db = await pool.connect();
    try {
      await db.query("SET ROLE svc_platform_api");
      expect(
        (
          await db.query(
            "SELECT admin.lock_inventory_reporter($1,$2,$3,$4,$5) allowed",
            [
              identity.client_id,
              identity.product_id,
              "stable",
              identity.cost_subject_id,
              "1",
            ],
          )
        ).rows[0].allowed,
      ).toBe(true);
      await db.query(
        "INSERT INTO metering.usage_gauges(product_id,cost_subject_id,metric_key,value,observed_at) VALUES($1,$2,'storage.bytes',1,now())",
        [identity.product_id, identity.cost_subject_id],
      );
      await expect(
        db.query(
          "UPDATE metering.usage_gauges SET product_id=$1 WHERE cost_subject_id=$2",
          [randomUUID(), identity.cost_subject_id],
        ),
      ).rejects.toThrow();
      await expect(
        db.query(
          "DELETE FROM admin.operations_metering_profiles WHERE product_id=$1",
          [identity.product_id],
        ),
      ).rejects.toThrow();
    } finally {
      await db.query("RESET ROLE");
      db.release();
    }
  });
  it("retains old tenant upserts and prevents backwards or same-time mutation", async () => {
    const owner = randomUUID(),
      tenant = randomUUID(),
      workspace = randomUUID();
    await pool.query(
      "INSERT INTO account.users(id,account,phone,phone_verified_at) VALUES($1,$2,$3,now())",
      [owner, owner, owner.replaceAll("-", "")],
    );
    await pool.query(
      "INSERT INTO tenancy.tenants(id,name,type,owner_user_id) VALUES($1,'Inventory tenant','organization',$2)",
      [tenant, owner],
    );
    await pool.query(
      "INSERT INTO tenancy.workspaces(id,tenant_id,name) VALUES($1,$2,'Inventory workspace')",
      [workspace, tenant],
    );
    const inventory = new InventoryRepository(pool),
      scope = { productId: identity.product_id, workspaceId: workspace };
    const now = new Date(Date.now() - 5000);
    await inventory.write(scope, "storage.bytes", "10", now);
    await pool.query(
      `INSERT INTO metering.usage_gauges(workspace_id,product_id,metric_key,value,observed_at)
   VALUES($1,$2,'storage.bytes',20,$3) ON CONFLICT(workspace_id,product_id,metric_key) DO UPDATE SET value=EXCLUDED.value,observed_at=EXCLUDED.observed_at WHERE EXCLUDED.observed_at>=usage_gauges.observed_at`,
      [workspace, identity.product_id, new Date(now.getTime() + 1)],
    );
    expect((await inventory.read(scope, "storage.bytes"))!.value).toBe("20");
    await expect(
      pool.query(
        "UPDATE metering.usage_gauges SET value=30 WHERE workspace_id=$1 AND product_id=$2",
        [workspace, identity.product_id],
      ),
    ).rejects.toThrow("Gauge snapshot conflict");
    expect((await inventory.read(scope, "storage.bytes"))!.value).toBe("20");
    expect((await service.own(identity)).items[0]!.value).toBeNull();
  });
  it("holds live authority until a write transaction commits", async () => {
    const db = await pool.connect(),
      revoker = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT admin.lock_inventory_reporter($1,$2,$3,$4,$5)", [
        identity.client_id,
        identity.product_id,
        "stable",
        identity.cost_subject_id,
        "1",
      ]);
      await revoker.query("SET lock_timeout='100ms'");
      await expect(
        revoker.query(
          "UPDATE admin.operations_metering_profiles SET enabled=false WHERE product_id=$1",
          [identity.product_id],
        ),
      ).rejects.toMatchObject({ code: "55P03" });
      await db.query("COMMIT");
      await revoker.query(
        "UPDATE admin.operations_metering_profiles SET enabled=false WHERE product_id=$1",
        [identity.product_id],
      );
      await expect(service.write(identity, body())).rejects.toMatchObject({
        status: 403,
      });
    } finally {
      await db.query("ROLLBACK");
      await revoker.query("RESET lock_timeout");
      db.release();
      revoker.release();
    }
  });
  it("keeps resource readiness independent across storage, Atlas and Runos", async () => {
    const role = randomUUID();
    await pool.query(
      "INSERT INTO admin.operator_role(id,role_code,role_name,role_name_key,created_by) VALUES($1,$2,'Inventory owner','test',$3)",
      [role, role, actor],
    );
    await pool.query(
      "INSERT INTO admin.operator_account(id,role_id,username,display_name) VALUES($1,$2,$3,'Inventory owner')",
      [actor, role, actor],
    );
    await pool.query(
      "INSERT INTO admin.product_operations(product_id,enabled) VALUES($1,true)",
      [identity.product_id],
    );
    await pool.query(
      "INSERT INTO admin.product_operations_members(product_id,operator_id,role) VALUES($1,$2,'owner')",
      [identity.product_id, actor],
    );
    const costs = new OperationsCostService(pool);
    const account = (
      await costs.createAccount(
        actor,
        {
          account_type: "platform",
          display_name: "Inventory acceptance",
          external_reference: null,
          reason: "Acceptance",
        },
        { revision: "0", idempotencyKey: randomUUID() },
      )
    ).value;
    await costs.putSubject(
      actor,
      identity.product_id,
      "stable",
      {
        enabled: false,
        account_id: account.id,
        account_effective_from: "immediate",
        reason: "Acceptance",
      },
      { revision: "0", idempotencyKey: randomUUID() },
    );
    await pool.query(
      "INSERT INTO product.platform_metrics(metric_key,kind,consume_mode,metric_unit,status) VALUES('ai.credit','counter','atomic','credits','active') ON CONFLICT DO NOTHING",
    );
    for (const [metric, period] of [
      ["storage.bytes", "none"],
      ["ai.credit", "month"],
    ] as const)
      await costs.putQuota(
        actor,
        identity.product_id,
        "stable",
        metric,
        {
          limit: "100",
          period,
          effective_from: "immediate",
          reason: "Acceptance",
        },
        { revision: "0", idempotencyKey: randomUUID() },
      );
    await costs.putSubject(
      actor,
      identity.product_id,
      "stable",
      {
        enabled: true,
        account_id: account.id,
        account_effective_from: "immediate",
        reason: "Acceptance",
      },
      { revision: "1", idempotencyKey: randomUUID() },
    );
    await service.write(identity, body("1"));
    await pool.query(
      "INSERT INTO appoidc.oidc_clients(client_id,client_kind,realm,redirect_uris) VALUES('atlas','platform','customer','{}') ON CONFLICT(client_id) DO NOTHING",
    );
    await pool.query(
      "INSERT INTO admin.operations_provider_profiles(audience,enabled) VALUES('atlas',true) ON CONFLICT(audience) DO UPDATE SET enabled=true",
    );
    await pool.query(
      "INSERT INTO admin.operations_execution_profiles(client_id,enabled,audiences,revision) VALUES($1,true,ARRAY['atlas'],1)",
      [identity.client_id],
    );
    const resources = await costs.resourceAvailability(
      identity.product_id,
      "stable",
    );
    expect(resources.find((r) => r.metric === "ai.credit")).toMatchObject({
      ready: true,
    });
    expect(resources.find((r) => r.metric === "storage.bytes")).toMatchObject({
      ready: true,
    });
    expect(resources.find((r) => r.metric === "runos.call")).toMatchObject({
      quota_policy: "observe",
    });
    expect(
      resources.find((r) => r.metric === "runos.call")?.reasons,
    ).not.toContain("QUOTA_REQUIRED");
    await pool.query(
      "UPDATE admin.operations_metering_profiles SET enabled=false WHERE product_id=$1",
      [identity.product_id],
    );
    const disabled = await costs.resourceAvailability(
      identity.product_id,
      "stable",
    );
    expect(disabled.find((r) => r.metric === "storage.bytes")!.ready).toBe(
      false,
    );
    expect(disabled.find((r) => r.metric === "ai.credit")!.ready).toBe(true);
  });
  it("rejects provider and human tokens at the inventory boundary", () => {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      ...identity,
      iat: now,
      exp: now + 300,
      jti: randomUUID(),
      aud: "vxture",
      purpose: "operations_inventory",
      scope: "operations:storage:report",
    };
    expect(inventoryIdentity(claims)).toEqual(identity);
    for (const extra of [
      { sub: "opr_test" },
      { act: { sub: "atlas" } },
      { purpose: "product_operations" },
      { exp: now - 1 },
      { exp: now + 301 },
    ])
      expect(() => inventoryIdentity({ ...claims, ...extra })).toThrow();
  });
});
