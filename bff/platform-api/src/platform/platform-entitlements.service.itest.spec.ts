/**
 * platform-entitlements.service.itest.spec.ts — live-DB proof for
 * PlatformEntitlementsService.resolve(), the C2 hot path (had zero test
 * coverage of any kind before this — added alongside the post-review D10
 * live-coverage-gate dedup, 2026-07-12, specifically to de-risk restructuring
 * queryPools/queryPlatformPools around a shared queryLiveSubscriptionIds()).
 *
 * Fixtures are inserted directly via SQL (not through SubscriptionService)
 * to avoid a cross-package deep import into
 * services/commerce/subscription's unexported PgSubscriptionRepository —
 * and because this test targets the read-side gate specifically, direct
 * control over exactly which pool rows exist is more precise anyway.
 *
 * Gated (needs a seeded platform DB):
 *   PLATFORM_ENTITLEMENTS_ITEST=1 DATABASE_URL=postgresql://... pnpm test
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { PlatformEntitlementsService } from "./platform-entitlements.service";

const RUN = process.env.PLATFORM_ENTITLEMENTS_ITEST === "1";

const USER = "00000000-0000-4000-8000-0000000c0001";
const TENANT = "00000000-0000-4000-8000-0000000c0002";
const WORKSPACE = "00000000-0000-4000-8000-0000000c0003";
const SUBSCRIPTION = "00000000-0000-4000-8000-0000000c0004";

describe.runIf(RUN)(
  "PlatformEntitlementsService.resolve() — D10 live-coverage gate (live DB)",
  () => {
    let pool: Pool;
    let entitlements: PlatformEntitlementsService;
    let expectedTier: string;
    let expectedSeatLimit: number;

    beforeAll(async () => {
      pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
      entitlements = new PlatformEntitlementsService(pool);

      await pool.query(
        `insert into account.users (id, account, phone, phone_verified_at, source)
         values ($1, 'c2-itest', '+8613800000497', now(), 'web')
         on conflict (id) do nothing`,
        [USER],
      );
      await pool.query(
        `insert into tenancy.tenants (id, name, type, owner_user_id)
         values ($1, 'C2 Org', 'organization', $2) on conflict (id) do nothing`,
        [TENANT, USER],
      );
      await pool.query(
        `insert into tenancy.workspaces (id, tenant_id, name, is_default)
         values ($1, $2, 'C2 WS', true) on conflict (id) do nothing`,
        [WORKSPACE, TENANT],
      );
      // clean prior-run state
      await pool.query(
        `delete from metering.quota_pools where subscription_id = $1`,
        [SUBSCRIPTION],
      );
      await pool.query(`delete from metering.subscriptions where id = $1`, [
        SUBSCRIPTION,
      ]);

      const pv = await pool.query<{
        id: string;
        product_id: string;
        tier: string;
        quota: Record<string, unknown>;
      }>(
        `select pv.id, pc.product_id, pc.tier, pc.quota from product.plan_versions pv
           join product.plans p on p.id = pv.plan_id
           join product.plan_components pc on pc.plan_version_id = pv.id
          where p.plan_code = 'arda-pro' and pv.is_locked = true
            and pc.component_role = 'primary'
          limit 1`,
      );
      const ardaProductId = pv.rows[0]!.product_id;
      expectedTier = pv.rows[0]!.tier;
      expectedSeatLimit = Number(pv.rows[0]!.quota["seat.max"]);
      expect(Number.isFinite(expectedSeatLimit)).toBe(true);

      await pool.query(
        `insert into metering.subscriptions
           (id, tenant_id, workspace_id, plan_version_id, subscription_kind, cycle_unit, cycle_count,
            status, auto_renew, start_at, currency, created_by_type, created_by_id)
         values ($1, $2, $3, $4, 'paid', 'month', 1, 'active', true, now(), 'CNY', 'customer', $5)`,
        [SUBSCRIPTION, TENANT, WORKSPACE, pv.rows[0]!.id, USER],
      );
      // one product-scoped pool + one L0 platform pool, both contributed by
      // this subscription — exactly the two query paths (queryPools /
      // queryPlatformPools) the dedup fix touches.
      await pool.query(
        `insert into metering.quota_pools
           (workspace_id, subscription_id, product_id, metric_key, quota_limit, quota_used,
            component_role, pool_source, reset_period, period_anchor, current_period_start, status)
         values
           ($1, $2, $3, 'service.api.call', 1000, 0, 'primary', 'subscription', 'month', now(), now(), 'active'),
           ($1, $2, $3, 'ai.credit',        5000, 0, 'primary', 'subscription', 'month', now(), now(), 'active')`,
        [WORKSPACE, SUBSCRIPTION, ardaProductId],
      );
    });

    afterAll(async () => {
      await pool.end();
    });

    it("active subscription: product pool AND L0 platform pool (ai.credit) are both visible", async () => {
      const view = await entitlements.resolve(WORKSPACE, ["arda"]);
      const metrics = view["arda"]!.quota_pools.map((p) => p.metric);
      expect(metrics).toContain("service.api.call");
      expect(metrics).toContain("ai.credit");
      expect(view["arda"]!.status).toBe("active");
    });

    it("future expiring subscription retains tier, limits, both pool kinds and period facts", async () => {
      const endAt = new Date("2035-12-11T00:00:00Z");
      await pool.query(
        `update metering.subscriptions set status = 'expiring', end_at = $2,
           auto_renew = false, updated_at = now() where id = $1`,
        [SUBSCRIPTION, endAt],
      );
      const view = (await entitlements.resolve(WORKSPACE, ["arda"]))["arda"]!;
      expect(view.status).toBe("expiring");
      expect(view.tier).toBe(expectedTier);
      expect(view.limits["seat.max"]).toBe(expectedSeatLimit);
      expect(view.bundled).toBe(false);
      expect(view.current_period_end).toBe(endAt.toISOString());
      expect(view.cancel_at_period_end).toBe(true);
      expect(view.quota_pools.map((p) => p.metric)).toEqual(
        expect.arrayContaining(["service.api.call", "ai.credit"]),
      );
    });

    it.each(["null", "past", "boundary"] as const)(
      "expiring with %s end does not grant coverage or subscription-backed pools",
      async (end) => {
        const endSql = {
          null: "NULL",
          past: "NOW() - INTERVAL '1 second'",
          boundary: "NOW()",
        }[end];
        // A single-connection transaction keeps NOW() identical in the update
        // and both coverage queries, proving the exact expiry boundary.
        if (end === "boundary") await pool.query("BEGIN");
        try {
          await pool.query(
            `update metering.subscriptions set status = 'expiring', end_at = ${endSql},
               updated_at = now() where id = $1`,
            [SUBSCRIPTION],
          );
          const view = (await entitlements.resolve(WORKSPACE, ["arda"]))[
            "arda"
          ]!;
          expect(view.status).toBe("expiring");
          expect(view.tier).toBeNull();
          expect(view.limits).toEqual({});
          expect(view.bundled).toBe(false);
          expect(view.quota_pools).toEqual([]);
        } finally {
          if (end === "boundary") await pool.query("ROLLBACK");
        }
      },
    );

    it.each(["expired", "cancelled", "suspended", "overdue"] as const)(
      "%s keeps rejecting coverage even with a future end",
      async (status) => {
        await pool.query(
          `update metering.subscriptions set status = $2,
             end_at = '2035-12-11T00:00:00Z', updated_at = now() where id = $1`,
          [SUBSCRIPTION, status],
        );
        const view = (await entitlements.resolve(WORKSPACE, ["arda"]))["arda"]!;
        expect(view.status).toBe(status);
        expect(view.tier).toBeNull();
        expect(view.limits).toEqual({});
        expect(view.quota_pools).toEqual([]);
        expect(view.current_period_end).toBeNull();
      },
    );

    it("after the subscription lapses (cancelled): both pool kinds drop out of resolve()", async () => {
      await pool.query(
        `update metering.subscriptions set status = 'cancelled', updated_at = now() where id = $1`,
        [SUBSCRIPTION],
      );

      const view = await entitlements.resolve(WORKSPACE, ["arda"]);
      const metrics = view["arda"]!.quota_pools.map((p) => p.metric);
      expect(metrics).not.toContain("service.api.call");
      expect(metrics).not.toContain("ai.credit");

      // the pool rows themselves are NOT retired (read-side gating, per the
      // code's own comment) — confirms this is the live-coverage GATE
      // filtering them out, not a data-mutation side effect.
      const raw = await pool.query(
        `select 1 from metering.quota_pools where subscription_id = $1 and status = 'active'`,
        [SUBSCRIPTION],
      );
      expect(raw.rows.length).toBe(2);
    });
  },
);
