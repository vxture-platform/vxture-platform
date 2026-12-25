/**
 * sharing-expiry.job.ts — schedules sharing expiry and revocation recovery.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category job
 *
 * Both passes use the existing cadence and heartbeat. Stable delivery keys
 * make overlap between Platform API instances safe.
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
// ⚠️ 跨层引用: Sharing owns the grant facts and invalidation recovery.
import { SharingService } from "@vxture/service-sharing";
import { JobHeartbeatService } from "./job-heartbeat.service";
import { runHeartbeatTick, sweepIntervalMs } from "./sweep-interval.util";

/** The stable job name used by the Opera scheduler view. */
export const JOB_NAME = "sharing-expiry";

@Injectable()
export class SharingExpiryJob {
  private readonly logger = new Logger(SharingExpiryJob.name);
  private inFlight = false;
  private readonly intervalMs = sweepIntervalMs(
    process.env.SHARING_EXPIRY_SWEEP_INTERVAL_MS,
  );

  constructor(
    @Inject(SharingService)
    private readonly sharing: SharingService,
    @Inject(JobHeartbeatService)
    private readonly heartbeat: JobHeartbeatService,
  ) {}

  @Interval(sweepIntervalMs(process.env.SHARING_EXPIRY_SWEEP_INTERVAL_MS))
  async tick(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      await runHeartbeatTick(
        {
          heartbeat: this.heartbeat,
          jobName: JOB_NAME,
          intervalMs: this.intervalMs,
          logger: this.logger,
          label: "sharing invalidation sweep",
        },
        async () => {
          // Wait for both passes before releasing this instance's in-flight guard.
          const [expired, revoked] = await Promise.allSettled([
            this.sharing.sweepExpired(),
            this.sharing.sweepRevoked(),
          ]);
          if (expired.status === "rejected" || revoked.status === "rejected") {
            const failures = [expired, revoked]
              .filter((pass) => pass.status === "rejected")
              .map((pass) => String(pass.reason));
            throw new Error(failures.join(" | "));
          }
          const total = expired.value + revoked.value;
          if (total > 0) {
            this.logger.log(`sharing sweep: ${total} grant.invalidated queued`);
          }
          return total;
        },
      );
    } finally {
      this.inFlight = false;
    }
  }
}
