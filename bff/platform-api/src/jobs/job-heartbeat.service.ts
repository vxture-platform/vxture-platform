/**
 * Maintain the current heartbeat row for each scheduled job.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category job
 * @author AI-Generated
 * @date 2026-12-24
 *
 * The provisioning pool writes a status snapshot for Opera and the job monitor.
 * Storage errors are logged so jobs can continue with their business work.
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
// ⚠️ 跨层引用: Use the provisioning connection for scheduler status writes.
import { PROVISIONING_PG_POOL } from "@vxture/service-provisioning";
import type { Pool } from "pg";

@Injectable()
export class JobHeartbeatService {
  private readonly logger = new Logger(JobHeartbeatService.name);

  constructor(@Inject(PROVISIONING_PG_POOL) private readonly pool: Pool) {}

  async recordStart(jobName: string, intervalMs: number): Promise<void> {
    await this.startRun(jobName, intervalMs);
  }

  // --- Run identity ---------------------------------------------------------

  /** Return the exact database start timestamp for a run-scoped completion. */
  async startRun(jobName: string, intervalMs: number): Promise<string | null> {
    try {
      const { rows } = await this.pool.query<{ started_at: string }>(
        `insert into provisioning.background_jobs
           (job_name, status, interval_ms, last_started_at, updated_at)
         values ($1, 'running', $2, clock_timestamp(), clock_timestamp())
         on conflict (job_name) do update set
           status = 'running',
           interval_ms = excluded.interval_ms,
           last_started_at = greatest(
             excluded.last_started_at,
             provisioning.background_jobs.last_started_at + interval '1 microsecond'
           ),
           updated_at = clock_timestamp()
         returning last_started_at::text as started_at`,
        [jobName, intervalMs],
      );
      return rows[0]?.started_at ?? null;
    } catch (err) {
      this.logger.warn(
        `heartbeat recordStart failed for ${jobName}: ${String(err)}`,
      );
      return null;
    }
  }

  // --- Completion -----------------------------------------------------------

  async recordSuccess(
    jobName: string,
    durationMs: number,
    itemsProcessed: number,
    runStartedAt?: string,
  ): Promise<void> {
    try {
      await this.pool.query(
        `update provisioning.background_jobs
         set status = 'success',
             last_finished_at = now(),
             last_duration_ms = $2,
             last_items_processed = $3,
             last_error = null,
             run_count = run_count + 1,
             updated_at = now()
         where job_name = $1
           and ($4::timestamptz is null or (last_started_at = $4 and status = 'running'))`,
        [jobName, durationMs, itemsProcessed, runStartedAt ?? null],
      );
    } catch (err) {
      this.logger.warn(
        `heartbeat recordSuccess failed for ${jobName}: ${String(err)}`,
      );
    }
  }

  async recordFailure(
    jobName: string,
    durationMs: number,
    error: string,
    runStartedAt?: string,
  ): Promise<void> {
    try {
      await this.pool.query(
        `update provisioning.background_jobs
         set status = 'failed',
             last_finished_at = now(),
             last_duration_ms = $2,
             last_error = $3,
             failure_count = failure_count + 1,
             updated_at = now()
         where job_name = $1
           and ($4::timestamptz is null or (last_started_at = $4 and status = 'running'))`,
        [jobName, durationMs, error.slice(0, 1024), runStartedAt ?? null],
      );
    } catch (err) {
      this.logger.warn(
        `heartbeat recordFailure failed for ${jobName}: ${String(err)}`,
      );
    }
  }
}
