/**
 * Delivers committed Admin subscription notices with per-subscription ordering.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category job
 * @author AI-Generated
 * @date 2026-12-17
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
import type { Pool } from "pg";
// ⚠️ 跨层引用: The application composes the subscription queue and customer dispatcher.
import {
  COMMERCE_PG_POOL,
  OperatorSubscriptionNoticeRepository,
  SubscriptionService,
} from "@vxture/service-subscription";
import { CustomerNotificationsWiring } from "../notifications/customer-notifications.wiring";
import { JobHeartbeatService } from "./job-heartbeat.service";
import { runHeartbeatTick } from "./sweep-interval.util";

const JOB_NAME = "subscription-operator-notices";
const INTERVAL_MS = 10_000;
const ITEMS_PER_PASS = 20;

@Injectable()
export class SubscriptionOperatorNoticeJob {
  private readonly logger = new Logger(SubscriptionOperatorNoticeJob.name);
  private readonly repository: OperatorSubscriptionNoticeRepository;
  private inFlight = false;

  constructor(
    @Inject(COMMERCE_PG_POOL) pool: Pool,
    @Inject(SubscriptionService)
    private readonly subscriptions: SubscriptionService,
    @Inject(CustomerNotificationsWiring)
    private readonly wiring: CustomerNotificationsWiring,
    @Inject(JobHeartbeatService)
    private readonly heartbeat: JobHeartbeatService,
  ) {
    this.repository = new OperatorSubscriptionNoticeRepository(pool);
  }

  @Interval(INTERVAL_MS)
  async tick(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      await runHeartbeatTick(
        {
          heartbeat: this.heartbeat,
          jobName: JOB_NAME,
          intervalMs: INTERVAL_MS,
          logger: this.logger,
          label: "operator subscription notice delivery",
        },
        () => this.pass(),
      );
    } finally {
      this.inFlight = false;
    }
  }

  /** Claim one at a time so a slow provider cannot exhaust later items' leases. */
  private async pass(): Promise<number> {
    let completed = 0;
    let failed = 0;
    for (let item = 0; item < ITEMS_PER_PASS; item += 1) {
      const notice = await this.repository.claim();
      if (notice === null) break;
      try {
        const outcome = await this.wiring.dispatcher.notifyWithInboxOutcome(
          this.subscriptions.operatorStatusNotice(notice),
          (write) => this.repository.withClaim(notice, write),
        );
        if (outcome !== "retry") {
          if (await this.repository.complete(notice, outcome)) completed += 1;
          continue;
        }
      } catch (error) {
        this.logger.warn(
          `Operator subscription notice ${notice.historyId}: ${String(error)}`,
        );
      }
      if (await this.repository.retry(notice)) {
        failed += 1;
        this.logger.warn(
          `Operator subscription notice ${notice.historyId} remains pending after attempt ${notice.attemptCount}`,
        );
      }
    }
    if (failed > 0) {
      throw new Error(
        `${failed} operator subscription notice(s) scheduled for retry`,
      );
    }
    return completed;
  }
}
