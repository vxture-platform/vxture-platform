/**
 * Real HTTP, JWKS and runtime-role PostgreSQL inventory acceptance.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import "reflect-metadata";
import { createServer, type Server } from "node:http";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { Module, type INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { Pool } from "pg";
import { VxConfigService } from "@vxture/core-config";
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { OperationsInventoryRouter } from "./operations-inventory.router";
import { S2sTokenVerifier } from "../authn/s2s-token-verifier.service";
const url = process.env.OPERATIONS_COST_TEST_URL;
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const product = randomUUID(),
  subject = randomUUID(),
  client = `inv-${randomUUID()}`;
let issuer: string;
function token(extra: Record<string, unknown> = {}) {
  const head = Buffer.from(
    JSON.stringify({ alg: "RS256", kid: "inventory-test" }),
  ).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iss: issuer,
      aud: "vxture",
      iat: now,
      exp: now + 300,
      jti: randomUUID(),
      purpose: "operations_inventory",
      scope: "operations:storage:report",
      client_id: client,
      product_id: product,
      environment: "stable",
      cost_subject_id: subject,
      profile_revision: "1",
      ...extra,
    }),
  ).toString("base64url");
  return `${head}.${payload}.${sign("RSA-SHA256", Buffer.from(`${head}.${payload}`), privateKey).toString("base64url")}`;
}

// ============================================================================
// No employee/session double is needed: inventory is a service maintenance fact.
// ============================================================================
describe.skipIf(!url)("inventory HTTP / real runtime role", () => {
  let app: INestApplication,
    pool: Pool,
    runtime: Pool,
    server: Server,
    base: string;
  const request = (
    method: string,
    path: string,
    body?: unknown,
    authorization: string | undefined = `Bearer ${token()}`,
  ) =>
    fetch(base + path, {
      method,
      headers: {
        "content-type": "application/json",
        ...(authorization ? { authorization } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  beforeAll(async () => {
    const u = new URL(url!);
    if (
      !["127.0.0.1", "localhost"].includes(u.hostname) ||
      !u.pathname.startsWith("/p2_cost_m2_")
    )
      throw Error("Dedicated M2 database required");
    pool = new Pool({ connectionString: url });
    runtime = new Pool({
      connectionString: url,
      options: "-c role=svc_platform_api",
    });
    await pool.query(
      "INSERT INTO product.products(id,product_code,product_type,product_name,layer) VALUES($1,$2,'undefined','HTTP inventory','L2')",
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
    server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          keys: [
            {
              ...publicKey.export({ format: "jwk" }),
              kid: "inventory-test",
              alg: "RS256",
              use: "sig",
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string") throw Error("No address");
    issuer = `http://127.0.0.1:${address.port}`;
    @Module({
      controllers: [OperationsInventoryRouter],
      providers: [
        S2sTokenVerifier,
        { provide: "COMMERCE_PG_POOL", useValue: runtime },
        {
          provide: VxConfigService,
          useValue: {
            auth: { OIDC_ISSUER: issuer },
            platform: { AUTH_BFF_URL: issuer },
          },
        },
      ],
    })
    class InventoryModule {}
    app = await NestFactory.create(InventoryModule, { logger: false });
    await app.listen(0, "127.0.0.1");
    base = await app.getUrl();
  });
  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await runtime?.end();
    await new Promise<void>((r) => server?.close(() => r()));
  });
  it("writes and reads own scope with actual service permissions", async () => {
    const body = {
      metric: "storage.bytes",
      value: "9007199254740993",
      observed_at: new Date().toISOString(),
    };
    const response = await request("PUT", "/usage/operations/gauge", body);
    expect(response.status).toBe(200);
    const receipt = await response.json();
    expect(receipt).toMatchObject({
      status: "applied",
      current: { value: body.value },
      scope: { cost_subject_id: subject },
    });
    expect(
      (
        (await (
          await request("PUT", "/usage/operations/gauge", body)
        ).json()) as { status: string }
      ).status,
    ).toBe("duplicate");
    expect(
      (await request("PUT", "/usage/operations/gauge", { ...body, value: "2" }))
        .status,
    ).toBe(409);
    const read = await request("GET", "/usage/operations/gauges");
    expect(read.status).toBe(200);
    expect(
      ((await read.json()) as { items: { value: string }[] }).items[0]!.value,
    ).toBe(body.value);
  });
  it("rejects wrong purpose, expiry, provider reporter, environment and arbitrary body scope", async () => {
    for (const extra of [
      { purpose: "product_operations" },
      { exp: Math.floor(Date.now() / 1000) - 1 },
      { act: { sub: "atlas" } },
      { environment: "beta" },
    ]) {
      const response = await request(
        "GET",
        "/usage/operations/gauges",
        undefined,
        `Bearer ${token(extra)}`,
      );
      expect([401, 403]).toContain(response.status);
    }
    expect(
      (
        await request(
          "GET",
          "/usage/operations/gauges",
          undefined,
          "Basic test",
        )
      ).status,
    ).toBe(401);
    expect(
      (await request("GET", "/usage/operations/gauges?product=other")).status,
    ).toBe(400);
    expect(
      (
        await request("PUT", "/usage/operations/gauge", {
          metric: "storage.bytes",
          value: "1",
          observed_at: new Date().toISOString(),
          workspace_id: randomUUID(),
        })
      ).status,
    ).toBe(400);
  });
  it("fails closed after profile revocation despite an unexpired signed token", async () => {
    const signed = token();
    await pool.query(
      "UPDATE admin.operations_metering_profiles SET enabled=false,revision=2 WHERE product_id=$1",
      [product],
    );
    expect(
      (
        await request(
          "GET",
          "/usage/operations/gauges",
          undefined,
          `Bearer ${signed}`,
        )
      ).status,
    ).toBe(403);
  });
});
