/**
 * Delivers committed customer notification mirrors to the operator notice domain.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category job
 * @author AI-Generated
 * @date 2026-12-25
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
import type { Pool } from "pg";
// ⚠️ 跨层引用: Compose Dispatch's recovery queue with Notice's writer.
import { PgNoticeRepository } from "@vxture/service-notice";
import { OperatorMirrorOutboxRepository } from "@vxture/service-notification";
import { COMMERCE_PG_POOL } from "@vxture/service-subscription";
import { JobHeartbeatService } from "./job-heartbeat.service";

const JOB_NAME = "operator-mirror-outbox";
const INTERVAL_MS = 10_000;
const ITEMS_PER_PASS = 20;

@Injectable()
export class OperatorMirrorOutboxJob {
  private readonly logger = new Logger(OperatorMirrorOutboxJob.name);
  private readonly repository: OperatorMirrorOutboxRepository;
  private readonly notices: PgNoticeRepository;
  private inFlight = false;

  constructor(
    @Inject(COMMERCE_PG_POOL) pool: Pool,
    @Inject(JobHeartbeatService)
    private readonly heartbeat: JobHeartbeatService,
  ) {
    this.repository = new OperatorMirrorOutboxRepository(pool);
    this.notices = new PgNoticeRepository(pool);
  }

  @Interval(INTERVAL_MS)
  async tick(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    const startedAt = Date.now();
    try {
      const run = await this.heartbeat.startRun(JOB_NAME, INTERVAL_MS);
      let delivered = 0;
      let failed = 0;
      try {
        for (let item = 0; item < ITEMS_PER_PASS; item += 1) {
          const result = await this.repository.deliverNext((notice, client) =>
            this.notices.createSystemNotice(notice, client),
          );
          if (result === "empty") break;
          if (result === "retry") failed += 1;
          else delivered += 1;
        }
        if (failed > 0) {
          throw new Error(
            `${failed} operator notice mirror(s) scheduled for retry`,
          );
        }
        if (run) {
          await this.heartbeat.recordSuccess(
            JOB_NAME,
            Date.now() - startedAt,
            delivered,
            run,
          );
        }
      } catch {
        const message =
          failed > 0
            ? `${failed} operator notice mirror(s) scheduled for retry`
            : "Operator notice mirror pass could not complete";
        this.logger.error(message);
        if (run) {
          await this.heartbeat.recordFailure(
            JOB_NAME,
            Date.now() - startedAt,
            message,
            run,
          );
        }
      }
    } finally {
      this.inFlight = false;
    }
  }
}
