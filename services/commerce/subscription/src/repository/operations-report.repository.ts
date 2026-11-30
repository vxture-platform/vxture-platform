/**
 * Read projections preserve historical responsibility and separate credit from money.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category repository
 * @author AI-Generated
 * @date 2026-11-30
 */
import type { Pool } from "pg";
import { OperationsCostError } from "../service/operations-cost.validation";
import type { OperationsCostGroup } from "../types/operations-cost.types";

export class OperationsReportRepository {
  constructor(private readonly pool: Pool) {}
  async product(id: string): Promise<void> {
    if (
      !(
        await this.pool.query(
          "SELECT id FROM product.products WHERE id=$1 AND layer IN ('L2','L3') AND deleted_at IS NULL",
          [id],
        )
      ).rowCount
    )
      throw new OperationsCostError("OPS_RESOURCE_NOT_FOUND", 404);
  }
  async account(id: string): Promise<void> {
    if (
      !(
        await this.pool.query(
          "SELECT id FROM metering.cost_accounts WHERE id=$1",
          [id],
        )
      ).rowCount
    )
      throw new OperationsCostError("OPS_RESOURCE_NOT_FOUND", 404);
  }

  // ==========================================================================
  // Independent point streams prevent measurement joins multiplying money.
  // ==========================================================================
  async costs(
    scope: {
      productId?: string;
      environment?: string;
      accountId?: string;
      taskId?: string;
    },
    from: string,
    to: string,
    group: string,
  ): Promise<OperationsCostGroup[]> {
    const bucket = {
      day: "to_char(t.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD')",
      month: "to_char(t.occurred_at AT TIME ZONE 'UTC','YYYY-MM')",
      provider: "t.reporter",
      metric: "t.metric",
      product: "t.product_id::text",
      environment: "t.environment",
    }[group];
    if (!bucket)
      throw new OperationsCostError("OPS_REQUEST_INVALID", 400, "group_by");
    const accountReport = !scope.productId;
    const result = await this.pool.query<
      Omit<OperationsCostGroup, "snapshot_at"> & { snapshot_at: Date }
    >(
      `WITH scope AS (
        SELECT a.id,a.reporter,a.state,a.created_at,c.product_id,c.environment,
          f.fact,f.occurred_at fact_at,f.created_at fact_recorded_at,
          (SELECT CASE WHEN count(*)=1 THEN min(i.metric_key) ELSE 'mixed' END
            FROM metering.operations_attempt_items i WHERE i.attempt_id=a.id) metric
        FROM metering.operations_attempts a
        JOIN metering.operations_executions e ON e.id=a.execution_id
        JOIN metering.cost_subjects c ON c.id=e.subject_id
        JOIN metering.cost_subject_account_bindings b ON b.id=a.account_binding_id
        LEFT JOIN metering.operations_attempt_facts f ON f.attempt_id=a.id
        WHERE ($1::uuid IS NULL OR c.product_id=$1) AND ($2::text IS NULL OR c.environment=$2)
          AND ($3::uuid IS NULL OR b.account_id=$3) AND ($4::text IS NULL OR e.task_id=$4)
      ), points AS (
        SELECT s.fact_at occurred_at,s.fact_recorded_at recorded_at,s.product_id,s.environment,s.reporter,
          m->>'metric' metric,m->>'unit' unit,(m->>'amount')::numeric raw,
          0::numeric credits,NULL::text currency,NULL::numeric money,0::integer pending
        FROM scope s CROSS JOIN LATERAL jsonb_array_elements(COALESCE(s.fact->'measurements','[]'::jsonb)) m
        WHERE s.fact_at>=$5::timestamptz AND s.fact_at<$6::timestamptz
        UNION ALL
        SELECT s.fact_at,u.created_at,s.product_id,s.environment,s.reporter,
          x.metric_key,NULL,NULL,CASE WHEN x.metric_key='ai.credit'
            THEN u.total_amount::numeric*power(10::numeric,6-u.amount_scale) ELSE 0 END,NULL,NULL,0
        FROM scope s JOIN metering.operations_settlements x ON x.attempt_id=s.id
        JOIN metering.usage_events u ON u.id=x.usage_event_id AND u.created_at=x.usage_event_created_at
        WHERE s.fact_at>=$5::timestamptz AND s.fact_at<$6::timestamptz
        UNION ALL
        SELECT k.occurred_at,k.created_at,s.product_id,s.environment,s.reporter,s.metric,
          NULL,NULL,0,k.currency,k.signed_delta,0
        FROM scope s JOIN metering.operations_cost_entries k ON k.attempt_id=s.id
        WHERE k.occurred_at>=$5::timestamptz AND k.occurred_at<$6::timestamptz
        UNION ALL
        SELECT COALESCE(s.fact_at,s.created_at),COALESCE(s.fact_recorded_at,s.created_at),
          s.product_id,s.environment,s.reporter,s.metric,NULL,NULL,0,NULL,NULL,1
        FROM scope s WHERE s.state IN ('dispatched','unknown','settled')
          AND COALESCE(s.fact_at,s.created_at)>=$5::timestamptz AND COALESCE(s.fact_at,s.created_at)<$6::timestamptz
          AND NOT EXISTS(SELECT 1 FROM metering.operations_cost_entries k WHERE k.attempt_id=s.id)
      ), keyed AS (
        SELECT ${bucket} key,${accountReport ? "t.product_id" : "NULL::uuid"} product_id,
          ${accountReport ? "t.environment" : "NULL::text"} environment,
          t.unit,t.raw,t.credits,t.recorded_at,t.currency,t.money,t.pending FROM points t
      ), quantities AS (
        SELECT key,product_id,environment,
          CASE WHEN count(DISTINCT unit)=1 THEN min(unit) END unit,
          CASE WHEN count(DISTINCT unit)=1 THEN sum(raw)::text END raw_amount,
          trunc(sum(credits))::text credits_micro,max(recorded_at) snapshot_at
        FROM (SELECT key,product_id,environment,unit,raw,credits,recorded_at FROM keyed) q
        GROUP BY key,product_id,environment
      ), money AS (
        SELECT key,product_id,environment,currency,sum(money)::text confirmed,sum(pending)::text pending_count
        FROM (SELECT key,product_id,environment,currency,money,pending FROM keyed) k
        WHERE money IS NOT NULL OR pending>0 GROUP BY key,product_id,environment,currency
      ) SELECT q.key,q.unit,q.raw_amount,q.credits_micro,q.snapshot_at
        ${accountReport ? ",q.product_id,q.environment" : ""},
        COALESCE((SELECT jsonb_agg(jsonb_build_object('currency',m.currency,'estimated',NULL,
          'confirmed',m.confirmed,'pending_count',m.pending_count) ORDER BY m.currency NULLS LAST)
          FROM money m WHERE m.key=q.key AND m.product_id IS NOT DISTINCT FROM q.product_id
            AND m.environment IS NOT DISTINCT FROM q.environment),'[]'::jsonb) amounts
      FROM quantities q ORDER BY q.key,q.product_id,q.environment LIMIT 10001`,
      [
        scope.productId ?? null,
        scope.environment ?? null,
        scope.accountId ?? null,
        scope.taskId ?? null,
        from,
        to,
      ],
    );
    return result.rows.map((row) => ({
      ...row,
      snapshot_at: row.snapshot_at.toISOString(),
    }));
  }
  async usage(
    productId: string,
    environment: string,
    from: string,
    to: string,
    filters: { task_id?: string; provider?: string; metric?: string },
  ) {
    return (
      await this.pool.query<{
        source_event_id: string | null;
        reservation_id: string;
        provider_request_id: string | null;
        execution_id: string;
        task_id: string;
        run_id: string;
        call_id: string;
        attempt_index: number;
        reporter: string;
        subject_id: string;
        product_id: string;
        environment: string;
        occurred_at: Date;
        measurements: unknown;
        quota_status: string;
        cost_status: string;
        account_binding_id: string;
      }>(
        `SELECT a.id reservation_id,f.fact->>'provider_request_id' provider_request_id,f.source_event_id,e.id execution_id,e.task_id,e.run_id,e.call_id,a.attempt_index,a.reporter,e.subject_id,c.product_id,c.environment,
      COALESCE(f.occurred_at,a.created_at) occurred_at,COALESCE(f.fact->'measurements','[]'::jsonb) measurements,
      COALESCE(v.snapshot->>'quota_status',CASE a.state WHEN 'released' THEN 'released' WHEN 'unknown' THEN 'pending' ELSE 'reserved' END) quota_status,
      CASE WHEN EXISTS(SELECT 1 FROM metering.operations_cost_entries k WHERE k.attempt_id=a.id) THEN 'confirmed' ELSE 'pending' END cost_status,
      a.account_binding_id
      FROM metering.operations_attempts a JOIN metering.operations_executions e ON e.id=a.execution_id
      JOIN metering.cost_subjects c ON c.id=e.subject_id LEFT JOIN metering.operations_attempt_facts f ON f.attempt_id=a.id
      LEFT JOIN LATERAL(SELECT snapshot FROM metering.operations_attempt_events WHERE attempt_id=a.id ORDER BY revision DESC LIMIT 1) v ON true
      WHERE c.product_id=$1 AND c.environment=$2 AND COALESCE(f.occurred_at,a.created_at)>=$3::timestamptz AND COALESCE(f.occurred_at,a.created_at)<$4::timestamptz
      AND ($5::text IS NULL OR e.task_id=$5) AND ($6::text IS NULL OR a.reporter=$6)
      AND ($7::text IS NULL OR EXISTS(SELECT 1 FROM metering.operations_attempt_items i WHERE i.attempt_id=a.id AND i.metric_key=$7)
        OR EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(f.fact->'measurements','[]'::jsonb)) m WHERE m->>'metric'=$7))
      ORDER BY COALESCE(f.occurred_at,a.created_at),a.id LIMIT 10001`,
        [
          productId,
          environment,
          from,
          to,
          filters.task_id ?? null,
          filters.provider ?? null,
          filters.metric ?? null,
        ],
      )
    ).rows.map((row) => ({
      ...row,
      occurred_at: row.occurred_at.toISOString(),
    }));
  }
  async report(
    productId: string,
    environment: string,
    kind: "usage" | "costs",
    from: string,
    to: string,
    group: string,
  ) {
    // The expression is selected from a closed map; request text never becomes SQL.
    const bucket =
      group === "day"
        ? "to_char(date_trunc('day',t.occurred_at AT TIME ZONE 'UTC'),'YYYY-MM-DD')"
        : group === "month"
          ? "to_char(date_trunc('month',t.occurred_at AT TIME ZONE 'UTC'),'YYYY-MM')"
          : group === "provider"
            ? "t.provider"
            : "t.metric";
    const facts =
      kind === "usage"
        ? `
      SELECT f.occurred_at,a.reporter provider,u.metric_key metric,u.amount_scale,
      u.total_amount::numeric amount,NULL::text currency,b.account_id,
      0::integer pending,1::integer confirmed
      FROM metering.usage_events u JOIN metering.operations_settlements s ON s.usage_event_id=u.id AND s.usage_event_created_at=u.created_at
      JOIN metering.operations_attempts a ON a.id=s.attempt_id
      JOIN metering.operations_attempt_facts f ON f.attempt_id=a.id
      JOIN metering.operations_executions e ON e.id=a.execution_id
      JOIN metering.cost_subjects c ON c.id=e.subject_id
      JOIN metering.cost_subject_account_bindings b ON b.id=a.account_binding_id
      WHERE c.product_id=$1 AND c.environment=$2 AND f.occurred_at>=$3::timestamptz AND f.occurred_at<$4::timestamptz`
        : `SELECT k.occurred_at,a.reporter provider,NULL::text metric,6 amount_scale,k.signed_delta amount,k.currency,b.account_id,0::integer pending,1::integer confirmed
      FROM metering.operations_cost_entries k JOIN metering.operations_attempts a ON a.id=k.attempt_id
      JOIN metering.operations_executions e ON e.id=a.execution_id
      JOIN metering.cost_subjects c ON c.id=e.subject_id JOIN metering.cost_subject_account_bindings b ON b.id=a.account_binding_id
      WHERE c.product_id=$1 AND c.environment=$2 AND k.occurred_at>=$3::timestamptz AND k.occurred_at<$4::timestamptz
      UNION ALL
      SELECT a.created_at,a.reporter,NULL::text,6,NULL::numeric,NULL::varchar,b.account_id,1,0
      FROM metering.operations_attempts a JOIN metering.operations_executions e ON e.id=a.execution_id
      JOIN metering.cost_subjects c ON c.id=e.subject_id JOIN metering.cost_subject_account_bindings b ON b.id=a.account_binding_id
      WHERE c.product_id=$1 AND c.environment=$2 AND a.created_at>=$3::timestamptz AND a.created_at<$4::timestamptz
      AND a.state IN ('dispatched','unknown','settled') AND NOT EXISTS(SELECT 1 FROM metering.operations_cost_entries k WHERE k.attempt_id=a.id)`;
    return (
      await this.pool.query<{
        bucket: string;
        provider: string;
        metric: string | null;
        currency: string | null;
        account_id: string;
        amount: string | null;
        pending_count: string;
        fact_count: string;
      }>(
        `WITH t AS (${facts})
      SELECT ${bucket} bucket,t.provider,t.metric,t.currency,t.account_id,
      ${kind === "usage" ? "(sum(t.amount)/power(10::numeric,t.amount_scale))::text" : "sum(t.amount)::text"} amount,
      sum(t.pending)::text pending_count,sum(t.confirmed)::text fact_count
      FROM t GROUP BY 1,t.provider,t.metric,t.currency,t.account_id${kind === "usage" ? ",t.amount_scale" : ""}
      ORDER BY 1,t.provider,t.metric NULLS FIRST,t.currency NULLS FIRST,t.account_id LIMIT 10001`,
        [productId, environment, from, to],
      )
    ).rows;
  }
}
