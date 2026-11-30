/**
 * Atomic provider attempts backed by the shared quota pools and usage ledger.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category repository
 * @author AI-Generated
 * @date 2026-11-30
 */
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  OperationsCostError,
  operationsQuantity,
} from "../service/operations-cost.validation";
import type {
  OperationsAttemptReceipt,
  OperationsBeginInput,
  OperationsExecutionIdentity,
  OperationsReservation,
  OperationsSettleInput,
} from "../types/operations-metering.types";
import { calculateTokenCreditsMicro } from "../service/token-credit";

interface CreditRateRow {
  id: string;
  input_micro_per_1k: string;
  output_micro_per_1k: string;
  cache_write_micro_per_1k: string;
  cache_read_micro_per_1k: string;
  rerank_micro_per_candidate: string;
  parse_micro_per_page: string;
}

interface Attempt {
  id: string;
  execution_id: string;
  reporter: string;
  call_id: string;
  state: OperationsAttemptReceipt["state"];
  revision: string;
  expires_at: Date;
  account_binding_id: string;
}
interface Period {
  id: string;
  pool_id: string;
  quota_limit: string;
  quota_used: string;
  reserved: string;
  metric_unit: string | null;
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  return value;
}
const hash = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
function fail(code: string, status = 409): never {
  throw new OperationsCostError(code, status);
}

// ============================================================================
// The subject lock is shared with governance writes: no races with quota changes.
// ============================================================================
export class OperationsMeteringRepository {
  constructor(private readonly pool: Pool) {}
  async estimate(
    capability: string,
    provider: string,
    maxima: { input: bigint; output: bigint; rerank: bigint; pages: bigint },
  ) {
    const rate = (
      await this.pool.query<CreditRateRow>(
        `SELECT id,input_micro_per_1k::text,output_micro_per_1k::text,
      cache_write_micro_per_1k::text,cache_read_micro_per_1k::text,rerank_micro_per_candidate::text,parse_micro_per_page::text
      FROM metering.token_credit_rates WHERE effective_from<=now() AND (effective_to IS NULL OR effective_to>now())
        AND (model_code IS NULL OR model_code=$1) AND (provider_code IS NULL OR provider_code=$2)
      ORDER BY (model_code IS NOT NULL) DESC,(provider_code IS NOT NULL) DESC,effective_from DESC LIMIT 1`,
        [capability, provider],
      )
    ).rows[0];
    if (!rate) fail("OPS_RATE_UNCONFIGURED");
    const inputRate = [
      rate.input_micro_per_1k,
      rate.cache_write_micro_per_1k,
      rate.cache_read_micro_per_1k,
    ]
      .map(BigInt)
      .reduce((a, b) => (a > b ? a : b), 0n);
    const numerator =
      maxima.input * inputRate +
      maxima.output * BigInt(rate.output_micro_per_1k);
    const micro =
      (numerator + 999n) / 1000n +
      maxima.rerank * BigInt(rate.rerank_micro_per_candidate) +
      maxima.pages * BigInt(rate.parse_micro_per_page);
    if (micro <= 0n || micro > 9223372036854775807n)
      fail("OPS_ESTIMATE_UNAVAILABLE");
    return {
      estimate_version: rate.id,
      capability_ref: capability,
      provider_code: provider,
      bounds: [
        {
          metric: "ai.credit",
          amount: `${micro / 1000000n}.${(micro % 1000000n).toString().padStart(6, "0")}`,
        },
      ],
    };
  }
  async transaction<T>(
    resource: string,
    action: (db: PoolClient) => Promise<T>,
  ): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        resource,
      ]);
      const result = await action(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  }
  async execution(
    db: PoolClient,
    identity: OperationsExecutionIdentity,
  ): Promise<void> {
    const authority = await db.query<{ allowed: boolean }>(
      "SELECT admin.lock_operations_execution($1) allowed",
      [identity.id],
    );
    if (authority.rows[0]?.allowed !== true) fail("OPS_EXECUTION_REVOKED", 403);
    const result = await db.query(
      `SELECT e.id FROM metering.operations_executions e JOIN metering.cost_subjects c ON c.id=e.subject_id
   WHERE e.id=$1 AND e.subject_id=$2 AND e.client_id=$3 AND e.audience=$4 AND e.authz_ref=$5 AND e.expires_at>now()
   AND c.product_id=$6 AND c.environment=$7 AND c.enabled`,
      [
        identity.id,
        identity.subjectId,
        identity.clientId,
        identity.audience,
        identity.authzRef,
        identity.productId,
        identity.environment,
      ],
    );
    if (!result.rowCount) fail("OPS_EXECUTION_REVOKED", 403);
  }
  async subjectLock(
    db: PoolClient,
    identity: OperationsExecutionIdentity,
  ): Promise<void> {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `subject/${identity.productId}/${identity.environment}`,
    ]);
  }
  async command<T>(
    db: PoolClient,
    reporter: string,
    resource: string,
    key: string,
    input: unknown,
    action: () => Promise<T>,
  ): Promise<T> {
    const digest = hash(input),
      r = await db.query<{ request_hash: string; response: T }>(
        "SELECT request_hash,response FROM metering.operations_attempt_commands WHERE reporter=$1 AND resource=$2 AND idempotency_key=$3",
        [reporter, resource, key],
      );
    if (r.rows[0]) {
      if (r.rows[0].request_hash !== digest) fail("OPS_IDEMPOTENCY_CONFLICT");
      return r.rows[0].response;
    }
    const value = await action();
    await db.query(
      "INSERT INTO metering.operations_attempt_commands(reporter,resource,idempotency_key,request_hash,response) VALUES($1,$2,$3,$4,$5)",
      [reporter, resource, key, digest, JSON.stringify(value)],
    );
    return value;
  }
  async period(
    db: PoolClient,
    identity: OperationsExecutionIdentity,
    metric: string,
  ): Promise<Period> {
    const r = await db.query<{
      setting_id: string;
      revision: string;
      quota_limit: string;
      amount_scale: number;
      reset_period: string;
      effective_from: Date;
      period_epoch: Date;
      metric_unit: string | null;
    }>(
      `SELECT s.id setting_id,v.revision::text,v.quota_limit::text,v.amount_scale,v.reset_period,v.effective_from,
   (SELECT min(h.effective_from) FROM metering.operations_quota_versions h
    WHERE h.setting_id=s.id AND h.superseded_at IS NULL AND h.effective_from<=now() AND h.reset_period=v.reset_period
    AND h.revision>COALESCE((SELECT max(d.revision) FROM metering.operations_quota_versions d WHERE d.setting_id=s.id AND d.superseded_at IS NULL AND d.effective_from<=now() AND d.reset_period<>v.reset_period),0)) period_epoch,
   COALESCE(pm.metric_unit,pp.metric_unit) metric_unit
   FROM metering.operations_quota_settings s JOIN LATERAL(SELECT * FROM metering.operations_quota_versions v WHERE v.setting_id=s.id AND v.effective_from<=now() AND v.superseded_at IS NULL ORDER BY effective_from DESC,revision DESC LIMIT 1)v ON true
   LEFT JOIN product.platform_metrics pm ON pm.metric_key=s.metric_key AND pm.kind='counter' AND pm.status='active'
   LEFT JOIN product.product_metrics pp ON pp.product_id=$3 AND pp.metric_key=s.metric_key AND pp.merge_strategy='pool' AND pp.cost_class='cost_bearing'
   WHERE s.subject_id=$1 AND s.metric_key=$2 AND (pm.metric_key IS NOT NULL OR pp.metric_key IS NOT NULL)`,
      [identity.subjectId, metric, identity.productId],
    );
    const config = r.rows[0];
    if (!config) fail("OPS_QUOTA_UNCONFIGURED");
    const instant = (
      await db.query<{ now: Date }>("SELECT transaction_timestamp() now")
    ).rows[0]!.now;
    let start = config.effective_from,
      end: Date | null = null;
    if (config.reset_period === "day") {
      start = new Date(
        Date.UTC(
          instant.getUTCFullYear(),
          instant.getUTCMonth(),
          instant.getUTCDate(),
        ),
      );
      end = new Date(start.getTime() + 86400000);
    } else if (config.reset_period === "month") {
      start = new Date(
        Date.UTC(instant.getUTCFullYear(), instant.getUTCMonth(), 1),
      );
      end = new Date(
        Date.UTC(instant.getUTCFullYear(), instant.getUTCMonth() + 1, 1),
      );
    }
    // Same-period edits preserve consumption; a period-type transition starts a new epoch.
    else start = config.period_epoch;
    if (start < config.period_epoch) start = config.period_epoch;
    let period = (
      await db.query<{ id: string; pool_id: string }>(
        "SELECT id,pool_id FROM metering.operations_quota_periods WHERE setting_id=$1 AND period_start=$2 FOR UPDATE",
        [config.setting_id, start],
      )
    ).rows[0];
    if (!period) {
      const pool = (
        await db.query<{ id: string }>(
          `INSERT INTO metering.quota_pools(workspace_id,product_id,cost_subject_id,amount_scale,metric_key,quota_limit,pool_source,reset_period,period_anchor,current_period_start,effective_at,expires_at) VALUES(NULL,$1,$2,$3,$4,$5,'operations_config',$6,$7,$7,$8,$9) RETURNING id`,
          [
            identity.productId,
            identity.subjectId,
            config.amount_scale,
            metric,
            config.quota_limit,
            config.reset_period,
            start,
            config.effective_from,
            end,
          ],
        )
      ).rows[0]!;
      period = (
        await db.query<{ id: string; pool_id: string }>(
          "INSERT INTO metering.operations_quota_periods(setting_id,pool_id,period_start,period_end,config_revision) VALUES($1,$2,$3,$4,$5) RETURNING id,pool_id",
          [config.setting_id, pool.id, start, end, config.revision],
        )
      ).rows[0]!;
    } else {
      await db.query(
        "UPDATE metering.quota_pools SET quota_limit=$2,updated_at=now() WHERE id=$1",
        [period.pool_id, config.quota_limit],
      );
      await db.query(
        "UPDATE metering.operations_quota_periods SET config_revision=$2 WHERE id=$1",
        [period.id, config.revision],
      );
    }
    const view = (
      await db.query<Period>(
        "SELECT p.id,p.pool_id,p.reserved::text,q.quota_limit::text,q.quota_used::text FROM metering.operations_quota_periods p JOIN metering.quota_pools q ON q.id=p.pool_id WHERE p.id=$1 FOR UPDATE OF p,q",
        [period.id],
      )
    ).rows[0]!;
    return { ...view, metric_unit: config.metric_unit };
  }
  async begin(
    db: PoolClient,
    identity: OperationsExecutionIdentity,
    reporter: string,
    input: OperationsBeginInput,
  ): Promise<OperationsReservation> {
    await this.execution(db, identity);
    await this.subjectLock(db, identity);
    const boundCall = (
      await db.query<{ call_id: string }>(
        "SELECT call_id FROM metering.operations_executions WHERE id=$1",
        [identity.id],
      )
    ).rows[0];
    if (boundCall?.call_id !== input.call_id) fail("OPS_POLICY_DENIED", 403);
    let rate: CreditRateRow | null = null;
    if (reporter === "atlas") {
      if (
        !/^[0-9a-f-]{36}$/i.test(input.estimate_version) ||
        input.bounds.length !== 1 ||
        input.bounds[0]?.metric !== "ai.credit"
      )
        fail("OPS_RATE_UNCONFIGURED");
      rate =
        (
          await db.query<CreditRateRow>(
            `SELECT id,input_micro_per_1k::text,output_micro_per_1k::text,cache_write_micro_per_1k::text,cache_read_micro_per_1k::text,rerank_micro_per_candidate::text,parse_micro_per_page::text FROM metering.token_credit_rates WHERE id=$1 AND id=(
              SELECT id FROM metering.token_credit_rates WHERE effective_from<=now() AND (effective_to IS NULL OR effective_to>now())
              AND (model_code IS NULL OR model_code=$2) AND (provider_code IS NULL OR provider_code=$3)
              ORDER BY (model_code IS NOT NULL) DESC,(provider_code IS NOT NULL) DESC,effective_from DESC LIMIT 1)`,
            [
              input.estimate_version,
              input.capability_ref,
              input.provider_code ?? null,
            ],
          )
        ).rows[0] ?? null;
      if (!rate) fail("OPS_RATE_UNCONFIGURED");
    }
    const existing = await db.query<{ snapshot: OperationsReservation }>(
      "SELECT v.snapshot FROM metering.operations_attempts a JOIN metering.operations_attempt_events v ON v.attempt_id=a.id AND v.revision=1 WHERE a.execution_id=$1 AND a.reporter=$2 AND a.call_id=$3 AND a.attempt_index=$4",
      [identity.id, reporter, input.call_id, input.attempt_index],
    );
    if (existing.rowCount) fail("OPS_IDEMPOTENCY_CONFLICT");
    const binding = (
      await db.query<{ id: string }>(
        "SELECT b.id FROM metering.cost_subject_account_bindings b JOIN metering.cost_accounts a ON a.id=b.account_id WHERE b.subject_id=$1 AND a.enabled AND b.effective_from<=now() AND (b.effective_to IS NULL OR b.effective_to>now())",
        [identity.subjectId],
      )
    ).rows[0];
    if (!binding) fail("OPS_SUBJECT_NOT_READY");
    const plans: {
      metric: string;
      amount: bigint;
      period: Period | null;
      unit: string;
      policy: "observe" | "hard";
      original: string;
    }[] = [];
    for (const bound of [...input.bounds].sort((a, b) =>
      a.metric.localeCompare(b.metric),
    )) {
      const metric = (
        await db.query<{
          quota_policy: "observe" | "hard";
          metric_unit: string;
          provider_audience: string | null;
          kind: string | null;
          status: string;
        }>(
          `SELECT quota_policy,metric_unit,provider_audience,kind,status FROM product.platform_metrics
         WHERE metric_key=$1`,
          [bound.metric],
        )
      ).rows[0];
      if (metric && (metric.status !== "active" || metric.kind !== "counter"))
        fail("OPS_METRIC_INVALID", 400);
      if (metric?.provider_audience && metric.provider_audience !== reporter)
        fail("OPS_POLICY_DENIED", 403);
      const amount = operationsQuantity(bound.amount, bound.metric);
      const period =
        metric?.quota_policy === "observe"
          ? null
          : await this.period(db, identity, bound.metric);
      const unit = metric ? metric.metric_unit : period?.metric_unit;
      if (!unit) fail("OPS_METRIC_INVALID", 400);
      if (
        period &&
        BigInt(period.quota_used) + BigInt(period.reserved) + amount >
          BigInt(period.quota_limit)
      )
        fail("OPS_QUOTA_EXHAUSTED");
      plans.push({
        metric: bound.metric,
        amount,
        period,
        unit,
        policy: metric?.quota_policy ?? "hard",
        original: bound.amount,
      });
    }
    const attempt = (
      await db.query<Attempt>(
        "INSERT INTO metering.operations_attempts(execution_id,reporter,call_id,attempt_index,capability_ref,estimate_version,account_binding_id) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *,revision::text",
        [
          identity.id,
          reporter,
          input.call_id,
          input.attempt_index,
          input.capability_ref,
          input.estimate_version,
          binding.id,
        ],
      )
    ).rows[0]!;
    if (rate)
      await db.query(
        "INSERT INTO metering.operations_attempt_rates(attempt_id,rate_id,snapshot) VALUES($1,$2,$3)",
        [attempt.id, rate.id, JSON.stringify(rate)],
      );
    for (const plan of plans) {
      if (plan.period)
        await db.query(
          "UPDATE metering.operations_quota_periods SET reserved=reserved+$2 WHERE id=$1",
          [plan.period.id, plan.amount.toString()],
        );
      await db.query(
        "INSERT INTO metering.operations_attempt_items(attempt_id,period_id,metric_key,authorized_max,metric_unit,quota_policy) VALUES($1,$2,$3,$4,$5,$6)",
        [
          attempt.id,
          plan.period?.id ?? null,
          plan.metric,
          plan.amount.toString(),
          plan.unit,
          plan.policy,
        ],
      );
    }
    const result: OperationsReservation = {
      reservation_id: attempt.id,
      state: "held",
      period_id: plans.find((p) => p.period)?.period?.id ?? null,
      revision: "1",
      expires_at: attempt.expires_at.toISOString(),
      account_binding_id: binding.id,
      rate_version_ids: rate ? [rate.id] : [],
      items: plans.map((p) => ({
        metric: p.metric,
        authorized_max: p.original,
        reserved: p.period ? p.original : "0",
      })),
    };
    await this.event(db, attempt.id, "1", "begin", result);
    return result;
  }
  async attempt(
    db: PoolClient,
    id: string,
    reporter: string,
  ): Promise<Attempt> {
    const row = (
      await db.query<Attempt>(
        "SELECT *,revision::text FROM metering.operations_attempts WHERE id=$1 AND reporter=$2 FOR UPDATE",
        [id, reporter],
      )
    ).rows[0];
    if (!row) fail("OPS_RESOURCE_NOT_FOUND", 404);
    return row;
  }
  async event(
    db: PoolClient,
    id: string,
    revision: string,
    action: string,
    snapshot: unknown,
  ): Promise<void> {
    await db.query(
      "INSERT INTO metering.operations_attempt_events(attempt_id,revision,action,snapshot) VALUES($1,$2,$3,$4)",
      [id, revision, action, JSON.stringify(snapshot)],
    );
  }
  async receipt(
    db: PoolClient,
    a: Attempt,
    replayed = false,
  ): Promise<OperationsAttemptReceipt> {
    const fact = (
      await db.query<{ source_event_id: string }>(
        "SELECT source_event_id FROM metering.operations_attempt_facts WHERE attempt_id=$1",
        [a.id],
      )
    ).rows[0];
    const overage = (
      await db.query(
        `SELECT p.id FROM metering.operations_attempt_items i
        JOIN metering.operations_quota_periods p ON p.id=i.period_id JOIN metering.quota_pools q ON q.id=p.pool_id
        LEFT JOIN metering.operations_settlements s ON s.attempt_id=i.attempt_id AND s.metric_key=i.metric_key
        LEFT JOIN metering.usage_events u ON u.id=s.usage_event_id AND u.created_at=s.usage_event_created_at
        WHERE i.attempt_id=$1 AND (q.quota_used>q.quota_limit OR u.total_amount>i.authorized_max)`,
        [a.id],
      )
    ).rowCount;
    const settledStatus = (
      await db.query<{ quota_status: "settled" | "overage" }>(
        "SELECT snapshot->>'quota_status' quota_status FROM metering.operations_attempt_events WHERE attempt_id=$1 AND action IN ('settle','billing_resolution') AND snapshot->>'state'='settled' ORDER BY revision DESC LIMIT 1",
        [a.id],
      )
    ).rows[0]?.quota_status;
    const confirmed = (
      await db.query(
        "SELECT id FROM metering.operations_cost_entries WHERE attempt_id=$1 LIMIT 1",
        [a.id],
      )
    ).rowCount;
    return {
      receipt_id: a.id,
      reservation_id: a.id,
      source_event_id: fact?.source_event_id ?? null,
      state: a.state,
      fact_recorded: !!fact,
      quota_status:
        a.state === "released"
          ? "released"
          : a.state === "settled"
            ? (settledStatus ?? (overage ? "overage" : "settled"))
            : a.state === "unknown"
              ? "pending"
              : "reserved",
      cost_status: confirmed ? "confirmed" : "pending",
      replayed,
      revision: a.revision,
    };
  }
  async dispatch(
    db: PoolClient,
    a: Attempt,
    revision: string,
  ): Promise<{
    reservation_id: string;
    state: "dispatched";
    revision: string;
    dispatched_at: string;
  }> {
    if (a.revision !== revision) fail("OPS_REVISION_MISMATCH", 412);
    if (a.state !== "held" || a.expires_at <= new Date())
      fail("OPS_RESERVATION_FINAL");
    const row = (
      await db.query<Attempt & { dispatched_at: Date }>(
        "UPDATE metering.operations_attempts SET state='dispatched',revision=revision+1,dispatched_at=clock_timestamp() WHERE id=$1 RETURNING *,revision::text",
        [a.id],
      )
    ).rows[0]!;
    const result = {
      reservation_id: a.id,
      state: "dispatched" as const,
      revision: row.revision,
      dispatched_at: row.dispatched_at.toISOString(),
    };
    await db.query(
      "INSERT INTO metering.operations_dispatch_outbox(attempt_id,payload) VALUES($1,$2)",
      [a.id, JSON.stringify(result)],
    );
    await this.event(db, a.id, row.revision, "dispatch", result);
    return result;
  }
  async release(
    db: PoolClient,
    a: Attempt,
    revision: string,
    reason: string,
  ): Promise<OperationsAttemptReceipt> {
    if (a.revision !== revision) fail("OPS_REVISION_MISMATCH", 412);
    if (a.state !== "held")
      fail(
        a.state === "unknown" || a.state === "dispatched"
          ? "OPS_OUTCOME_UNRESOLVED"
          : "OPS_RESERVATION_FINAL",
      );
    await db.query(
      "UPDATE metering.operations_quota_periods p SET reserved=p.reserved-i.authorized_max FROM metering.operations_attempt_items i WHERE i.attempt_id=$1 AND i.period_id=p.id",
      [a.id],
    );
    const next = (
      await db.query<Attempt>(
        "UPDATE metering.operations_attempts SET state='released',revision=revision+1 WHERE id=$1 RETURNING *,revision::text",
        [a.id],
      )
    ).rows[0]!;
    const result = await this.receipt(db, next);
    await this.event(db, a.id, next.revision, "release", { ...result, reason });
    return result;
  }

  async expireHeld(db: PoolClient, limit: number): Promise<number> {
    // SKIP LOCKED permits multiple replicas; dispatch and expiry serialize on the attempt row.
    const rows = (
      await db.query<Attempt>(
        "SELECT *,revision::text FROM metering.operations_attempts WHERE state='held' AND expires_at<=clock_timestamp() ORDER BY expires_at,id LIMIT $1 FOR UPDATE SKIP LOCKED",
        [limit],
      )
    ).rows;
    for (const row of rows)
      await this.release(
        db,
        row,
        row.revision,
        "Reservation expired before dispatch",
      );
    return rows.length;
  }

  // ==========================================================================
  // Final facts go into the same usage_events/usage_event_pools as tenant usage.
  // ==========================================================================
  async settle(
    db: PoolClient,
    a: Attempt,
    input: OperationsSettleInput,
    resolution?: "charged" | "not_charged",
  ): Promise<OperationsAttemptReceipt> {
    const old = (
      await db.query<{ fact_hash: string; attempt_id: string }>(
        "SELECT fact_hash,attempt_id FROM metering.operations_attempt_facts WHERE source_event_id=$1 OR attempt_id=$2",
        [input.source_event_id, a.id],
      )
    ).rows[0];
    const digest = hash(input);
    if (old) {
      if (old.fact_hash !== digest || old.attempt_id !== a.id)
        fail("OPS_FACT_CONFLICT");
      if (!resolution) return this.receipt(db, a, true);
    }
    if (resolution ? a.state !== "unknown" : a.state !== "dispatched")
      fail("OPS_RESERVATION_FINAL");
    const charges = await this.charges(db, a, input);
    // Lock only concrete pools; observation-only items have no quota period.
    await db.query(
      `SELECT p.id FROM metering.operations_attempt_items i
      JOIN metering.operations_quota_periods p ON p.id=i.period_id JOIN metering.quota_pools q ON q.id=p.pool_id
      WHERE i.attempt_id=$1 ORDER BY i.metric_key FOR UPDATE OF p,q`,
      [a.id],
    );
    const items = (
      await db.query<{
        metric_key: string;
        authorized_max: string;
        period_id: string | null;
        pool_id: string | null;
        product_id: string;
        cost_subject_id: string;
        amount_scale: number;
      }>(
        `SELECT i.metric_key,i.authorized_max::text,i.period_id,p.pool_id,c.product_id,c.id cost_subject_id,
         COALESCE(q.amount_scale,0) amount_scale FROM metering.operations_attempt_items i
         JOIN metering.operations_attempts a ON a.id=i.attempt_id JOIN metering.operations_executions e ON e.id=a.execution_id
         JOIN metering.cost_subjects c ON c.id=e.subject_id
         LEFT JOIN metering.operations_quota_periods p ON p.id=i.period_id LEFT JOIN metering.quota_pools q ON q.id=p.pool_id
         WHERE i.attempt_id=$1 ORDER BY i.metric_key`,
        [a.id],
      )
    ).rows;
    if (
      items.length !== charges.length ||
      items.some((i) => !charges.some((m) => m.metric === i.metric_key))
    )
      fail("OPS_METRIC_INVALID", 400);
    if (!old)
      await db.query(
        "INSERT INTO metering.operations_attempt_facts(source_event_id,attempt_id,fact_hash,fact,occurred_at) VALUES($1,$2,$3,$4,$5)",
        [
          input.source_event_id,
          a.id,
          digest,
          JSON.stringify(input),
          input.occurred_at,
        ],
      );
    const billingStatus = resolution ?? input.billing_status;
    if (billingStatus !== "unknown") {
      for (const item of items) {
        const measured = charges.find((m) => m.metric === item.metric_key)!;
        const amount =
          billingStatus === "not_charged"
            ? 0n
            : operationsQuantity(measured.amount, measured.metric);
        if (item.period_id)
          await db.query(
            "UPDATE metering.operations_quota_periods SET reserved=reserved-$2 WHERE id=$1",
            [item.period_id, item.authorized_max],
          );
        if (item.pool_id)
          await db.query(
            "UPDATE metering.quota_pools SET quota_used=quota_used+$2,updated_at=now() WHERE id=$1",
            [item.pool_id, amount.toString()],
          );
        const event = (
          await db.query<{ id: string; created_at: string }>(
            `INSERT INTO metering.usage_events(workspace_id,product_id,cost_subject_id,amount_scale,metric_key,total_amount,requested_amount,request_id) VALUES(NULL,$1,$2,$3,$4,$5,$5,$6) RETURNING id,created_at::text`,
            [
              item.product_id,
              item.cost_subject_id,
              item.amount_scale,
              item.metric_key,
              amount.toString(),
              a.call_id,
            ],
          )
        ).rows[0]!;
        if (item.pool_id)
          await db.query(
            "INSERT INTO metering.usage_event_pools(event_id,event_created_at,quota_pool_id,took) VALUES($1,$2,$3,$4)",
            [event.id, event.created_at, item.pool_id, amount.toString()],
          );
        await db.query(
          "INSERT INTO metering.operations_settlements(attempt_id,metric_key,usage_event_id,usage_event_created_at) VALUES($1,$2,$3,$4)",
          [a.id, item.metric_key, event.id, event.created_at],
        );
      }
    }
    const state = billingStatus === "unknown" ? "unknown" : "settled";
    const next = (
      await db.query<Attempt>(
        "UPDATE metering.operations_attempts SET state=$2,revision=revision+1 WHERE id=$1 RETURNING *,revision::text",
        [a.id, state],
      )
    ).rows[0]!;
    const result = await this.receipt(db, next);
    await this.event(
      db,
      a.id,
      next.revision,
      resolution ? "billing_resolution" : "settle",
      result,
    );
    return result;
  }

  private async charges(
    db: PoolClient,
    a: Attempt,
    input: OperationsSettleInput,
  ) {
    if (a.reporter !== "atlas") {
      const items = (
        await db.query<{ metric_key: string; metric_unit: string | null }>(
          "SELECT metric_key,metric_unit FROM metering.operations_attempt_items WHERE attempt_id=$1",
          [a.id],
        )
      ).rows;
      if (
        input.measurements.some(
          (m) =>
            !items.some(
              (i) => i.metric_key === m.metric && i.metric_unit === m.unit,
            ),
        )
      )
        fail("OPS_METRIC_INVALID", 400);
      return input.measurements;
    }
    const snapshot = (
      await db.query<{ snapshot: CreditRateRow }>(
        "SELECT snapshot FROM metering.operations_attempt_rates WHERE attempt_id=$1",
        [a.id],
      )
    ).rows[0]?.snapshot;
    if (!snapshot) fail("OPS_RATE_UNCONFIGURED");
    const required = [
      "tokens.input",
      "tokens.output",
      "tokens.cache_write",
      "tokens.cache_read",
    ];
    const optional = ["rerank_candidates", "parse_pages"];
    if (
      required.some((k) => !input.measurements.some((m) => m.metric === k)) ||
      input.measurements.some(
        (m) => ![...required, ...optional].includes(m.metric),
      )
    )
      fail("OPS_METRIC_INVALID", 400);
    for (const measurement of input.measurements) {
      const expected = measurement.metric.startsWith("tokens.")
        ? "token"
        : measurement.metric === "parse_pages"
          ? "page"
          : "candidate";
      if (measurement.unit !== expected) fail("OPS_METRIC_INVALID", 400);
    }
    const amount = (metric: string) =>
      BigInt(
        input.measurements.find((m) => m.metric === metric)?.amount ?? "0",
      );
    const micro = calculateTokenCreditsMicro(
      {
        input: amount("tokens.input"),
        output: amount("tokens.output"),
        cacheWrite: amount("tokens.cache_write"),
        cacheRead: amount("tokens.cache_read"),
      },
      {
        inputMicroPer1k: BigInt(snapshot.input_micro_per_1k),
        outputMicroPer1k: BigInt(snapshot.output_micro_per_1k),
        cacheWriteMicroPer1k: BigInt(snapshot.cache_write_micro_per_1k),
        cacheReadMicroPer1k: BigInt(snapshot.cache_read_micro_per_1k),
        rerankMicroPerCandidate: BigInt(snapshot.rerank_micro_per_candidate),
        parseMicroPerPage: BigInt(snapshot.parse_micro_per_page),
      },
      {
        rerankCandidates: amount("rerank_candidates"),
        parsePages: amount("parse_pages"),
      },
    );
    return [
      {
        metric: "ai.credit",
        amount: `${micro / 1000000n}.${(micro % 1000000n).toString().padStart(6, "0")}`,
        unit: "credit",
      },
    ];
  }

  async appendCostFact(
    db: PoolClient,
    a: Attempt,
    input: {
      source_event_id: string;
      kind: string;
      billing_status: "charged" | "not_charged";
      receipt_ref: string;
      currency: string;
      amount: string;
      occurred_at: string;
      adjusts_entry_id: string | null;
    },
  ) {
    const prior = (
      await db.query<{ id: string; evidence_hash: string; attempt_id: string }>(
        "SELECT id,evidence_hash,attempt_id FROM metering.operations_cost_entries WHERE source_event_id=$1",
        [input.source_event_id],
      )
    ).rows[0];
    const digest = hash(input);
    if (prior) {
      if (prior.evidence_hash !== digest || prior.attempt_id !== a.id)
        fail("OPS_FACT_CONFLICT");
      return {
        cost_entry_id: prior.id,
        receipt: await this.receipt(db, a, true),
      };
    }
    const evidence = (
      await db.query<{ amount: string }>(
        `SELECT amount::text FROM metering.operations_cost_evidence WHERE receipt_ref=$1 AND attempt_id=$2 AND reporter=$3 AND billing_status=$4 AND currency=$5 AND amount=$6::numeric`,
        [
          input.receipt_ref,
          a.id,
          a.reporter,
          input.billing_status,
          input.currency,
          input.amount,
        ],
      )
    ).rows[0];
    if (!evidence) fail("OPS_COST_EVIDENCE_UNVERIFIED");
    let current = a;
    if (input.kind === "billing_resolution") {
      const fact = (
        await db.query<{ fact: OperationsSettleInput }>(
          "SELECT fact FROM metering.operations_attempt_facts WHERE attempt_id=$1",
          [a.id],
        )
      ).rows[0];
      if (!fact || a.state !== "unknown") fail("OPS_RESERVATION_FINAL");
      await this.settle(db, a, fact.fact, input.billing_status);
      current = await this.attempt(db, a.id, a.reporter);
    } else if (a.state !== "settled") fail("OPS_OUTCOME_UNRESOLVED");
    const latest = (
      await db.query<{ id: string; currency: string; amount: string }>(
        "SELECT id,currency,amount::text FROM metering.operations_cost_entries WHERE attempt_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1",
        [a.id],
      )
    ).rows[0];
    if (input.kind === "supplier_adjustment") {
      if (
        !latest ||
        latest.id !== input.adjusts_entry_id ||
        latest.currency !== input.currency
      )
        fail("OPS_FACT_CONFLICT");
    } else if (latest || input.adjusts_entry_id !== null)
      fail("OPS_FACT_CONFLICT");
    const result = (
      await db.query<{ id: string }>(
        `INSERT INTO metering.operations_cost_entries(attempt_id,source_event_id,kind,currency,amount,signed_delta,adjusts_entry_id,receipt_ref,evidence_hash,occurred_at) VALUES($1,$2,$3,$4,$5::numeric,$5::numeric-$6::numeric,$7,$8,$9,$10) RETURNING id`,
        [
          a.id,
          input.source_event_id,
          input.kind,
          input.currency,
          input.amount,
          latest?.amount ?? "0",
          input.adjusts_entry_id,
          input.receipt_ref,
          digest,
          input.occurred_at,
        ],
      )
    ).rows[0]!;
    return {
      cost_entry_id: result.id,
      receipt: await this.receipt(db, current),
    };
  }
}
