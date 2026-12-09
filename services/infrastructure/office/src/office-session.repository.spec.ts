/**
 * Verify product identity projection and real isolated persistence semantics.
 * @package @vxture/service-office
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-12-09
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import {
  OfficeSessionRepository,
  OFFICE_PRODUCT_BINDING_SQL,
} from "./office-session.repository";
import type { OfficeCaller, OfficeEvent, OfficeSession } from "./office.types";

const caller: OfficeCaller = {
  userId: "12345678-1234-4234-8234-123456789abc",
  tenantId: "22345678-1234-4234-8234-123456789abc",
  workspaceId: "32345678-1234-4234-8234-123456789abc",
  productCode: "jadera",
  clientId: "jadera",
  releaseChannel: "stable",
};
it("resolves existing client/address binding without user, subscription, seat or profile authority", async () => {
  const query = vi.fn().mockResolvedValue({
    rows: [
      {
        product_id: "product-id",
        stable_domain: "legacy.fixture.invalid",
        redirect_uris: [
          "https://jadera.fixture.invalid/auth/callback",
          "http://localhost/auth/callback",
          "https://jadera.fixture.invalid/second-callback",
        ],
      },
    ],
  });
  const repo = new OfficeSessionRepository({ query } as unknown as Pool);
  expect(await repo.productBinding(caller)).toEqual({
    productId: "product-id",
    origins: ["https://jadera.fixture.invalid"],
  });
  expect(query).toHaveBeenCalledWith(OFFICE_PRODUCT_BINDING_SQL, [
    "jadera",
    "jadera",
    "stable",
  ]);
  for (const forbidden of [
    "account.users",
    "tenant_memberships",
    "workspace_memberships",
    "subscriptions",
    "product_seats",
    "office_profiles",
  ])
    expect(OFFICE_PRODUCT_BINDING_SQL).not.toContain(forbidden);
  expect(OFFICE_PRODUCT_BINDING_SQL).not.toContain("post_logout_redirect_uris");
  expect(OFFICE_PRODUCT_BINDING_SQL).toContain("c.client_id=$2");
  expect(OFFICE_PRODUCT_BINDING_SQL).toContain("c.release_channel=$3");
});
it.each(["beta", "canary"] as const)(
  "resolves only the registered %s client origin without borrowing stable",
  async (releaseChannel) => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        {
          product_id: "product-id",
          stable_domain: "stable.fixture.invalid",
          redirect_uris: [
            `https://${releaseChannel}.fixture.invalid/auth/callback`,
          ],
          post_logout_redirect_uris: ["https://accounts.fixture.invalid/"],
        },
      ],
    });
    const repo = new OfficeSessionRepository({ query } as unknown as Pool);
    expect(
      await repo.productBinding({
        ...caller,
        clientId: `jadera-${releaseChannel}`,
        releaseChannel,
      }),
    ).toEqual({
      productId: "product-id",
      origins: [`https://${releaseChannel}.fixture.invalid`],
    });
  },
);
it("allows the legacy edge origin fallback only for stable registrations without HTTPS callbacks", async () => {
  const query = vi.fn().mockResolvedValue({
    rows: [
      {
        product_id: "product-id",
        stable_domain: "stable.fixture.invalid",
        redirect_uris: [
          "http://localhost/callback",
          "https://127.0.0.1/callback",
        ],
      },
    ],
  });
  const repo = new OfficeSessionRepository({ query } as unknown as Pool);
  expect((await repo.productBinding(caller))?.origins).toEqual([
    "https://stable.fixture.invalid",
  ]);
  for (const releaseChannel of ["beta", "canary"] as const)
    expect(
      (await repo.productBinding({ ...caller, releaseChannel }))?.origins,
    ).toEqual([]);
});
it("refuses a missing receipt and accepts only an already persisted duplicate", async () => {
  const event: OfficeEvent = {
    eventId: "event",
    status: 2,
    saveUrl: null,
    receivedAt: new Date().toISOString(),
  };
  const query = vi
    .fn()
    .mockResolvedValueOnce({ rowCount: 0 })
    .mockResolvedValueOnce({ rows: [] });
  await expect(
    new OfficeSessionRepository({ query } as unknown as Pool).append(
      "session",
      event,
    ),
  ).rejects.toThrow("receipt unavailable");
});

// ============================================================================
// Execute only against CI's explicit disposable database, never application URLs.
// ============================================================================
it.runIf(Boolean(process.env.OFFICE_TEST_DATABASE_URL))(
  "PostgreSQL confirms product-only binding and concurrent durable receipt idempotence",
  async () => {
    const pool = new Pool({
      connectionString: process.env.OFFICE_TEST_DATABASE_URL,
      max: 2,
    });
    try {
      await pool.query(`CREATE SCHEMA product; CREATE SCHEMA appoidc;
        CREATE TABLE product.products(id uuid PRIMARY KEY,product_code text,deleted_at timestamptz);
        CREATE TABLE product.product_webhooks(product_id uuid,edge_domain text);
        CREATE TABLE appoidc.oidc_clients(client_id text,product_id uuid,client_kind text,realm text,
          release_channel text,status text,token_endpoint_auth_method text,redirect_uris text[],post_logout_redirect_uris text[]);`);
      await pool.query(
        await readFile(
          new URL(
            "../../../../deploy/database/ddl/44_office_sessions.sql",
            import.meta.url,
          ),
          "utf8",
        ),
      );
      const productId = randomUUID();
      await pool.query(
        "INSERT INTO product.products VALUES($1,'jadera',NULL)",
        [productId],
      );
      await pool.query(
        "INSERT INTO product.product_webhooks VALUES($1,'jadera.fixture.invalid')",
        [productId],
      );
      await pool.query(
        "INSERT INTO appoidc.oidc_clients VALUES('jadera',$1,'product','customer','stable','active','client_secret_basic',ARRAY['https://jadera.fixture.invalid/auth/callback'],ARRAY['https://accounts.fixture.invalid/'])",
        [productId],
      );
      const repo = new OfficeSessionRepository(pool);
      expect(await repo.productBinding(caller)).toEqual({
        productId,
        origins: ["https://jadera.fixture.invalid"],
      });
      for (const releaseChannel of ["beta", "canary"] as const) {
        const clientId = `jadera-${releaseChannel}`;
        await pool.query(
          "INSERT INTO appoidc.oidc_clients VALUES($1,$2,'product','customer',$3,'active','client_secret_basic',$4,ARRAY['https://accounts.fixture.invalid/'])",
          [
            clientId,
            productId,
            releaseChannel,
            [`https://${releaseChannel}.fixture.invalid/auth/callback`],
          ],
        );
        expect(
          await repo.productBinding({ ...caller, clientId, releaseChannel }),
        ).toEqual({
          productId,
          origins: [`https://${releaseChannel}.fixture.invalid`],
        });
      }
      expect(
        await repo.productBinding({
          ...caller,
          clientId: "jadera-canary",
          releaseChannel: "beta",
        }),
      ).toBeNull();
      const session: OfficeSession = {
        id: randomUUID(),
        productId,
        caller,
        resourceId: "file",
        version: "1",
        documentKey: "a".repeat(64),
        mode: "edit",
        saveCallbackUrl:
          "https://jadera.fixture.invalid/api/office/save?ticket=opaque",
        callbackEvents: [],
      };
      await repo.insert(session, productId);
      const event: OfficeEvent = {
        eventId: "save",
        status: 6,
        saveUrl: null,
        receivedAt: new Date().toISOString(),
      };
      await Promise.all([
        repo.append(session.id, event),
        repo.append(session.id, event),
      ]);
      expect((await repo.read(session.id))?.callbackEvents).toEqual([event]);
      await pool.query("UPDATE appoidc.oidc_clients SET status='inactive'");
      expect(await repo.productBinding(caller)).toBeNull();
      await repo.append(session.id, { ...event, eventId: "final", status: 2 });
      expect((await repo.read(session.id))?.callbackEvents).toHaveLength(2);
      await expect(
        pool.query(
          "UPDATE product.office_sessions SET resource_version='2' WHERE id=$1",
          [session.id],
        ),
      ).rejects.toMatchObject({ message: "OFFICE_SESSION_IMMUTABLE" });
    } finally {
      await pool.query(
        "DROP SCHEMA IF EXISTS appoidc CASCADE; DROP SCHEMA IF EXISTS product CASCADE",
      );
      await pool.end();
    }
  },
);
