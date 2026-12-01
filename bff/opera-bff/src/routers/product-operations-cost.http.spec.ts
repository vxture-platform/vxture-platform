/**
 * Real HTTP and PostgreSQL cost configuration acceptance with the production guard.
 * @package @vxture/bff-opera
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { Module, type INestApplication } from "@nestjs/common";
import { APP_GUARD, NestFactory } from "@nestjs/core";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Request, Response, NextFunction } from "express";
import { ProductOperationsCostRouter } from "./product-operations-cost.router";
import { ProductOperationsRouter } from "./product-operations.router";
import { OPERA_BFF_RW_POOL } from "../tokens";
import { OperatorStepUpGuard } from "../auth/step-up.guard";
import { RP_OIDC_CLIENT, RP_RUNTIME } from "../oidc/oidc-rp.tokens";
import type { RequestContext } from "../types/request-context";

const url = process.env.OPERATIONS_COST_TEST_URL;
const actor = randomUUID();
let pool: Pool;
@Module({
  controllers: [ProductOperationsCostRouter, ProductOperationsRouter],
  providers: [
    { provide: OPERA_BFF_RW_POOL, useFactory: () => pool },
    { provide: RP_RUNTIME, useValue: { cookieSecure: false } },
    // Cryptographic JWT validation has its own tests; this exercises the real
    // guard's cookie presence, verified claims and operator binding decisions.
    {
      provide: RP_OIDC_CLIENT,
      useValue: {
        verifyAccessToken: async (token: string) => {
          if (token === "expired") throw new Error("Expired proof");
          return {
            sub: `opr_${token === "valid" ? actor : randomUUID()}`,
            stepup: true,
          };
        },
      },
    },
    { provide: APP_GUARD, useClass: OperatorStepUpGuard },
  ],
})
class CostAcceptanceModule {}

// ============================================================================
// Tests never read the application DATABASE_URL or modify an existing product.
// ============================================================================
describe.skipIf(!url)("operations cost HTTP acceptance", () => {
  let app: INestApplication, base: string, product: string;
  beforeAll(async () => {
    const parsed = new URL(url!);
    if (
      !parsed.pathname.startsWith("/p2_cost_") ||
      !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
    )
      throw new Error("Dedicated local database required");
    pool = new Pool({ connectionString: url });
    product = randomUUID();
    await pool.query(
      "INSERT INTO product.products(id,product_code,product_type,product_name,layer) VALUES($1,$2,'undefined','HTTP acceptance','L3')",
      [product, product.slice(0, 20)],
    );
    app = await NestFactory.create(CostAcceptanceModule, { logger: false });
    app.use(
      (req: Request & RequestContext, _res: Response, next: NextFunction) => {
        if (req.headers["x-test-session"])
          req.operator = { id: actor, displayName: "Acceptance" };
        req.capabilities = String(
          req.headers["x-test-capabilities"] ?? "",
        ).split(",");
        req.cookies = { vx_opera_stepup: req.headers["x-test-proof"] };
        next();
      },
    );
    await app.listen(0, "127.0.0.1");
    base = await app.getUrl();
  });
  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });
  const headers = (
    capability = "integration:product.manage",
    proof = "valid",
  ) => ({
    "content-type": "application/json",
    "x-test-session": "yes",
    "x-test-capabilities": capability,
    "x-test-proof": proof,
    "if-match": '"0"',
    "idempotency-key": randomUUID(),
  });
  const accountBody = {
    account_type: "platform",
    display_name: "HTTP acceptance",
    external_reference: null,
    reason: "Acceptance",
  };

  it("protects inventory profile mutations with governance, step-up and CAS", async () => {
    const path = `${base}/api/products/${product}/operations/environments/stable/metering-profile`;
    const body = { enabled: true, metrics: ["storage.bytes"] };
    for (const [cap, proof] of [
      ["integration:product.read", "valid"],
      ["integration:product.manage", ""],
      ["integration:product.manage", "expired"],
      ["integration:product.manage", "other"],
    ]) {
      const result = await fetch(path, {
        method: "PUT",
        headers: headers(cap, proof),
        body: JSON.stringify(body),
      });
      expect(result.status).toBe(403);
    }
    const h = headers("integration:product.manage", "valid");
    let result = await fetch(path, {
      method: "PUT",
      headers: h,
      body: JSON.stringify(body),
    });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ enabled: true, revision: "1" });
    result = await fetch(path, {
      method: "PUT",
      headers: h,
      body: JSON.stringify(body),
    });
    expect(result.status).toBe(200);
    result = await fetch(path, {
      method: "PUT",
      headers: headers("integration:product.manage", "valid"),
      body: JSON.stringify(body),
    });
    expect(result.status).toBe(409);
    const read = await fetch(path, {
      headers: headers("integration:product.read", ""),
    });
    expect(read.status).toBe(200);
    const gauge = await fetch(
      `${base}/api/products/${product}/operations/environments/stable/gauges`,
      { headers: headers("integration:product.read", "") },
    );
    expect(gauge.status).toBe(200);
    expect(
      ((await gauge.json()) as { items: unknown[] }).items[0],
    ).toMatchObject({
      value: null,
      freshness: "unreported",
    });
    expect(
      (
        await fetch(path + "?workspace_id=forged", {
          headers: headers("integration:product.read", ""),
        })
      ).status,
    ).toBe(400);
  });
  it("requires a session and governance capabilities for reading", async () => {
    expect((await fetch(`${base}/api/operations/cost-accounts`)).status).toBe(
      401,
    );
    expect(
      (
        await fetch(`${base}/api/operations/cost-accounts`, {
          headers: headers("product:owner"),
        })
      ).status,
    ).toBe(403);
    const response = await fetch(`${base}/api/operations/cost-accounts`, {
      headers: headers("integration:product.read", ""),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
  it("keeps batch preview read-only and requires governance plus step-up for atomic saves", async () => {
    const batchProduct = randomUUID();
    await pool.query(
      "INSERT INTO product.products(id,product_code,product_type,product_name,layer) VALUES($1,$2,'undefined','Batch HTTP acceptance','L3')",
      [batchProduct, batchProduct.slice(0, 20)],
    );
    await pool.query(
      "INSERT INTO product.platform_metrics(metric_key,kind,consume_mode,metric_unit,provider_audience) VALUES('ai.credit','counter','atomic','credits','atlas') ON CONFLICT DO NOTHING",
    );
    const root = `${base}/api/products/${batchProduct}/operations/environments/stable`;
    const account = await fetch(`${base}/api/operations/cost-accounts`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(accountBody),
    });
    const accountId = ((await account.json()) as { id: string }).id;
    const subject = await fetch(`${root}/cost-subject`, {
      method: "PUT",
      headers: headers(),
      body: JSON.stringify({
        enabled: false,
        account_id: accountId,
        account_effective_from: "immediate",
        reason: "Batch acceptance",
      }),
    });
    expect(subject.status).toBe(201);
    const revision = ((await subject.json()) as { revision: string }).revision;
    const body = {
      reason: "Explicit reviewed batch",
      entries: [
        {
          metric: "ai.credit",
          revision: "0",
          limit: "100",
          period: "month",
          effective_from: "immediate",
        },
      ],
    };
    const preview = await fetch(`${root}/quota-batch/preview`, {
      method: "POST",
      headers: headers("integration:product.manage", ""),
      body: JSON.stringify(body),
    });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({
      subject_revision: revision,
      entries: [{ metric: "ai.credit", limit: "100" }],
    });
    expect(
      (
        await pool.query(
          "SELECT id FROM metering.operations_quota_settings WHERE subject_id IN (SELECT id FROM metering.cost_subjects WHERE product_id=$1)",
          [batchProduct],
        )
      ).rowCount,
    ).toBe(0);
    for (const [cap, proof] of [
      ["integration:product.read", "valid"],
      ["integration:product.manage", ""],
      ["integration:product.manage", "expired"],
    ]) {
      expect(
        (
          await fetch(`${root}/quota-batch`, {
            method: "PUT",
            headers: { ...headers(cap, proof), "if-match": `"${revision}"` },
            body: JSON.stringify(body),
          })
        ).status,
      ).toBe(403);
    }
    const saveHeaders = { ...headers(), "if-match": `"${revision}"` };
    const save = () =>
      fetch(`${root}/quota-batch`, {
        method: "PUT",
        headers: saveHeaders,
        body: JSON.stringify(body),
      });
    const first = await save(),
      second = await save();
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual(await second.json());
    expect(
      (
        await fetch(`${root}/resources`, {
          headers: headers("integration:product.read", ""),
        })
      ).status,
    ).toBe(200);
  });
  it("rejects read-only, absent, expired and other-employee step-up writes", async () => {
    for (const [capability, proof] of [
      ["integration:product.read", "valid"],
      ["integration:product.manage", ""],
      ["integration:product.manage", "expired"],
      ["integration:product.manage", "other"],
    ]) {
      expect(
        (
          await fetch(`${base}/api/operations/cost-accounts`, {
            method: "POST",
            headers: headers(capability, proof),
            body: JSON.stringify(accountBody),
          })
        ).status,
      ).toBe(403);
    }
  });
  it("returns precise CAS/replay statuses, ETags and strict validation errors", async () => {
    const commandHeaders = headers();
    const create = () =>
      fetch(`${base}/api/operations/cost-accounts`, {
        method: "POST",
        headers: commandHeaders,
        body: JSON.stringify(accountBody),
      });
    const first = await create(),
      replay = await create();
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(first.headers.get("etag")).toBe('"1"');
    expect(await first.json()).toEqual(await replay.json());
    const invalid = await fetch(`${base}/api/operations/cost-accounts`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ ...accountBody, tenant_id: randomUUID() }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      code: "OPS_REQUEST_INVALID",
      retryable: false,
    });
    const missing = await fetch(`${base}/api/operations/cost-accounts`, {
      method: "POST",
      headers: { ...headers(), "if-match": "" },
      body: JSON.stringify(accountBody),
    });
    expect(missing.status).toBe(428);
  });
  it("requires governance and employee-bound step-up for independent evidence review", async () => {
    const path = `${base}/api/products/${product}/operations/environments/stable/cost-evidence`;
    const request = (requestHeaders: Record<string, string>) =>
      fetch(path, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({}),
      });
    // The global step-up guard rejects this protected write before the route.
    expect((await request({ "content-type": "application/json" })).status).toBe(
      403,
    );
    for (const [capability, proof] of [
      ["product:owner", "valid"],
      ["integration:product.read", "valid"],
      ["integration:product.manage", ""],
      ["integration:product.manage", "expired"],
      ["integration:product.manage", "other"],
    ])
      expect((await request(headers(capability, proof))).status).toBe(403);
    const invalid = await request(headers());
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ code: "OPS_REQUEST_INVALID" });
  });
  it("keeps environment identity strict and exposes a truthful unconfigured subject", async () => {
    const root = `${base}/api/products/${product}/operations/environments`;
    const subject = await fetch(`${root}/stable/cost-subject`, {
      headers: headers(),
    });
    expect(subject.status).toBe(200);
    expect(subject.headers.get("etag")).toBe('"0"');
    expect(await subject.json()).toMatchObject({
      configured: false,
      execution_available: false,
      id: null,
    });
    expect(
      (await fetch(`${root}/prod/cost-subject`, { headers: headers() })).status,
    ).toBe(400);
    expect(
      (await fetch(`${root}/stable/quotas?limit=0`, { headers: headers() }))
        .status,
    ).toBe(400);
    expect(
      (await fetch(`${root}/stable/quotas?tenant_id=1`, { headers: headers() }))
        .status,
    ).toBe(400);
    expect(
      (
        await fetch(`${root}/stable/quotas?limit=1&limit=2`, {
          headers: headers(),
        })
      ).status,
    ).toBe(400);
  });
  it("protects cost history, account summaries and execution profile governance", async () => {
    const range = new URLSearchParams({
      from: new Date(Date.now() - 86400000).toISOString(),
      to: new Date(Date.now() + 86400000).toISOString(),
    });
    const root = `${base}/api/products/${product}/operations/environments/stable`;
    for (const path of [
      `${root}/usage?${range}`,
      `${root}/costs?${range}`,
      `${root}/execution-profile`,
      `${root}/task-grants`,
    ]) {
      expect((await fetch(path)).status).toBe(401);
      expect(
        (await fetch(path, { headers: headers("product:owner") })).status,
      ).toBe(403);
      const response = await fetch(path, {
        headers: headers("integration:product.read", ""),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    const accountResponse = await fetch(
      `${base}/api/operations/cost-accounts`,
      { method: "POST", headers: headers(), body: JSON.stringify(accountBody) },
    );
    const account = (await accountResponse.json()) as { id: string };
    const accountCosts = await fetch(
      `${base}/api/operations/cost-accounts/${account.id}/costs?${range}`,
      { headers: headers("integration:product.read", "") },
    );
    expect(accountCosts.status).toBe(200);
    expect(await accountCosts.json()).toEqual({ items: [], nextCursor: null });
    expect(
      (
        await fetch(`${root}/costs?${range}&product_id=${randomUUID()}`, {
          headers: headers(),
        })
      ).status,
    ).toBe(400);
    const profileBody = { enabled: false, audiences: [], reason: "Acceptance" };
    expect(
      (await fetch(`${root}/task-grants?tenant_id=1`, { headers: headers() }))
        .status,
    ).toBe(400);
    expect(
      (
        await fetch(`${root}/task-grants/${randomUUID()}/revoke`, {
          method: "POST",
          headers: headers("integration:product.manage", ""),
          body: JSON.stringify({ reason: "Test" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${root}/execution-profile`, {
          method: "PUT",
          headers: headers("integration:product.manage", ""),
          body: JSON.stringify(profileBody),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${root}/execution-profile`, {
          method: "PUT",
          headers: headers(),
          body: JSON.stringify(profileBody),
        })
      ).status,
    ).toBe(409);
  });
});
