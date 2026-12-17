import {
  settlementCents,
  type WalletSettlementPort,
} from "../types/wallet-settlement.types";
import { randomUUID } from "node:crypto";
import { ConflictException, Inject, Injectable } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import { COMMERCE_PG_POOL } from "../tokens";
import type {
  SubscriptionRecord,
  SubscriptionHistoryRecord,
  ListSubscriptionsParams,
  ListSubscriptionsResult,
  CreateSubscriptionInput,
  UpdateSubscriptionInput,
  OpenSuspensionInput,
  MaintenanceCandidate,
  MaintenanceRelease,
} from "../types/subscription.types";

/**
 * 「在服务中」的状态族：active / trialing / expiring / overdue。
 *
 * 本文件已有三处谓词写的就是这个并集——findTierConflicts（2026-09-24 的注释定的：
 * expiring / overdue 只是临近到期或欠费，服务还在）、findUnclaimedLiveForProduct（与
 * uidx_subscriptions_live_per_product 的 INSERT 拦截集合对齐）、findExpiredSubscriptionIds
 * 的「在用族」。suspended 占着槽位（那条唯一索引把它算进去）但**不在服务中**，所以不在
 * 这里；@shared 的 SUBSCRIPTION_STATUSES 是全集，今天没有这一族的常量，本文件即权威。
 * 产品级维护窗口的进窗口候选按它筛：已经停着的（suspended）、终态的都不该再被暂停一次。
 */
const IN_SERVICE_STATUSES = ["active", "trialing", "expiring", "overdue"];

interface SubscriptionRow {
  id: string;
  tenant_id: string;
  workspace_id: string;
  plan_version_id: string;
  cycle_unit: string;
  cycle_count: number;
  start_at: Date;
  end_at: Date | null;
  trial_end_at: Date | null;
  status: string;
  subscription_kind: string;
  activation_method: string;
  auto_renew: boolean;
  pay_amount: string | null;
  currency: string;
  created_by_id: string;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

interface HistoryRow {
  id: string;
  tenant_id: string;
  subscription_id: string;
  change_type: string;
  from_plan_version_id: string | null;
  to_plan_version_id: string | null;
  from_status: string | null;
  to_status: string | null;
  actor_type: string;
  actor_id: string | null;
  remark: string | null;
  client_ip: string | null;
  created_at: Date;
}

/** 通知展示行（P2-g）：租户 / 到期 / 产品名 / 套餐名，两个查询共用一段 SELECT。 */
interface NotifyDisplayRow {
  id: string;
  tenant_id: string;
  end_at: Date | null;
  trial_end_at: Date | null;
  product_name: string | null;
  plan_name: string | null;
  /** 读到这一行时的状态，给 CAS 用（expectedStatus）。 */
  status: string;
}

export interface NotifyDisplay {
  id: string;
  tenantId: string;
  endAt: Date | null;
  /**
   * 试用的截止日（2026-09-28 批 5）。**与 `endAt` 是两根轴**：试用行的 `end_at` 常为
   * NULL（付费周期还没开始），试用什么时候到点只写在 `trial_end_at` 上。
   * 试用到期通知要说的那个日子就是它——只读 `endAt` 的话文案上是「—」，
   * 而去重键会退化成「今天」（见 subscription.service 的 subscriptionNotice）。
   */
  trialEndAt: Date | null;
  productName: string;
  planName: string;
  /**
   * 读到这一行时的状态。扫描类调用要拿它当 CAS 的 expectedStatus——一趟扫描到真正下笔
   * 之间有时间差，输了竞态的那一方必须 0 行 no-op，而不是把赢的那一方盖掉。
   */
  status: string;
}

const NOTIFY_DISPLAY_SELECT = `select s.id, s.tenant_id, s.end_at, s.trial_end_at, s.status, pl.plan_name, pr.product_name
         from metering.subscriptions s
         join product.plan_versions pv on pv.id = s.plan_version_id
         join product.plans pl on pl.id = pv.plan_id
         left join product.products pr on pr.id = s.product_id`;

function toNotifyDisplay(r: NotifyDisplayRow): NotifyDisplay {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    endAt: r.end_at,
    trialEndAt: r.trial_end_at,
    productName: r.product_name ?? "—",
    planName: r.plan_name ?? "—",
    status: r.status,
  };
}

@Injectable()
export class PgSubscriptionRepository {
  constructor(@Inject(COMMERCE_PG_POOL) private readonly pool: Pool) {}

  private walletSettlement: WalletSettlementPort | null = null;

  /** Inject the source wallet from the application composition root. */
  setWalletSettlement(port: WalletSettlementPort | null): void {
    this.walletSettlement = port;
  }

  async listSubscriptions(
    params: ListSubscriptionsParams,
  ): Promise<ListSubscriptionsResult> {
    const conditions: string[] = ["deleted_at is null"];
    const values: unknown[] = [];
    let idx = 1;

    if (params.tenantId) {
      conditions.push(`tenant_id = $${idx++}`);
      values.push(params.tenantId);
    }
    if (params.workspaceId) {
      conditions.push(`workspace_id = $${idx++}`);
      values.push(params.workspaceId);
    }
    if (params.planVersionId) {
      conditions.push(`plan_version_id = $${idx++}`);
      values.push(params.planVersionId);
    }
    if (params.status) {
      conditions.push(`status = $${idx++}`);
      values.push(params.status);
    }
    if (params.cycleType) {
      conditions.push(`cycle_unit = $${idx++}`);
      values.push(params.cycleType);
    }

    const where = conditions.join(" and ");
    const page = params.page ?? 1;
    const pageSize = params.pageSize ?? 20;
    const offset = (page - 1) * pageSize;

    const [countResult, rowsResult] = await Promise.all([
      this.pool.query<{ count: string }>(
        `select count(*) as count from metering.subscriptions where ${where}`,
        values,
      ),
      this.pool.query<SubscriptionRow>(
        `select * from metering.subscriptions where ${where}
         order by created_at desc limit $${idx} offset $${idx + 1}`,
        [...values, pageSize, offset],
      ),
    ]);

    return {
      total: parseInt(countResult.rows[0]?.count ?? "0", 10),
      items: rowsResult.rows.map(this.mapSubscription),
    };
  }

  async getById(
    id: string,
    client?: PoolClient,
    lock = false,
  ): Promise<SubscriptionRecord | null> {
    if (lock && !client)
      throw new Error("A subscription lock requires a transaction");
    const result = await (client ?? this.pool).query<SubscriptionRow>(
      `select * from metering.subscriptions where id = $1 and deleted_at is null limit 1${lock ? " for update" : ""}`,
      [id],
    );
    const row = result.rows[0];
    return row ? this.mapSubscription(row) : null;
  }

  /**
   * Commit subscription and outbox work through one repository-owned connection.
   * @param operation - Work sharing this transaction, without completing it.
   * @returns The operation result after a successful commit.
   * @throws {Error} When starting, executing or committing the transaction fails.
   */
  async withTransaction<T>(
    operation: (transaction: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const value = await operation(client);
      await client.query("commit");
      return value;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Lock the real prior state until the update and its outbox writes commit.
   * @param id - Subscription to lock.
   * @param operation - Work sharing the locked subscription connection.
   * @param transaction - Optional caller-owned transaction, never completed here.
   * @returns The operation result after a successful commit.
   * @throws {Error} When locking, the operation or commit fails.
   */
  async withLockedSubscription<T>(
    id: string,
    operation: (
      subscription: SubscriptionRecord | null,
      transaction: PoolClient,
    ) => Promise<T>,
    transaction?: PoolClient,
  ): Promise<T> {
    const operationWithLock = async (client: PoolClient) => {
      const result = await client.query<SubscriptionRow>(
        `select * from metering.subscriptions
         where id = $1 and deleted_at is null for update`,
        [id],
      );
      const row = result.rows[0];
      return operation(row ? this.mapSubscription(row) : null, client);
    };
    return transaction
      ? operationWithLock(transaction)
      : this.withTransaction(operationWithLock);
  }

  /** Latest active subscription for a workspace (the cost center that holds subscriptions). */
  async getActiveByWorkspaceId(
    workspaceId: string,
  ): Promise<SubscriptionRecord | null> {
    const result = await this.pool.query<SubscriptionRow>(
      `select * from metering.subscriptions
       where workspace_id = $1 and status = 'active' and deleted_at is null
       order by created_at desc limit 1`,
      [workspaceId],
    );
    const row = result.rows[0];
    return row ? this.mapSubscription(row) : null;
  }

  /** Create service and quotas together. @param input - Subscription terms. @param transaction - Optional caller-owned transaction; caller commits, rolls back and releases it. @returns Created subscription. @throws {Error} When materialization fails. */
  async create(
    input: CreateSubscriptionInput,
    transaction?: PoolClient,
  ): Promise<SubscriptionRecord> {
    const client = transaction ?? (await this.pool.connect());
    try {
      if (!transaction) await client.query("begin");

      const status = input.status ?? "active";
      const subscriptionKind = input.subscriptionKind ?? "paid";
      const activationMethod = input.activationMethod ?? "online_purchase";
      const createdByType = input.createdByType ?? "customer";
      const cycleCount = input.cycleCount ?? 1;

      const result = await client.query<SubscriptionRow>(
        `insert into metering.subscriptions (
          tenant_id, workspace_id, plan_version_id, subscription_kind, cycle_unit, cycle_count,
          start_at, end_at, trial_end_at,
          status, activation_method, auto_renew, pay_amount, currency,
          created_by_type, created_by_id, created_at, updated_at
        ) values (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, now(), now()
        ) returning *`,
        [
          input.tenantId,
          input.workspaceId,
          input.planVersionId,
          subscriptionKind,
          input.cycleType,
          cycleCount,
          input.startAt,
          input.endAt ?? null,
          input.trialEndAt ?? null,
          status,
          activationMethod,
          input.autoRenew ?? true,
          input.payAmount ?? null,
          input.currency ?? "CNY",
          createdByType,
          input.createdBy,
        ],
      );

      const subscription = result.rows[0]!;
      await this.materializeQuotaPools(
        client,
        subscription.id,
        subscription.workspace_id,
        subscription.plan_version_id,
      );

      await client.query(
        `insert into metering.subscription_histories (
          tenant_id, subscription_id, change_type,
          to_plan_version_id, to_status, actor_type, actor_id, created_at
        ) values ($1, $2, 'created', $3, $4, $5, $6, now())`,
        [
          input.tenantId,
          subscription.id,
          input.planVersionId,
          status,
          createdByType,
          input.createdBy,
        ],
      );

      if (!transaction) await client.query("commit");
      return this.mapSubscription(subscription);
    } catch (err) {
      if (!transaction) await client.query("rollback");
      throw err;
    } finally {
      if (!transaction) client.release();
    }
  }

  async update(
    id: string,
    subscription: SubscriptionRecord,
    input: UpdateSubscriptionInput,
    transaction?: PoolClient,
  ): Promise<SubscriptionRecord | null> {
    const client = transaction ?? (await this.pool.connect());
    try {
      if (!transaction) await client.query("begin");

      const result = await client.query<SubscriptionRow>(
        // new DDL drops updated_by (change trail lives in subscription_histories);
        // input.updatedBy is no longer persisted here (see risk_notes).
        // expectedStatus (D10): optional CAS guard — 0 rows when the current
        // status no longer matches, instead of clobbering a concurrent write.
        `update metering.subscriptions set
          status          = coalesce($2, status),
          end_at          = coalesce($3, end_at),
          auto_renew      = coalesce($4, auto_renew),
          -- DDL 契约:auto_renew=false 时 next_renewal_at 必须为 NULL(50_metering
          -- §1 注释)。该列当前无写入方,这里按契约顺手清,免留债(2026-08-21)。
          next_renewal_at = case when $4::boolean is false then null else next_renewal_at end,
          plan_version_id = coalesce($5, plan_version_id),
          updated_at      = now()
         where id = $1 and deleted_at is null
           and ($6::text is null or status = $6)
           and ($7::uuid is null or current_order_id = $7)
           and (not $8::boolean or date_trunc('milliseconds',end_at) is not distinct from $9::timestamptz)
         returning *`,
        [
          id,
          input.status ?? null,
          input.endAt ?? null,
          input.autoRenew ?? null,
          input.toPlanVersionId ?? null,
          input.expectedStatus ?? null,
          input.expectedCurrentOrderId ?? null,
          input.expectedEndAt !== undefined,
          input.expectedEndAt ?? null,
        ],
      );

      const updated = result.rows[0];
      if (!updated) {
        if (!transaction) await client.query("rollback");
        return null;
      }

      // Version switch (renewal/upgrade): retire this subscription's active pools
      // and re-materialize for the new version. The subscription id is preserved,
      // so subscription_entitlement_override rows survive ("override 续订保留").
      if (input.toPlanVersionId) {
        await client.query(
          `update metering.quota_pools set status = 'retired', retired_at = now(), updated_at = now()
            where subscription_id = $1 and status = 'active'`,
          [id],
        );
        await this.materializeQuotaPools(
          client,
          id,
          updated.workspace_id,
          input.toPlanVersionId,
        );
      }

      const changeType = input.toPlanVersionId
        ? "plan_changed"
        : input.status === "cancelled"
          ? "cancelled"
          : input.status === "suspended"
            ? "suspended"
            : input.status === "active"
              ? "resumed"
              : input.status === "expired"
                ? "expired"
                : // 纯续费开关翻转要在历史里可辨(到期不续/恢复续费,2026-08-21
                  // P0 自助线),不淹没在杂项 'updated' 里。change_type 值域开放。
                  input.autoRenew !== undefined
                  ? input.autoRenew
                    ? "auto_renew_on"
                    : "auto_renew_off"
                  : "updated";

      await client.query(
        `insert into metering.subscription_histories (
          tenant_id, subscription_id, change_type,
          from_plan_version_id, to_plan_version_id, from_status, to_status,
          actor_type, actor_id, remark, client_ip, created_at
        ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())`,
        [
          subscription.tenantId,
          id,
          changeType,
          subscription.planVersionId,
          input.toPlanVersionId ?? subscription.planVersionId,
          subscription.status,
          input.status ?? subscription.status,
          input.operatorType ?? "operator",
          input.operatorId ?? null,
          input.operatorRemark ?? null,
          input.clientIp ?? null,
        ],
      );

      if (!transaction) await client.query("commit");
      return this.mapSubscription(updated);
    } catch (err) {
      if (!transaction) await client.query("rollback");
      throw err;
    } finally {
      if (!transaction) client.release();
    }
  }

  async getHistory(
    subscriptionId: string,
  ): Promise<SubscriptionHistoryRecord[]> {
    const result = await this.pool.query<HistoryRow>(
      `select * from metering.subscription_histories
       where subscription_id = $1
       order by created_at desc`,
      [subscriptionId],
    );
    return result.rows.map(this.mapHistory);
  }

  /**
   * Products bundled by a plan_version (one row per plan_component), with the
   * owning plan_code — the provisioning wire fans events out per product.
   */
  async listVersionProducts(
    planVersionId: string,
    transaction?: PoolClient,
  ): Promise<
    {
      productId: string;
      productCode: string;
      planCode: string;
    }[]
  > {
    const result = await (transaction ?? this.pool).query<{
      product_id: string;
      product_code: string;
      plan_code: string;
    }>(
      `select pc.product_id, prod.product_code, p.plan_code
       from product.plan_components pc
       join product.products prod on prod.id = pc.product_id
       join product.plan_versions pv on pv.id = pc.plan_version_id
       join product.plans p on p.id = pv.plan_id
       where pc.plan_version_id = $1`,
      [planVersionId],
    );
    return result.rows.map((r) => ({
      productId: r.product_id,
      productCode: r.product_code,
      planCode: r.plan_code,
    }));
  }

  /**
   * True when another active/trialing subscription of this workspace still
   * bundles the product — deprovisioning is per-component fallout (§11.4):
   * a product only deprovisions once its LAST covering subscription lapses.
   */
  async hasOtherActiveCoverage(
    workspaceId: string,
    productId: string,
    excludeSubscriptionId: string,
    transaction?: PoolClient,
  ): Promise<boolean> {
    const result = await (transaction ?? this.pool).query<{ exists: boolean }>(
      `select exists (
         select 1 from metering.subscriptions ts
         join product.plan_components pc on pc.plan_version_id = ts.plan_version_id
         where ts.workspace_id = $1
           and pc.product_id = $2
           and ts.id <> $3
           and ts.status in ('active', 'trialing')
           and ts.deleted_at is null
       ) as exists`,
      [workspaceId, productId, excludeSubscriptionId],
    );
    return result.rows[0]?.exists ?? false;
  }

  /**
   * 被中断的履约留下的「孤儿订阅」：该 workspace × 目标产品下**在用**、且还没有任何
   * 订单认领（`current_order_id IS NULL`）的那一条。
   *
   * 2026-09-07 生产事故：`fulfill()` 的 new 分支先建订阅、再回写条款、最后才翻订单，
   * 三步各自独立事务。中间失败（当时是生产列级 GRANT 滞后于 DDL，写
   * `paid_amount`/`current_order_id` 吃 42501）时订阅已经生效、订单仍停在 `paid`；
   * 此后每一次重试又走一遍「建订阅」，撞 `uidx_subscriptions_live_per_product` 的
   * 23505——**第一次尝试自己的副作用把所有重试永久挡死**，设计上的 reconcile 兜底
   * 形同虚设。状态集与那条唯一索引严格一致（active/trialing/expiring/overdue），
   * 因为挡住 INSERT 的正是它；少一个状态就会漏掉一类挡路行。
   */
  async findUnclaimedLiveForProduct(
    workspaceId: string,
    planVersionId: string,
    transaction?: PoolClient,
  ): Promise<SubscriptionRecord | null> {
    const result = await (transaction ?? this.pool).query<SubscriptionRow>(
      `select s.*
         from metering.subscriptions s
        where s.workspace_id = $1
          and s.deleted_at is null
          and s.current_order_id is null
          and s.status in ('active', 'trialing', 'expiring', 'overdue')
          and s.product_id = (
            select pc.product_id
              from product.plan_components pc
             where pc.plan_version_id = $2 and pc.component_role = 'primary'
             limit 1
          )
        order by s.created_at desc
        limit 1${transaction ? " for update of s" : ""}`,
      [workspaceId, planVersionId],
    );
    const row = result.rows[0];
    return row ? this.mapSubscription(row) : null;
  }

  /**
   * Tier-conflict probe for the D12 stacking invariant (arda reply-07 §3,
   * owner ruling 2026-07-14): one product must never be covered by several
   * live subscriptions at DIFFERENT tiers — an upgrade modifies the original
   * row, stacking is a misconfiguration. Compares the target plan_version's
   * primary components against every other live subscription's primary
   * component for the same product; same-tier concurrency stays legal
   * (bundled components carry tier NULL and are out of scope by role).
   */
  async findTierConflicts(
    workspaceId: string,
    planVersionId: string,
    excludeSubscriptionId?: string,
    client?: PoolClient,
  ): Promise<{ productCode: string; newTier: string; existingTier: string }[]> {
    const result = await (client ?? this.pool).query<{
      product_code: string;
      new_tier: string;
      existing_tier: string;
    }>(
      `select distinct prod.product_code,
              pc_new.tier as new_tier,
              pc_old.tier as existing_tier
         from product.plan_components pc_new
         join product.products prod on prod.id = pc_new.product_id
         join product.plan_components pc_old
           on pc_old.product_id = pc_new.product_id
          and pc_old.component_role = 'primary'
         join metering.subscriptions ts
           on ts.plan_version_id = pc_old.plan_version_id
        where pc_new.plan_version_id = $2
          and pc_new.component_role = 'primary'
          and ts.workspace_id = $1
          /*
           * 在用族，不是只有 active/trialing（2026-09-24）。
           *
           * 这里原来只认 active/trialing 两个，而本仓别处三处把在用族写成
           * active/expiring/overdue（到期扫描、未认领在用订阅、订单侧查在用）。
           * （本注释在 SQL 模板串里：**不能出现反引号**，它会当场截断字符串，
           *   报错会落在几十行之外——2026-09-24 我就是这么撞的。）
           * 差集 = expiring / overdue：订阅还在服务中、只是临近到期或欠费，这时提交一张
           * 别的档位的新单会被**直接放行**，于是同一产品并存两个档位——而这道守卫存在的
           * 唯一目的就是不让它发生。
           *
           * 并集取全：active / trialing / expiring / overdue。suspended 不进来——它是
           * 「已停止提供服务」，不构成并存。
           */
          and ts.status in ('active', 'trialing', 'expiring', 'overdue')
          and ts.deleted_at is null
          and ($3::uuid is null or ts.id <> $3)
          and pc_old.tier is distinct from pc_new.tier`,
      [workspaceId, planVersionId, excludeSubscriptionId ?? null],
    );
    return result.rows.map((r) => ({
      productCode: r.product_code,
      newTier: r.new_tier,
      existingTier: r.existing_tier,
    }));
  }

  /**
   * Lapsed never-paid trials awaiting the expiry sweep (product_310 D10):
   * kind='trial' rows whose trial window closed while still 'trialing'.
   * Scoped to subscription_kind='trial' on purpose — a future kind='paid'
   * row in 'trialing' (trial-then-charge) belongs to the renewal/payment
   * engine, not this sweep. Ordered oldest-first so a bounded pass drains
   * the backlog deterministically.
   */
  /**
   * 到期扫描候选（product_330 P2-c）：非试用、在用族（active/expiring/overdue）、end_at 已过。
   * 返回当前状态供 CAS（expectedStatus）。自动续费在同一作业里先跑：续上的行 end_at 已后移，
   * 自然不在此列；没续上的（付费单未付 / 无价目）到期即 expired，付款后履约再复活。
   */
  async findExpiredSubscriptionIds(
    limit: number,
    graceDays: number,
  ): Promise<{ id: string; status: string; endAt: Date | null }[]> {
    const result = await this.pool.query<{
      id: string;
      status: string;
      endAt: Date | null;
    }>(
      `select s.id, s.status, s.end_at as "endAt" from metering.subscriptions s
        where s.subscription_kind <> 'trial'
          -- 'suspended' 是 2026-09-25 补的。此前只扫在用三态，于是被运营冻结的订阅
          -- end_at 过了也没有任何人动它——永不到期、永不释放，也永不再计费。
          and s.status in ('active', 'expiring', 'overdue', 'suspended')
          and s.end_at is not null
          /*
           * **有效到期日**，不是 end_at（2026-09-25 步骤三）。
           *
           * 顺延在**恢复时**才结算进 end_at（那时才知道停了多久）。所以冻结期间 end_at
           * 仍是暂停前那个值——照它扫，一条因平台故障被暂停的订阅会在冻结中间「到期」，
           * 客户白丢那些天，而 owner 定的恰恰是「不能为暂停期间的代价让客户承担」。
           *
           * 这里只把**进行中那一次**已经累计的时长加回去（已闭合的那些早已进了 end_at，
           * 再加一次就是重复顺延）。extends_term = false（客户违规）不加：那一档本来
           * 就不顺延，停着照样走到期。
           *
           * 只长在谓词里、不写库：冻结期间 end_at 一直在变会让「到期时间」这一列每次
           * 刷新都不一样，而顺延还没结算。
           */
          and s.end_at + coalesce((
                select now() - sus.paused_at
                  from metering.subscription_suspensions sus
                 where sus.subscription_id = s.id
                   and sus.resumed_at is null
                   and sus.extends_term
                 limit 1
              ), interval '0') <= now()
          and s.deleted_at is null
          -- 宽限期内不收口：自动续费开着、续费单还在途、且还没过 end_at + 宽限的行，
          -- 归 overdue 那一档管（S8/S11）。少这一条，到期扫描会在 end_at 当天就把行
          -- 扫成 expired，于是「续费单还能付、服务已经终止」——客户付了钱没服务。
          -- 宽限天数与续费单 TTL 读同一个 env（作业里一处取值传两处），不得各算各的。
          and not (
            s.auto_renew
            and s.end_at + make_interval(days => $2) >= now()
            and exists (
              select 1 from billing.orders o
               where o.from_subscription_id = s.id
                 and o.intent = 'renew'
                 and o.status in ('pending_payment', 'pending_verify', 'paid')
            )
          )
        order by s.end_at asc
        limit $1`,
      [limit, graceDays],
    );
    return result.rows;
  }

  /**
   * 欠费宽限候选（S8）：自动续费开着、周期已过但还在宽限里、续费单在途未付。
   *
   * 与 findExpiredSubscriptionIds 的排除条件是同一个谓词的两面——那边排除的正是这边
   * 收下的，所以两处必须收同一个 graceDays。带展示名与当前状态（CAS 用）。
   */
  async findOverdueCandidates(
    graceDays: number,
    limit: number,
  ): Promise<NotifyDisplay[]> {
    const result = await this.pool.query<NotifyDisplayRow>(
      `${NOTIFY_DISPLAY_SELECT}
        where s.auto_renew
          and s.deleted_at is null
          and s.subscription_kind <> 'trial'
          and s.status in ('active', 'expiring')
          and s.end_at is not null
          and s.end_at <= now()
          and s.end_at + make_interval(days => $1) >= now()
          and exists (
            select 1 from billing.orders o
             where o.from_subscription_id = s.id
               and o.intent = 'renew'
               and o.status in ('pending_payment', 'pending_verify', 'paid')
          )
        order by s.end_at asc
        limit $2`,
      [graceDays, limit],
    );
    return result.rows.map(toNotifyDisplay);
  }

  /**
   * 到期前提醒候选（P2-g）：自动续费关着、在用非试用、end_at 落在 (now, now + leadDays] 的订阅，
   * 带展示名。去重不在这里（dispatcher 按订阅 × 到期日唯一），所以窗口内每趟都会返回同一批行。
   */
  async findExpiringSoon(
    leadDays: number,
    limit: number,
  ): Promise<(NotifyDisplay & { endAt: Date })[]> {
    const result = await this.pool.query<NotifyDisplayRow>(
      `${NOTIFY_DISPLAY_SELECT}
        where s.auto_renew = false
          and s.deleted_at is null
          and s.subscription_kind <> 'trial'
          and s.status in ('active', 'expiring', 'overdue')
          and s.cycle_unit <> 'perpetual'
          and s.end_at is not null
          and s.end_at > now()
          and s.end_at <= now() + make_interval(days => $1)
        order by s.end_at asc
        limit $2`,
      [leadDays, limit],
    );
    return result.rows.map((r) => ({
      ...toNotifyDisplay(r),
      endAt: r.end_at ?? new Date(),
    }));
  }

  /** 通知展示用：订阅的租户 / 产品名 / 套餐名 / 到期（P2-g）。 */
  async getNotifyDisplay(
    id: string,
    client?: PoolClient,
  ): Promise<NotifyDisplay | null> {
    const result = await (client ?? this.pool).query<NotifyDisplayRow>(
      `${NOTIFY_DISPLAY_SELECT} where s.id = $1`,
      [id],
    );
    const r = result.rows[0];
    return r ? toNotifyDisplay(r) : null;
  }

  async findLapsedTrialIds(limit: number): Promise<string[]> {
    const result = await this.pool.query<{ id: string }>(
      `select id from metering.subscriptions
        where subscription_kind = 'trial'
          and status = 'trialing'
          and trial_end_at is not null
          and trial_end_at <= now()
          and deleted_at is null
        order by trial_end_at asc
        limit $1`,
      [limit],
    );
    return result.rows.map((r) => r.id);
  }

  // ── payment declaration tx-core (product_321 P8/§5.2) ─────────────────────
  // The declare orchestration lives in OrderService (it interleaves promotion
  // reserve + pure settlement math between these writes); the order row lock
  // and transaction boundary are PgOrderRepository.withOrderTx — these are the
  // client-scoped billing primitives it calls inside that tx.

  /** In-flight declared cash leg of an invoice (pending_verify), if any. */
  async findPendingVerifyLegTx(
    client: PoolClient,
    invoiceId: string,
  ): Promise<{ id: string; totalAmount: string } | null> {
    const res = await client.query<{ id: string; total_amount: string }>(
      `select id, total_amount from billing.payments
        where bill_id = $1 and pay_status = 'pending_verify'
        order by created_at desc limit 1`,
      [invoiceId],
    );
    const row = res.rows[0];
    return row ? { id: row.id, totalAmount: row.total_amount } : null;
  }

  /**
   * Defensive pricing reset (P8 declare precondition): soft-delete residual
   * live discount rows. Returns how many were cleaned (0 on the happy path).
   */
  async softDeleteDiscountItemsTx(
    client: PoolClient,
    invoiceId: string,
  ): Promise<number> {
    const res = await client.query(
      `update billing.invoice_items set deleted_at = now(), updated_at = now()
        where bill_id = $1 and item_type = 'discount' and deleted_at is null`,
      [invoiceId],
    );
    return res.rowCount ?? 0;
  }

  /** Insert the discount-voucher negative line (P7 pricing layer). */
  async insertDiscountItemTx(
    client: PoolClient,
    input: {
      invoiceId: string;
      tenantId: string;
      workspaceId: string;
      /** P1-b2：订单阶段没有订阅行 → null（invoice_items.subscription_id 可空）。 */
      subscriptionId: string | null;
      itemName: string;
      /** Negative NUMERIC(12,2) yuan string, e.g. "-240.00". */
      amountYuan: string;
    },
  ): Promise<string> {
    const res = await client.query<{ id: string }>(
      `insert into billing.invoice_items (
         bill_id, tenant_id, workspace_id, subscription_id,
         item_name, item_type, quantity, unit_price, total_amount,
         created_at, updated_at
       ) values ($1, $2, $3, $4, $5, 'discount', 1, $6, $6, now(), now())
       returning id`,
      [
        input.invoiceId,
        input.tenantId,
        input.workspaceId,
        input.subscriptionId,
        input.itemName,
        input.amountYuan,
      ],
    );
    const row = res.rows[0];
    if (!row) throw new Error("discount item insert returned no row");
    return row.id;
  }

  /**
   * Recompute the invoice money columns from live items (§5.3 formula:
   * total = Σ undeleted items, payable = total, discount_amount = |Σ discount
   * rows| mirror). Returns the recomputed figures.
   */
  async recomputeInvoiceTx(
    client: PoolClient,
    invoiceId: string,
  ): Promise<{ totalAmount: string; payableAmount: string }> {
    const res = await client.query<{
      total_amount: string;
      payable_amount: string;
    }>(
      `update billing.invoices i set
         total_amount = agg.total,
         payable_amount = agg.total,
         discount_amount = agg.discount_off,
         updated_at = now()
        from (
          select coalesce(sum(total_amount), 0) as total,
                 coalesce(abs(sum(total_amount) filter (where item_type = 'discount')), 0) as discount_off
            from billing.invoice_items
           where bill_id = $1 and deleted_at is null
        ) agg
       where i.id = $1
       returning i.total_amount, i.payable_amount`,
      [invoiceId],
    );
    const row = res.rows[0];
    if (!row) throw new Error(`invoice ${invoiceId} recompute matched no row`);
    return { totalAmount: row.total_amount, payableAmount: row.payable_amount };
  }

  /**
   * Insert the customer's declared cash leg (pending_verify, P1). The
   * settlement credential lands in channel_raw_data (P10).
   */
  async insertCashLegTx(
    client: PoolClient,
    input: {
      tenantId: string;
      invoiceId: string;
      /** 'alipay' | 'bank' (DDL pay_channel vocabulary — mapped by service). */
      payChannel: string;
      offlinePayType: string | null;
      payerName: string | null;
      transactionNo: string | null;
      remark: string | null;
      /** NUMERIC(12,2) yuan string. */
      amountYuan: string;
      currency: string;
      credential: Record<string, unknown>;
      actorId: string;
    },
  ): Promise<string> {
    const res = await client.query<{ id: string }>(
      `insert into billing.payments (
         tenant_id, bill_id, pay_order_no, pay_source, pay_channel,
         offline_pay_type, offline_payer_name, channel_transaction_no,
         total_amount, paid_amount, currency, pay_status,
         channel_raw_data, actor_type, actor_id, operate_remark,
         created_at, updated_at
       ) values (
         $1, $2, $3, 'offline', $4, $5, $6, $7, $8, 0, $9,
         'pending_verify', $10, 'customer', $11, $12, now(), now()
       ) returning id`,
      [
        input.tenantId,
        input.invoiceId,
        visibleCode("PAY"),
        input.payChannel,
        input.offlinePayType,
        input.payerName,
        input.transactionNo,
        input.amountYuan,
        input.currency,
        JSON.stringify(input.credential),
        input.actorId,
        input.remark,
      ],
    );
    const row = res.rows[0];
    if (!row) throw new Error("cash leg insert returned no row");
    return row.id;
  }

  /** Debit the tenant wallet and record the paid leg inside the locked order transaction. */
  async settleBalanceTx(
    client: PoolClient,
    input: {
      tenantId: string;
      invoiceId: string;
      amountYuan: string;
      currency: string;
      actorId: string;
    },
  ): Promise<string> {
    const external = await client.query<{ paid: boolean }>(
      `select exists(select 1 from billing.payments where bill_id=$1
       and pay_source in ('online','offline') and pay_status='paid') as paid`,
      [input.invoiceId],
    );
    if (external.rows[0]?.paid)
      throw new ConflictException("该订单已有外部付款，请继续使用原支付方式");
    if (!this.walletSettlement)
      throw new ConflictException("余额来源账本未接入，暂不能余额付款");
    // The invoice lock also serializes direct retries outside order orchestration.
    const invoice = (
      await client.query<{
        tenant_id: string;
        currency: string;
        paid_amount: string;
        payable_amount: string;
      }>(
        "select tenant_id,currency,paid_amount::text,payable_amount::text from billing.invoices where id=$1 and deleted_at is null for update",
        [input.invoiceId],
      )
    ).rows[0];
    if (
      !invoice ||
      invoice.tenant_id !== input.tenantId ||
      invoice.currency !== input.currency
    )
      throw new ConflictException("余额付款账单归属或币种不匹配");
    const lockedExternal = await client.query(
      "select id from billing.payments where bill_id=$1 and pay_source in ('online','offline') and pay_status='paid' limit 1",
      [input.invoiceId],
    );
    if (lockedExternal.rows.length)
      throw new ConflictException("该订单已有外部付款，请继续使用原支付方式");
    const amountCents = settlementCents(input.amountYuan);
    const existing = (
      await client.query<{
        id: string;
        paid_amount: string;
        currency: string;
        transaction_id: string;
      }>(
        "select id,paid_amount::text,currency,transaction_id from billing.payments where bill_id=$1 and pay_source='balance' and pay_status='paid'",
        [input.invoiceId],
      )
    ).rows;
    const receipt = await this.walletSettlement.postInTransaction(
      client,
      {
        tenantId: input.tenantId,
        currency: input.currency,
        actorType: "customer",
        actorId: input.actorId,
      },
      {
        action: "consume",
        amountCents,
        invoiceId: input.invoiceId,
        idempotencyKey: "order-balance:" + input.invoiceId,
      },
    );
    if (existing.length) {
      if (
        existing.length !== 1 ||
        existing[0]!.transaction_id !== receipt.transactionId ||
        settlementCents(existing[0]!.paid_amount) !== amountCents ||
        existing[0]!.currency !== input.currency
      )
        throw new ConflictException("原余额付款来源或金额不匹配");
      return existing[0]!.id;
    }
    if (
      amountCents <= 0 ||
      settlementCents(invoice.paid_amount) + amountCents >
        settlementCents(invoice.payable_amount)
    )
      throw new ConflictException("余额付款超过账单未付金额");
    const payment = await client.query<{ id: string }>(
      `insert into billing.payments
       (tenant_id,bill_id,transaction_id,pay_order_no,pay_source,total_amount,paid_amount,
        currency,pay_status,paid_at,actor_type,actor_id,created_at,updated_at)
       values ($1,$2,$3,$4,'balance',$5,$5,$6,'paid',now(),'customer',$7,now(),now()) returning id`,
      [
        input.tenantId,
        input.invoiceId,
        receipt.transactionId,
        visibleCode("PAY"),
        input.amountYuan,
        input.currency,
        input.actorId,
      ],
    );
    await client.query(
      `update billing.invoices set paid_amount = paid_amount + $2::numeric,
      payment_method = 'balance', updated_at = now() where id = $1`,
      [input.invoiceId, input.amountYuan],
    );
    return payment.rows[0]!.id;
  }

  /**
   * Finalize voucher legs and mark the invoice paid after zero-cash or wallet
   * settlement. The wallet leg, when present, has already funded the remainder.
   */
  async settleInvoiceByVouchersTx(
    client: PoolClient,
    input: {
      tenantId: string;
      invoiceId: string;
      /** NUMERIC(12,2) yuan of the credit-voucher leg; "0.00" = none. */
      voucherLegYuan: string;
      currency: string;
      actorId: string;
    },
  ): Promise<{ voucherLegId: string | null }> {
    let voucherLegId: string | null = null;
    if (Number(input.voucherLegYuan) > 0) {
      const leg = await client.query<{ id: string }>(
        `insert into billing.payments (
           tenant_id, bill_id, pay_order_no, pay_source,
           total_amount, paid_amount, currency, pay_status, paid_at,
           actor_type, actor_id, created_at, updated_at
         ) values ($1, $2, $3, 'voucher', $4, $4, $5, 'paid', now(),
                   'customer', $6, now(), now())
         returning id`,
        [
          input.tenantId,
          input.invoiceId,
          visibleCode("PAY"),
          input.voucherLegYuan,
          input.currency,
          input.actorId,
        ],
      );
      voucherLegId = leg.rows[0]?.id ?? null;
    }
    await client.query(
      `update billing.invoices set
         paid_amount = paid_amount + $2,
         bill_status = 'paid',
         paid_at = now(),
         payment_method = case when payment_method = 'balance' then 'balance' else 'voucher' end,
         updated_at = now()
       where id = $1`,
      [input.invoiceId, input.voucherLegYuan],
    );
    return { voucherLegId };
  }

  /**
   * Materialize quota_pool rows for a subscription from its plan_version's components
   * (§8.3): for each enabled plan_component, one quota_pool per pool-type product_metric,
   * limit taken from plan_component.quota[metric_key]. reset_period is projected
   * from product_metrics.reset_period; periodic pools anchor at the subscription
   * start (chk_quota_pools_period_anchor requires anchor+current for non-none).
   */
  private async materializeQuotaPools(
    client: PoolClient,
    subscriptionId: string,
    workspaceId: string,
    planVersionId: string,
  ): Promise<void> {
    // NOTE(task-4): new product.plan_components has no `enabled` column (the old
    // enabled=true filter is dropped — every component of the version materializes).
    // Periodic pools project product_metrics.reset_period and anchor at the
    // subscription's start_at; 'none' pools keep NULL anchors.
    // Product-scoped pool metrics + L0 platform-metric contributions (quota
    // keys owned by product.platform_metrics, product_220 §4) in one pass.
    await client.query(
      `insert into metering.quota_pools (
         workspace_id, subscription_id, product_id, metric_key, quota_limit, quota_used,
         priority, component_role, pool_source, reset_period,
         period_anchor, current_period_start, status,
         effective_at, created_at, updated_at
       )
       select $2, $1, pc.product_id, m.metric_key,
              coalesce((pc.quota ->> m.metric_key)::bigint, 0), 0,
              pc.priority, pc.component_role, 'subscription', m.reset_period,
              case when m.reset_period <> 'none' then s.start_at end,
              case when m.reset_period <> 'none' then s.start_at end,
              'active', now(), now(), now()
         from product.plan_components pc
         join metering.subscriptions s on s.id = $1
         join lateral (
           select pm.metric_key, pm.reset_period
             from product.product_metrics pm
            where pm.product_id = pc.product_id and pm.merge_strategy = 'pool'
           union all
           select plm.metric_key, plm.reset_period
             from product.platform_metrics plm
            where plm.status = 'active' and pc.quota ? plm.metric_key
         ) m on true
        where pc.plan_version_id = $3`,
      [subscriptionId, workspaceId, planVersionId],
    );

    // Default ai.credit sharing participation (owner 2026-08-20): every product
    // whose plan contributes ai.credit joins the workspace sharing policy at
    // materialization. The engine's safe default stays all-reserved (empty
    // policy = no cross-product flow, product_220 §4.3) — this only SEEDS
    // policy DATA, so a tenant admin can later remove rows to opt a product
    // out. ON CONFLICT keeps re-materialization (renew/upgrade) idempotent;
    // note a removed row does reappear if that same product re-materializes —
    // acceptable until the tenant policy UI lands (backlog).
    await client.query(
      `insert into metering.resource_sharing_policies
         (workspace_id, tenant_id, metric_key, product_id, created_by_type, created_at)
       select $2, s.tenant_id, 'ai.credit', pc.product_id, 'system', now()
         from product.plan_components pc
         join metering.subscriptions s on s.id = $1
        where pc.plan_version_id = $3
          and (pc.quota ? 'ai.credit')
       on conflict (workspace_id, metric_key, product_id) do nothing`,
      [subscriptionId, workspaceId, planVersionId],
    );
  }

  /**
   * WS base storage pools (product_220 §4.4 target model, owner 2026-08-20):
   * every live workspace gets one `ws_base` storage.bytes pool — the default
   * grant that exists independent of any product subscription. Idempotent
   * two-step, driven by the platform-api sweep job (self-heals backfill AND
   * new workspaces, no provisioning-time hook in the identity domain):
   *   1. insert the pool where a workspace has NO ws_base storage pool of any
   *      status (retired ones count — an operator retirement must stick);
   *   2. reconcile ACTIVE base pools to the currently configured base bytes
   *      (the grant is platform policy, not a per-workspace number — raising
   *      the default raises everyone; per-workspace extras are addon/override
   *      pools, never edits to the base pool).
   * Gauge pools never enter consume, so priority is display-only here.
   */
  async ensureWorkspaceStorageBasePools(
    baseBytes: string,
  ): Promise<{ created: number; reconciled: number }> {
    const created = await this.pool.query(
      `insert into metering.quota_pools (
         workspace_id, subscription_id, product_id, metric_key, quota_limit, quota_used,
         priority, component_role, pool_source, reset_period, status,
         grant_reason, effective_at, created_at, updated_at
       )
       select w.id, null, null, 'storage.bytes', $1::bigint, 0,
              50, 'primary', 'ws_base', 'none', 'active',
              'workspace base storage (platform default)', now(), now(), now()
         from tenancy.workspaces w
        where w.deleted_at is null
          and w.status = 'active'
          and not exists (
                select 1 from metering.quota_pools qp
                 where qp.workspace_id = w.id
                   and qp.pool_source = 'ws_base'
                   and qp.metric_key = 'storage.bytes')`,
      [baseBytes],
    );
    const reconciled = await this.pool.query(
      `update metering.quota_pools
          set quota_limit = $1::bigint, updated_at = now()
        where pool_source = 'ws_base'
          and metric_key = 'storage.bytes'
          and status = 'active'
          and quota_limit <> $1::bigint`,
      [baseBytes],
    );
    return {
      created: created.rowCount ?? 0,
      reconciled: reconciled.rowCount ?? 0,
    };
  }

  private mapSubscription(row: SubscriptionRow): SubscriptionRecord {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      workspaceId: row.workspace_id,
      planVersionId: row.plan_version_id,
      cycleType: row.cycle_unit,
      cycleCount: row.cycle_count,
      startAt: row.start_at,
      endAt: row.end_at,
      trialEndAt: row.trial_end_at,
      status: row.status,
      subscriptionKind: row.subscription_kind,
      activationMethod: row.activation_method,
      autoRenew: row.auto_renew,
      payAmount: row.pay_amount,
      currency: row.currency,
      createdBy: row.created_by_id,
      updatedBy: null, // new DDL has no updated_by column (trail in subscription_histories)
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at,
    };
  }

  /**
   * Select one bounded batch without changing compensation or taking episode locks.
   * @param input - Optional subscription filter and the original episode limit.
   * @returns Closed, unsettled identities for per-subscription transactions.
   */
  async findUnsettledSuspensions(input: {
    subscriptionId?: string;
    limit?: number;
  }): Promise<{ id: string; subscriptionId: string }[]> {
    const { rows } = await this.pool.query<{
      id: string;
      subscription_id: string;
    }>(
      `select sus.id, sus.subscription_id
         from metering.subscription_suspensions sus
         join metering.subscriptions s on s.id = sus.subscription_id
        where sus.resumed_at is not null and sus.granted_seconds is null
          and ($1::uuid is null or sus.subscription_id = $1)
        order by sus.resumed_at asc, sus.id asc
        limit $2`,
      [input.subscriptionId ?? null, input.limit ?? 100],
    );
    return rows.map((row) => ({
      id: row.id,
      subscriptionId: row.subscription_id,
    }));
  }

  /**
   * Settle closed episodes using the existing ceil-to-day compensation rule.
   * Violations record zero; perpetual subscriptions record the grant without an end date.
   * The subscription owner holds its row lock before calling; episode locks retain
   * SKIP LOCKED and the granted_seconds NULL guard. Legacy callers still own one
   * repository transaction when no connection is supplied.
   * @param input - Subscription, episode limit and optional selected episode identities.
   * @param transaction - Caller-owned connection for business state and outbox work.
   * @returns Settled episode records, pending the caller's commit when supplied.
   * @throws {Error} When selecting or persisting compensation fails.
   */
  async settleResumedSuspensions(
    input: {
      subscriptionId?: string;
      limit?: number;
      episodeIds?: string[];
    },
    transaction?: PoolClient,
  ): Promise<
    {
      id: string;
      subscriptionId: string;
      grantedSeconds: number;
      extended: boolean;
    }[]
  > {
    if (!transaction)
      return this.withTransaction((client) =>
        this.settleResumedSuspensions(input, client),
      );
    const client = transaction;
    const { rows } = await client.query<{
      id: string;
      subscription_id: string;
      granted_seconds: string;
      has_end_at: boolean;
    }>(
      `select sus.id,
                sus.subscription_id,
                case when sus.extends_term
                     then (ceil(extract(epoch from (sus.resumed_at - sus.paused_at)) / 86400)
                           * 86400)::bigint
                     else 0::bigint
                end as granted_seconds,
                (s.end_at is not null) as has_end_at
           from metering.subscription_suspensions sus
           join metering.subscriptions s on s.id = sus.subscription_id
          where sus.resumed_at is not null
            and sus.granted_seconds is null
            and ($1::uuid is null or sus.subscription_id = $1)
            and ($3::uuid[] is null or sus.id = any($3))
          order by sus.resumed_at asc
          limit $2
            for update of sus skip locked`,
      [
        input.subscriptionId ?? null,
        input.limit ?? 100,
        input.episodeIds ?? null,
      ],
    );

    const settled: {
      id: string;
      subscriptionId: string;
      grantedSeconds: number;
      extended: boolean;
    }[] = [];
    for (const row of rows) {
      const granted = Number(row.granted_seconds);
      await client.query(
        `update metering.subscription_suspensions
              set granted_seconds = $2, updated_at = now()
            where id = $1 and granted_seconds is null`,
        [row.id, granted],
      );
      const extend = granted > 0 && row.has_end_at;
      if (extend) {
        await client.query(
          `update metering.subscriptions
                set end_at = end_at + make_interval(secs => $2), updated_at = now()
              where id = $1 and end_at is not null`,
          [row.subscription_id, granted],
        );
      }
      settled.push({
        id: row.id,
        subscriptionId: row.subscription_id,
        grantedSeconds: granted,
        extended: extend,
      });
    }

    return settled;
  }

  /**
   * 超过最长暂停期、还没闭合的 episode（2026-09-25 步骤三）。
   *
   * 为什么必须有到点处置：顺延让有效到期日随暂停时长一直往后走，没有上限的话那条订阅
   * 永不到期、永不释放、也永不再计费——2026-09-25 批 2 刚修掉的死胡同会以另一种形态回来。
   *
   * 处置动作按**原因**分（owner 2026-09-25 的三条前提推出来的）：平台自己的原因到点要
   * 强制恢复（拖着不查是平台的问题，不该让客户一直停着）；客户违规到点终止（查实了就
   * 该结束，而不是无限期挂着）。所以这里把 reason 与 extends_term 一起带出去。
   */
  async findOverdueSuspensions(
    maxDays: number,
    limit = 50,
    transaction?: PoolClient,
    episodeId?: string,
  ): Promise<
    {
      id: string;
      subscriptionId: string;
      status: string;
      reason: string;
      extendsTerm: boolean;
      autoRenewBefore: boolean | null;
    }[]
  > {
    const { rows } = await (transaction ?? this.pool).query<{
      id: string;
      subscription_id: string;
      status: string;
      reason: string;
      extends_term: boolean;
      auto_renew_before: boolean | null;
    }>(
      `select sus.id, sus.subscription_id, s.status, sus.reason, sus.extends_term,
              sus.auto_renew_before
         from metering.subscription_suspensions sus
         join metering.subscriptions s on s.id = sus.subscription_id
        where sus.resumed_at is null
          and sus.paused_at + make_interval(days => $1) <= now()
          and s.deleted_at is null
          -- 订阅已经不在冻结态了（别的路径改过状态而 episode 没闭合）→ 交给闭合那一段
          -- 处理，不在这里当「超期暂停」处置。
          and s.status = 'suspended'
          and ($3::uuid is null or sus.id = $3)
        order by sus.paused_at asc
        limit $2 ${transaction ? "for update of sus" : ""}`,
      [maxDays, limit, episodeId ?? null],
    );
    return rows.map((r) => ({
      id: r.id,
      subscriptionId: r.subscription_id,
      status: r.status,
      reason: r.reason,
      extendsTerm: r.extends_term,
      autoRenewBefore: r.auto_renew_before,
    }));
  }

  /**
   * 最长暂停期（天）。与 `getRefundPolicy` 同一个机制：值在 `admin.settings`，运营台可改
   * 不用发版；读不到就用代码侧默认值 60，不让一条缺失的配置把整趟扫描变成「不限期」。
   */
  async getMaxSuspendDays(): Promise<number> {
    const res = await this.pool.query<{ config_value: string }>(
      `select config_value from admin.settings
        where config_key = 'subscription.max_suspend_days'`,
    );
    const days = Number(res.rows[0]?.config_value);
    return Number.isFinite(days) && days > 0 ? days : 60;
  }

  /**
   * 把周期配额池的锚点拨到现在（2026-09-26，owner 决策）。
   *
   * **只在服务期重起时调**：配额锚点 ≡ 服务期起点。在用续订是接着旧 `end_at` 往后延、
   * 这一期的起点没变，刷新日就不该动；过期后复活是新的一期从现在开始，锚点跟着走才对。
   *
   * 供 admin「续期确认」那条**裸 SQL** 路径用——客户自助续订走订单履约，那一侧在
   * `applySubscriptionTerms` 里做同一件事。两条路径、一条判据（`renewalRestartsPeriod`）。
   */
  async reanchorPeriodicPools(
    subscriptionId: string,
    transaction?: PoolClient,
  ): Promise<number> {
    const res = await (transaction ?? this.pool).query(
      `update metering.quota_pools
          set period_anchor = now(), current_period_start = now(), updated_at = now()
        where subscription_id = $1 and status = 'active' and reset_period <> 'none'`,
      [subscriptionId],
    );
    return res.rowCount ?? 0;
  }

  /** Close only the locked episode; a lost identity aborts the caller transaction.
   * @throws {ConflictException} When the expected open episode no longer exists.
   */
  async closeSuspension(
    subscriptionId: string,
    transaction?: PoolClient,
    episodeId?: string,
  ): Promise<void> {
    const result = await (transaction ?? this.pool).query<{ id: string }>(
      `update metering.subscription_suspensions
          set resumed_at = now(), updated_at = now()
        where subscription_id = $1 and resumed_at is null
          and ($2::uuid is null or id = $2)
        returning id`,
      [subscriptionId, episodeId ?? null],
    );
    if (transaction && episodeId && result.rows.length !== 1)
      throw new ConflictException("暂停记录已变化，请重新核对");
  }

  /** Hold a product's window stable while a locked subscription enters or leaves it. */
  private async lockMaintenanceProduct(
    subscriptionId: string,
    transaction: PoolClient,
  ): Promise<void> {
    await transaction.query(
      `select p.id from product.products p
         join metering.subscriptions s on s.product_id = p.id
        where s.id = $1 for share of p`,
      [subscriptionId],
    );
  }

  // ── 产品级维护窗口（2026-09-27，owner 定「窗口进行中该产品所有已订阅租户给时间补偿」）──
  // 批量暂停 / 恢复不在 opera-bff 的事务里做：platform-api 作业每 tick 用下面四个查询对账
  // （SubscriptionService.sweepProductMaintenance）。判据全是「状态 + 有无未闭合 episode +
  // 窗口 id 是否仍打在产品上」，重跑不重复开 / 闭。窗口 id 落在 episode 上（本列 2026-11-20
  // 加），运营手工做的个例暂停（NULL）不受影响。

  /**
   * 开一条 episode。镜像 admin-bff `SUSPENSION_OPEN_SQL` 的列，外加 actor_type 与窗口归属
   * （那条 SQL 把 actor_type 写死 'operator'；这里由调用方给——作业是 system）。
   *
   * 不写 on conflict：uidx_subscription_suspensions_open 保证一条订阅同时只有一次进行中的
   * 暂停，撞上 23505 说明别的写入方抢先开了一条——那是该抛给调用方记日志的事，不该静默。
   */
  async openSuspension(
    input: OpenSuspensionInput,
    transaction?: PoolClient,
  ): Promise<string> {
    const res = await (transaction ?? this.pool).query<{ id: string }>(
      `insert into metering.subscription_suspensions (
         subscription_id, tenant_id, reason, reason_note, extends_term, auto_renew_before,
         expected_resume_at, actor_type, actor_id, client_ip, maintenance_window_id
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       returning id`,
      [
        input.subscriptionId,
        input.tenantId,
        input.reason,
        input.reasonNote ?? null,
        input.extendsTerm,
        input.autoRenewBefore,
        input.expectedResumeAt,
        input.actorType,
        input.actorId ?? null,
        input.clientIp ?? null,
        input.maintenanceWindowId ?? null,
      ],
    );
    return res.rows[0]!.id;
  }

  /**
   * 进窗口候选：产品打着窗口（products.maintenance_window_id 非空）、订阅在服务中
   * （IN_SERVICE_STATUSES）、`product_id = 该产品`、没有未闭合 episode。
   *
   * 「没有未闭合 episode」是幂等的关键：本趟上一 tick 开过的、运营手工暂停的（窗口 id NULL
   * 但同样未闭合）都不再进来。窗口期间履约开通的新订阅下一 tick 自然被捞到——开通即补偿，
   * 履约路径不必加钩子。带当前状态给 CAS 用。
   */
  async findMaintenanceCandidates(
    limit = 100,
    transaction?: PoolClient,
    subscriptionId?: string,
  ): Promise<MaintenanceCandidate[]> {
    if (transaction && subscriptionId)
      await this.lockMaintenanceProduct(subscriptionId, transaction);
    const { rows } = await (transaction ?? this.pool).query<{
      subscription_id: string;
      tenant_id: string;
      status: string;
      auto_renew: boolean;
      product_id: string;
      maintenance_window_id: string;
      maintenance_until: Date;
    }>(
      `select s.id as subscription_id, s.tenant_id, s.status, s.auto_renew,
              p.id as product_id, p.maintenance_window_id, p.maintenance_until
         from product.products p
         join metering.subscriptions s on s.product_id = p.id
        where p.maintenance_window_id is not null
          and p.maintenance_until is not null
          and s.deleted_at is null
          and s.status = any($1::text[])
          and ($3::uuid is null or s.id = $3)
          and not exists (
            select 1 from metering.subscription_suspensions sus
             where sus.subscription_id = s.id and sus.resumed_at is null
          )
        order by s.created_at asc
        limit $2`,
      [IN_SERVICE_STATUSES, limit, subscriptionId ?? null],
    );
    return rows.map((r) => ({
      subscriptionId: r.subscription_id,
      tenantId: r.tenant_id,
      status: r.status,
      autoRenew: r.auto_renew,
      productId: r.product_id,
      maintenanceWindowId: r.maintenance_window_id,
      maintenanceUntil: r.maintenance_until,
    }));
  }

  /**
   * 出窗口候选：未闭合 episode 带窗口 id，而其产品上的 maintenance_window_id 已不等于它
   * （complete / cancel 清成 NULL，或产品被硬删 → left join 为空，两者都算「不再打着」）。
   *
   * 只认还停着的（status = suspended）：别的路径已经把状态改走而 episode 没闭合的，同
   * findOverdueSuspensions 的处理，不在这里当作维护恢复。
   */
  async findMaintenanceReleases(
    limit = 100,
    transaction?: PoolClient,
    target?: { subscriptionId: string; episodeId: string },
  ): Promise<MaintenanceRelease[]> {
    if (transaction && target)
      await this.lockMaintenanceProduct(target.subscriptionId, transaction);
    const { rows } = await (transaction ?? this.pool).query<{
      id: string;
      subscription_id: string;
      status: string;
      auto_renew_before: boolean | null;
      maintenance_window_id: string;
    }>(
      `select sus.id, sus.subscription_id, s.status, sus.auto_renew_before,
              sus.maintenance_window_id
         from metering.subscription_suspensions sus
         join metering.subscriptions s on s.id = sus.subscription_id
         left join product.products p on p.id = s.product_id
        where sus.resumed_at is null
          and sus.maintenance_window_id is not null
          and p.maintenance_window_id is distinct from sus.maintenance_window_id
          and s.deleted_at is null
          and s.status = 'suspended'
          and ($2::uuid is null or sus.subscription_id = $2)
          and ($3::uuid is null or sus.id = $3)
        order by sus.paused_at asc
        limit $1 ${transaction ? "for update of sus" : ""}`,
      [limit, target?.subscriptionId ?? null, target?.episodeId ?? null],
    );
    return rows.map((r) => ({
      id: r.id,
      subscriptionId: r.subscription_id,
      status: r.status,
      autoRenewBefore: r.auto_renew_before,
      maintenanceWindowId: r.maintenance_window_id,
    }));
  }

  /**
   * 顺延同步：窗口进行中运营改了 end_at（opera-bff 同步到 products.maintenance_until），
   * 同窗口未闭合 episode 的 expected_resume_at 跟着改。一条 UPDATE，只改真的不同的行。
   * expected_resume_at 是可改列（98 白名单里），不碰锚点。
   *
   * **回送被改的那几行**（2026-09-28 收尾），不只回一个条数：预计恢复时间是**对客户的
   * 承诺**，它变了就得告诉本人，而服务层拿一个 `3` 没法知道该告诉谁。`returning` 就在这
   * 同一条 UPDATE 上，不是第二次查询——两步之间会有另一个 tick 把同一批行又改一次，那时
   * 读回来的是新值、发出去的是错人。条数由调用方按数组长度算，返回契约的语义不变。
   * `expected_resume_at` 回送成 `Date | null`：窗口还打着而 `maintenance_until` 被清空是
   * 可能的，那时没有日子可承诺，调用方不发信（而不是发一条写着「—」的）。
   */
  async syncMaintenanceExpectedResume(): Promise<
    { subscriptionId: string; expectedResumeAt: Date | null }[]
  > {
    const res = await this.pool.query<{
      subscription_id: string;
      expected_resume_at: Date | null;
    }>(
      `update metering.subscription_suspensions sus
          set expected_resume_at = p.maintenance_until, updated_at = now()
         from metering.subscriptions s
         join product.products p on p.id = s.product_id
        where s.id = sus.subscription_id
          and sus.resumed_at is null
          and sus.maintenance_window_id is not null
          and p.maintenance_window_id = sus.maintenance_window_id
          and sus.expected_resume_at is distinct from p.maintenance_until
       returning sus.subscription_id, sus.expected_resume_at`,
    );
    return res.rows.map((r) => ({
      subscriptionId: r.subscription_id,
      expectedResumeAt: r.expected_resume_at,
    }));
  }

  private mapHistory(row: HistoryRow): SubscriptionHistoryRecord {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      subscriptionId: row.subscription_id,
      changeType: row.change_type,
      fromPlanVersionId: row.from_plan_version_id,
      toPlanVersionId: row.to_plan_version_id,
      fromStatus: row.from_status,
      toStatus: row.to_status,
      operatorType: row.actor_type,
      operatorId: row.actor_id,
      operatorRemark: row.remark,
      clientIp: row.client_ip,
      createdAt: row.created_at,
    };
  }

  /**
   * 暂停半态对账（只读，2026-10-03）。
   *
   * ── 为什么需要它 ──
   * 「改订阅状态」与「开 / 闭 episode」是**两个独立事务**（`update` 与
   * `openSuspension` / `closeSuspension` 各自 `pool.connect()` + `begin`），
   * 而调用方把第二步的异常按行 catch 成一行日志。于是中途失败会留下两种半态，
   * **而三条恢复判据（出窗口恢复 / 到点处置 / 再次进窗口）没有一条看得见它们**：
   *
   *   A「停了服但没有 episode」—— `findMaintenanceReleases` 与 `findOverdueSuspensions`
   *     都从 episode 表起算 ⇒ 捞不到；`findMaintenanceCandidates` 要
   *     `status in (active/trialing/expiring/overdue)` ⇒ 也捞不到。
   *     后果：客户停着服直到原到期日，整段维护期零补偿、零通知。
   *
   *   B「已恢复但 episode 没闭合」—— 到期扫描的有效到期日是
   *     `end_at + (now() - paused_at)`，这个加数**每秒都在变大** ⇒ 永远 > now()
   *     ⇒ 这条订阅永不到期、永不释放、永不再计费，欠客户的顺延也永不结算。
   *
   * 根治要把两步并进一个事务（那是 `update` 的事务边界重构，碰钱、调用方众多，
   * 单独一轮做）。在那之前先让它**可见**：这个方法不改任何写路径，只回两种半态的条数
   * 与样本 id，由作业打出来 —— 顺带回答一个今天没人知道的问题：生产上到底有没有。
   *
   * 两个坑都是真跑一次才现形的，写在这里免得下一个人再踩：
   *   · CTE 不能叫 both —— 那是 PG 的保留字（trim(both ...) 那个语法），
   *     叫了就是 syntax error at or near "both"。它在模板串里，
   *     tsc / prettier / 全部 55 道门一个都看不见；
   *   · 取样要按形状各取 N 条（见下面的 row_number 注释），
   *     否则行多的那个形状会把另一个的样本挤成 0 行，而总数就跟着读成 0。
   */
  async countSuspensionHalfStates(sampleLimit = 5): Promise<{
    suspendedWithoutEpisode: number;
    resumedWithOpenEpisode: number;
    samples: { shape: "no_episode" | "open_episode"; subscriptionId: string }[];
  }> {
    const { rows } = await this.pool.query<{
      shape: "no_episode" | "open_episode";
      subscription_id: string;
      total: string;
    }>(
      `with no_episode as (
         select s.id as subscription_id
           from metering.subscriptions s
          where s.status = 'suspended'
            and s.deleted_at is null
            and not exists (
              select 1 from metering.subscription_suspensions sus
               where sus.subscription_id = s.id and sus.resumed_at is null)
       ), open_episode as (
         select s.id as subscription_id
           from metering.subscriptions s
           join metering.subscription_suspensions sus
                on sus.subscription_id = s.id and sus.resumed_at is null
          where s.status <> 'suspended'
            and s.deleted_at is null
       ), half_states as (
         select 'no_episode'::text as shape, subscription_id from no_episode
         union all
         select 'open_episode'::text as shape, subscription_id from open_episode
       ), ranked as (
         select shape, subscription_id,
                count(*) over (partition by shape)::text as total,
                row_number() over (partition by shape order by subscription_id) as rn
           from half_states
       )
       select shape, subscription_id, total
         from ranked
        where rn <= $1
        order by shape, subscription_id`,
      [Math.max(sampleLimit, 1)],
    );

    /*
     * 取样要**按形状各取 N 条**，不能「排完序取前 N 条」。
     *
     * 第一版就是 `order by shape, subscription_id limit $1` —— 而 'no_episode' 字典序在
     * 'open_episode' 前面，于是前者只要超过 N 条，后者的样本会被挤成 0 行；
     * `totalOf('open_episode')` 从 rows 里找不到那个 shape 就回 0，
     * **把两种半态里更危险的那一种报成「没有」**。
     * 这正是这一整轮在别处反复找到的那类缺陷（一个数静默读成 0），所以这里写清楚。
     *
     * 现在用 `row_number() over (partition by shape)` 各取 N 条；`count(*) over (partition by shape)`
     * 在窗口阶段算完、早于 `where rn <= $1`，所以总数不随取样条数变小。
     * 某个形状真的 0 条时它压根不出现在 rows 里 ⇒ totalOf 回 0，那是对的。
     */
    const totalOf = (shape: string): number => {
      const hit = rows.find((r) => r.shape === shape);
      return hit ? Number(hit.total) : 0;
    };
    return {
      suspendedWithoutEpisode: totalOf("no_episode"),
      resumedWithOpenEpisode: totalOf("open_episode"),
      samples: rows.map((r) => ({
        shape: r.shape,
        subscriptionId: r.subscription_id,
      })),
    };
  }
}

// 可视码：{PREFIX}-{YYYYMM}-{10位}，与 admin-bff billingCode() 同规（唯一约束兜底防重）。
function visibleCode(prefix: string): string {
  const now = new Date();
  const ym = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const suffix = randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase();
  return `${prefix}-${ym}-${suffix}`;
}
