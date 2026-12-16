/**
 * order-payment-expiry.job.ts — interval driver for the payment-order
 * passes (product_321 §4.3):
 *
 *  1. Timeout sweep: close pending offline orders past the payment TTL. The
 *     predicate carries the full P4 guard (no declared pending_verify leg,
 *     zero collected money) — an order with ANY real income is never
 *     auto-closed.
 *  2. Hung-order reconcile (P8 self-heal): finish stage-2 activation for
 *     invoice-cleared orders whose activation never landed (instant voucher
 *     settlement crash window / legacy ledger-bypass strays). Per-order
 *     failure ledger inside the service stops auto-retry at the limit.
 *  3. Cancellation settlement: create pending refunds and queue voucher compensation.
 *  4. Refund recovery: reverse persisted effects and complete durable voucher
 *     compensation intentions, without initiating or repeating cash transfers.
 *
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category job
 * @author AI-Generated
 * @date 2026-11-20
 *
 * Same host pattern as the trial expiry sweep: env read once at class
 * definition, in-flight guard against same-instance pile-up, cross-instance
 * races resolved by write-side row locks/CAS in the service.
 *
 * ORDER_PAYMENT_SWEEP_INTERVAL_MS tunes the cadence (default 60s);
 * ORDER_PAYMENT_TTL_MINUTES (default 30) is only the FALLBACK window for
 * legacy rows — since P4 rev. 2026-08-20 each order carries its own
 * billing.orders.payment_ttl_minutes fixed at creation by tenant type
 * (personal 30min / organization 48h) and the sweep predicate reads that.
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
import { AddonService, OrderService } from "@vxture/service-subscription";
import { JobHeartbeatService } from "./job-heartbeat.service";
import { sweepIntervalMs } from "./sweep-interval.util";

// ============================================================================
// Stable schedule settings and heartbeat identity.
// ============================================================================
const ttlMinutes = (): number => {
  const raw = Number(process.env.ORDER_PAYMENT_TTL_MINUTES);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 30;
};

/** Stable heartbeat key used by the operations scheduler view. */
export const JOB_NAME = "order-payment-expiry";

// ============================================================================
// The driver serializes local ticks; repositories serialize cross-process work.
// ============================================================================
@Injectable()
export class OrderPaymentExpiryJob {
  private readonly logger = new Logger(OrderPaymentExpiryJob.name);
  private inFlight = false;
  private readonly intervalMs = sweepIntervalMs(
    process.env.ORDER_PAYMENT_SWEEP_INTERVAL_MS,
  );

  constructor(
    // Every payment pass uses billing.orders as the aggregate root.
    @Inject(OrderService)
    private readonly orders: OrderService,
    @Inject(AddonService)
    private readonly addons: AddonService,
    @Inject(JobHeartbeatService)
    private readonly heartbeat: JobHeartbeatService,
  ) {}

  @Interval(sweepIntervalMs(process.env.ORDER_PAYMENT_SWEEP_INTERVAL_MS))
  async tick(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    const startedAt = Date.now();
    try {
      await this.heartbeat.recordStart(JOB_NAME, this.intervalMs);
      // Keep the cancellation pass independent of failures in the payment sweep.
      const cancellation = this.orders.reconcileCancellationSettlements().then(
        (count) => ({ count, error: null }),
        (error: unknown) => ({ count: 0, error }),
      );
      try {
        const closed = await this.orders.sweepExpired(ttlMinutes());
        if (closed > 0) {
          this.logger.log(`payment expiry sweep: ${closed} order(s) closed`);
        }
        const healed = await this.orders.reconcileHungPaid();
        if (healed > 0) {
          this.logger.log(
            `payment reconcile: ${healed} hung order(s) fulfilled`,
          );
        }
        // Addon orders share the same TTL policy (per-order persisted TTL with
        // this env fallback); declared legs are never auto-expired.
        const addonClosed = await this.addons.sweepExpiredOrders(ttlMinutes());
        if (addonClosed > 0) {
          this.logger.log(
            `addon payment expiry sweep: ${addonClosed} order(s) closed`,
          );
        }
        // Money has already committed; recovery only consumes durable intentions.
        const compensated = await this.orders.reconcileRefundSettlements();
        if (compensated > 0) {
          this.logger.log(
            `refund recovery: ${compensated} compensation(s) completed`,
          );
        }
        const cancelled = await cancellation;
        if (cancelled.error) throw cancelled.error;
        await this.heartbeat.recordSuccess(
          JOB_NAME,
          Date.now() - startedAt,
          closed + healed + addonClosed + compensated + cancelled.count,
        );
      } finally {
        await cancellation;
      }
    } catch (err) {
      // Never let a pass kill the interval; the next tick retries.
      this.logger.error(`payment order sweep failed: ${String(err)}`);
      await this.heartbeat.recordFailure(
        JOB_NAME,
        Date.now() - startedAt,
        String(err),
      );
    } finally {
      this.inFlight = false;
    }
  }
}
