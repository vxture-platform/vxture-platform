/**
 * Real HTTP, RS256 and PostgreSQL admission contract.
 * @package @vxture/bff-auth
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-11-29
 */
import "reflect-metadata";
import {
  Module,
  UnauthorizedException,
  type INestApplication,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// ⚠️ 跨层引用: Exercise the actual IAM repositories and domain service.
import {
  PgOidcClientRepository,
  InventoryProfileService,
  PgOperatorRepository,
  ProductOperationsService,
} from "@vxture/service-iam";
import { OidcKeyService } from "../oidc/oidc-key.service";
import { OidcService } from "../oidc/oidc.service";
import { TokenExchangeService } from "../oidc/token-exchange.service";
import { OPERATIONS_PG_POOL } from "../operations.pool";
import { ProductOperationsRouter } from "./product-operations.router";

// ============================================================================
// The central session-store boundary is a double. All other checks are real.
// ============================================================================
const url = process.env.PRODUCT_OPERATIONS_TEST_URL;
describe.skipIf(!url)("product operations HTTP + RS256 + PostgreSQL", () => {
  let app: INestApplication, pool: Pool, base: string, keys: OidcKeyService;
  let operationsPool: Pool;
  const product = randomUUID(),
    otherProduct = randomUUID(),
    employee = randomUUID(),
    governor = randomUUID();
  const client = `ops-${product.slice(0, 8)}`,
    other = `ops-${otherProduct.slice(0, 8)}`;
  const customer = `customer-${product.slice(0, 8)}`,
    platform = `platform-${product.slice(0, 8)}`;
  let invalidSession = false,
    blacklisted = false,
    unavailable = false;
  const sign = (
    claims: Record<string, unknown> = {},
    aud = client,
    sub = `opr_${employee}`,
    ttl = 300,
  ) =>
    keys.sign(
      {
        userType: "operator",
        roles: [],
        scope: "openid profile",
        sid: "operations-http-session",
        ...claims,
      },
      { audience: aud, subject: sub, expiresInSec: ttl },
    );
  const basic = (id = client, secret = "test-only-secret") =>
    `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;
  const post = (
    path: string,
    body: unknown,
    auth: string | null = basic(),
    headers: Record<string, string> = {},
  ) =>
    fetch(`${base}/oidc/operations/${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(auth ? { Authorization: auth } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    });
  beforeAll(async () => {
    if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(url!).hostname))
      throw new Error("Loopback database required");
    pool = new Pool({ connectionString: url, max: 8 });
    operationsPool = new Pool({
      connectionString: url,
      options: "-c role=svc_auth_bff",
      max: 4,
    });
    const role = randomUUID();
    await pool.query(
      `INSERT INTO admin.operator_role(id,role_code,role_name,role_name_key,created_by)
      VALUES($1,$2,'HTTP employee','test.employee',$3)`,
      [role, `test-${role}`, governor],
    );
    for (const id of [employee, governor])
      await pool.query(
        "INSERT INTO admin.operator_account(id,role_id,username,display_name) VALUES($1,$2,$3,'HTTP employee')",
        [id, role, `http-${id}`],
      );
    for (const id of [product, otherProduct])
      await pool.query(
        "INSERT INTO product.products(id,product_code,product_type,product_name,layer) VALUES($1,$2,'undefined','HTTP product','L2')",
        [id, `http-${id.slice(0, 8)}`],
      );
    const secret =
      "$2b$04$X1LkmbvGPKU0F2yzcRRU2uUgkltXwS2/M/qpBInHjJ8pXdRiOALOK";
    for (const [id, realm, kind, pid] of [
      [client, "workforce", "product", product],
      [other, "workforce", "product", otherProduct],
      [customer, "customer", "product", product],
      [platform, "workforce", "platform", null],
    ])
      await pool.query(
        `INSERT INTO appoidc.oidc_clients(client_id,realm,client_kind,product_id,client_secret_hash,redirect_uris,allowed_scopes)
      VALUES($1,$2,$3,$4,$5,ARRAY['https://example.test/callback'],ARRAY['openid','profile'])`,
        [id, realm, kind, pid, secret],
      );
    const operations = new ProductOperationsService(pool);
    const actor = { operatorId: governor, console: "opera", governance: true };
    const first = await operations.mutate(
      product,
      actor,
      {
        action: "grant",
        subject: `opr_${employee}`,
        role: "owner",
        reason: "HTTP acceptance",
      },
      { revision: "0", idempotencyKey: randomUUID() },
    );
    await operations.mutate(
      product,
      actor,
      { action: "configure", enabled: true, reason: "HTTP acceptance" },
      { revision: first.revision, idempotencyKey: randomUUID() },
    );
    const signing = generateKeyPairSync("rsa", { modulusLength: 2048 });
    keys = new OidcKeyService(
      {
        auth: {
          OIDC_ISSUER: "https://accounts.example.test",
          OIDC_ALGORITHM: "RS256",
          OIDC_ACTIVE_KID: "operations-http",
          OIDC_SIGNING_PRIVATE_KEY: signing.privateKey
            .export({ format: "pem", type: "pkcs8" })
            .toString(),
        },
      } as never,
      new JwtService(),
    );
    const clients = new PgOidcClientRepository(pool),
      operators = new PgOperatorRepository(pool);
    const oidc = Object.assign(
      Object.create(OidcService.prototype) as OidcService,
      {
        keys,
        clients,
        operators,
        redis: {
          isBlacklisted: async () => blacklisted,
          checkOidcSessionStatus: async () => ({ valid: !invalidSession }),
        },
        durableSession: {
          get: async (sid: string) =>
            sid === "operations-http-session"
              ? { realm: "workforce", userId: employee }
              : null,
        },
        requireTokenSession: async () => {
          if (unavailable) throw new Error("Session store offline");
          if (invalidSession) throw new UnauthorizedException("invalid_token");
        },
      },
    );
    @Module({
      controllers: [ProductOperationsRouter],
      providers: [
        { provide: "COMMERCE_PG_POOL", useValue: pool },
        { provide: OPERATIONS_PG_POOL, useValue: operationsPool },
        { provide: PgOidcClientRepository, useValue: clients },
        { provide: OidcKeyService, useValue: keys },
        { provide: OidcService, useValue: oidc },
      ],
    })
    class OperationsHttpModule {}
    app = await NestFactory.create(OperationsHttpModule, { logger: false });
    await app.listen(0, "127.0.0.1");
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  }, 30000);
  afterAll(async () => {
    await app?.close();
    await Promise.all([pool?.end(), operationsPool?.end()]);
  });

  // ==========================================================================
  // Invalid credentials and confused-deputy protections
  // ============================================================================
  it("admits an owner with exact client binding and no cache", async () => {
    const response = await post("access", { subject_token: sign() });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      authorized: true,
      role: "owner",
      product_id: product,
    });
  });
  it("never implicitly admits a governance employee", async () => {
    const response = await post("access", {
      subject_token: sign({}, client, `opr_${governor}`),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      authorized: false,
      role: null,
    });
  });
  it.each([
    "missing",
    "wrong-secret",
    "customer-client",
    "platform-client",
    "bearer",
  ])("rejects %s caller credentials", async (shape) => {
    const auth =
      shape === "missing"
        ? null
        : shape === "wrong-secret"
          ? basic(client, "wrong")
          : shape === "customer-client"
            ? basic(customer)
            : shape === "platform-client"
              ? basic(platform)
              : `Bearer ${sign()}`;
    expect(
      (await post("access", { subject_token: sign() }, auth)).status,
    ).toBeGreaterThanOrEqual(400);
  });
  it.each([
    { active_org: randomUUID() },
    { active_workspace: randomUUID() },
    { userType: "tenant_user" },
    { scope: "mgmt:karda", realm: "workforce", mode: "operator" },
    { stepup: true },
    { act: { sub: "opera" } },
    { mode: "service" },
  ])("rejects mixed or non-session claims %j", async (claims) => {
    expect((await post("access", { subject_token: sign(claims) })).status).toBe(
      401,
    );
  });
  it("rejects another client's token, expiration, customer subject and signature changes", async () => {
    for (const token of [
      sign({}, other),
      sign({}, client, undefined, -5),
      sign({}, client, `usr_${employee}`),
      sign().slice(0, -10) + "invalidsig",
    ])
      expect((await post("access", { subject_token: token })).status).toBe(401);
  });
  it("rejects caller-supplied product and query filters", async () => {
    expect(
      (
        await post("access", {
          subject_token: sign(),
          product_id: otherProduct,
        })
      ).status,
    ).toBe(400);
    expect(
      (await post("access?product_id=other", { subject_token: sign() })).status,
    ).toBe(400);
  });
  it("rechecks central session, blacklist and store availability", async () => {
    invalidSession = true;
    expect((await post("access", { subject_token: sign() })).status).toBe(401);
    invalidSession = false;
    blacklisted = true;
    expect((await post("access", { subject_token: sign() })).status).toBe(401);
    blacklisted = false;
    unavailable = true;
    const response = await post("access", { subject_token: sign() });
    unavailable = false;
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ retryable: true });
  });
  it("requires write preconditions and denies product recovery/enablement", async () => {
    expect(
      (
        await post("mutate", {
          subject_token: sign(),
          action: "grant",
          command: {
            subject: `opr_${governor}`,
            role: "member",
            reason: "test",
          },
        })
      ).status,
    ).toBe(428);
    for (const action of ["recover", "configure"])
      expect(
        (await post("mutate", { subject_token: sign(), action, command: {} }))
          .status,
      ).toBe(403);
  });
  it("reads membership and durable event history through the owner boundary", async () => {
    const members = await post("members", { subject_token: sign() });
    expect(members.status).toBe(200);
    expect(((await members.json()) as { items: unknown[] }).items).toHaveLength(
      1,
    );
    const events = await post("events", {
      subject_token: sign(),
      after: "0",
      limit: 1,
    });
    expect(events.status).toBe(200);
    expect(
      ((await events.json()) as { nextCursor: string | null }).nextCursor,
    ).toBe("1");
  });
  it("serves only client-bound usage and cost reads and rejects scope injection", async () => {
    await pool.query(
      "INSERT INTO admin.operations_execution_profiles(client_id,enabled,audiences) VALUES($1,true,ARRAY['atlas'])",
      [client],
    );
    const range = {
      from: new Date(Date.now() - 86400000).toISOString(),
      to: new Date(Date.now() + 86400000).toISOString(),
    };
    for (const path of ["usage/query", "costs/query"]) {
      const response = await post(path, { subject_token: sign(), ...range });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ items: [], nextCursor: null });
      for (const injected of [
        { product_id: otherProduct },
        { environment: "beta" },
        { account_id: randomUUID() },
      ]) {
        expect(
          (await post(path, { subject_token: sign(), ...range, ...injected }))
            .status,
        ).toBe(400);
      }
      expect(
        (await post(path, { subject_token: sign({}, other), ...range })).status,
      ).toBe(401);
      expect(
        (
          await post(path, {
            subject_token: sign(),
            task_grant_id: randomUUID(),
            ...range,
          })
        ).status,
      ).toBe(400);
      invalidSession = true;
      expect(
        (await post(path, { subject_token: sign(), ...range })).status,
      ).toBe(401);
      invalidSession = false;
    }
  });
  it("issues a purpose-bound maintenance token without an employee session", async () => {
    const subject = randomUUID();
    await pool.query(
      "INSERT INTO metering.cost_subjects(id,kind,product_id,environment) VALUES($1,'product_operations',$2,'stable')",
      [subject, product],
    );
    expect(
      (await post("metering-token", { scope: "operations:storage:report" }))
        .status,
    ).toBe(403);
    const profiles = new InventoryProfileService(pool);
    const command = { enabled: true, metrics: ["storage.bytes"] };
    const condition = { revision: "0", idempotencyKey: randomUUID() };
    const configured = await profiles.save(
      governor,
      product,
      "stable",
      command,
      condition,
    );
    expect(
      await profiles.save(governor, product, "stable", command, condition),
    ).toEqual(configured);
    await expect(
      profiles.save(
        governor,
        product,
        "stable",
        { ...command, enabled: false },
        condition,
      ),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    invalidSession = true;
    const result = await post("metering-token", {
      scope: "operations:storage:report",
    });
    expect(result.status).toBe(200);
    const response = (await result.json()) as { access_token: string };
    expect(response).toMatchObject({
      expires_in: 300,
      product_id: product,
      environment: "stable",
      cost_subject_id: subject,
    });
    expect(keys.verify(response.access_token)).toMatchObject({
      purpose: "operations_inventory",
      scope: "operations:storage:report",
      profile_revision: "1",
    });
    expect(keys.verify(response.access_token).sub).toBeUndefined();
    expect(
      (
        await post(
          "metering-token",
          { scope: "operations:storage:report" },
          basic(platform),
        )
      ).status,
    ).toBe(403);
    invalidSession = false;
    await profiles.save(
      governor,
      product,
      "stable",
      { ...command, enabled: false },
      { revision: "1", idempotencyKey: randomUUID() },
    );
    expect(
      (await post("metering-token", { scope: "operations:storage:report" }))
        .status,
    ).toBe(403);
  });
  it("rejects forged maintenance scope, customer/platform clients and invalid credentials", async () => {
    for (const body of [
      { scope: "operations:storage:report", product_id: product },
      { scope: "tool:atlas" },
      { scope: "operations:storage:report", subject_token: sign() },
    ])
      expect((await post("metering-token", body)).status).toBe(400);
    for (const auth of [null, basic(client, "wrong"), basic(customer)])
      expect(
        (
          await post(
            "metering-token",
            { scope: "operations:storage:report" },
            auth,
          )
        ).status,
      ).toBe(401);
  });
  it("exchanges and replays an operations ticket through the scoped database pool", async () => {
    await pool.query(
      "INSERT INTO admin.product_operations(product_id,enabled) VALUES($1,true)",
      [otherProduct],
    );
    await pool.query(
      "INSERT INTO admin.product_operations_members(product_id,operator_id,role) VALUES($1,$2,'owner')",
      [otherProduct, employee],
    );
    await pool.query(
      "INSERT INTO admin.operations_execution_profiles(client_id,enabled,audiences) VALUES($1,true,ARRAY[$2]::text[])",
      [other, platform],
    );
    await pool.query(
      "INSERT INTO admin.operations_provider_profiles(audience,enabled) VALUES($1,true)",
      [platform],
    );
    await pool.query(
      `WITH account AS (
          INSERT INTO metering.cost_accounts(account_type,display_name)
          VALUES('platform','Auth operations exchange') RETURNING id
        ), subject AS (
          INSERT INTO metering.cost_subjects(kind,product_id,environment,enabled)
          VALUES('product_operations',$1,'stable',true) RETURNING id
        )
        INSERT INTO metering.cost_subject_account_bindings(subject_id,account_id,effective_from,actor_id,reason)
        SELECT subject.id,account.id,now(),$2,'Auth operations exchange' FROM subject,account`,
      [otherProduct, employee],
    );

    const exchange = new TokenExchangeService(pool, keys, operationsPool);
    const caller = {
      clientId: other,
      productCode: "http-" + otherProduct.slice(0, 8),
    };
    const operator = { operatorId: employee, sessionId: randomUUID() };
    const request = {
      taskId: "auth-boundary",
      runId: randomUUID(),
      callId: randomUUID(),
      audience: platform,
      subjectToken: undefined,
      workspaceId: undefined,
      orgId: undefined,
    };
    const checkSession = async () => {};
    const issued = await exchange.exchangeOperations(
      caller,
      request,
      operator,
      checkSession,
    );
    const replay = await exchange.exchangeOperations(
      caller,
      request,
      operator,
      checkSession,
    );
    expect(issued.executionId).toBeTruthy();
    expect(replay.executionId).toBe(issued.executionId);
    expect(keys.verify(issued.accessToken)).toMatchObject({
      aud: platform,
      execution_id: issued.executionId,
      purpose: "product_operations",
    });
  });

  it("fails closed immediately after the employee is disabled", async () => {
    await pool.query(
      "UPDATE admin.operator_account SET status='disabled' WHERE id=$1",
      [employee],
    );
    expect((await post("access", { subject_token: sign() })).status).toBe(401);
  });
});
