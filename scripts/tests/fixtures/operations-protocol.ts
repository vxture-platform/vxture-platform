/**
 * Real HTTP protocol acceptance for unattended product operations accounting.
 * @package @vxture/repo
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import "reflect-metadata";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { createServer as createHttpServer, type Server } from "node:http";
import { fork, type ChildProcess } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { Module, type INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { Pool } from "pg";
import type {
  Request,
  Response as ExpressResponse,
  NextFunction,
} from "express";
import { VxConfigService } from "@vxture/core-config";
import {
  PgOidcClientRepository,
  PgOperatorRepository,
} from "@vxture/service-iam";
import { RedisService } from "../../../bff/auth-bff/src/redis/redis.service";
import { SessionService } from "../../../bff/auth-bff/src/authn/session.service";
import { OperationsExecutionRepository } from "../../../services/identity/iam/src/operations/operations-execution.repository";
import { OidcKeyService } from "../../../bff/auth-bff/src/oidc/oidc-key.service";
import { OidcService } from "../../../bff/auth-bff/src/oidc/oidc.service";
import { TokenExchangeService } from "../../../bff/auth-bff/src/oidc/token-exchange.service";
import { OidcRouter } from "../../../bff/auth-bff/src/routers/oidc.router";
import { ProductOperationsRouter } from "../../../bff/auth-bff/src/routers/product-operations.router";
import { OperationsInventoryRouter } from "../../../bff/platform-api/src/routers/operations-inventory.router";
import { OperationsUsageRouter } from "../../../bff/platform-api/src/routers/operations-usage.router";
import { S2sTokenVerifier } from "../../../bff/platform-api/src/authn/s2s-token-verifier.service";

// ===========================================================================
// No interactive session is represented: this fixture uses product-service grants.
// ===========================================================================
const connection = process.env.OPERATIONS_PROTOCOL_TEST_URL;
if (!connection) throw new Error("OPERATIONS_PROTOCOL_TEST_URL is required");
const parsed = new URL(connection);
if (
  !["127.0.0.1", "localhost"].includes(parsed.hostname) ||
  !parsed.pathname.startsWith("/p2_cost_")
)
  throw new Error("Explicit isolated local operations database required");
const pool = new Pool({ connectionString: connection, max: 8 });
const authOperationsPool = new Pool({
  connectionString: connection,
  options: "-c role=svc_auth_bff",
  max: 4,
});
const meteringOperationsPool = new Pool({
  connectionString: connection,
  options: "-c role=svc_platform_api",
  max: 4,
});
let auth: INestApplication | undefined, api: INestApplication | undefined;
let supply: ChildProcess | undefined,
  supplier: Server | undefined,
  runosPool: Pool | undefined;
let supplyBase: string | undefined;
let atlasChild: ChildProcess | undefined,
  atlasSupplier: Server | undefined,
  atlasPool: Pool | undefined;
let atlasBase: string | undefined, atlasModel: string | undefined;
let supplierCalls = 0;
let atlasSupplierCalls = 0;
let blockSettlement = false;
let atlasRuntimeEnv: NodeJS.ProcessEnv | undefined;
let sessionStore: RedisService | undefined;
const capability = `fixture.${randomUUID().slice(0, 8)}`;
const product = randomUUID(),
  owner = randomUUID(),
  account = randomUUID(),
  role = randomUUID();
const code = `chain-${product.slice(0, 8)}`;
const secret = "isolated-protocol-fixture";
const clients = new PgOidcClientRepository(pool);
const fixtures: {
  product: string;
  code: string;
  client: string;
  grant: string;
  subject: string;
  environment: string;
}[] = [];
const checks: string[] = [];

/** Reserve an ephemeral loopback address for the temporary issuer identity. */
async function port(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing loopback port");
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}
/** Decode only after checking the HTTP status; never print credentials. */
async function json(
  response: Response,
  expected = 200,
): Promise<Record<string, unknown>> {
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(
    response.status,
    expected,
    `HTTP ${response.status}: ${String(body.code ?? body.error ?? "unexpected response")}`,
  );
  return body;
}
const basic = (id: string) =>
  `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;
const post = (
  base: string,
  path: string,
  body: unknown,
  authorization: string,
  headers: Record<string, string> = {},
) =>
  fetch(base + path, {
    method: "POST",
    headers: { authorization, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });

// ===========================================================================
// Platform-only storage handshake: actual Auth and API roles, no product objects.
// ===========================================================================
async function inventoryAcceptance(
  issuer: string,
  apiBase: string,
): Promise<void> {
  await pool.query(
    "INSERT INTO product.platform_metrics(metric_key,kind,metric_unit,status) VALUES('storage.bytes','gauge','bytes','active') ON CONFLICT DO NOTHING",
  );
  const results: {
    product_id: string;
    environment: string;
    cost_subject_id: string;
    checks: string[];
  }[] = [];
  for (const f of fixtures) {
    const checks: string[] = [];
    const mint = () =>
      post(
        issuer,
        "/oidc/operations/metering-token",
        { scope: "operations:storage:report" },
        basic(f.client),
      );
    assert.equal((await mint()).status, 403);
    await pool.query(
      "INSERT INTO admin.operations_metering_profiles(product_id,environment,enabled,revision) VALUES($1,$2,true,1)",
      [f.product, f.environment],
    );
    const setting = randomUUID();
    await pool.query(
      "INSERT INTO metering.operations_quota_settings(id,subject_id,metric_key) VALUES($1,$2,'storage.bytes')",
      [setting, f.subject],
    );
    await pool.query(
      "INSERT INTO metering.operations_quota_versions(setting_id,revision,quota_limit,amount_scale,reset_period,effective_from,actor_id,reason) VALUES($1,1,1000,0,'none',now(),$2,'Inventory acceptance')",
      [setting, owner],
    );
    const minted = await json(await mint());
    assert.equal(minted.product_id, f.product);
    assert.equal(minted.environment, f.environment);
    assert.equal(minted.cost_subject_id, f.subject);
    const access = String(minted.access_token);
    const call = (method: string, body?: unknown, token = access) =>
      fetch(
        apiBase +
          "/usage/operations/" +
          (method === "GET" ? "gauges" : "gauge"),
        {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(10000),
        },
      );
    const first = await json(await call("GET"));
    assert.equal((first.items as { value: unknown }[])[0]!.value, null);
    const observed = new Date(Date.now() - 2000).toISOString();
    const body = {
      metric: "storage.bytes",
      value: "100",
      observed_at: observed,
    };
    // Discard the first response just as a product would after losing its receipt.
    assert.equal((await call("PUT", body)).status, 200);
    const replay = await json(await call("PUT", body));
    assert.equal(replay.status, "duplicate");
    assert.equal((replay.current as { value: string }).value, "100");
    const older = await json(
      await call("PUT", {
        ...body,
        observed_at: new Date(Date.parse(observed) - 1).toISOString(),
      }),
    );
    assert.equal(older.status, "superseded");
    assert.equal((await call("PUT", { ...body, value: "101" })).status, 409);
    assert.equal(
      (await call("PUT", { ...body, product_id: f.product })).status,
      400,
    );
    checks.push(
      "Actual confidential client authentication -> IdP signed inventory token -> JWKS verification -> own scope inventory; missing baseline, lost receipt replay, superseded, conflict and forged body scope checked",
    );
    const bigger = {
      ...body,
      value: "1500",
      observed_at: new Date(Date.parse(observed) + 1).toISOString(),
    };
    assert.equal((await call("PUT", bigger)).status, 200);
    const over = await json(await call("GET"));
    assert.equal(
      (over.items as { admission: string }[])[0]!.admission,
      "quota_exceeded",
    );
    await pool.query(
      "UPDATE metering.cost_subjects SET enabled=false WHERE id=$1",
      [f.subject],
    );
    assert.equal(
      (
        await call("PUT", {
          ...body,
          value: "50",
          observed_at: new Date(Date.parse(observed) + 2).toISOString(),
        })
      ).status,
      200,
    );
    checks.push(
      "Over-quota facts accepted, growth admission denied; disabled execution still permits real maintenance/deallocation",
    );
    await pool.query(
      "UPDATE admin.operations_metering_profiles SET enabled=false,revision=2 WHERE product_id=$1 AND environment=$2",
      [f.product, f.environment],
    );
    assert.equal((await call("GET")).status, 403);
    assert.equal((await mint()).status, 403);
    await pool.query(
      "UPDATE admin.operations_metering_profiles SET enabled=true,revision=3 WHERE product_id=$1 AND environment=$2",
      [f.product, f.environment],
    );
    assert.equal((await call("GET")).status, 403);
    const restored = await json(await mint());
    const current = await json(
      await call("GET", undefined, String(restored.access_token)),
    );
    assert.equal((current.items as { value: string }[])[0]!.value, "50");
    checks.push(
      "Unexpired token denied on revoke; old revision remains denied after restore; fresh token sees retained inventory",
    );
    results.push({
      product_id: f.product,
      environment: f.environment,
      cost_subject_id: f.subject,
      checks,
    });
  }
  const report = {
    status: "passed",
    mode: "inventory_platform_handshake",
    completed_at: new Date().toISOString(),
    scopes: results,
    limitations: [
      "Local real Auth/API HTTP and PostgreSQL runtime roles; no Karda code, physical object storage, reverse proxy, production configuration, or supplier charges represented.",
      "Readiness and byte changes are isolated test fixtures; product inventory/outbox restart and concurrency require Karda implementation acceptance.",
    ],
  };
  if (process.env.OPERATIONS_PROTOCOL_REPORT_PATH)
    await writeFile(
      process.env.OPERATIONS_PROTOCOL_REPORT_PATH,
      JSON.stringify(report, null, 2),
    );
  console.log(JSON.stringify(report, null, 2));
}

async function main(): Promise<void> {
  const { hash } = await import("bcryptjs");
  const password = await hash(secret, 4);
  await pool.query(
    "INSERT INTO admin.operator_role(id,role_code,role_name,role_name_key,created_by) VALUES($1::uuid,$1::text,'Protocol','test',$2)",
    [role, owner],
  );
  await pool.query(
    "INSERT INTO admin.operator_account(id,role_id,username,display_name) VALUES($1::uuid,$2,$1::text,'Protocol owner')",
    [owner, role],
  );
  for (const [product, code, layer] of [
    [randomUUID(), `chain-l2-${randomUUID().slice(0, 8)}`, "L2"],
    [randomUUID(), `chain-l3-${randomUUID().slice(0, 8)}`, "L3"],
  ]) {
    await pool.query(
      "INSERT INTO product.products(id,product_code,product_type,product_name,layer) VALUES($1,$2,'undefined','Protocol fixture',$3)",
      [product, code, layer],
    );
    await pool.query(
      "INSERT INTO admin.product_operations(product_id,enabled) VALUES($1,true)",
      [product],
    );
    await pool.query(
      "INSERT INTO admin.product_operations_members(product_id,operator_id,role) VALUES($1,$2,'owner')",
      [product, owner],
    );
    await pool.query(
      "INSERT INTO metering.cost_accounts(id,account_type,display_name) VALUES($1,'platform','Protocol fixture') ON CONFLICT DO NOTHING",
      [account],
    );
    await pool.query(
      `INSERT INTO appoidc.oidc_clients(client_id,client_kind,realm,client_secret_hash,redirect_uris)
    VALUES('runos','platform','customer',$1,'{}') ON CONFLICT(client_id) DO UPDATE SET client_secret_hash=EXCLUDED.client_secret_hash,status='active'`,
      [password],
    );
    await pool.query(
      "INSERT INTO admin.operations_provider_profiles(audience,enabled) VALUES('runos',true) ON CONFLICT(audience) DO UPDATE SET enabled=true",
    );
    await pool.query(
      "INSERT INTO product.platform_metrics(metric_key,kind,consume_mode,metric_unit) VALUES('runos.call','counter','divisible','call') ON CONFLICT DO NOTHING",
    );
    for (const environment of ["stable", "beta"]) {
      const client = `${code}-${environment}`,
        subject = randomUUID(),
        setting = randomUUID(),
        grant = randomUUID();
      await pool.query(
        `INSERT INTO appoidc.oidc_clients(client_id,product_id,client_kind,realm,release_channel,client_secret_hash,redirect_uris)
      VALUES($1,$2,'product','workforce',$3,$4,'{}')`,
        [client, product, environment, password],
      );
      await pool.query(
        "INSERT INTO admin.operations_execution_profiles(client_id,enabled,audiences) VALUES($1,true,ARRAY['runos'])",
        [client],
      );
      await pool.query(
        "INSERT INTO metering.cost_subjects(id,kind,product_id,environment,enabled) VALUES($1,'product_operations',$2,$3,true)",
        [subject, product, environment],
      );
      await pool.query(
        "INSERT INTO metering.cost_subject_account_bindings(subject_id,account_id,effective_from,actor_id,reason) VALUES($1,$2,now(),$3,'Protocol fixture')",
        [subject, account, owner],
      );
      await pool.query(
        "INSERT INTO metering.operations_quota_settings(id,subject_id,metric_key) VALUES($1,$2,'runos.call')",
        [setting, subject],
      );
      await pool.query(
        `INSERT INTO metering.operations_quota_versions(setting_id,revision,quota_limit,amount_scale,reset_period,effective_from,actor_id,reason)
      VALUES($1,1,10,0,'month',now(),$2,'Protocol fixture')`,
        [setting, owner],
      );
      await pool.query(
        `INSERT INTO admin.operations_task_grants(id,product_id,client_id,environment,kind,created_by,task_id,task_type,audiences,expires_at,reason)
      VALUES($1,$2,$3,$4,'product_service',$5,'maintenance','catalog',ARRAY['runos'],now()+interval '1 hour','Protocol fixture')`,
        [grant, product, client, environment, owner],
      );
      fixtures.push({ product, code, client, grant, subject, environment });
    }
  }
  if (process.env.OPERATIONS_ATLAS_BUNDLE) {
    await pool.query(
      "INSERT INTO appoidc.oidc_clients(client_id,client_kind,realm,client_secret_hash,redirect_uris) VALUES('atlas','platform','customer',$1,'{}') ON CONFLICT(client_id) DO UPDATE SET client_secret_hash=EXCLUDED.client_secret_hash,status='active'",
      [password],
    );
    await pool.query(
      "INSERT INTO admin.operations_provider_profiles(audience,enabled) VALUES('atlas',true) ON CONFLICT(audience) DO UPDATE SET enabled=true",
    );
    for (const f of fixtures) {
      await pool.query(
        "UPDATE admin.operations_execution_profiles SET audiences=ARRAY['runos','atlas'] WHERE client_id=$1",
        [f.client],
      );
      const grant = randomUUID();
      await pool.query(
        `INSERT INTO admin.operations_task_grants(id,product_id,client_id,environment,kind,created_by,task_id,task_type,audiences,expires_at,reason)
        VALUES($1,$2,$3,$4,'product_service',$5,'maintenance','catalog',ARRAY['runos','atlas'],now()+interval '1 hour','Protocol fixture')`,
        [grant, f.product, f.client, f.environment, owner],
      );
      f.grant = grant;
      const setting = randomUUID();
      await pool.query(
        "INSERT INTO metering.operations_quota_settings(id,subject_id,metric_key) VALUES($1,$2,'ai.credit')",
        [setting, f.subject],
      );
      await pool.query(
        "INSERT INTO metering.operations_quota_versions(setting_id,revision,quota_limit,amount_scale,reset_period,effective_from,actor_id,reason) VALUES($1,1,1000000000,6,'month',now(),$2,'Protocol fixture')",
        [setting, owner],
      );
    }
    await pool.query(
      "INSERT INTO product.platform_metrics(metric_key,kind,consume_mode,metric_unit) VALUES('ai.credit','counter','divisible','credit') ON CONFLICT DO NOTHING",
    );
  }
  const issuer = `http://127.0.0.1:${await port()}`;
  const signing = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const config = {
    auth: {
      OIDC_ISSUER: issuer,
      OIDC_ALGORITHM: "RS256",
      OIDC_ACTIVE_KID: "protocol",
      OIDC_SIGNING_PRIVATE_KEY: signing.privateKey
        .export({ format: "pem", type: "pkcs8" })
        .toString(),
    },
    platform: { AUTH_BFF_URL: issuer },
    redis: {
      REDIS_URL: process.env.OPERATIONS_PROTOCOL_REDIS_URL,
      REDIS_KEY_PREFIX: `operations-acceptance:${product}:`,
    },
  };
  const keys = new OidcKeyService(config as never, new JwtService());
  // Only task-grant paths are exposed by the assertions. Session-dependent
  // methods are deliberately absent, so an accidental fallback fails closed.
  const oidc = Object.assign(
    Object.create(OidcService.prototype) as OidcService,
    {
      keys,
      clients,
      tokenExchangeSvc: new TokenExchangeService(
        pool,
        keys,
        authOperationsPool,
      ),
      getJwks: async () => keys.getJwks(),
    },
  );
  if (process.env.OPERATIONS_PROTOCOL_REDIS_URL) {
    const redisUrl = new URL(process.env.OPERATIONS_PROTOCOL_REDIS_URL);
    if (!["127.0.0.1", "localhost"].includes(redisUrl.hostname))
      throw new Error("Loopback acceptance Redis required");
    sessionStore = new RedisService(config as never);
    await sessionStore.onModuleInit();
    Object.assign(oidc, {
      redis: sessionStore,
      durableSession: new SessionService(pool, config as never),
      operators: new PgOperatorRepository(pool),
    });
    process.env.WORKFORCE_IDENTITY_SYNC_ENABLED = "true";
    await pool.query(
      "INSERT INTO admin.operator_mfa(operator_id,totp_enabled) VALUES($1,true)",
      [owner],
    );
  }
  @Module({
    controllers: [OidcRouter, ProductOperationsRouter],
    providers: [
      { provide: OidcService, useValue: oidc },
      { provide: OidcKeyService, useValue: keys },
      { provide: PgOidcClientRepository, useValue: clients },
      { provide: "COMMERCE_PG_POOL", useValue: pool },
      { provide: "OPERATIONS_PG_POOL", useValue: authOperationsPool },
      { provide: VxConfigService, useValue: config },
    ],
  })
  class AuthFixture {}
  auth = await NestFactory.create(AuthFixture, { logger: false });
  await auth.listen(Number(new URL(issuer).port), "127.0.0.1");
  @Module({
    controllers: [OperationsInventoryRouter, OperationsUsageRouter],
    providers: [
      S2sTokenVerifier,
      { provide: "COMMERCE_PG_POOL", useValue: pool },
      { provide: "OPERATIONS_PG_POOL", useValue: meteringOperationsPool },
      { provide: VxConfigService, useValue: config },
    ],
  })
  class ApiFixture {}
  api = await NestFactory.create(ApiFixture, { logger: false });
  api.use((req: Request, res: ExpressResponse, next: NextFunction) => {
    if (blockSettlement && req.url.endsWith("/settle")) {
      res.status(503).json({ code: "FIXTURE_SETTLEMENT_UNAVAILABLE" });
      return;
    }
    next();
  });
  await api.listen(0, "127.0.0.1");
  const apiBase = await api.getUrl();
  if (process.env.OPERATIONS_INVENTORY_ONLY === "true") {
    await inventoryAcceptance(issuer, apiBase);
    return;
  }
  if (process.env.OPERATIONS_ATLAS_BUNDLE) {
    const connection = process.env.ATLAS_OPERATIONS_TEST_DATABASE_URL;
    if (!connection) throw new Error("Atlas database required");
    const url = new URL(connection);
    if (
      !["127.0.0.1", "localhost"].includes(url.hostname) ||
      !url.pathname.startsWith("/atlas_operations_")
    )
      throw new Error("Isolated Atlas database required");
    atlasPool = new Pool({ connectionString: connection });
    url.searchParams.set("options", "-c role=atlas_svc");
    atlasSupplier = createHttpServer(async (req, res) => {
      atlasSupplierCalls++;
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const request = JSON.parse(raw) as { max_tokens?: number };
      if (request.max_tokens === undefined || request.max_tokens > 20) {
        res.statusCode = 400;
        res.end();
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          id: randomUUID(),
          model: "fixture",
          choices: [
            { message: { content: "fixture answer" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });
    await new Promise<void>((resolve) =>
      atlasSupplier!.listen(0, "127.0.0.1", resolve),
    );
    const address = atlasSupplier.address();
    if (!address || typeof address === "string")
      throw new Error("Missing Atlas supplier");
    atlasChild = fork(process.env.OPERATIONS_ATLAS_BUNDLE, [], {
      windowsHide: true,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      env: (atlasRuntimeEnv = {
        ...process.env,
        DATABASE_URL: url.toString(),
        OIDC_ISSUER: issuer,
        OIDC_BACKCHANNEL_ISSUER: issuer,
        OIDC_CLIENT_ID: "atlas",
        OIDC_CLIENT_SECRET: secret,
        S2S_AUDIENCE: "atlas",
        OPERATIONS_EXECUTION_ENABLED: "true",
        PLATFORM_S2S_AUTH_MODE: "bearer",
        PLATFORM_API_URL: apiBase,
        PLATFORM_OIDC_TOKEN_URL: `${issuer}/oidc/token`,
        OPERATIONS_FIXTURE_PRODUCT: code,
        OPERATIONS_FIXTURE_PRODUCTS: JSON.stringify([
          ...new Set(fixtures.map((f) => f.code)),
        ]),
        OPERATIONS_FIXTURE_UPSTREAM: `http://127.0.0.1:${address.port}`,
      }),
    });
    const ready = await new Promise<{
      ready: string;
      model: string;
      provider: string;
    }>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Atlas readiness timed out")),
        45000,
      );
      atlasChild!.once("message", (message) => {
        clearTimeout(timeout);
        resolve(message as { ready: string; model: string; provider: string });
      });
      atlasChild!.once("exit", () => {
        clearTimeout(timeout);
        reject(new Error("Atlas exited before readiness"));
      });
    });
    atlasBase = ready.ready;
    atlasModel = ready.model;
    await pool.query(
      "INSERT INTO metering.token_credit_rates(model_code,provider_code,input_micro_per_1k,output_micro_per_1k,cache_write_micro_per_1k,cache_read_micro_per_1k) VALUES($1,$2,1000000,1000000,1000000,1000000)",
      [ready.model, ready.provider],
    );
  }
  if (process.env.OPERATIONS_RUNOS_BUNDLE) {
    const runosConnection = process.env.RUNOS_OPERATIONS_TEST_DATABASE_URL;
    if (!runosConnection)
      throw new Error("Explicit Runos operations database required");
    const runosUrl = new URL(runosConnection);
    if (
      !["127.0.0.1", "localhost"].includes(runosUrl.hostname) ||
      !runosUrl.pathname.startsWith("/runos_operations_")
    )
      throw new Error("Isolated Runos database required");
    runosPool = new Pool({ connectionString: runosConnection });
    supplier = createHttpServer(async (req, res) => {
      if (req.method !== "POST") {
        res.statusCode = 405;
        res.end();
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const request = JSON.parse(raw) as {
        id?: string | number;
        method: string;
      };
      if (request.id === undefined) {
        res.statusCode = 202;
        res.end();
        return;
      }
      const result =
        request.method === "initialize"
          ? {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1" },
            }
          : request.method === "tools/list"
            ? { tools: [{ name: "query", inputSchema: { type: "object" } }] }
            : (supplierCalls++,
              {
                content: [{ type: "text", text: "fixture result" }],
                structuredContent: { ok: true },
              });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
    });
    await new Promise<void>((resolve) =>
      supplier!.listen(0, "127.0.0.1", resolve),
    );
    const address = supplier.address();
    if (!address || typeof address === "string")
      throw new Error("Missing supplier listener");
    await runosPool.query(
      "INSERT INTO registry.capability(capability_id,primitive_type,provider_id,owner_ref,title,admission_tier) VALUES($1,'connector','fixture','fixture','Operations connector','official')",
      [capability],
    );
    const contract = {
      version: "1.0.0",
      summary: "Operations fixture",
      useWhen: "fixture",
      avoidWhen: "production",
      operations: [
        {
          operation: "query",
          description: "Fixture query",
          inputSchema: { type: "object", additionalProperties: true },
          outputSchema: { type: "object" },
          interactionMode: "sync",
          riskLevel: "read",
          idempotent: true,
        },
      ],
    };
    await runosPool.query(
      "INSERT INTO registry.capability_version(capability_id,version,state,contract,content_digest) VALUES($1,'1.0.0','stable',$2,'fixture')",
      [capability, contract],
    );
    await runosPool.query(
      "INSERT INTO registry.capability_alias(capability_id,alias,version) VALUES($1,'stable','1.0.0')",
      [capability],
    );
    await runosPool.query(
      "INSERT INTO registry.endpoint_instance(id,capability_id,version,environment,base_url,state) VALUES($1,$2,'1.0.0','prod',$3,'active')",
      [randomUUID(), capability, `http://127.0.0.1:${address.port}/mcp`],
    );
    for (const productCode of new Set(fixtures.map((f) => f.code)))
      await runosPool.query(
        "INSERT INTO governance.capability_grant(grant_id,subject_type,subject_ref,capability_id,risk_scope) VALUES($1,'product',$2,$3,'read')",
        [randomUUID(), productCode, capability],
      );
    runosUrl.searchParams.set("options", "-c role=runos_svc");
    supply = fork(process.env.OPERATIONS_RUNOS_BUNDLE, [], {
      windowsHide: true,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      env: {
        ...process.env,
        DATABASE_URL: runosUrl.toString(),
        OIDC_ISSUER: issuer,
        OIDC_BACKCHANNEL_ISSUER: issuer,
        OIDC_CLIENT_ID: "runos",
        OIDC_CLIENT_SECRET: secret,
        S2S_AUDIENCE: "runos",
        OPERATIONS_EXECUTION_ENABLED: "true",
        RUNOS_USAGE_PUSH_ENABLED: "true",
        PLATFORM_API_URL: apiBase,
        PLATFORM_TOKEN_URL: `${issuer}/oidc/token`,
        RUNOS_SELF_HOSTED_ENDPOINTS: "",
        RUNOS_MANAGED_CONNECTORS: "",
      },
    });
    supplyBase = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Runos readiness timed out")),
        45000,
      );
      supply!.once("message", (message) => {
        clearTimeout(timeout);
        resolve((message as { ready: string }).ready);
      });
      supply!.once("exit", () => {
        clearTimeout(timeout);
        reject(new Error("Runos exited before readiness"));
      });
    });
  }
  const exchange = async (client: string, fields: Record<string, string>) => {
    const response = await fetch(`${issuer}/oidc/token`, {
      method: "POST",
      headers: {
        authorization: basic(client),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        ...fields,
      }),
    });
    return json(response);
  };
  const reporter = String(
    (await exchange("runos", { audience: "vxture" })).access_token,
  );
  for (const f of fixtures) {
    const other = fixtures.find(
      (candidate) => candidate.product !== f.product,
    )!;
    const wrongScope = await fetch(`${issuer}/oidc/token`, {
      method: "POST",
      headers: {
        authorization: basic(f.client),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        scope: "operations:execute",
        audience: "runos",
        task_id: "maintenance",
        run_id: randomUUID(),
        call_id: randomUUID(),
        task_grant_id: other.grant,
      }),
    });
    assert.ok(wrongScope.status >= 400 && wrongScope.status < 500);
    let employeeAccess: string | undefined;
    let employeeSid: string | undefined;
    if (sessionStore) {
      const employee = await new PgOperatorRepository(pool).findById(owner);
      assert.ok(employee?.authenticationVersion);
      employeeSid = randomUUID();
      const now = Math.floor(Date.now() / 1000);
      await new SessionService(pool, config as never).create({
        sid: employeeSid,
        userId: owner,
        realm: "workforce",
        authMethod: "password+totp",
        absTtlSeconds: 3600,
      });
      await pool.query(
        "INSERT INTO session.oidc_session_clients(sid,client_id,release_channel) VALUES($1,$2,$3)",
        [employeeSid, f.client, f.environment],
      );
      await sessionStore.createOidcSession(
        employeeSid,
        {
          sub: `opr_${owner}`,
          realm: "workforce",
          authMethod: "password+totp",
          authenticationVersion: employee.authenticationVersion,
          createdAt: now,
          lastActiveAt: now,
          absExpiresAt: now + 3600,
        },
        3600,
      );
      await sessionStore.addOidcSessionClient(employeeSid, f.client);
      employeeAccess = keys.sign(
        {
          userType: "operator",
          roles: [],
          scope: "openid profile",
          sid: employeeSid,
        },
        { subject: `opr_${owner}`, audience: f.client, expiresInSec: 300 },
      );
      const employeeCall = randomUUID();
      const employeeTicket = await exchange(f.client, {
        scope: "operations:execute",
        audience: "runos",
        task_id: "maintenance",
        run_id: randomUUID(),
        call_id: employeeCall,
        subject_token: employeeAccess,
        subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
      });
      const validated = await json(
        await post(
          issuer,
          "/oidc/operations/executions/validate",
          { execution_token: employeeTicket.access_token },
          `Bearer ${reporter}`,
        ),
      );
      assert.equal(validated.id, employeeTicket.execution_id);
      if (supplyBase) {
        const response = await fetch(`${supplyBase}/v1/mcp`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${String(employeeTicket.access_token)}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "runos_invoke",
              arguments: {
                capability_id: capability,
                operation: "query",
                arguments: {},
              },
              _meta: {
                vxture: { task_id: "maintenance", call_id: employeeCall },
              },
            },
          }),
          signal: AbortSignal.timeout(20000),
        });
        const body = await json(response);
        assert.equal(
          (body.result as { isError?: boolean })?.isError,
          undefined,
          JSON.stringify(body),
        );
      }
      if (atlasBase && atlasModel) {
        const call = randomUUID();
        const ticket = await exchange(f.client, {
          scope: "operations:execute",
          audience: "atlas",
          task_id: "maintenance",
          run_id: randomUUID(),
          call_id: call,
          subject_token: employeeAccess,
          subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
        });
        for (const binding of [
          { taskId: "other-task", requestId: call },
          { taskId: "maintenance", requestId: randomUUID() },
        ]) {
          const rejected = await post(
            atlasBase,
            "/v1/chat",
            {
              modelCode: atlasModel,
              ...binding,
              messages: [{ role: "user", content: "fixture" }],
              maxTokens: 500,
            },
            `Bearer ${String(ticket.access_token)}`,
          );
          assert.ok(rejected.status >= 400 && rejected.status < 500);
        }
        const result = await json(
          await post(
            atlasBase,
            "/v1/chat",
            {
              modelCode: atlasModel,
              requestId: call,
              taskId: "maintenance",
              messages: [{ role: "user", content: "fixture" }],
              maxTokens: 500,
            },
            `Bearer ${String(ticket.access_token)}`,
          ),
          201,
        );
        assert.ok(JSON.stringify(result).includes("fixture answer"));
        const durable = await atlasPool!.query(
          "SELECT delivered_at FROM reqlog.operations_outbox WHERE execution_id=$1",
          [ticket.execution_id],
        );
        assert.equal(durable.rowCount, 1);
        assert.ok(durable.rows[0].delivered_at);
        checks.push(
          `${f.environment}: Atlas employee call, task/call mismatch denied before execution`,
        );
      }
      await new SessionService(pool, config as never).revoke(
        employeeSid,
        "workforce",
      );
      const revoked = await post(
        issuer,
        "/oidc/operations/executions/validate",
        { execution_token: employeeTicket.access_token },
        `Bearer ${reporter}`,
      );
      assert.ok(revoked.status >= 400);
      checks.push(
        `${f.environment}: real Redis and durable employee session, employee execution${supplyBase ? ", Runos supplier call" : ""}, durable revocation`,
      );
    }
    const callId = randomUUID();
    const token = await exchange(f.client, {
      scope: "operations:execute",
      audience: "runos",
      task_id: "maintenance",
      run_id: randomUUID(),
      call_id: callId,
      task_grant_id: f.grant,
    });
    const execution = String(token.access_token),
      claims = keys.verify(execution);
    assert.equal(claims.task_id, "maintenance");
    assert.equal(claims.call_id, callId);
    assert.equal(claims.cost_subject_id, f.subject);
    assert.deepEqual(claims.act, { sub: f.code });
    assert.equal(claims.environment, f.environment);
    assert.equal(claims.sub, undefined);
    assert.equal(claims.workspace_id, undefined);
    const begin = {
      execution_token: execution,
      call_id: callId,
      attempt_index: 0,
      capability_ref: "fixture.connector",
      bounds: [{ metric: "runos.call", amount: "1" }],
      estimate_version: "runos-bounds-v1",
    };
    const held = await json(
      await post(
        apiBase,
        "/usage/operations/begin",
        begin,
        `Bearer ${reporter}`,
        { "idempotency-key": randomUUID() },
      ),
    );
    const reservation = String(held.reservation_id);
    const dispatch = () =>
      post(
        apiBase,
        `/usage/operations/${reservation}/dispatch`,
        { execution_token: execution },
        `Bearer ${reporter}`,
        { "idempotency-key": `${reservation}/dispatch`, "if-match": '"1"' },
      );
    assert.equal((await json(await dispatch())).state, "dispatched");
    const fact = {
      source_event_id: randomUUID(),
      occurred_at: new Date().toISOString(),
      outcome: "succeeded",
      measurements: [{ metric: "runos.call", amount: "1", unit: "call" }],
      provider_request_id: randomUUID(),
      billing_status: "charged",
      price_evidence_ref: null,
    };
    const settle = () =>
      post(
        apiBase,
        `/usage/operations/${reservation}/settle`,
        fact,
        `Bearer ${reporter}`,
        { "idempotency-key": fact.source_event_id },
      );
    const receipt = await json(await settle());
    assert.equal(receipt.state, "settled");
    assert.equal(receipt.fact_recorded, true);
    assert.deepEqual(await json(await settle()), receipt);
    if (atlasBase && atlasModel) {
      const call = randomUUID();
      const ticket = await exchange(f.client, {
        scope: "operations:execute",
        audience: "atlas",
        task_id: "maintenance",
        run_id: randomUUID(),
        call_id: call,
        task_grant_id: f.grant,
      });
      const recoverAfterRestart = f === fixtures.at(-1);
      if (recoverAfterRestart) blockSettlement = true;
      const upstreamBefore = atlasSupplierCalls;
      const result = await json(
        await post(
          atlasBase,
          "/v1/chat",
          {
            modelCode: atlasModel,
            requestId: call,
            taskId: "maintenance",
            messages: [{ role: "user", content: "fixture" }],
            maxTokens: 500,
          },
          `Bearer ${String(ticket.access_token)}`,
        ),
        201,
      );
      assert.ok(JSON.stringify(result).includes("fixture answer"));
      const durable = await atlasPool!.query(
        "SELECT fact,delivered_at FROM reqlog.operations_outbox WHERE execution_id=$1",
        [ticket.execution_id],
      );
      assert.equal(durable.rowCount, 1);
      if (recoverAfterRestart) {
        assert.equal(durable.rows[0].delivered_at, null);
        assert.equal(atlasSupplierCalls, upstreamBefore + 1);
        const previous = atlasChild!;
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error("Atlas stop timed out")),
            10000,
          );
          previous.once("exit", () => {
            clearTimeout(timeout);
            resolve();
          });
          previous.send("stop");
        });
        blockSettlement = false;
        atlasChild = fork(process.env.OPERATIONS_ATLAS_BUNDLE!, [], {
          windowsHide: true,
          stdio: ["ignore", "inherit", "inherit", "ipc"],
          env: atlasRuntimeEnv,
        });
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error("Atlas recovery readiness timed out")),
            45000,
          );
          atlasChild!.once("message", () => {
            clearTimeout(timeout);
            resolve();
          });
          atlasChild!.once("exit", () => {
            clearTimeout(timeout);
            reject(new Error("Atlas recovery exited"));
          });
        });
        const deadline = Date.now() + 20000;
        let delivered = false;
        while (Date.now() < deadline) {
          delivered = Boolean(
            (
              await atlasPool!.query(
                "SELECT delivered_at FROM reqlog.operations_outbox WHERE execution_id=$1",
                [ticket.execution_id],
              )
            ).rows[0]?.delivered_at,
          );
          if (delivered) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.ok(delivered);
        assert.equal(atlasSupplierCalls, upstreamBefore + 1);
        checks.push(
          `${f.code}/${f.environment}: settlement 503, durable fact, Atlas process restart, successful delivery without another supplier call`,
        );
      } else assert.ok(durable.rows[0].delivered_at);
      assert.equal(durable.rows[0].fact.measurements[0].amount, "10");
      checks.push(
        `${f.environment}: actual Atlas chat, registry product grant, encrypted key, supplier HTTP, durable fact and settlement`,
      );
    }
    if (supplyBase) {
      const supplyCall = randomUUID();
      const supplyToken = await exchange(f.client, {
        scope: "operations:execute",
        audience: "runos",
        task_id: "maintenance",
        run_id: randomUUID(),
        call_id: supplyCall,
        task_grant_id: f.grant,
      });
      const before = supplierCalls;
      const response = await fetch(`${supplyBase}/v1/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${String(supplyToken.access_token)}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "runos_invoke",
            arguments: {
              capability_id: capability,
              operation: "query",
              arguments: {},
            },
            _meta: { vxture: { task_id: "maintenance", call_id: supplyCall } },
          },
        }),
        signal: AbortSignal.timeout(20000),
      });
      const result = await json(response);
      assert.equal(
        (result.result as { isError?: boolean })?.isError,
        undefined,
        JSON.stringify(result),
      );
      assert.equal(supplierCalls, before + 1);
      const local = await runosPool!.query(
        "SELECT fact,delivered_at FROM metering.operations_outbox WHERE execution_id=$1",
        [supplyToken.execution_id],
      );
      assert.equal(local.rowCount, 1);
      assert.ok(local.rows[0].delivered_at);
      assert.equal(local.rows[0].fact.measurements[0].amount, "1");
      checks.push(
        `${f.environment}: actual Runos MCP gateway, product grant, supplier HTTP, durable outbox, platform settlement`,
      );
    }
    const range = {
      task_grant_id: f.grant,
      task_id: "maintenance",
      from: new Date(Date.now() - 86400000).toISOString(),
      to: new Date(Date.now() + 86400000).toISOString(),
    };
    const usage = await json(
      await post(
        issuer,
        "/oidc/operations/usage/query",
        range,
        basic(f.client),
      ),
    );
    assert.equal(
      (usage.items as unknown[]).length,
      (supplyBase ? (sessionStore ? 3 : 2) : 1) +
        (atlasBase ? (sessionStore ? 2 : 1) : 0),
    );
    const costs = await json(
      await post(
        issuer,
        "/oidc/operations/costs/query",
        { ...range, group_by: "day" },
        basic(f.client),
      ),
    );
    assert.equal((costs.items as unknown[]).length, 1);
    const context = await json(
      await post(
        issuer,
        "/oidc/operations/context",
        { task_grant_id: f.grant },
        basic(f.client),
      ),
    );
    assert.equal(context.cost_subject_id, f.subject);
    assert.equal(context.environment, f.environment);
    assert.equal(context.account_id, undefined);
    const count = await pool.query(
      "SELECT count(*)::int n FROM metering.usage_events WHERE cost_subject_id=$1",
      [f.subject],
    );
    assert.equal(
      count.rows[0].n,
      (supplyBase ? (sessionStore ? 3 : 2) : 1) +
        (atlasBase ? (sessionStore ? 2 : 1) : 0),
    );
    checks.push(
      `${f.environment}: token binding, live validation, dispatch, settlement, replay, scoped reads`,
    );
    const authorities = new OperationsExecutionRepository(pool);
    await authorities.transaction(`authority/${f.client}`, async (db) => {
      const scope = await authorities.context(f.client, db);
      const revoked = await authorities.revoke(db, f.grant);
      await authorities.record(
        db,
        scope,
        owner,
        `grant/${f.grant}/revoke`,
        randomUUID(),
        "protocol-fixture",
        revoked,
        "Protocol fixture external revocation",
      );
    });
    const denied = await post(
      apiBase,
      "/usage/operations/begin",
      { ...begin, attempt_index: 1 },
      `Bearer ${reporter}`,
      { "idempotency-key": randomUUID() },
    );
    assert.equal(denied.status, 403);
    assert.deepEqual(await json(await settle()), receipt);
    checks.push(
      `${f.environment}: revoked task cannot begin; durable settlement replay remains available`,
    );
  }
  const report = {
    status: "passed",
    completed_at: new Date().toISOString(),
    scopes: fixtures.map(({ product, code, environment, subject }) => ({
      product_id: product,
      product_code: code,
      environment,
      cost_subject_id: subject,
    })),
    checks,
    limitations: [
      sessionStore
        ? "Employee sessions are explicitly seeded in real Redis and PostgreSQL; interactive password/MFA entry is not represented."
        : "Automatic product-service tasks only; interactive employee login is not represented.",
      supplyBase
        ? `Runos${atlasBase ? " and Atlas" : ""} run as separate real applications; external capabilities/models are local HTTP fixtures.`
        : "Supply requests are driven by the protocol harness; Atlas/Runos runtime and upstream calls require separate acceptance.",
      "Minimal local Nest applications and isolated PostgreSQL; no deployment or reverse proxy is represented.",
    ],
  };
  if (process.env.OPERATIONS_PROTOCOL_REPORT_PATH)
    await writeFile(
      process.env.OPERATIONS_PROTOCOL_REPORT_PATH,
      JSON.stringify(report, null, 2),
    );
  console.log(JSON.stringify(report, null, 2));
}
main()
  .catch((error) => {
    console.error(
      error instanceof Error ? error.stack : "Protocol acceptance failed",
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await sessionStore?.onModuleDestroy();
    if (supply && supply.exitCode === null) {
      const child = supply;
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          child.kill();
          resolve();
        }, 10000);
        child.once("exit", () => {
          clearTimeout(timeout);
          resolve();
        });
        child.send("stop");
      });
    }
    if (supplier)
      await new Promise<void>((resolve) => supplier!.close(() => resolve()));
    await runosPool?.end();
    if (atlasChild && atlasChild.exitCode === null) {
      const child = atlasChild;
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          child.kill();
          resolve();
        }, 10000);
        child.once("exit", () => {
          clearTimeout(timeout);
          resolve();
        });
        child.send("stop");
      });
    }
    if (atlasSupplier)
      await new Promise<void>((resolve) =>
        atlasSupplier!.close(() => resolve()),
      );
    await atlasPool?.end();
    await api?.close();
    await auth?.close();
    await pool.end();
    await authOperationsPool.end();
    await meteringOperationsPool.end();
  });
