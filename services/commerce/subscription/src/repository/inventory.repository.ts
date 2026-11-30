/**
 * Exact inventory snapshots shared by tenant and operations metering.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category repository
 * @author AI-Generated
 * @date 2026-11-30
 */
import type { Pool, PoolClient } from "pg";
import { OperationsCostError } from "../service/operations-cost.validation";

export interface InventoryScope {
  productId: string;
  workspaceId?: string;
  subjectId?: string;
}
export interface InventorySnapshot {
  value: string;
  observed_at: Date;
  received_at: Date;
}

// ============================================================================
// Identity keys are immutable; both adapters use the same ordered write path.
// ============================================================================
export class InventoryRepository {
  constructor(private readonly pool: Pool) {}
  /** @param scope Tenant or operations identity. @param metric Registered gauge. @param value Exact bytes. @param observed Persisted watermark. @param authority Live authority lock. @returns Durable ordered snapshot. @throws OperationsCostError */
  async write(
    scope: InventoryScope,
    metric: string,
    value: string,
    observed: Date,
    authority?: (db: PoolClient) => Promise<void>,
  ) {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      if (authority) await authority(db);
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `inventory/${scope.workspaceId ?? scope.subjectId}/${scope.productId}/${metric}`,
      ]);
      const previous = await this.read(scope, metric, db);
      let status: "applied" | "duplicate" | "superseded" = "applied";
      if (previous && previous.observed_at.getTime() === observed.getTime()) {
        if (previous.value !== value)
          throw new OperationsCostError("GAUGE_SNAPSHOT_CONFLICT", 409);
        status = "duplicate";
      } else if (previous && previous.observed_at > observed)
        status = "superseded";
      let current = previous;
      if (status === "applied") {
        const result = await db.query<InventorySnapshot>(
          `INSERT INTO metering.usage_gauges
          (workspace_id,product_id,cost_subject_id,metric_key,value,observed_at,received_at)
          VALUES($1,$2,$3,$4,$5,$6,clock_timestamp())
          ON CONFLICT ${scope.workspaceId ? "(workspace_id,product_id,metric_key)" : "(cost_subject_id,metric_key)"}
          DO UPDATE SET value=EXCLUDED.value,observed_at=EXCLUDED.observed_at,
          received_at=EXCLUDED.received_at,updated_at=clock_timestamp()
          WHERE EXCLUDED.observed_at > metering.usage_gauges.observed_at
          RETURNING value::text,observed_at,received_at`,
          [
            scope.workspaceId ?? null,
            scope.productId,
            scope.subjectId ?? null,
            metric,
            value,
            observed,
          ],
        );
        current = result.rows[0] ?? (await this.read(scope, metric, db));
        if (!result.rows[0]) {
          if (!current)
            throw new OperationsCostError("METERING_UNAVAILABLE", 503);
          if (
            current.observed_at.getTime() === observed.getTime() &&
            current.value !== value
          )
            throw new OperationsCostError("GAUGE_SNAPSHOT_CONFLICT", 409);
          status =
            current.observed_at.getTime() === observed.getTime()
              ? "duplicate"
              : "superseded";
        }
      }
      await db.query("COMMIT");
      return { status, current: current! };
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  }
  /** @param scope Scoped inventory owner. @param metric Gauge key. @param db Optional transaction. @returns Latest snapshot or no baseline. */
  async read(
    scope: InventoryScope,
    metric: string,
    db: Pick<PoolClient, "query"> = this.pool,
  ): Promise<InventorySnapshot | null> {
    const result = await db.query<InventorySnapshot>(
      `SELECT value::text,observed_at,received_at FROM metering.usage_gauges
      WHERE product_id=$1 AND metric_key=$2 AND ${scope.workspaceId ? "workspace_id=$3" : "cost_subject_id=$3"}`,
      [scope.productId, metric, scope.workspaceId ?? scope.subjectId],
    );
    return result.rows[0] ?? null;
  }
}
