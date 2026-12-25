import { Inject, Injectable } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import { anchoredPeriodStart, needsQuotaReset } from "@vxture-platform/shared";
import type { QuotaResetPeriod } from "@vxture-platform/shared";
import { COMMERCE_PG_POOL } from "../tokens";
import type {
  ConsumeInput,
  ConsumePoolTake,
  ConsumeResult,
} from "../types/consume.types";

interface UsageEventReference {
  id: string;
  created_at: string;
}

/**
 * Single-writer usage consume path (platform-data-architecture-schema.md §8.3).
 * One READ COMMITTED transaction:
 *   1. idempotency pre-claim (INSERT usage_idempotency ON CONFLICT DO NOTHING).
 *      键是 (workspace_id, product_id, idempotency_key)（owner 2026-10-02）——key 由产品侧
 *      自选，全局单列主键会让两家撞键时静默漏扣并互相回池明细。
 *      replay returns the prior committed result.
 *   2. lock candidate quota_pools FOR UPDATE in the total order
 *      priority, component_role(bundled first), effective_at, id (also the lock order).
 *   3. lazy zero-out pools whose reset period rolled over (+ quota_pool_reset audit).
 *   4. mode branch (product_metric.consume_mode): atomic => the deduction is
 *      all-or-nothing (an over-limit call deducts nothing); divisible =>
 *      waterfall, partial coverage allowed. **Either way the call is recorded.**
 *   5. UPDATE quota_used += took on the locked pools.
 *   6. INSERT usage_event(head) + usage_event_pools(detail); backfill
 *      usage_idempotency(event_id, event_created_at, consumed, per_pool).
 *
 * **2026-10-01（owner 裁定，收窄）**：下面这句只管 `intent="report"`。`reserve`
 * 档在硬限且额度不足时**拒且不记账**（见 consume() 里的 4a 段）——那一档调用方还没
 * 做事，所以「拒绝写下来不能让它没发生」在那里不成立。
 *
 * This endpoint RECORDS (report 档); it does not adjudicate (owner determination
 * 2026-08-10). It answers "how much was used" and "how much quota covered it",
 * and the caller decides what to do about the gap — disable the control, keep
 * serving, upsell. Two consequences fall out of that and both used to be wrong:
 * the event records the **requested** amount rather than the covered amount,
 * and it is written even when nothing could be deducted. Under the old shape a
 * workspace with no published plan metered as zero: the usage happened, the
 * record did not, and the only trail left was the caller's own log.
 *
 * NOTE: the SQL locking/waterfall/reset logic is verifiable only against a live DB
 * (integration test at the B15 cutover); typecheck does not exercise it.
 */
@Injectable()
export class PgConsumeRepository {
  constructor(@Inject(COMMERCE_PG_POOL) private readonly pool: Pool) {}

  /** Read only the completed accounting result belonging to the original key and event. */
  async findRecordedConsume(
    key: Pick<ConsumeInput, "workspaceId" | "productId" | "idempotencyKey">,
    eventId: string,
  ): Promise<Pick<ConsumeResult, "consumed" | "perPool"> | null> {
    const result = await this.pool.query<{
      consumed: string | null;
      per_pool: ConsumePoolTake[] | null;
    }>(
      `select consumed::text, per_pool from metering.usage_idempotencies
        where workspace_id = $1 and product_id = $2
          and idempotency_key = $3 and event_id = $4`,
      [key.workspaceId, key.productId, key.idempotencyKey, eventId],
    );
    const row = result.rows[0];
    return row?.consumed != null && Array.isArray(row.per_pool)
      ? { consumed: row.consumed, perPool: row.per_pool }
      : null;
  }

  async consume(input: ConsumeInput): Promise<ConsumeResult> {
    const amount = BigInt(input.amount);
    if (amount <= 0n) {
      return { status: "ok", consumed: "0", perPool: [], replayed: false };
    }

    const client = await this.pool.connect();
    try {
      await client.query("begin");

      // 1. idempotency pre-claim
      const claim = await client.query(
        `insert into metering.usage_idempotencies
           (workspace_id, product_id, idempotency_key, created_at)
         values ($1, $2, $3, now())
         on conflict (workspace_id, product_id, idempotency_key) do nothing
         returning idempotency_key`,
        [input.workspaceId, input.productId, input.idempotencyKey],
      );
      if ((claim.rowCount ?? 0) === 0) {
        // key already claimed → return the prior committed result (blocks on in-flight)
        const prev = await client.query<{
          event_id: string | null;
          consumed: string | null;
          per_pool: ConsumePoolTake[] | null;
        }>(
          /*
           * 重放读**必须带上归属**（owner 2026-10-02）。此前这里只按 key 查，而 key 由产品侧
           * 自选、主键又是全局的，于是任何复用了同一个 key 的调用方都会拿到上一次的
           * `consumed` 与 `per_pool`（池 id + 扣减量）—— 跨租户读；更现实的一面是它**不扣减**
           * 却回 ok + replayed，调用方以为记上了，用量消失。
           * 现在键是 (workspace, product, key)，所以这条 WHERE 与上面占位的 ON CONFLICT 同形。
           */
          `select event_id, consumed, per_pool from metering.usage_idempotencies
            where workspace_id = $1 and product_id = $2 and idempotency_key = $3
            for share`,
          [input.workspaceId, input.productId, input.idempotencyKey],
        );
        await client.query("commit");
        const r = prev.rows[0];
        return {
          status: "ok",
          consumed: r?.consumed != null ? String(r.consumed) : "0",
          perPool: r?.per_pool ?? [],
          ...(r?.event_id ? { eventId: r.event_id } : {}),
          replayed: true,
        };
      }

      // consume_mode resolution (product_220 §4): the L0 platform registry is
      // authoritative for shared metrics; product_metrics for product-scoped
      // ones. A platform hit also switches pool matching to workspace scope.
      const platRes = await client.query<{
        consume_mode: string | null;
        quota_policy: "observe" | "hard";
        status: "active" | "reserved";
      }>(
        `select consume_mode, quota_policy, status from product.platform_metrics
          where metric_key = $1 limit 1`,
        [input.metricKey],
      );
      const isShared = platRes.rows.length > 0;
      const observationOnly =
        isShared &&
        platRes.rows[0]!.status === "active" &&
        platRes.rows[0]!.quota_policy === "observe";
      let mode: string;
      // 处置档（soft/hard）从指标的成本档派生，**不入库**：这里与 C2 读池是两个判定点，
      // 两处本来就拿得到指标。按池存一份副本会在最该生效的场景里失效——工作空间从没订阅过
      // 时读不到任何池，而一个有成本的调用恰恰最该被拒。
      //
      // Shared ownership and quota enforcement are independent registry properties.
      let isHard: boolean;
      if (isShared) {
        mode = platRes.rows[0]!.consume_mode ?? "divisible";
        isHard = platRes.rows[0]!.quota_policy !== "observe";
      } else {
        const modeRes = await client.query<{
          consume_mode: string | null;
          cost_class: string | null;
        }>(
          `select consume_mode, cost_class from product.product_metrics
            where product_id = $1 and metric_key = $2 limit 1`,
          [input.productId, input.metricKey],
        );
        mode = modeRes.rows[0]?.consume_mode ?? "divisible";
        // 缺声明按软限处理（不拒），而不是按硬限：库上的 chk_product_metrics_pool_cost
        // 已经要求 pool 型必须声明，所以这里只会在「指标根本没登记」时命中，那种情况拒绝
        // 调用方等于用一个配置缺失去掐业务。登记缺失由接入检查单与守卫管，不在这条路上管。
        isHard = modeRes.rows[0]?.cost_class === "cost_bearing";
      }

      // Observation preflight is permission, not usage. Roll back the claim so
      // the eventual report may reuse the correlation key and record one fact.
      if (observationOnly && input.intent === "reserve") {
        await client.query("rollback");
        return { status: "ok", consumed: "0", perPool: [], replayed: false };
      }

      // 2. lock candidate pools (product_220 §4.3 reserved/shared). Candidate set:
      //    own product's pools (reserved, always) + — only for a platform metric
      //    and only when BOTH the pool's product and the caller participate in
      //    the workspace sharing policy — other participants' pools (shared).
      //    Empty policy => own only => all-reserved safe default.
      //    LOCK order is global/product-agnostic (deadlock-free); the burn order
      //    below re-sorts own-first ("自留先烧、共享兜底").
      const poolsRes = await client.query<{
        id: string;
        product_id: string | null; // NULL = WS-level pool (ws_base / addon_purchase)
        quota_limit: string;
        quota_used: string;
        reset_period: string;
        current_period_start: Date | null;
        /* 铁律五：周期从订阅锚点推进，所以锚点得跟着查出来。 */
        period_anchor: Date | null;
      }>(
        `select id, product_id, quota_limit, quota_used, reset_period,
                current_period_start, period_anchor
           from metering.quota_pools qp
          where qp.workspace_id = $1
            and qp.metric_key = $3
            and qp.status = 'active'
            and (qp.expires_at is null or qp.expires_at > now())
            -- D10 live-coverage gate (write-side twin of the C2 read gate):
            -- subscription-backed pools are only burnable while their
            -- subscription is active/trialing or expiring before its end;
            -- addon/override pools
            -- (subscription_id null) live by their own expires_at. Read-side
            -- gating on purpose — admin renew (expired→active) revives pools
            -- without a re-materialization step. The EXISTS subquery takes no
            -- row locks, so the FOR UPDATE lock order on quota_pools is
            -- unchanged (deadlock-freedom argument intact).
            and (qp.subscription_id is null or exists (
                   select 1 from metering.subscriptions ts
                    where ts.id = qp.subscription_id
                      and (ts.status in ('active', 'trialing')
                           or (ts.status = 'expiring' and ts.end_at > now()))
                      and ts.deleted_at is null))
            -- WS-level pools (product_id NULL: ws_base / addon_purchase grants,
            -- product_220 §4.4) belong to the workspace, not a contributor —
            -- burnable by every product, no sharing policy involved.
            and ( qp.product_id = $2
                  or qp.product_id is null
                  or ( $4
                       and exists (select 1 from metering.resource_sharing_policies pp
                                    where pp.workspace_id = $1 and pp.metric_key = $3
                                      and pp.product_id = qp.product_id)
                       and exists (select 1 from metering.resource_sharing_policies px
                                    where px.workspace_id = $1 and px.metric_key = $3
                                      and px.product_id = $2) ) )
          order by priority asc, (component_role = 'bundled') desc, effective_at asc, id asc
          for update`,
        [input.workspaceId, input.productId, input.metricKey, isShared],
      );
      // burn own-first (reserved before shared), preserving the locked priority order within each group
      const orderedRows = [...poolsRes.rows].sort(
        (a, b) =>
          (a.product_id === input.productId ? 0 : 1) -
          (b.product_id === input.productId ? 0 : 1),
      );

      /*
       * 3. 周期翻篇就懒归零。**锚定推进**（铁律五，2026-09-26 落地）：新的周期起点是
       *    `period_anchor + k×reset_period` 中最后一个 ≤ now 的，不再是 `date_trunc(now())`。
       *
       *    算式在 `@vxture-platform/shared` 的 `quota-period.utils`——此前这条判据住在
       *    三处各写各的（本处、platform-api 的 entitlement-view、metering-read 的 SQL），
       *    一处改了另两处不报错，只会让同一个池在三个接口上显示三个余量。
       *
       *    归零时刻由 TS 算好当参数送进去，不在 SQL 里再实现一遍：SQL 与 TS 各一份月末
       *    夹取逻辑，迟早在 1/31 那天对不上。
       */
      const pools: { id: string; available: bigint }[] = [];
      const now = new Date();
      for (const p of orderedRows) {
        let used = BigInt(p.quota_used);
        if (
          needsQuotaReset({
            resetPeriod: p.reset_period,
            periodAnchor: p.period_anchor,
            currentPeriodStart: p.current_period_start,
            now,
          })
        ) {
          await client.query(
            `insert into metering.quota_pool_resets (pool_id, period_start, used_before_reset, reset_at)
             values ($1, $2, $3, now())`,
            [p.id, p.current_period_start, p.quota_used],
          );
          await client.query(
            `update metering.quota_pools
                set quota_used = 0, current_period_start = $2, updated_at = now()
              where id = $1`,
            [
              p.id,
              anchoredPeriodStart(
                p.period_anchor ?? p.current_period_start ?? now,
                p.reset_period as QuotaResetPeriod,
                now,
              ),
            ],
          );
          used = 0n;
        }
        const available = BigInt(p.quota_limit) - used;
        pools.push({ id: p.id, available: available > 0n ? available : 0n });
      }

      const totalAvailable = pools.reduce((s, p) => s + p.available, 0n);

      // 4a. 预留被拒（owner 2026-10-01）。只有**事前问许可**才会走到这里：
      // `intent="reserve"` 说明调用方还没做事，所以拒绝它是有意义的——不记账，因为
      // 没有用量。这是下面那段推理的另一半：refusing to write it down does not
      // un-use it **当且仅当它已经被 use 了**；reserve 的时候还没有。
      //
      // 2026-08-10 那条「永远 200、平台记录不裁定」管的是 `report`（默认档），这里**没有
      // 推翻它**，而是给它划了边界。对外契约见接入通则 C3 上行一节。
      if (
        input.intent === "reserve" &&
        ((isShared && platRes.rows[0]!.status !== "active") ||
          (isHard && totalAvailable < amount))
      ) {
        await client.query("rollback");
        return {
          status: "denied",
          consumed: "0",
          perPool: [],
          replayed: false,
        };
      }

      // 4b. atomic mode: all-or-nothing applies to the POOL DEDUCTION, not to the
      // record. The caller has already used what it is reporting — refusing to
      // write it down does not un-use it, it only loses the number. So an
      // over-limit atomic call deducts nothing and is still recorded in full.
      // （这一段只对 `report` 成立，理由见 4a。）
      const atomicOverLimit = mode === "atomic" && totalAvailable < amount;

      // 5. waterfall deduction (divisible allows partial success)
      let remaining = amount;
      const takes: { poolId: string; took: bigint }[] = [];
      for (const p of atomicOverLimit || observationOnly ? [] : pools) {
        if (remaining <= 0n) break;
        const take = p.available < remaining ? p.available : remaining;
        if (take <= 0n) continue;
        takes.push({ poolId: p.id, took: take });
        remaining -= take;
      }
      const covered = amount - remaining;

      for (const t of takes) {
        await client.query(
          `update metering.quota_pools set quota_used = quota_used + $2, updated_at = now()
            where id = $1`,
          [t.poolId, t.took.toString()],
        );
      }

      // 6. head + detail + idempotency backfill
      const perPool: ConsumePoolTake[] = takes.map((t) => ({
        poolId: t.poolId,
        took: t.took.toString(),
      }));
      // The event records what the caller USED (the requested amount), not what
      // the pools happened to cover. Those are different facts and the table
      // holds both: total_amount = used, and the per-pool detail = covered.
      // Writing only the covered part is how a workspace with no published plan
      // ended up metered as zero — the usage happened, the record did not.
      const event = await this.writeUsageEvent(
        client,
        input,
        amount,
        amount,
        takes,
      );
      await client.query(
        `update metering.usage_idempotencies
            set event_id = $4, consumed = $5, per_pool = $6::jsonb,
                event_created_at = $7::timestamptz
          where workspace_id = $1 and product_id = $2 and idempotency_key = $3`,
        [
          input.workspaceId,
          input.productId,
          input.idempotencyKey,
          event.id,
          amount.toString(),
          JSON.stringify(perPool),
          event.created_at,
        ],
      );

      await client.query("commit");
      return {
        // `consumed` is what the caller used; `status` reports whether quota
        // covered it. Neither is a verdict — the caller decides what to do with
        // an uncovered call (disable the control, keep serving, upsell). The
        // platform records and reports; it does not gate —— **这一段只对 report
        // 档成立**。reserve 档在上面 4a 段就已经 return 了，走不到这里。
        status: observationOnly || covered >= amount ? "ok" : "insufficient",
        consumed: amount.toString(),
        perPool,
        eventId: event.id,
        replayed: false,
      };
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }
  }

  private async writeUsageEvent(
    client: PoolClient,
    input: ConsumeInput,
    amount: bigint,
    consumed: bigint,
    takes: { poolId: string; took: bigint }[],
  ): Promise<UsageEventReference> {
    // The head's partition timestamp stays in SQL for the detail foreign key.
    // Returning it as text preserves microseconds for the idempotency reference.
    // A zero-take event uses the head insert directly since it has no detail to return.
    if (takes.length === 0) {
      const head = await client.query<UsageEventReference>(
        `insert into metering.usage_events
           (workspace_id, product_id, metric_key, total_amount, requested_amount,
            idempotency_key, request_id, end_user_id, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, now())
         returning id, created_at::text as created_at`,
        [
          input.workspaceId,
          input.productId,
          input.metricKey,
          consumed.toString(),
          amount.toString(),
          input.idempotencyKey,
          input.requestId ?? null,
          input.endUserId ?? null,
        ],
      );
      return head.rows[0]!;
    }
    const res = await client.query<UsageEventReference>(
      `with e as (
         insert into metering.usage_events
           (workspace_id, product_id, metric_key, total_amount, requested_amount,
            idempotency_key, request_id, end_user_id, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $10, now())
         returning id, created_at
       )
       insert into metering.usage_event_pools
         (event_id, event_created_at, quota_pool_id, took)
       select e.id, e.created_at, d.pool_id, d.took
         from e, unnest($8::uuid[], $9::bigint[]) as d(pool_id, took)
       returning event_id as id, event_created_at::text as created_at`,
      [
        input.workspaceId,
        input.productId,
        input.metricKey,
        consumed.toString(),
        amount.toString(),
        input.idempotencyKey,
        input.requestId ?? null,
        takes.map((t) => t.poolId),
        takes.map((t) => t.took.toString()),
        input.endUserId ?? null,
      ],
    );
    return res.rows[0]!;
  }
}
