/**
 * Run only the tenant usage projection in a dedicated Platform API process.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category job
 * @author AI-Generated
 * @date 2026-12-24
 */
import { Logger } from "@nestjs/common";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
// ⚠️ 跨层引用: Reuse the same repository and transaction as the API scheduler.
import { PgUsageRollupRepository } from "@vxture/service-subscription";
import {
  rollupIntervalMs,
  schedulesUsageRollupInApi,
  type UsageRollupHeartbeat,
  UsageRollupJob,
} from "./usage-rollup.job";
import { createDedicatedUsageRollupPool } from "./usage-rollup.provider";

// --- Database heartbeat -----------------------------------------------------

function scopedHeartbeat(pool: Pool, logger: Logger): UsageRollupHeartbeat {
  async function finish(
    startedAt: string | undefined,
    duration: number,
    items: number | null,
    error: string | null,
  ): Promise<void> {
    if (startedAt === undefined) return;
    try {
      await pool.query(
        "select metering.finish_usage_rollup_run($1, $2, $3, $4)",
        [startedAt, duration, items, error],
      );
    } catch {
      logger.warn("Could not record usage rollup completion");
    }
  }

  return {
    async startRun(_jobName, interval) {
      try {
        const { rows } = await pool.query<{ started_at: string }>(
          "select metering.start_usage_rollup_run($1) as started_at",
          [interval],
        );
        return rows[0]?.started_at ?? null;
      } catch {
        logger.warn("Could not register usage rollup start");
        return null;
      }
    },
    recordSuccess: (_jobName, duration, items, startedAt) =>
      finish(startedAt, duration, items, null),
    recordFailure: (_jobName, duration, error, startedAt) =>
      finish(startedAt, duration, null, error),
  };
}

// --- Worker lifecycle -------------------------------------------------------

export async function runUsageRollupWorker(signal: AbortSignal): Promise<void> {
  if (schedulesUsageRollupInApi(process.env.USAGE_ROLLUP_SCHEDULER)) {
    throw new Error(
      "Usage rollup worker requires USAGE_ROLLUP_SCHEDULER=worker",
    );
  }
  const logger = new Logger("UsageRollupWorker");
  const pool = createDedicatedUsageRollupPool(
    process.env.USAGE_ROLLUP_DATABASE_URL?.trim() ?? "",
    "usage-rollup-worker",
  );
  pool.on("error", () =>
    logger.warn("Idle usage rollup database connection failed"),
  );
  try {
    const { rows } = await pool.query<{ ready: boolean }>(`
      select current_user = 'svc_usage_rollup' and session_user = 'svc_usage_rollup'
        and has_function_privilege(current_user, 'metering.start_usage_rollup_run(integer)', 'EXECUTE')
        and has_function_privilege(current_user, 'metering.finish_usage_rollup_run(timestamptz,integer,integer,text)', 'EXECUTE')
        as ready
    `);
    if (!rows[0]?.ready)
      throw new Error("Usage rollup worker database is not ready");
    const job = new UsageRollupJob(
      new PgUsageRollupRepository(pool),
      scopedHeartbeat(pool, logger),
    );
    logger.log("Usage rollup worker ready");
    while (!signal.aborted) {
      await job.tick();
      try {
        await delay(rollupIntervalMs(), undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  } finally {
    await pool.end();
  }
}
