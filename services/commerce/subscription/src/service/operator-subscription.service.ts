/**
 * operator-subscription.service.ts - Applies subscription changes confirmed by an operator.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category service
 * @author AI-Generated
 * @date 2026-12-19
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import type { Pool } from "pg";
// ⚠️ 跨层引用: Use the shared suspension policy and quota period rule.
import {
  renewalRestartsPeriod,
  SUSPENSION_REASON_EXTENDS_TERM,
  type SuspensionReason,
} from "@vxture-platform/shared";
import { PgOperatorSubscriptionRepository } from "../repository/pg-operator-subscription.repository";
import { PgSubscriptionRepository } from "../repository/pg-subscription.repository";
import type { OrderService } from "./order.service";
import type { SubscriptionService } from "./subscription.service";

// ── Commands ────────────────────────────────────────────────────────────

export type OperatorSubscriptionAction =
  | "renew"
  | "suspend"
  | "resume"
  | "cancel";

interface OperatorSuspensionEstimate {
  actorId: string | null;
  clientIp: string;
  expectedResumeAt: string | null;
}

interface OperatorSubscriptionCommand extends OperatorSuspensionEstimate {
  action: OperatorSubscriptionAction;
  remark: string | null;
  renewalRequestId: string | null;
  suspendReason: SuspensionReason | null;
}

const ACTION_CHANGE_TYPE = {
  renew: "renewed",
  suspend: "suspended",
  resume: "resumed",
  cancel: "cancelled",
} as const satisfies Record<OperatorSubscriptionAction, string>;

// ── Transaction orchestration ────────────────────────────────────────────

export class OperatorSubscriptionService {
  private readonly transactions: PgSubscriptionRepository;
  private readonly repository = new PgOperatorSubscriptionRepository();

  constructor(
    pool: Pool,
    private readonly subscriptions: Pick<
      SubscriptionService,
      "applyExternalStatusChange" | "enqueueOperatorStatusNotice"
    >,
    private readonly orders: Pick<OrderService, "recordCancellationSettlement">,
  ) {
    this.transactions = new PgSubscriptionRepository(pool);
  }

  /**
   * Commit the action, audit history, and required follow-up work together.
   * @param subscriptionId - Resolved internal subscription ID.
   * @param reference - The request identifier used in the existing not-found response.
   * @param command - Validated operator input and request context.
   * @returns Resolves after commit, including an identical renewal replay.
   * @throws {Error} When a business precondition or a required write fails.
   */
  async applyAction(
    subscriptionId: string,
    reference: string,
    command: OperatorSubscriptionCommand,
  ): Promise<void> {
    const {
      action,
      actorId,
      clientIp,
      expectedResumeAt,
      remark,
      renewalRequestId,
      suspendReason,
    } = command;

    await this.transactions.withTransaction(async (client) => {
      const current = await this.repository.lock(client, subscriptionId);
      if (!current) {
        throw new NotFoundException(`Subscription ${reference} not found`);
      }

      // Read request history after locking so a retry sees the committed renewal.
      if (renewalRequestId) {
        const previous = await this.repository.findRenewalRequest(
          client,
          subscriptionId,
          actorId,
          renewalRequestId,
        );
        if (previous) {
          if (previous.remark !== remark) {
            throw new ConflictException(
              "Renewal request ID was already used with a different reason",
            );
          }
          return;
        }
      }

      const fromStatus = current.status;
      const toStatus = resolveTargetStatus(action, current);
      const before = {
        status: fromStatus,
        planVersionId: current.plan_version_id,
        endAt: current.end_at === null ? null : new Date(current.end_at),
      };
      // Renewing an ongoing term preserves its existing quota refresh dates.
      const reanchorPools =
        action === "renew" && renewalRestartsPeriod(before.endAt, new Date());

      if (action === "cancel") {
        if (!actorId) {
          throw new ForbiddenException("Operator identity is required");
        }
        // Capture settlement from the locked pre-cancellation state.
        await this.orders.recordCancellationSettlement(client, subscriptionId, {
          actorId,
          actorType: "operator",
          clientIp,
        });
      }

      await this.repository.updateAction(
        client,
        subscriptionId,
        toStatus,
        action,
      );
      const audit = {
        tenantId: current.tenant_id,
        subscriptionId,
        actorId,
        remark,
        clientIp,
      };
      const historyId = await this.repository.insertHistory(client, {
        ...audit,
        changeType: ACTION_CHANGE_TYPE[action],
        fromStatus,
        toStatus,
        renewalRequestId,
      });

      let settleSuspensionId: string | undefined;
      if (fromStatus !== "suspended" && toStatus === "suspended") {
        if (!suspendReason) {
          throw new BadRequestException("Suspending requires suspendReason");
        }
        await this.repository.openSuspension(client, {
          ...audit,
          reason: suspendReason,
          extendsTerm: SUSPENSION_REASON_EXTENDS_TERM[suspendReason],
          autoRenewBefore: current.auto_renew,
          expectedResumeAt,
        });
      } else if (fromStatus === "suspended" && toStatus !== "suspended") {
        const episode = await this.repository.closeSuspension(
          client,
          subscriptionId,
        );
        // Restore the recorded intent after the status write. Legacy episodes may lack it.
        if (
          toStatus !== "cancelled" &&
          episode &&
          episode.auto_renew_before !== null
        ) {
          await this.repository.restoreAutoRenew(
            client,
            subscriptionId,
            episode.auto_renew_before,
          );
        }
        settleSuspensionId = episode?.id;
      }

      await this.subscriptions.applyExternalStatusChange(
        subscriptionId,
        before,
        client,
        {
          ...(settleSuspensionId === undefined ? {} : { settleSuspensionId }),
          reanchorPools,
        },
      );

      // A renewal changes the term even when the status stays active.
      if (
        action !== "cancel" &&
        (action === "renew" || fromStatus !== toStatus)
      ) {
        if (!historyId)
          throw new Error("Missing operator subscription history");
        await this.subscriptions.enqueueOperatorStatusNotice(
          subscriptionId,
          historyId,
          ACTION_CHANGE_TYPE[action],
          client,
        );
      }
    });
  }

  /**
   * Edit the active suspension and audit the estimate in the same transaction.
   * @param subscriptionId - Resolved internal subscription ID.
   * @param command - Normalized estimate and operator audit context.
   * @returns Resolves after the estimate and history row commit.
   * @throws {Error} When no suspension is open or a required write fails.
   */
  async updateSuspensionEstimate(
    subscriptionId: string,
    { expectedResumeAt, actorId, clientIp }: OperatorSuspensionEstimate,
  ): Promise<void> {
    await this.transactions.withTransaction(async (client) => {
      const episode = await this.repository.updateSuspensionEstimate(
        client,
        subscriptionId,
        expectedResumeAt,
      );
      if (!episode) {
        throw new ConflictException("该订阅当前没有进行中的暂停");
      }
      await this.repository.insertHistory(client, {
        tenantId: episode.tenant_id,
        subscriptionId,
        changeType: "suspension_updated",
        fromStatus: "suspended",
        toStatus: "suspended",
        actorId,
        clientIp,
        remark: expectedResumeAt
          ? `预计恢复时间改为 ${expectedResumeAt}`
          : "预计恢复时间已清空",
        renewalRequestId: null,
      });
    });
  }
}

// ── State rules ─────────────────────────────────────────────────────────

function isPastEndAt(endAt: Date | string | null): boolean {
  if (!endAt) return false;
  const t = endAt instanceof Date ? endAt.getTime() : new Date(endAt).getTime();
  return Number.isFinite(t) && t < Date.now();
}

function resolveTargetStatus(
  action: OperatorSubscriptionAction,
  current: { status: string; effective_end_at: Date | string | null },
): string {
  const status = current.status;
  switch (action) {
    case "renew":
      if (status === "cancelled") {
        throw new ConflictException(
          "Cancelled subscription is terminal and cannot be renewed",
        );
      }
      return "active";
    case "suspend":
      if (status === "suspended") {
        throw new ConflictException("Subscription is already suspended");
      }
      if (status === "cancelled") {
        throw new ConflictException(
          "Cancelled subscription is terminal and cannot be suspended",
        );
      }
      return "suspended";
    case "resume":
      if (status !== "suspended") {
        throw new ConflictException("Only suspended subscriptions can resume");
      }
      // The pending suspension extension is applied to end_at only on exit.
      if (isPastEndAt(current.effective_end_at)) {
        throw new ConflictException(
          "Suspended subscription has expired; renew before resuming",
        );
      }
      return "active";
    case "cancel":
      if (status === "cancelled") {
        throw new ConflictException("Subscription is already cancelled");
      }
      return "cancelled";
  }
}
