/**
 * Reclaims reservations that never reached durable dispatch.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category job
 * @author AI-Generated
 * @date 2026-11-30
 */
import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { OPERATIONS_PG_POOL } from "../operations.pool";
import { Interval } from "@nestjs/schedule";
import type { Pool } from "pg";
// ⚠️ 跨层引用: subscription owns reservation lifecycle and quota release.
import { OperationsMeteringService } from "@vxture/service-subscription";
import { JobHeartbeatService } from "./job-heartbeat.service";

@Injectable()
export class OperationsReservationExpiryJob {
  private readonly logger = new Logger(OperationsReservationExpiryJob.name);
  private inFlight = false;
  private readonly metering: OperationsMeteringService;
  constructor(
    @Inject("COMMERCE_PG_POOL") pool: Pool,
    @Inject(JobHeartbeatService)
    private readonly heartbeat: JobHeartbeatService,
    @Optional() @Inject(OPERATIONS_PG_POOL) executionPool?: Pool,
  ) {
    this.metering = new OperationsMeteringService(
      executionPool ?? pool,
      async () => {
        throw new Error("Expiry cannot authorize execution");
      },
    );
  }
  /** @returns One bounded cleanup pass; dispatched/unknown work remains reserved. */
  @Interval(60000)
  async tick(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    const started = Date.now(),
      name = "operations-reservation-expiry";
    try {
      await this.heartbeat.recordStart(name, 60000);
      const released = await this.metering.expireHeld();
      await this.heartbeat.recordSuccess(name, Date.now() - started, released);
    } catch (error) {
      this.logger.error(`Reservation expiry failed: ${String(error)}`);
      await this.heartbeat.recordFailure(
        name,
        Date.now() - started,
        String(error),
      );
    } finally {
      this.inFlight = false;
    }
  }
}
