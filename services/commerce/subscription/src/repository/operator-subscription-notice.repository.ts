/**
 * Persists and claims customer notices for operator subscription actions.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category repository
 * @author AI-Generated
 * @date 2026-12-17
 */
import type { Pool, PoolClient } from "pg";

export type OperatorSubscriptionNoticeAction =
  | "renewed"
  | "suspended"
  | "resumed";
export type OperatorSubscriptionNoticeOutcome =
  | "delivered"
  | "preference_skipped"
  | "no_recipients";

export interface OperatorSubscriptionNotice {
  historyId: string;
  subscriptionId: string;
  tenantId: string;
  action: OperatorSubscriptionNoticeAction;
  productName: string;
  planName: string;
  endAt: Date | null;
}

interface ClaimedOperatorSubscriptionNotice extends OperatorSubscriptionNotice {
  attemptCount: number;
}

// ── Producer ────────────────────────────────────────────────────────────

/** The caller holds the subscription lock and owns the business transaction. */
export async function enqueueOperatorSubscriptionNotice(
  client: PoolClient,
  notice: OperatorSubscriptionNotice,
): Promise<void> {
  const inserted = await client.query(
    `insert into metering.operator_subscription_notices
       (history_id, subscription_id, tenant_id, action, product_name, plan_name, end_at)
     select h.id, h.subscription_id, h.tenant_id, h.change_type, $5, $6, $7
       from metering.subscription_histories h
      where h.id = $1 and h.subscription_id = $2 and h.tenant_id = $3
        and h.change_type = $4 and h.actor_type = 'operator'`,
    [
      notice.historyId,
      notice.subscriptionId,
      notice.tenantId,
      notice.action,
      notice.productName,
      notice.planName,
      notice.endAt,
    ],
  );
  if (inserted.rowCount !== 1) {
    throw new Error(
      "Operator subscription notice requires its matching history",
    );
  }
}

// ── Consumer ────────────────────────────────────────────────────────────

const LEASE_SECONDS = 120;

export class OperatorSubscriptionNoticeRepository {
  constructor(private readonly pool: Pool) {}

  /** Claim the earliest unfinished action per subscription, including expired leases. */
  async claim(): Promise<ClaimedOperatorSubscriptionNotice | null> {
    const result = await this.pool.query<ClaimedOperatorSubscriptionNotice>(
      `with candidate as (
         select n.history_id
           from metering.operator_subscription_notices n
          where n.outcome = 'pending' and n.available_at <= clock_timestamp()
            and not exists (
              select 1 from metering.operator_subscription_notices earlier
               where earlier.subscription_id = n.subscription_id
                 and earlier.outcome = 'pending' and earlier.position < n.position
            )
          order by n.available_at, n.position
          limit 1 for update of n skip locked
       )
       update metering.operator_subscription_notices n
          set available_at = clock_timestamp() + make_interval(secs => $1),
              attempt_count = n.attempt_count + 1
         from candidate
        where n.history_id = candidate.history_id
       returning n.history_id as "historyId", n.subscription_id as "subscriptionId",
                 n.tenant_id as "tenantId", n.action, n.product_name as "productName",
                 n.plan_name as "planName", n.end_at as "endAt", n.attempt_count as "attemptCount"`,
      [LEASE_SECONDS],
    );
    return result.rows[0] ?? null;
  }

  /** Hold the queue row lock through the inbox insert so an expired worker cannot write late. */
  async withClaim<T>(
    notice: ClaimedOperatorSubscriptionNotice,
    write: (client: Pick<PoolClient, "query">) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const current = await client.query(
        `select 1 from metering.operator_subscription_notices
          where history_id = $1 and attempt_count = $2 and outcome = 'pending'
            and available_at > clock_timestamp()
          for update`,
        [notice.historyId, notice.attemptCount],
      );
      if (current.rowCount !== 1)
        throw new Error("Operator subscription notice lease expired");
      const result = await write(client);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async complete(
    notice: ClaimedOperatorSubscriptionNotice,
    outcome: OperatorSubscriptionNoticeOutcome,
  ): Promise<boolean> {
    const result = await this.pool.query(
      `update metering.operator_subscription_notices
          set outcome = $3, completed_at = clock_timestamp()
        where history_id = $1 and attempt_count = $2 and outcome = 'pending'`,
      [notice.historyId, notice.attemptCount, outcome],
    );
    return result.rowCount === 1;
  }

  async retry(notice: ClaimedOperatorSubscriptionNotice): Promise<boolean> {
    const delaySeconds = 30 * 2 ** Math.min(notice.attemptCount - 1, 5);
    const result = await this.pool.query(
      `update metering.operator_subscription_notices
          set available_at = clock_timestamp() + make_interval(secs => $3)
        where history_id = $1 and attempt_count = $2 and outcome = 'pending'`,
      [notice.historyId, notice.attemptCount, delaySeconds],
    );
    return result.rowCount === 1;
  }
}
