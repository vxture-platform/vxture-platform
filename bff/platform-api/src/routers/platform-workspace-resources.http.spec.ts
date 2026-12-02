/**
 * Signed HTTP and PostgreSQL resource reads in an explicitly disposable database.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import "reflect-metadata";
import { Module, type INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { VxConfigService } from "@vxture/core-config";
// ⚠️ 跨层引用: exercise the real domain SQL and read service.
import {
  MeteringReadService,
  PgMeteringReadRepository,
} from "@vxture/service-subscription";
import { Pool, type PoolClient } from "pg";
import { createServer, type Server } from "node:http";
import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { S2sTokenVerifier } from "../authn/s2s-token-verifier.service";
import { WorkspaceResourcesGuard } from "../authn/workspace-resources.guard";
import { WorkspaceResourcesService } from "../platform/workspace-resources.service";
import { PlatformEntitlementsService } from "../platform/platform-entitlements.service";
import { PlatformUsageService } from "../platform/platform-usage.service";
import type { ConsumeService } from "@vxture/service-subscription";
import { PlatformWorkspaceResourcesRouter } from "./platform-workspace-resources.router";

// ============================================================================
// Disposable full-schema fixtures and actual service-role permissions
// ============================================================================
const url = process.env.WORKSPACE_RESOURCE_PG_ITEST_URL;
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const user = id(1),
  tenant = id(2),
  workspace = id(3),
  product = id(4),
  role = id(5),
  permission = id(6),
  plan = id(7),
  version = id(8),
  subscription = id(9);
const root = new URL("../../../../", import.meta.url);
const file = (name: string) => readFileSync(new URL(name, root), "utf8");
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = {
  ...keys.publicKey.export({ format: "jwk" }),
  kid: "p5-test",
  alg: "RS256",
  use: "sig",
};
const issuer = "https://identity.example.test";
function token(over: Record<string, unknown> = {}) {
  const enc = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = enc({
    iss: issuer,
    aud: "vxture",
    exp: Math.floor(Date.now() / 1000) + 60,
    sub: `usr_${user}`,
    mode: "obo",
    scope: "tool:vxture",
    act: { sub: "jadera" },
    client_id: "jadera",
    release_channel: "stable",
    tenant_id: tenant,
    org_id: tenant,
    workspace_id: workspace,
    ...over,
  });
  const input = `${enc({ alg: "RS256", kid: "p5-test" })}.${body}`;
  return `${input}.${createSign("RSA-SHA256").update(input).sign(keys.privateKey).toString("base64url")}`;
}
describe.skipIf(!url)("workspace resources signed HTTP + PostgreSQL", () => {
  let admin: Pool,
    restricted: Pool,
    app: INestApplication,
    jwks: Server,
    base: string;
  const dbRole = `p5_resources_${randomUUID().replaceAll("-", "")}`;
  beforeAll(async () => {
    if (!url || !/^\/p5_resources_[a-z0-9]+$/.test(new URL(url).pathname))
      throw new Error("Disposable p5_resources database required");
    admin = new Pool({ connectionString: url });
    for (const name of [
      "00_schemas",
      "10_account",
      "18_access",
      "20_tenancy",
      "22_appoidc",
      "24_session",
      "40_product",
      "50_metering",
      "80_admin",
      "81_product_operations",
    ])
      await admin.query(file(`deploy/database/ddl/${name}.sql`));
    await admin.query(`CREATE ROLE ${dbRole} NOLOGIN`);
    await admin.query(`GRANT USAGE ON SCHEMA account,tenancy,product,metering TO ${dbRole};
     GRANT SELECT ON account.users,tenancy.tenants,tenancy.workspaces,tenancy.tenant_memberships,tenancy.workspace_memberships,
       product.products,product.plan_versions,product.plan_components,product.platform_metrics,metering.subscriptions,metering.product_seats,metering.quota_pools,metering.usage_gauges,metering.resource_sharing_policies TO ${dbRole};
     GRANT INSERT,UPDATE ON metering.usage_gauges TO ${dbRole}`);
    const migration = file(
      "deploy/database/migrations/2027-01-07-workspace-resource-read.sql",
    ).replaceAll("svc_platform_api", dbRole);
    await admin.query(migration);
    await admin.query(migration);
    await admin.query(
      `INSERT INTO account.users(id,user_no,account,phone,phone_verified_at) VALUES ($1,public.new_principal_no(1),'p5-user','+8613800012345',now());`,
      [user],
    );
    await admin.query(
      `INSERT INTO tenancy.tenants(id,tenant_no,name,type,owner_user_id) VALUES ($1,public.new_principal_no(2),'P5 Org','organization',$2)`,
      [tenant, user],
    );
    await admin.query(
      `INSERT INTO tenancy.workspaces(id,workspace_no,tenant_id,name) VALUES ($1,public.new_principal_no(3),$2,'P5 Space')`,
      [workspace, tenant],
    );
    await admin.query(
      `INSERT INTO access.roles(id,role_code,scope) VALUES ($1,'p5-reader','tenant')`,
      [role],
    );
    await admin.query(
      `INSERT INTO access.permissions(id,perm_code) VALUES ($1,'tenant.quota.read')`,
      [permission],
    );
    await admin.query(
      `INSERT INTO access.role_permissions(role_id,permission_id) VALUES ($1,$2)`,
      [role, permission],
    );
    await admin.query(
      `INSERT INTO tenancy.tenant_memberships(tenant_id,user_id,role_id,role_scope) VALUES ($1,$2,$3,'tenant')`,
      [tenant, user, role],
    );
    await admin.query(
      `INSERT INTO access.roles(id,role_code,scope) VALUES ($1,'p5-member','workspace')`,
      [id(12)],
    );
    await admin.query(
      `INSERT INTO tenancy.workspace_memberships(workspace_id,tenant_id,user_id,role_id,role_scope) VALUES ($1,$2,$3,$4,'workspace')`,
      [workspace, tenant, user, id(12)],
    );
    await admin.query(
      `INSERT INTO product.products(id,product_code,product_name,product_type) VALUES ($1,'jadera','Jadera','agent')`,
      [product],
    );
    await admin.query(
      `INSERT INTO appoidc.oidc_clients(client_id,product_id,redirect_uris,client_secret_hash) VALUES ('jadera',$1,'{}','server-only-secret')`,
      [product],
    );
    await admin.query(
      `INSERT INTO product.plans(id,plan_code,plan_name) VALUES ($1,'p5-plan','P5')`,
      [plan],
    );
    await admin.query(
      `INSERT INTO product.plan_versions(id,plan_id,version_no,is_locked,status) VALUES ($1,$2,1,true,'published')`,
      [version, plan],
    );
    await admin.query(
      `INSERT INTO product.plan_components(plan_version_id,product_id,component_role,tier,quota) VALUES ($1,$2,'bundled',NULL,'{"kb.max":5000,"binding.max":500}')`,
      [version, product],
    );
    await admin.query(
      `INSERT INTO metering.subscriptions(id,tenant_id,workspace_id,product_id,plan_version_id,subscription_kind,cycle_unit,start_at,end_at,created_by_type) VALUES ($1,$2,$3,$4,$5,'paid','year',now()-interval '2 months',now()+interval '10 months','system')`,
      [subscription, tenant, workspace, product, version],
    );
    await admin.query(
      `INSERT INTO metering.product_seats(workspace_id,user_id,product_id,subscription_id) VALUES ($1,$2,$3,$4)`,
      [workspace, user, product, subscription],
    );
    await admin.query(
      `INSERT INTO product.platform_metrics(metric_key,kind,consume_mode,reset_period) VALUES ('ai.credit','counter','divisible','month'),('storage.bytes','gauge',NULL,'none')`,
    );
    await admin.query(
      `INSERT INTO metering.quota_pools(workspace_id,metric_key,quota_limit,quota_used,pool_source,reset_period,period_anchor,current_period_start,subscription_id,product_id)
     VALUES ($1,'ai.credit',4000,3999,'subscription','month',now()-interval '2 months',now()-interval '2 months',$2,$3),($1,'storage.bytes',200,999,'ws_base','none',NULL,NULL,NULL,NULL)`,
      [workspace, subscription, product],
    );
    await admin.query(
      `INSERT INTO metering.usage_gauges(workspace_id,product_id,metric_key,value,observed_at) VALUES ($1,$2,'storage.bytes',355,'2026-12-01T00:00:00Z')`,
      [workspace, product],
    );
    restricted = new Pool({
      connectionString: url,
      options: `-c role=${dbRole}`,
    });
    jwks = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((resolve) => jwks.listen(0, "127.0.0.1", resolve));
    const addr = jwks.address();
    if (!addr || typeof addr === "string") throw new Error();
    const config = {
      auth: { OIDC_ISSUER: issuer },
      platform: { AUTH_BFF_URL: `http://127.0.0.1:${addr.port}` },
    };
    class TestModule {}
    Module({
      controllers: [PlatformWorkspaceResourcesRouter],
      providers: [
        WorkspaceResourcesGuard,
        WorkspaceResourcesService,
        S2sTokenVerifier,
        { provide: VxConfigService, useValue: config },
        { provide: "COMMERCE_PG_POOL", useValue: restricted },
        {
          provide: MeteringReadService,
          useValue: new MeteringReadService(
            new PgMeteringReadRepository(restricted),
          ),
        },
      ],
    })(TestModule);
    app = await NestFactory.create(TestModule, { logger: false });
    await app.listen(0, "127.0.0.1");
    base = await app.getUrl();
  }, 60000);
  afterAll(async () => {
    await app?.close();
    await restricted?.end();
    if (jwks) await new Promise<void>((resolve) => jwks.close(() => resolve()));
    if (admin) {
      await admin.query(`DROP OWNED BY ${dbRole}`);
      await admin.query(`DROP ROLE ${dbRole}`);
      await admin.end();
    }
  });
  const get = (over: Record<string, unknown> = {}, query = "") =>
    fetch(`${base}/platform/workspace-resources${query}`, {
      headers: { authorization: `Bearer ${token(over)}` },
    });

  // ============================================================================
  // Identity binding, real authority revocation and period-aware finite totals
  // ============================================================================
  it("returns physical totals, monthly reset on annual billing, and absolute storage overuse", async () => {
    const result = await get();
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    const value = (await result.json()) as Awaited<
      ReturnType<WorkspaceResourcesService["read"]>
    >;
    expect(value.workspace_id).toBe(workspace);
    expect(value.aiCredit).toMatchObject({
      limit: 4000,
      used: 0,
      remaining: 4000,
      unlimited: false,
      configured: true,
    });
    expect(value.storage).toMatchObject({
      limit: 200,
      used: 355,
      remaining: -155,
      measurement: "gauge",
      oldest_observed_at: "2026-12-01T00:00:00.000Z",
    });
    const stored = await admin.query(
      "SELECT quota_used::text FROM metering.quota_pools WHERE metric_key='ai.credit'",
    );
    expect(stored.rows[0].quota_used).toBe("3999");
  });
  it("keeps sold bundled maxima and monthly pool anchors when the current catalog changes or the term is renewed", async () => {
    const c2 = new PlatformEntitlementsService(admin);
    const before = (await c2.resolve(workspace, ["jadera"]))["jadera"];
    expect(before).toMatchObject({
      tier: null,
      bundled: true,
      limits: { "kb.max": 5000, "binding.max": 500 },
    });
    await admin.query(
      `INSERT INTO product.plan_versions(id,plan_id,version_no) VALUES ($1,$2,2)`,
      [id(20), plan],
    );
    await admin.query(
      `INSERT INTO product.plan_components(plan_version_id,product_id,tier,quota) VALUES ($1,$2,'enterprise','{"kb.max":99999}')`,
      [id(20), product],
    );
    await admin.query(
      `UPDATE product.plans SET current_version_id=$1 WHERE id=$2`,
      [id(20), plan],
    );
    await admin.query(
      `UPDATE metering.subscriptions SET end_at=end_at+interval '1 year' WHERE id=$1`,
      [subscription],
    );
    const after = (await c2.resolve(workspace, ["jadera"]))["jadera"];
    expect(after).toMatchObject({
      tier: null,
      bundled: true,
      limits: { "kb.max": 5000, "binding.max": 500 },
    });
    const response = await get();
    expect(response.status).toBe(200);
    const value = (await response.json()) as Awaited<
      ReturnType<WorkspaceResourcesService["read"]>
    >;
    expect(value.aiCredit).toMatchObject({ limit: 4000, used: 0 });
    const binding = await admin.query(
      "SELECT plan_version_id FROM metering.subscriptions WHERE id=$1",
      [subscription],
    );
    expect(binding.rows[0].plan_version_id).toBe(version);
  });

  it("rejects unsigned, service, workforce, foreign subject and workspace requests", async () => {
    expect(
      (
        await fetch(`${base}/platform/workspace-resources`, {
          headers: { "x-vxture-internal-auth": "anything" },
        })
      ).status,
    ).toBe(401);
    for (const claims of [
      { mode: "service" },
      { sub: `opr_${user}` },
      { aud: "atlas" },
      { exp: 0 },
    ])
      expect((await get(claims)).status).toBe(401);
    expect((await get({ sub: `usr_${id(99)}` })).status).toBe(403);
    expect((await get({ workspace_id: id(99) })).status).toBe(403);
    expect((await get({}, `?workspace_id=${id(99)}`)).status).toBe(400);
  });
  it("requires live governance, membership, client channel and product seat", async () => {
    for (const [disable, restore] of [
      [
        "UPDATE access.permissions SET is_active=false",
        "UPDATE access.permissions SET is_active=true",
      ],
      [
        "UPDATE tenancy.workspace_memberships SET status='suspended'",
        "UPDATE tenancy.workspace_memberships SET status='active'",
      ],
      [
        "UPDATE appoidc.oidc_clients SET release_channel='beta'",
        "UPDATE appoidc.oidc_clients SET release_channel='stable'",
      ],
      [
        "UPDATE metering.product_seats SET revoked_at=now()",
        "UPDATE metering.product_seats SET revoked_at=NULL",
      ],
      [
        "UPDATE metering.subscriptions SET status='suspended'",
        "UPDATE metering.subscriptions SET status='active'",
      ],
    ]) {
      await admin.query(disable!);
      try {
        expect((await get()).status).toBe(403);
      } finally {
        await admin.query(restore!);
      }
    }
  });
  it("reads client binding columns but cannot read its secret or grant governance", async () => {
    await expect(
      restricted.query("SELECT client_id FROM appoidc.oidc_clients"),
    ).resolves.toHaveProperty("rowCount", 1);
    await expect(
      restricted.query("SELECT client_secret_hash FROM appoidc.oidc_clients"),
    ).rejects.toThrow("permission denied");
    await expect(
      restricted.query("UPDATE access.permissions SET is_active=false"),
    ).rejects.toThrow("permission denied");
  });
  it("holds a consistent snapshot across pool and gauge reads", async () => {
    const client = await restricted.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    let changed = false;
    const wrapped = {
      query: async (sql: string, params?: unknown[]) => {
        const result = await client.query(sql, params);
        if (sql.includes("from metering.quota_pools qp") && !changed) {
          changed = true;
          await admin.query(
            "UPDATE metering.usage_gauges SET value=999,observed_at=observed_at+interval '1 second'",
          );
        }
        return result;
      },
    } as unknown as PoolClient;
    try {
      const repo = new PgMeteringReadRepository(restricted);
      const rows = await repo.readQuotaOverview(workspace, wrapped);
      expect(rows.gauges[0]!.value).toBe(355);
    } finally {
      await client.query("ROLLBACK");
      client.release();
      await admin.query(
        "UPDATE metering.usage_gauges SET value=355,observed_at=observed_at+interval '1 second'",
      );
    }
  });
  it("does not overwrite equal-time gauge conflicts under concurrency", async () => {
    const usage = new PlatformUsageService(restricted, {} as ConsumeService);
    const observedAt = new Date("2026-12-02T00:00:00Z");
    const input = {
      workspaceId: workspace,
      productId: product,
      metricKey: "storage.bytes",
      value: "400",
      observedAt,
    };
    await usage.recordGauge(input);
    const results = await Promise.allSettled([
      usage.recordGauge(input),
      usage.recordGauge({ ...input, value: "401" }),
      usage.recordGauge({
        ...input,
        value: "399",
        observedAt: new Date("2026-12-01T00:00:00Z"),
      }),
    ]);
    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "rejected",
      "fulfilled",
    ]);
    const stored = await admin.query(
      "SELECT value::text FROM metering.usage_gauges",
    );
    expect(stored.rows[0].value).toBe("400");
  });
});
