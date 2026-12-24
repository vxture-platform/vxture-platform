/**
 * Run the five usage projections used for statistics and reporting.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category job
 * @author AI-Generated
 * @date 2026-12-24
 *
 * PgUsageRollupRepository serializes projection updates across instances.
 * The heartbeat ties each completion to the start that registered it.
 *
 * USAGE_ROLLUP_INTERVAL_MS tunes the cadence (default 300s — boards tolerate
 * minutes of lag; the recompute window is hours wide, so missed ticks heal).
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
// ⚠️ 跨层引用: Delegate projection writes to the subscription repository.
import type { PgUsageRollupRepository } from "@vxture/service-subscription";
import { USAGE_ROLLUP_REPOSITORY } from "./usage-rollup.provider";
import { JobHeartbeatService } from "./job-heartbeat.service";
import { sweepIntervalMs } from "./sweep-interval.util";

/** Stable job key consumed by the Opera scheduler view. */
export const JOB_NAME = "usage-rollup";

const DEFAULT_INTERVAL_MS = 300_000;

export const rollupIntervalMs = (): number => {
  const raw = process.env.USAGE_ROLLUP_INTERVAL_MS;
  if (raw === undefined || raw === "") return DEFAULT_INTERVAL_MS;
  return sweepIntervalMs(raw);
};

export function schedulesUsageRollupInApi(mode: string | undefined): boolean {
  if (mode === "worker") return false;
  if (mode === undefined || mode === "" || mode === "api") return true;
  throw new Error("USAGE_ROLLUP_SCHEDULER must be api or worker");
}

export type UsageRollupHeartbeat = Pick<
  JobHeartbeatService,
  "startRun" | "recordSuccess" | "recordFailure"
>;

@Injectable()
export class UsageRollupJob {
  private readonly logger = new Logger(UsageRollupJob.name);
  private inFlight = false;
  private readonly intervalMs = rollupIntervalMs();

  constructor(
    @Inject(USAGE_ROLLUP_REPOSITORY)
    private readonly rollup: PgUsageRollupRepository,
    @Inject(JobHeartbeatService)
    private readonly heartbeat: UsageRollupHeartbeat,
  ) {}

  @Interval(rollupIntervalMs())
  async tick(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    const startedAt = Date.now();
    let runStartedAt: string | null = null;
    try {
      runStartedAt = await this.heartbeat.startRun(JOB_NAME, this.intervalMs);
      const touched = await this.rollup.rollup();
      if (touched > 0) {
        this.logger.log(`usage rollup: ${touched} summary rows upserted`);
      }
      if (runStartedAt !== null) {
        await this.heartbeat.recordSuccess(
          JOB_NAME,
          Date.now() - startedAt,
          touched,
          runStartedAt,
        );
      }
    } catch (err) {
      // Never let a pass kill the interval; the next tick retries.
      this.logger.error(`usage rollup failed: ${String(err)}`);
      if (runStartedAt !== null) {
        await this.heartbeat.recordFailure(
          JOB_NAME,
          Date.now() - startedAt,
          String(err),
          runStartedAt,
        );
      }
    } finally {
      this.inFlight = false;
    }
  }
}
