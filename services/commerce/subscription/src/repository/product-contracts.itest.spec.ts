/**
 * Product contracts exercised through the real subscription and consume writers.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-12-13
 */
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PgConsumeRepository } from "./pg-consume.repository";
import { PgSubscriptionRepository } from "./pg-subscription.repository";

// ============================================================================
// Only the CI runner supplies this disposable database; never inherit a DB URL.
// ============================================================================
const connection = process.env.PRODUCT_CONTRACT_TEST_DATABASE_URL;
const run = process.env.CI === "true" && Boolean(connection);
const user = randomUUID();
const tenant = randomUUID();
const workspace = randomUUID();
const otherWorkspace = randomUUID();
const host = randomUUID();
const product = randomUUID();
const metric = "contract.call";

describe.runIf(run)(
  "product contracts: actual materialization and consumption",
  () => {
    let pool: Pool;
    let subscriptions: PgSubscriptionRepository;
    let consume: PgConsumeRepository;

    beforeAll(async () => {
      const url = new URL(connection!);
      if (
        !/^\/product_contract_[a-f0-9]{32}$/.test(url.pathname) ||
        !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      )
        throw new Error("Dedicated loopback contract database required");
      pool = new Pool({ connectionString: connection, max: 2 });
      subscriptions = new PgSubscriptionRepository(pool);
      consume = new PgConsumeRepository(pool);
      await pool.query(
        `INSERT INTO account.users(id,account,phone,phone_verified_at,source)
      VALUES($1,'contract-writer','+8613800000760',now(),'web')`,
        [user],
      );
      await pool.query(
        `INSERT INTO tenancy.tenants(id,name,type,owner_user_id)
      VALUES($1,'Contract writer','organization',$2)`,
        [tenant, user],
      );
      for (const id of [workspace, otherWorkspace])
        await pool.query(
          `INSERT INTO tenancy.workspaces(id,tenant_id,name,is_default)
        VALUES($1::uuid,$2::uuid,$1::text,false)`,
          [id, tenant],
        );
      const tenantRole = randomUUID();
      const workspaceRole = randomUUID();
      await pool.query(
        `INSERT INTO access.roles(id,role_code,scope)
        VALUES($1,'contract-writer','tenant'),($2,'contract-writer','workspace')`,
        [tenantRole, workspaceRole],
      );
      await pool.query(
        `INSERT INTO tenancy.tenant_memberships(tenant_id,user_id,role_id,role_scope,status)
        VALUES($1,$2,$3,'tenant','active')`,
        [tenant, user, tenantRole],
      );
      for (const id of [workspace, otherWorkspace])
        await pool.query(
          `INSERT INTO tenancy.workspace_memberships(workspace_id,tenant_id,user_id,role_id,role_scope,status)
          VALUES($1,$2,$3,$4,'workspace','active')`,
          [id, tenant, user, workspaceRole],
        );
      for (const [id, code] of [
        [host, "contract-host"],
        [product, "contract-product"],
      ]) {
        await pool.query(
          `INSERT INTO product.products(id,product_code,product_name,product_type,status,standalone_subscribable)
        VALUES($1,$2,$2,'agent','active',true)`,
          [id, code],
        );
        await pool.query(
          `INSERT INTO product.product_metrics(product_id,metric_key,merge_strategy,consume_mode,metric_unit,reset_period,cost_class)
        VALUES($1,$2,'pool','divisible','calls','month','cost_bearing'),($1,'seat.max','max',NULL,'seats','none',NULL)`,
          [id, metric],
        );
      }
      await pool.query(`INSERT INTO product.platform_metrics(metric_key,kind,consume_mode,reset_period,status,quota_policy)
      VALUES('ai.credit','counter','divisible','month','active','hard') ON CONFLICT DO NOTHING`);
    });
    afterAll(async () => {
      vi.useRealTimers();
      await pool?.end();
    });

    async function version(primary: string, bundled: boolean, limit: number) {
      const plan = randomUUID(),
        id = randomUUID();
      await pool.query(
        `INSERT INTO product.plans(id,plan_code,plan_name) VALUES($1::uuid,$1::text,$1::text)`,
        [plan],
      );
      await pool.query(
        `INSERT INTO product.plan_versions(id,plan_id,version_no) VALUES($1,$2,1)`,
        [id, plan],
      );
      await pool.query(
        `INSERT INTO product.plan_components(plan_version_id,product_id,tier,component_role,priority,quota)
      VALUES($1,$2,'business','primary',100,$3::jsonb)`,
        [
          id,
          primary,
          JSON.stringify({
            [metric]: limit,
            "ai.credit": limit,
            "seat.max": 1,
          }),
        ],
      );
      if (bundled)
        await pool.query(
          `INSERT INTO product.plan_components(plan_version_id,product_id,tier,component_role,priority,quota)
      VALUES($1,$2,NULL,'bundled',10,$3::jsonb)`,
          [
            id,
            product,
            JSON.stringify({
              [metric]: limit,
              "ai.credit": limit,
              "seat.max": 1,
            }),
          ],
        );
      await pool.query(
        `UPDATE product.plan_versions SET status='published',is_locked=true WHERE id=$1`,
        [id],
      );
      await pool.query(
        `UPDATE product.plans SET current_version_id=$2 WHERE id=$1`,
        [plan, id],
      );
      return { plan, id };
    }
    const input = (key: string, amount = "1") => ({
      workspaceId: workspace,
      productId: product,
      metricKey: metric,
      amount,
      idempotencyKey: key,
      intent: "reserve" as const,
    });

    // ============================================================================
    // Version and billing identity survive catalog changes and monthly resets.
    // ============================================================================
    it("materializes standalone and bundled coverage, pins the sold version, and keeps annual billing separate from monthly quotas", async () => {
      const bundle = await version(host, true, 10);
      const standalone = await version(product, false, 20);
      const terms = {
        tenantId: tenant,
        workspaceId: workspace,
        cycleType: "year",
        startAt: new Date("2032-01-31T10:00:00Z"),
        endAt: new Date("2033-01-31T10:00:00Z"),
        createdBy: user,
      };
      const first = await subscriptions.create({
        ...terms,
        planVersionId: bundle.id,
      });
      const second = await subscriptions.create({
        ...terms,
        planVersionId: standalone.id,
      });
      const pools = await pool.query(
        `SELECT subscription_id,component_role,quota_limit::text,reset_period,period_anchor
      FROM metering.quota_pools WHERE product_id=$1 AND metric_key=$2 ORDER BY quota_limit`,
        [product, metric],
      );
      expect(
        pools.rows.map((r) => [
          r.component_role,
          r.quota_limit,
          r.reset_period,
        ]),
      ).toEqual([
        ["bundled", "10", "month"],
        ["primary", "20", "month"],
      ]);
      expect(
        pools.rows.every(
          (r) => r.period_anchor.toISOString() === terms.startAt.toISOString(),
        ),
      ).toBe(true);
      const next = randomUUID();
      await pool.query(
        `INSERT INTO product.plan_versions(id,plan_id,version_no) VALUES($1,$2,2)`,
        [next, standalone.plan],
      );
      await pool.query(
        `INSERT INTO product.plan_components(plan_version_id,product_id,tier,component_role,priority,quota)
         VALUES($1,$2,'business','primary',100,$3::jsonb)`,
        [
          next,
          product,
          JSON.stringify({ [metric]: 99, "ai.credit": 99, "seat.max": 1 }),
        ],
      );
      await pool.query(
        `UPDATE product.plan_versions SET status='published',is_locked=true WHERE id=$1`,
        [next],
      );
      await pool.query(
        `UPDATE product.plans SET current_version_id=$2 WHERE id=$1`,
        [standalone.plan, next],
      );
      expect((await subscriptions.getById(second.id))?.planVersionId).toBe(
        standalone.id,
      );
      await expect(
        pool.query(
          `UPDATE product.plan_components SET quota='{}' WHERE plan_version_id=$1`,
          [standalone.id],
        ),
      ).rejects.toThrow(/locked/i);

      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        for (const [clock, expectedStart] of [
          ["2032-02-29T10:00:00Z", "2032-02-29T10:00:00.000Z"],
          ["2032-03-31T10:00:00Z", "2032-03-31T10:00:00.000Z"],
        ]) {
          vi.setSystemTime(new Date(clock!));
          const key = randomUUID();
          expect((await consume.consume(input(key))).status).toBe("ok");
          const before = await pool.query(
            `SELECT pool_id,period_start,used_before_reset FROM metering.quota_pool_resets ORDER BY id`,
          );
          expect((await consume.consume(input(key))).replayed).toBe(true);
          expect(
            (
              await pool.query(
                `SELECT pool_id,period_start,used_before_reset FROM metering.quota_pool_resets ORDER BY id`,
              )
            ).rows,
          ).toEqual(before.rows);
          const current = await pool.query(
            `SELECT quota_used::text,current_period_start FROM metering.quota_pools WHERE product_id=$1 AND metric_key=$2 ORDER BY priority`,
            [product, metric],
          );
          expect(
            current.rows.map((r) => r.current_period_start.toISOString()),
          ).toEqual([expectedStart, expectedStart]);
          expect(current.rows.map((r) => r.quota_used)).toEqual(["1", "0"]);
        }
      } finally {
        vi.useRealTimers();
      }
      expect(
        (await subscriptions.getById(first.id))?.endAt?.toISOString(),
      ).toBe(terms.endAt.toISOString());
      await pool.query(
        `UPDATE metering.subscriptions SET status='cancelled' WHERE id=ANY($1::uuid[])`,
        [[first.id, second.id]],
      );
    });

    // ============================================================================
    // Visibility, own/shared ordering and scoped idempotency are database facts.
    // ============================================================================
    it("consumes a future expiring subscription and never revives excluded states", async () => {
      const v = await version(product, false, 12);
      const s = await subscriptions.create({
        tenantId: tenant,
        workspaceId: workspace,
        planVersionId: v.id,
        cycleType: "month",
        startAt: new Date(),
        createdBy: user,
      });
      await pool.query(
        `UPDATE metering.subscriptions SET status='expiring',end_at=now()+interval '1 day' WHERE id=$1`,
        [s.id],
      );
      expect(await consume.consume(input(randomUUID(), "2"))).toMatchObject({
        status: "ok",
        consumed: "2",
      });
      const count = async () =>
        Number(
          (
            await pool.query(
              `SELECT count(*) FROM metering.usage_events WHERE workspace_id=$1`,
              [workspace],
            )
          ).rows[0].count,
        );
      const before = await count();
      for (const status of ["cancelled", "expired", "overdue", "suspended"]) {
        await pool.query(
          `UPDATE metering.subscriptions SET status=$2,end_at=now()+interval '1 day' WHERE id=$1`,
          [s.id, status],
        );
        expect((await consume.consume(input(randomUUID()))).status).toBe(
          "denied",
        );
      }
      for (const end of [null, new Date(0)]) {
        await pool.query(
          `UPDATE metering.subscriptions SET status='expiring',end_at=$2 WHERE id=$1`,
          [s.id, end],
        );
        expect((await consume.consume(input(randomUUID()))).status).toBe(
          "denied",
        );
      }
      expect(await count()).toBe(before);
      const key = randomUUID();
      expect(
        await consume.consume({ ...input(key, "100"), intent: "report" }),
      ).toMatchObject({ status: "insufficient", consumed: "100" });
      expect(
        (await consume.consume({ ...input(key, "100"), intent: "report" }))
          .replayed,
      ).toBe(true);
      expect(await count()).toBe(before + 1);
      const recorded = await pool.query(
        `SELECT total_amount::text FROM metering.usage_events WHERE idempotency_key=$1`,
        [key],
      );
      expect(recorded.rows).toEqual([{ total_amount: "100" }]);
    });

    it("burns own credit before shared credit and scopes repeated keys by product and workspace", async () => {
      const own = randomUUID(),
        shared = randomUUID();
      for (const [id, owner, priority] of [
        [own, product, 100],
        [shared, host, 10],
      ] as const) {
        await pool.query(
          `INSERT INTO metering.quota_pools(id,workspace_id,product_id,metric_key,quota_limit,quota_used,priority,component_role,pool_source,reset_period,status)
        VALUES($1,$2,$3,'ai.credit',10,0,$4,'primary','manual_override','none','active')`,
          [id, workspace, owner, priority],
        );
        await pool.query(
          `INSERT INTO metering.resource_sharing_policies(workspace_id,tenant_id,metric_key,product_id,created_by_type)
        VALUES($1,$2,'ai.credit',$3,'system') ON CONFLICT DO NOTHING`,
          [workspace, tenant, owner],
        );
      }
      const key = randomUUID();
      const call = { ...input(key, "12"), metricKey: "ai.credit" };
      expect((await consume.consume(call)).perPool).toEqual([
        { poolId: own, took: "10" },
        { poolId: shared, took: "2" },
      ]);
      expect((await consume.consume(call)).replayed).toBe(true);
      expect(
        (await consume.consume({ ...call, productId: host, amount: "1" }))
          .replayed,
      ).toBe(false);
      const other = await consume.consume({
        ...call,
        workspaceId: otherWorkspace,
        intent: "report",
      });
      expect(other.replayed).toBe(false);
      expect(
        (
          await pool.query(
            `SELECT count(*) FROM metering.usage_events WHERE idempotency_key=$1`,
            [key],
          )
        ).rows[0].count,
      ).toBe("3");
    });
  },
);
