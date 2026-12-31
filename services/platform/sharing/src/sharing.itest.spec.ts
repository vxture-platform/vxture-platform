/**
 * sharing.itest.spec.ts — sharing domain integration test (product_310 P4.3).
 * Real repositories against a local Postgres with the 19-schema DDL applied.
 * Gated by SHARING_ITEST so CI (no DB) skips it. Run locally:
 *   SHARING_ITEST=1 DATABASE_URL=postgresql://... pnpm test
 *
 * @package @vxture/service-sharing
 * @layer Domain
 * @category integration-test
 *
 * Creates its own tenant/workspace/product/webhook fixture rows (idempotent).
 */
import { Logger } from "@nestjs/common";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
// ⚠️ 跨层引用: The integration exercises Sharing and the real delivery queue.
import {
  PgProvisioningRepository,
  ProvisioningService,
} from "@vxture/service-provisioning";
import { PgSharingRepository } from "./repository/pg-sharing.repository";
import { SharingService } from "./service/sharing.service";

const RUN = process.env.SHARING_ITEST === "1";
const USER = "00000000-0000-4000-aaaa-000000000431";
const TENANT = "00000000-0000-4000-bbbb-000000000431";
const WS_OWNER = "00000000-0000-4000-cccc-000000000431";
const WS_GRANTEE = "00000000-0000-4000-cccc-000000000432";
const PRODUCT = "00000000-0000-4000-dddd-000000000431"; // fixture asset-plane product

function sharingService(grants: Pool, deliveries = grants): SharingService {
  const provisioning = new ProvisioningService(
    new PgProvisioningRepository(deliveries),
    {
      maxAttempts: 1,
      backoffBaseSec: 1,
      backoffCapSec: 1,
      leaseSeconds: 1,
      batchSize: 1,
      timeoutMs: 1000,
    },
    { resolve: () => null },
    { deliveryFailed: () => {} },
  );
  return new SharingService(new PgSharingRepository(grants), provisioning, {
    ttlSeconds: 30,
    sweepBatch: 100,
  });
}

function createDatasetGrant(service: SharingService, resourceRef: string) {
  return service.createGrant({
    tenantId: TENANT,
    resourceType: "dataset",
    resourceProductId: PRODUCT,
    resourceWorkspaceId: WS_OWNER,
    resourceRef,
    granteeType: "workspace",
    granteeWorkspaceId: WS_GRANTEE,
    scope: "read",
    createdByType: "customer",
    createdById: USER,
  });
}

describe.skipIf(!RUN)(
  "sharing grants → visible set → invalidate (live DB)",
  () => {
    let pool: Pool;
    let service: SharingService;
    let repo: PgSharingRepository;

    beforeAll(async () => {
      pool = new Pool({ connectionString: process.env.DATABASE_URL });
      repo = new PgSharingRepository(pool);
      service = sharingService(pool);

      await pool.query(
        `insert into account.users (id, account, phone, phone_verified_at, source)
       values ($1, 'p43-itest', '+8613800000431', now(), 'web')
       on conflict (id) do nothing`,
        [USER],
      );
      await pool.query(
        `insert into tenancy.tenants (id, name, type, owner_user_id)
       values ($1, 'P43 Org', 'organization', $2) on conflict (id) do nothing`,
        [TENANT, USER],
      );
      await pool.query(
        `insert into tenancy.workspaces (id, tenant_id, name, is_default) values
         ($1, $3, 'P43 Owner WS', true),
         ($2, $3, 'P43 Grantee WS', false)
       on conflict (id) do nothing`,
        [WS_OWNER, WS_GRANTEE, TENANT],
      );
      await pool.query(
        `insert into product.product_categories (id, code, name, sort)
       values (43, 'p43-cat', 'P43', 43) on conflict (id) do nothing`,
      );
      await pool.query(
        `insert into product.products
         (id, product_code, product_type, category_id, product_name, product_nick,
          description, description_key, status, created_by)
       values ($1, 'p43data', 'data_platform', 43, 'P43', 'P43', 'd', 'k', 'active', $2)
       on conflict (id) do nothing`,
        [PRODUCT, USER],
      );
      await pool.query(
        `insert into product.product_webhooks (product_id, home_url, webhook_url, webhook_secret_ref)
       values ($1, 'https://p43.example', 'https://p43.example/provisioning/webhook', 'P43_SECRET')
       on conflict (product_id) do nothing`,
        [PRODUCT],
      );
      // clean any residue from prior runs
      await pool.query(`delete from sharing.grants where tenant_id = $1`, [
        TENANT,
      ]);
      await pool.query(
        `delete from sharing.visible_set_current where tenant_id = $1`,
        [TENANT],
      );
      await pool.query(
        `delete from sharing.visible_set_refresh where tenant_id = $1`,
        [TENANT],
      );
      await pool.query(
        `delete from provisioning.webhook_deliveries where tenant_id = $1`,
        [TENANT],
      );
    });

    afterAll(async () => {
      await pool.end();
    });

    it("empty visible set materializes a fresh empty anchor", async () => {
      const res = await service.resolveVisibleSet(WS_GRANTEE, "p43data");
      expect(res.resources).toEqual([]);
      const anchor = await repo.readAnchor(WS_GRANTEE, PRODUCT);
      expect(anchor).not.toBeNull();
    });

    it("a new grant invalidates the anchor and shows up on the next resolve", async () => {
      await service.createGrant({
        tenantId: TENANT,
        resourceType: "dataset",
        resourceProductId: PRODUCT,
        resourceWorkspaceId: WS_OWNER,
        resourceRef: "ds-alpha",
        granteeType: "workspace",
        granteeWorkspaceId: WS_GRANTEE,
        scope: "read",
        createdByType: "customer",
        createdById: USER,
      });
      // anchor was deleted synchronously with the grant write
      expect(await repo.readAnchor(WS_GRANTEE, PRODUCT)).toBeNull();
      const res = await service.resolveVisibleSet(WS_GRANTEE, "p43data");
      expect(res.resources).toEqual([
        {
          resource_type: "dataset",
          resource_product: "p43data",
          resource_workspace_id: WS_OWNER,
          resource_ref: "ds-alpha",
          scope: "read",
          expires_at: null,
        },
      ]);
    });

    it("a fresh anchor serves the materialized rows (no recompute)", async () => {
      const first = await service.resolveVisibleSet(WS_GRANTEE, "p43data");
      const second = await service.resolveVisibleSet(WS_GRANTEE, "p43data");
      expect(second.refreshed_at).toBe(first.refreshed_at);
    });

    it("org_all grants hit any caller workspace in the org", async () => {
      await service.createGrant({
        tenantId: TENANT,
        resourceType: "dataset",
        resourceProductId: PRODUCT,
        resourceWorkspaceId: WS_OWNER,
        resourceRef: "ds-orgwide",
        granteeType: "org_all",
        scope: "read",
        createdByType: "customer",
      });
      const res = await service.resolveVisibleSet(WS_GRANTEE, "p43data");
      const refs = res.resources.map((r) => r.resource_ref).sort();
      expect(refs).toEqual(["ds-alpha", "ds-orgwide"]);
    });

    it("revoke removes visibility synchronously and enqueues grant.invalidated", async () => {
      const grants = await pool.query<{ id: string }>(
        `select id from sharing.grants
        where tenant_id = $1 and resource_ref = 'ds-alpha' and status = 'active'`,
        [TENANT],
      );
      const record = await service.revokeGrant({
        grantId: grants.rows[0]!.id,
        revokedByType: "customer",
        revokedById: USER,
      });
      expect(record.status).toBe("revoked");
      // next resolve recomputes (anchor gone) and no longer sees ds-alpha
      const res = await service.resolveVisibleSet(WS_GRANTEE, "p43data");
      expect(res.resources.map((r) => r.resource_ref)).toEqual(["ds-orgwide"]);
      // the push landed on the delivery queue with the deterministic key
      const delivery = await pool.query<{
        event_type: string;
        payload: { data: { reason: string; grant_id: string } };
      }>(
        `select event_type, payload from provisioning.webhook_deliveries
        where idempotency_key = $1`,
        [`${record.id}:grant.invalidated:revoked`],
      );
      expect(delivery.rows).toHaveLength(1);
      expect(delivery.rows[0]!.event_type).toBe("grant.invalidated");
      expect(delivery.rows[0]!.payload.data.reason).toBe("revoked");
    });

    it("expiry sweep emits grant.invalidated once and converges", async () => {
      const expired = await service.createGrant({
        tenantId: TENANT,
        resourceType: "dataset",
        resourceProductId: PRODUCT,
        resourceWorkspaceId: WS_OWNER,
        resourceRef: "ds-expiring",
        granteeType: "workspace",
        granteeWorkspaceId: WS_GRANTEE,
        scope: "read",
        expiresAt: new Date(Date.now() - 1000),
        createdByType: "customer",
      });
      // expired grants never enter the visible set
      const res = await service.resolveVisibleSet(WS_GRANTEE, "p43data");
      expect(res.resources.map((r) => r.resource_ref)).toEqual(["ds-orgwide"]);

      expect(await service.sweepExpired()).toBe(1);
      expect(await service.sweepExpired()).toBe(0); // converged

      const delivery = await pool.query(
        `select id from provisioning.webhook_deliveries where idempotency_key = $1`,
        [`${expired.id}:grant.invalidated:expired`],
      );
      expect(delivery.rows).toHaveLength(1);
    });

    it("recovers a committed revocation after a database write failure and process restart", async () => {
      const runtime = new Pool({
        connectionString: process.env.DATABASE_URL,
        options: "-c role=platform_svc",
      });
      const readonlyQueue = new Pool({
        connectionString: process.env.DATABASE_URL,
        options: "-c role=reporting_ro",
      });
      const log = vi
        .spyOn(Logger.prototype, "error")
        .mockImplementation(() => {});
      try {
        const failing = sharingService(runtime, readonlyQueue);
        const grant = await createDatasetGrant(failing, "ds-queue-failure");
        const before = await failing.resolveVisibleSet(WS_GRANTEE, "p43data");
        expect(before.resources.map((item) => item.resource_ref)).toContain(
          "ds-queue-failure",
        );

        const revoked = await failing.revokeGrant({
          grantId: grant.id,
          revokedByType: "customer",
          revokedById: USER,
        });
        expect(revoked.status).toBe("revoked");
        expect(revoked.revokedAt).not.toBeNull();
        expect(log).toHaveBeenCalledWith(
          expect.stringContaining(
            "permission denied for table webhook_deliveries",
          ),
        );
        expect(await repo.readAnchor(WS_GRANTEE, PRODUCT)).toBeNull();

        const key = `${grant.id}:grant.invalidated:revoked`;
        async function deliveries() {
          return pool.query<{
            payload: {
              occurred_at: number;
              data: { grant_id: string; reason: string };
            };
          }>(
            "select payload from provisioning.webhook_deliveries where idempotency_key = $1",
            [key],
          );
        }
        expect((await deliveries()).rows).toEqual([]);

        // Another pending grant should be recovered in the same bounded pass.
        const second = await createDatasetGrant(failing, "ds-other-revocation");
        await failing.revokeGrant({
          grantId: second.id,
          revokedByType: "customer",
        });
        await expect(failing.sweepRevoked()).rejects.toThrow(
          "2 sharing revocations still need queueing",
        );
        const restarted = sharingService(runtime);
        const visible = await restarted.resolveVisibleSet(
          WS_GRANTEE,
          "p43data",
        );
        expect(
          visible.resources.map((item) => item.resource_ref),
        ).not.toContain("ds-queue-failure");
        const counts = await Promise.all([
          restarted.sweepRevoked(),
          sharingService(runtime).sweepRevoked(),
        ]);
        expect(counts[0]! + counts[1]!).toBe(2);
        expect((await deliveries()).rows).toEqual([
          {
            payload: expect.objectContaining({
              occurred_at: Math.floor(revoked.revokedAt!.getTime() / 1000),
              data: expect.objectContaining({
                reason: "revoked",
                grant_id: grant.id,
              }),
            }),
          },
        ]);

        // Failed deliveries already belong to the delivery lifecycle.
        await pool.query(
          "update provisioning.webhook_deliveries set status = 'failed' where idempotency_key = $1",
          [key],
        );
        expect(await restarted.sweepRevoked()).toBe(0);
        expect((await deliveries()).rows).toHaveLength(1);
      } finally {
        log.mockRestore();
        await Promise.all([runtime.end(), readonlyQueue.end()]);
      }
    });

    it("skips missing and edge-only endpoints and recovers once an endpoint is configured", async () => {
      const { rows: settings } = await pool.query<{
        home_url: string;
        webhook_url: string;
        webhook_secret_ref: string;
      }>(
        `delete from product.product_webhooks where product_id = $1
         returning home_url, webhook_url, webhook_secret_ref`,
        [PRODUCT],
      );
      const endpoint = settings[0]!;
      try {
        const grant = await createDatasetGrant(service, "ds-missing-endpoint");
        await service.revokeGrant({
          grantId: grant.id,
          revokedByType: "customer",
        });
        expect(await service.sweepRevoked()).toBe(0);
        await pool.query(
          "insert into product.product_webhooks (product_id, home_url) values ($1, $2)",
          [PRODUCT, endpoint.home_url],
        );
        expect(await service.sweepRevoked()).toBe(0);
      } finally {
        await pool.query(
          `insert into product.product_webhooks (product_id, home_url, webhook_url, webhook_secret_ref)
           values ($1, $2, $3, $4)
           on conflict (product_id) do update set
             webhook_url = excluded.webhook_url,
             webhook_secret_ref = excluded.webhook_secret_ref`,
          [
            PRODUCT,
            endpoint.home_url,
            endpoint.webhook_url,
            endpoint.webhook_secret_ref,
          ],
        );
      }
      expect(await service.sweepRevoked()).toBe(1);
      expect(await service.sweepRevoked()).toBe(0);
    });

    // A refresh waits after selecting the grants, while revocation competes for
    // the same tenant lock. Once revocation commits, a new read must miss it.
    it.each(["workspace", "product", "org_all"] as const)(
      "prevents an in-flight refresh from restoring a revoked %s grant",
      async (granteeType) => {
        const resourceRef = `ds-concurrent-${granteeType}`;
        const grant = await service.createGrant({
          tenantId: TENANT,
          resourceType: "dataset",
          resourceProductId: PRODUCT,
          resourceWorkspaceId: WS_OWNER,
          resourceRef,
          granteeType,
          granteeWorkspaceId: granteeType === "workspace" ? WS_GRANTEE : null,
          granteeProductId: granteeType === "product" ? PRODUCT : null,
          scope: "read",
          createdByType: "customer",
          createdById: USER,
        });
        const readerName = `sharing-refresh-${granteeType}`;
        const writerName = `sharing-revoke-${granteeType}`;
        const connectionString = process.env.DATABASE_URL;
        const reader = new Pool({
          connectionString,
          application_name: readerName,
          options: "-c role=platform_svc -c statement_timeout=4000",
        });
        const writer = new Pool({
          connectionString,
          application_name: writerName,
          options: "-c role=platform_svc -c statement_timeout=4000",
        });
        const blocker = await pool.connect();
        const pending: Promise<unknown>[] = [];
        let held = false;
        async function waitForLock(name: string, event: string) {
          await vi.waitFor(
            async () => {
              const result = await pool.query(
                `select 1 from pg_stat_activity
                where application_name = $1 and wait_event_type = 'Lock'
                  and wait_event = $2 and cardinality(pg_blocking_pids(pid)) > 0`,
                [name, event],
              );
              expect(result.rowCount).toBe(1);
            },
            { timeout: 1500 },
          );
        }
        try {
          await blocker.query("begin");
          held = true;
          await blocker.query(
            "lock table sharing.visible_set_current in share mode",
          );
          const inFlight = sharingService(reader).resolveVisibleSet(
            WS_GRANTEE,
            "p43data",
          );
          pending.push(inFlight.catch(() => {}));
          await waitForLock(readerName, "relation");

          const revocation = sharingService(writer).revokeGrant({
            grantId: grant.id,
            revokedByType: "customer",
            revokedById: USER,
          });
          pending.push(revocation.catch(() => {}));
          await waitForLock(writerName, "advisory");
          await blocker.query("commit");
          held = false;

          const [first, revoked] = await Promise.all([inFlight, revocation]);
          expect(
            first.resources.map((resource) => resource.resource_ref),
          ).toContain(resourceRef);
          expect(revoked.status).toBe("revoked");
          expect(await repo.readAnchor(WS_GRANTEE, PRODUCT)).toBeNull();

          const [next, parallel] = await Promise.all([
            sharingService(reader).resolveVisibleSet(WS_GRANTEE, "p43data"),
            sharingService(writer).resolveVisibleSet(WS_GRANTEE, "p43data"),
          ]);
          expect(
            next.resources.map((resource) => resource.resource_ref),
          ).not.toContain(resourceRef);
          expect(parallel).toEqual(next);
        } finally {
          if (held) await blocker.query("rollback");
          blocker.release();
          await Promise.allSettled(pending);
          await Promise.all([reader.end(), writer.end()]);
        }
      },
    );
  },
);
