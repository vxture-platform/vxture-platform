/**
 * token-exchange.itest.spec.ts — live-DB integration test for T1 (product_210
 * §3, product_310 D11): proves the D2 coverage gate's SQL against a real
 * schema (subscription coverage, provisioned-state coverage, no coverage),
 * and that PgOidcClientRepository's product_id join resolves the seeded
 * `arda` client to `act.sub = "arda"` end to end.
 *
 * Also proves the delegated-reporter mode (decision 3 PR C) against the seeded
 * `atlas` client row: the mint predicate (`status='active' AND
 * client_kind='platform'`) is the same SQL the platform-level target lookup
 * uses, and the seed must satisfy it or atlas can never report.
 *
 * These calls go to TokenExchangeService directly. Over HTTP the token
 * endpoint authenticates the client first (`OidcService.authClient`, which
 * filters `status = 'active'`), so a stopped atlas row is refused there with
 * **401** `invalid_client` and never reaches this service — the 400
 * `invalid_client` asserted below is the service's own answer, reachable over
 * HTTP only for `client_kind <> 'platform'` (080-rp-integration §7).
 *
 * Gated (needs a seeded platform DB):
 *   AUTH_ITEST=1 DATABASE_URL=postgresql://... pnpm test
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { JwtService } from "@nestjs/jwt";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { PgOidcClientRepository } from "@vxture/service-iam";
import { OidcKeyService } from "./oidc-key.service";
import {
  TokenExchangeService,
  type TokenExchangeRequest,
} from "./token-exchange.service";

const RUN = process.env.AUTH_ITEST === "1";

const TENANT = "00000000-0000-4000-8000-0000000f0001";
const WS_SUBSCRIBED = "00000000-0000-4000-8000-0000000f0002";
const WS_PROVISIONED_ONLY = "00000000-0000-4000-8000-0000000f0003";
const WS_UNCOVERED = "00000000-0000-4000-8000-0000000f0004";
const USER = "00000000-0000-4000-8000-0000000f0005";

function rsaPrivatePem(): string {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return privateKey;
}

describe.runIf(RUN)("T1 token exchange — D2 coverage gate (live DB)", () => {
  let pool: Pool;
  let clients: PgOidcClientRepository;
  let service: TokenExchangeService;
  let signingKeys: OidcKeyService;

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    clients = new PgOidcClientRepository(pool);
    const config = {
      auth: {
        OIDC_ALGORITHM: "RS256" as const,
        OIDC_ISSUER: "https://auth.itest.local",
        OIDC_ACTIVE_KID: "t1-itest-kid",
        OIDC_SIGNING_PRIVATE_KEY: rsaPrivatePem(),
      },
    } as unknown as ConstructorParameters<typeof OidcKeyService>[0];
    const keys = new OidcKeyService(config, new JwtService({}));
    signingKeys = keys;
    service = new TokenExchangeService(pool, keys);

    await pool.query(
      `insert into account.users (id, account, phone, phone_verified_at, source)
       values ($1, 't1-itest', '+8613800000481', now(), 'web')
       on conflict (id) do nothing`,
      [USER],
    );
    await pool.query(
      `insert into tenancy.tenants (id, name, type, owner_user_id)
       values ($1, 'T1 Org', 'organization', $2) on conflict (id) do nothing`,
      [TENANT, USER],
    );
    for (const ws of [WS_SUBSCRIBED, WS_PROVISIONED_ONLY, WS_UNCOVERED]) {
      await pool.query(
        `insert into tenancy.workspaces (id, tenant_id, name, is_default)
         values ($1, $2, 'T1 WS', false) on conflict (id) do nothing`,
        [ws, TENANT],
      );
    }
    // clean prior-run state
    await pool.query(
      `update metering.subscriptions set deleted_at = now()
        where workspace_id = any($1::uuid[]) and deleted_at is null`,
      [[WS_SUBSCRIBED, WS_PROVISIONED_ONLY, WS_UNCOVERED]],
    );
    await pool.query(
      `delete from provisioning.provisionings where workspace_id = any($1::uuid[])`,
      [[WS_SUBSCRIBED, WS_PROVISIONED_ONLY, WS_UNCOVERED]],
    );

    // WS_SUBSCRIBED: a real active arda subscription (D2 leg 1).
    const pv = await pool.query<{ id: string }>(
      `select pv.id from product.plan_versions pv
         join product.plans p on p.id = pv.plan_id
        where p.plan_code = 'arda-pro' and pv.is_locked = true`,
    );
    await pool.query(
      `insert into metering.subscriptions
         (id, tenant_id, workspace_id, plan_version_id, subscription_kind, cycle_unit, cycle_count,
          status, auto_renew, start_at, currency, created_by_type, created_by_id)
       values (gen_random_uuid(), $1, $2, $3, 'paid', 'month', 1,
               'active', true, now(), 'CNY', 'customer', $4)`,
      [TENANT, WS_SUBSCRIBED, pv.rows[0]!.id, USER],
    );

    // WS_PROVISIONED_ONLY: a bare provisioned row, no subscription (D2 leg 2).
    const ardaProductId = await pool.query<{ id: string }>(
      `select id from product.products where product_code = 'arda'`,
    );
    await pool.query(
      `insert into provisioning.provisionings
         (id, workspace_id, tenant_id, product_id, status, provisioned_at)
       values (gen_random_uuid(), $1, $2, $3, 'provisioned', now())`,
      [WS_PROVISIONED_ONLY, TENANT, ardaProductId.rows[0]!.id],
    );

    // WS_UNCOVERED: intentionally left with neither.
  });

  afterAll(async () => {
    await pool.end();
  });

  it("resolves the seeded arda client's product_code via the product_id join", async () => {
    const client = await clients.findEnabledByClientId("arda");
    expect(client?.productCode).toBe("arda");
  });

  it("shared resources attest registered origins and product UUID without checking workspace subscriptions", async () => {
    const connection = await pool.connect();
    try {
      await connection.query("begin");
      await connection.query(
        `update appoidc.oidc_clients set redirect_uris=$1::text[] where client_id='arda'`,
        [
          [
            "https://shared-resource.itest.example/callback",
            "https://shared-resource.itest.example/other",
          ],
        ],
      );
      const txService = new TokenExchangeService(
        connection as unknown as Pool,
        signingKeys,
      );
      const subjectToken = signingKeys.sign(
        {
          active_workspace: WS_UNCOVERED,
          realm: "customer",
          trusted_origins: ["https://untrusted-request.example"],
          product_id: "00000000-0000-4000-8000-000000000099",
        },
        { audience: "arda", subject: `usr_${USER}`, expiresInSec: 300 },
      );
      const result = await txService.exchange(
        { clientId: "arda", productCode: "arda" },
        {
          audience: "office",
          subjectToken,
          workspaceId: undefined,
          orgId: undefined,
        },
      );
      const registered = await connection.query<{
        product_id: string;
        release_channel: string;
      }>(
        "select product_id,release_channel from appoidc.oidc_clients where client_id='arda'",
      );
      const claims = signingKeys.verify(result.accessToken);
      expect(claims).toMatchObject({
        aud: "office",
        scope: "tool:office",
        mode: "obo",
        act: { sub: "arda" },
        product_id: registered.rows[0]!.product_id,
        client_id: "arda",
        release_channel: registered.rows[0]!.release_channel,
        trusted_origins: ["https://shared-resource.itest.example"],
        workspace_id: WS_UNCOVERED,
        tenant_id: TENANT,
      });
      await connection.query(
        "update appoidc.oidc_clients set redirect_uris='{}'::text[] where client_id='arda'",
      );
      await expect(
        txService.exchange(
          { clientId: "arda", productCode: "arda" },
          {
            audience: "office",
            subjectToken,
            workspaceId: undefined,
            orgId: undefined,
          },
        ),
      ).rejects.toMatchObject({ message: "invalid_client" });
    } finally {
      await connection.query("rollback");
      connection.release();
    }
  });

  it("service mode: subscription coverage mints a token", async () => {
    const result = await service.exchange(
      { clientId: "arda", productCode: "arda" },
      {
        audience: "runos",
        subjectToken: undefined,
        workspaceId: WS_SUBSCRIBED,
        orgId: undefined,
      },
    );
    expect(result.accessToken.split(".")).toHaveLength(3);
    expect(result.expiresIn).toBe(300);
  });

  it("service mode: provisioned-only coverage (no subscription) also mints", async () => {
    const result = await service.exchange(
      { clientId: "arda", productCode: "arda" },
      {
        audience: "runos",
        subjectToken: undefined,
        workspaceId: WS_PROVISIONED_ONLY,
        orgId: undefined,
      },
    );
    expect(result.accessToken.split(".")).toHaveLength(3);
  });

  it("service mode: no coverage at all → invalid_target (rejected)", async () => {
    await expect(
      service.exchange(
        { clientId: "arda", productCode: "arda" },
        {
          audience: "runos",
          subjectToken: undefined,
          workspaceId: WS_UNCOVERED,
          orgId: undefined,
        },
      ),
    ).rejects.toThrow();
  });

  it("rejects an audience with no matching active product row", async () => {
    await expect(
      service.exchange(
        { clientId: "arda", productCode: "arda" },
        {
          audience: "not-a-real-product",
          subjectToken: undefined,
          workspaceId: WS_SUBSCRIBED,
          orgId: undefined,
        },
      ),
    ).rejects.toThrow();
  });

  it("delegated reporter: the seeded atlas client (platform kind, active, no product) mints a delegated aud=vxture ticket", async () => {
    const client = await clients.findEnabledByClientId("atlas");
    expect(client?.productCode ?? null).toBeNull();
    const result = await service.exchange(
      { clientId: "atlas", productCode: null },
      {
        audience: "vxture",
        subjectToken: undefined,
        workspaceId: undefined,
        orgId: undefined,
      },
    );
    const [, payload] = result.accessToken.split(".");
    const claims = JSON.parse(
      Buffer.from(payload!, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    expect(claims).toMatchObject({
      aud: "vxture",
      act: { sub: "atlas" },
      mode: "service",
      delegated: true,
      scope: "tool:vxture",
    });
    expect(claims).not.toHaveProperty("workspace_id");
    expect(claims).not.toHaveProperty("sub");
    const audit = await pool.query<{ after: Record<string, unknown> }>(
      `select after from support.audit_logs
        where action = 'oidc.token_exchange.issued' and resource_id = $1`,
      [claims["jti"]],
    );
    expect(audit.rows[0]?.after).toMatchObject({
      caller_product: "atlas",
      target_product: "vxture",
      delegated: true,
    });
  });

  it("delegated reporter: an inactive atlas client row stops the mint (invalid_client, service-direct; over HTTP authClient answers 401 first) — the DB says whether it counts right now", async () => {
    await pool.query(
      `update appoidc.oidc_clients set status = 'inactive' where client_id = 'atlas'`,
    );
    try {
      await expect(
        service.exchange(
          { clientId: "atlas", productCode: null },
          {
            audience: "vxture",
            subjectToken: undefined,
            workspaceId: undefined,
            orgId: undefined,
          },
        ),
      ).rejects.toMatchObject({ message: "invalid_client" });
    } finally {
      await pool.query(
        `update appoidc.oidc_clients set status = 'active' where client_id = 'atlas'`,
      );
    }
  });

  it("console (workspace-service grant) still cannot mint aud=vxture", async () => {
    await expect(
      service.exchange(
        { clientId: "console", productCode: null },
        {
          audience: "vxture",
          subjectToken: undefined,
          workspaceId: WS_SUBSCRIBED,
          orgId: undefined,
        },
      ),
    ).rejects.toMatchObject({ message: "invalid_target" });
  });
});

// ============================================================================
// Shared-resource identity runs against a disposable CI database, without seeds.
// ============================================================================
const SHARED_RESOURCE_URL = process.env.SHARED_RESOURCE_PG_ITEST_URL;
if (SHARED_RESOURCE_URL) {
  const adminUrl = new URL(SHARED_RESOURCE_URL);
  if (
    process.env.CI !== "true" ||
    !["postgres:", "postgresql:"].includes(adminUrl.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(adminUrl.hostname) ||
    adminUrl.pathname !== "/postgres" ||
    adminUrl.hash
  )
    throw new Error(
      "Shared-resource integration requires CI loopback PostgreSQL",
    );
}

describe.runIf(Boolean(SHARED_RESOURCE_URL))(
  "shared-resource registered identity (isolated real PostgreSQL)",
  () => {
    const database = `auth_shared_${randomUUID().replaceAll("-", "")}`;
    const productId = "00000000-0000-4000-8000-0000000a0001";
    const foreignProductId = "00000000-0000-4000-8000-0000000a0002";
    const tenantId = "00000000-0000-4000-8000-0000000a0003";
    const workspaceId = "00000000-0000-4000-8000-0000000a0004";
    const userId = "00000000-0000-4000-8000-0000000a0005";
    let admin: Pool | undefined;
    let databaseCreated = false;
    let pool: Pool | undefined;
    let keys: OidcKeyService;

    beforeAll(async () => {
      admin = new Pool({
        connectionString: SHARED_RESOURCE_URL,
        max: 2,
        connectionTimeoutMillis: 3000,
      });
      await admin.query(`CREATE DATABASE "${database}"`);
      databaseCreated = true;
      const target = new URL(SHARED_RESOURCE_URL!);
      target.pathname = `/${database}`;
      pool = new Pool({
        connectionString: target.href,
        max: 2,
        connectionTimeoutMillis: 3000,
      });
      const config = {
        auth: {
          OIDC_ALGORITHM: "RS256" as const,
          OIDC_ISSUER: "https://shared-resource.itest.invalid",
          OIDC_ACTIVE_KID: "shared-resource-ci-key",
          OIDC_SIGNING_PRIVATE_KEY: rsaPrivatePem(),
        },
      } as unknown as ConstructorParameters<typeof OidcKeyService>[0];
      keys = new OidcKeyService(config, new JwtService({}));
      expect(keys.isReady()).toBe(true);
      await pool.query(`
        CREATE SCHEMA product;
        CREATE SCHEMA appoidc;
        CREATE SCHEMA tenancy;
        CREATE SCHEMA support;
        CREATE TABLE product.products (
          id uuid PRIMARY KEY, product_code text NOT NULL UNIQUE,
          status text NOT NULL, deleted_at timestamptz
        );
        CREATE TABLE appoidc.oidc_clients (
          client_id text PRIMARY KEY, product_id uuid NOT NULL REFERENCES product.products(id),
          status text NOT NULL, client_kind text NOT NULL, realm text NOT NULL,
          release_channel text NOT NULL, token_endpoint_auth_method text NOT NULL,
          redirect_uris text[] NOT NULL
        );
        CREATE TABLE tenancy.workspaces (
          id uuid PRIMARY KEY, tenant_id uuid NOT NULL, deleted_at timestamptz
        );
        CREATE TABLE support.audit_logs (
          actor_type text NOT NULL, actor_id uuid NOT NULL, action text NOT NULL,
          result text NOT NULL, resource_type text NOT NULL, resource_id text NOT NULL,
          after jsonb NOT NULL, created_at timestamptz NOT NULL
        );
      `);
      await pool.query(
        "INSERT INTO product.products(id,product_code,status) VALUES($1,'arda','active'),($2,'foreign','active')",
        [productId, foreignProductId],
      );
      await pool.query(
        "INSERT INTO tenancy.workspaces(id,tenant_id) VALUES($1,$2)",
        [workspaceId, tenantId],
      );
      for (const [client, product, channel, realm, status, origins] of [
        [
          "arda",
          productId,
          "stable",
          "customer",
          "active",
          [
            "https://stable.itest.example/callback",
            "https://stable.itest.example/other",
            "http://localhost/callback",
            "arda-desktop://callback",
          ],
        ],
        [
          "arda-beta",
          productId,
          "beta",
          "customer",
          "active",
          ["https://beta.itest.example/callback"],
        ],
        [
          "arda-disabled",
          productId,
          "stable",
          "customer",
          "inactive",
          ["https://disabled.itest.example/callback"],
        ],
        [
          "arda-workforce",
          productId,
          "stable",
          "workforce",
          "active",
          ["https://workforce.itest.example/callback"],
        ],
        [
          "arda-foreign",
          foreignProductId,
          "stable",
          "customer",
          "active",
          ["https://foreign.itest.example/callback"],
        ],
      ] as const)
        await pool.query(
          `INSERT INTO appoidc.oidc_clients
            (client_id,product_id,release_channel,realm,status,client_kind,token_endpoint_auth_method,redirect_uris)
           VALUES($1,$2,$3,$4,$5,'product','client_secret_basic',$6::text[])`,
          [client, product, channel, realm, status, [...origins]],
        );
    }, 30000);

    afterAll(async () => {
      try {
        await pool?.end();
        if (databaseCreated && admin) {
          if (!/^auth_shared_[a-f0-9]{32}$/u.test(database))
            throw new Error("Unexpected shared-resource database boundary");
          await admin.query(`DROP DATABASE "${database}"`);
          databaseCreated = false;
          const remaining = await admin.query<{ present: boolean }>(
            "SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname=$1) AS present",
            [database],
          );
          expect(remaining.rows[0]?.present).toBe(false);
          console.info("Shared-resource isolated database cleaned", database);
        }
      } finally {
        await admin?.end();
      }
    }, 30000);

    function subject(
      client = "arda",
      claims: Record<string, unknown> = {},
      ttl = 300,
    ) {
      return keys.sign(
        {
          realm: "customer",
          active_workspace: workspaceId,
          active_org: tenantId,
          trusted_origins: ["https://self-reported.invalid"],
          product_id: foreignProductId,
          release_channel: "canary",
          ...claims,
        },
        { audience: client, subject: `usr_${userId}`, expiresInSec: ttl },
      );
    }
    function request(subjectToken: string | undefined): TokenExchangeRequest {
      return {
        audience: "office",
        subjectToken,
        workspaceId: undefined,
        orgId: undefined,
      };
    }

    it("mints registered product metadata without any commercial schema or coverage", async () => {
      const service = new TokenExchangeService(pool!, keys);
      const result = await service.exchange(
        { clientId: "arda", productCode: "arda" },
        request(subject()),
      );
      const claims = keys.verify(result.accessToken);
      expect(claims).toMatchObject({
        aud: "office",
        scope: "tool:office",
        mode: "obo",
        sub: `usr_${userId}`,
        act: { sub: "arda" },
        product_id: productId,
        client_id: "arda",
        release_channel: "stable",
        trusted_origins: ["https://stable.itest.example"],
        workspace_id: workspaceId,
        tenant_id: tenantId,
      });
      expect(Number(claims["exp"]) - Number(claims["iat"])).toBe(300);
      const commercial = await pool!.query<{ absent: boolean }>(
        "SELECT to_regnamespace('metering') IS NULL AND to_regnamespace('provisioning') IS NULL AS absent",
      );
      expect(commercial.rows[0]?.absent).toBe(true);
      const audit = await pool!.query<{ after: Record<string, unknown> }>(
        "SELECT after FROM support.audit_logs WHERE resource_id=$1",
        [claims["jti"]],
      );
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0]?.after).toMatchObject({
        caller_product: "arda",
        target_product: "office",
        mode: "obo",
      });
    });

    it("uses only the authenticated beta client's registered origins and channel", async () => {
      const result = await new TokenExchangeService(pool!, keys).exchange(
        { clientId: "arda-beta", productCode: "arda" },
        request(subject("arda-beta")),
      );
      expect(keys.verify(result.accessToken)).toMatchObject({
        product_id: productId,
        client_id: "arda-beta",
        release_channel: "beta",
        trusted_origins: ["https://beta.itest.example"],
      });
    });

    it("rejects registration with no trusted HTTPS source without changing other fixtures", async () => {
      const connection = await pool!.connect();
      try {
        await connection.query("BEGIN");
        await connection.query(
          "UPDATE appoidc.oidc_clients SET redirect_uris=$1::text[] WHERE client_id='arda'",
          [["http://localhost/callback", "arda-desktop://callback"]],
        );
        const service = new TokenExchangeService(
          connection as unknown as Pool,
          keys,
        );
        await expect(
          service.exchange(
            { clientId: "arda", productCode: "arda" },
            request(subject()),
          ),
        ).rejects.toMatchObject({ message: "invalid_client" });
      } finally {
        await connection.query("ROLLBACK");
        connection.release();
      }
    });

    it.each([
      ["arda-disabled", "invalid_client"],
      ["arda-foreign", "invalid_client"],
      ["arda-workforce", "invalid_client"],
    ])(
      "rejects disabled, foreign-product or workforce client %s",
      async (clientId, message) => {
        await expect(
          new TokenExchangeService(pool!, keys).exchange(
            { clientId, productCode: "arda" },
            request(subject(clientId)),
          ),
        ).rejects.toMatchObject({ message });
      },
    );

    it("rejects a subject issued for another client", async () => {
      await expect(
        new TokenExchangeService(pool!, keys).exchange(
          { clientId: "arda", productCode: "arda" },
          request(subject("arda-beta")),
        ),
      ).rejects.toMatchObject({ message: "invalid_request" });
    });

    it("rejects a workforce subject even when the registered product client is customer", async () => {
      await expect(
        new TokenExchangeService(pool!, keys).exchange(
          { clientId: "arda", productCode: "arda" },
          request(subject("arda", { realm: "workforce" })),
        ),
      ).rejects.toMatchObject({ message: "invalid_request" });
    });

    it("rejects an expired subject token signed by the real identity key", async () => {
      await expect(
        new TokenExchangeService(pool!, keys).exchange(
          { clientId: "arda", productCode: "arda" },
          request(subject("arda", {}, -60)),
        ),
      ).rejects.toMatchObject({ message: "invalid_request" });
    });

    it("never issues unattended shared-service authority without a subject token", async () => {
      await expect(
        new TokenExchangeService(pool!, keys).exchange(
          { clientId: "arda", productCode: "arda" },
          request(undefined),
        ),
      ).rejects.toMatchObject({ message: "invalid_request" });
    });
  },
);
