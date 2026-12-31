/**
 * orders.router.ts - 订单运营路由
 * @package @vxture/bff-admin
 *
 * Description: 订单主体是 billing.orders（product_330 P1-b2 起，订单与订阅彻底分离）。
 *   left join billing.invoices（按 order_id 关联最近一张账单）与 billing.payments（按 bill_id
 *   关联该账单代表性一笔支付）合成订单视图；套餐名取 product.plan_versions → plans；
 *   履约后的订阅经 orders.subscription_id。详情附账单明细 billing.invoice_items、全部支付
 *   记录 billing.payments、时间线 = billing.order_events ∪ 履约订阅的 subscription_histories。
 *   写路径：确认收款（段1 资金裸 SQL + 段2 OrderService.fulfill）、驳回申报、作废、恢复。
 *   2026-09-27 详情页重构：payload 补齐意图 / 金额构成 / 关闭原因 / 付款截止 / 申报人与
 *   租户联系人 / 履约订阅；时间线改下发机器词 + 操作者显示名，句子由界面按 kind 走 i18n。
 *   任何字段都不下发 UUID（可视码或显示名，查不到给 null）。
 *
 * @author AI-Generated
 * @date 2026-07-04
 * @version 2.0
 *
 * @copyright Vxture Team
 *
 * @layer Application
 * @category Router
 */

import {
  BadRequestException,
  Body,
  Controller,
  ConflictException,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Req,
  UnauthorizedException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { Request } from "express";
import type { Pool, PoolClient } from "pg";
import { extractClientIp, industryLabel } from "@vxture/core-utils";
import type { PromotionService } from "@vxture/service-promotion";
// ⚠️ Cross-layer reference to the subscription domain.
import type {
  OrderService,
  RefundExpectation,
  RefundTransferInput,
} from "@vxture/service-subscription";
import { assertAnyCapability } from "../auth/capability";
import { hasPiiAccess, maskEmail, maskPhone } from "../lib/pii-mask";
import { RequireStepUp } from "../auth/step-up.decorator";
import { ADMIN_BFF_RO_POOL, ADMIN_BFF_RW_POOL } from "../tokens";
import {
  ADMIN_ORDER_SERVICE,
  ADMIN_PROMOTION_SERVICE,
} from "../providers/commerce-services.provider";
import type {
  OrderInvoiceItemRecord,
  OrderOfflinePaymentType,
  OrderOperationDetailRecord,
  OrderOperationEvent,
  OrderOperationRecord,
  OrderOperationStatus,
  OrderPaymentRecord,
  OrderPaymentStatus,
  OrderPaySource,
  OrderRefundSummary,
  RequestContext,
  SubscriptionOperationCycle,
  SubscriptionOperationStatus,
  TenantOperationType,
} from "../types/console.types";

@Controller("api/orders")
export class OrdersRouter {
  constructor(
    @Inject(ADMIN_BFF_RO_POOL) private readonly pool: Pool,
    @Inject(ADMIN_BFF_RW_POOL) private readonly rwPool: Pool,
    @Inject(ADMIN_ORDER_SERVICE)
    private readonly orders: OrderService,
    @Inject(ADMIN_PROMOTION_SERVICE)
    private readonly promotion: PromotionService,
  ) {}

  /**
   * 路由参数是**面向用户的订单编号**（`order_no`，如 `ORD-202609-XXXX`），不是内部
   * UUID——地址栏是可见面，UUID 不在任何场景对外展示。同时仍接受 UUID：存量
   * 书签、审计日志里记的 id、内部工具都还在传它。
   *
   * 订单实体键是 `billing.orders.id`，可读码是同表的 `order_no`（库级唯一）。
   * 解不出来 → 404，与「传了个不存在的 UUID」同一个结果。
   */
  private async resolveOrderId(value: string): Promise<string> {
    if (!value) throw new NotFoundException("Order not found");
    const { rows } = await this.pool.query<{ id: string }>(
      UUID_RE.test(value)
        ? `select id from billing.orders where id = $1 limit 1`
        : `select id from billing.orders where order_no = $1 limit 1`,
      [value],
    );
    if (!rows[0]) throw new NotFoundException("Order not found");
    return rows[0].id;
  }

  @Get()
  async listOrders(
    @Req() req: Request & RequestContext,
  ): Promise<OrderOperationRecord[]> {
    assertCanReadOrders(req);

    const { rows } = await this.pool.query<OrderRow>(`${ORDER_BASE_SQL}
      order by ord.created_at desc
      limit 500`);
    const canReadPii = hasPiiAccess(req);
    return rows.map((row) => mapOrderRow(row, { canReadPii }));
  }

  @Get(":orderId")
  async getOrder(
    @Req() req: Request & RequestContext,
    @Param("orderId") orderId: string,
  ): Promise<OrderOperationDetailRecord | null> {
    assertCanReadOrders(req);

    const { rows } = await this.pool.query<OrderRow>(
      `${ORDER_BASE_SQL} and ord.id = $1 limit 1`,
      [await this.resolveOrderId(orderId)],
    );
    const base = rows[0];
    if (!base) return null;

    const [items, payments, timeline] = await Promise.all([
      base.bill_id
        ? this.pool.query<InvoiceItemRow>(INVOICE_ITEMS_SQL, [base.bill_id])
        : Promise.resolve({ rows: [] as InvoiceItemRow[] }),
      base.bill_id
        ? this.pool.query<PaymentRow>(PAYMENTS_SQL, [base.bill_id])
        : Promise.resolve({ rows: [] as PaymentRow[] }),
      this.pool.query<HistoryRow>(TIMELINE_SQL, [
        base.id,
        base.fulfilled_subscription_id,
      ]),
    ]);

    return {
      ...mapOrderRow(base, { canReadPii: hasPiiAccess(req) }),
      invoiceItems: items.rows.map(mapInvoiceItemRow),
      paymentRecords: payments.rows.map(mapPaymentRow),
      operationTimeline: timeline.rows.map(mapHistoryRow),
    };
  }

  // 线下支付确认，两段幂等（product_320 §4.3 → product_330 P1-b2 订单实体版）：
  //   段1（资金，本方法内裸 SQL 事务）：锁 billing.orders 行 → 锁账单（invoices.order_id）→
  //     payments(offline/paid) → invoices(累加 paid_amount、足额转 paid) → transactions(append-only
  //     流水) → orders.status='paid' + order_events(payment_confirmed)。订单已 paid（上次确认在段2前
  //     中断）时跳过段1，直接重驱动段2——同一订单可安全重复调用本端点。
  //   段2（履约，OrderService.fulfill，独立事务）：按 orders.intent 建订阅 / 换版本 / 延期，经
  //     SubscriptionService 触发 provisioning webhook 通知产品侧。失败停在 paid，reconcile 兜底。
  //   orderId = billing.orders.id 或 order_no（resolveOrderId）。
  @Post(":orderId/offline-payment-confirm")
  @RequireStepUp()
  async confirmOfflinePayment(
    @Req() req: Request & RequestContext,
    @Param("orderId") orderId: string,
    @Body() body: OfflinePaymentConfirmBody,
  ): Promise<OrderOperationDetailRecord> {
    assertCanSettleOrderPayment(req);

    const actorId = requireOperatorId(req.user?.id);
    const orderEntityId = await this.resolveOrderId(orderId);

    let runStage2 = false;
    let retryStage2 = false;
    // Body validation is deferred INTO the transaction (product_321 P8 ③):
    // a stage-2 re-drive on a hung paid order has no cash to declare, so
    // forcing paidAmount>0/payerName up front made the re-drive unreachable
    // (round-3 review). The re-drive/strict decision is made under the row
    // lock — no probe race, no extra read path.
    let input: NormalizedOfflinePayment | undefined;

    const client = await this.rwPool.connect();
    try {
      await client.query("begin");

      // ① 锁定订单实体（锁序 §7：订单 → 账单 → 券）
      const ordResult = await client.query<OrderLockRow>(
        `select id, tenant_id, workspace_id, status, currency
           from billing.orders
          where id = $1
          for update`,
        [orderEntityId],
      );
      const ord = ordResult.rows[0];
      if (!ord) {
        throw new NotFoundException("Order not found");
      }
      if (ord.status === "fulfilled") {
        throw new BadRequestException("Order is already fulfilled");
      }
      if (!OPEN_ORDER_STATUSES.has(ord.status)) {
        throw new BadRequestException(
          "订单已关闭，不能确认收款（如需重开请先 restore）",
        );
      }

      // ② 锁定该订单最近一张未删账单（订单视图口径一致）
      const invoiceResult = await client.query<InvoiceLockRow>(
        `select id, tenant_id, payable_amount, paid_amount, bill_status, currency
           from billing.invoices
          where order_id = $1 and deleted_at is null
          order by created_at desc
          limit 1
          for update`,
        [ord.id],
      );
      const invoice = invoiceResult.rows[0];
      if (!invoice) {
        throw new BadRequestException(
          "Order has no billable invoice to settle",
        );
      }
      if (invoice.bill_status === "cancelled") {
        throw new BadRequestException("Cancelled invoice cannot be settled");
      }

      // 段1 是否已完成（可重驱动判定）：账单已足额付清 / 订单已 paid = 段1完成 →
      // 跳过段1，直接重驱动段2（履约）。
      const stage1Done =
        invoice.bill_status === "paid" || ord.status === "paid";
      runStage2 = stage1Done;
      retryStage2 = ord.status === "paid";
      input = runStage2
        ? relaxedRedriveInput(body)
        : normalizeOfflinePaymentBody(body);

      if (!stage1Done) {
        const payable = toNumber(invoice.payable_amount);
        const alreadyPaid = toNumber(invoice.paid_amount);
        const remaining = round2(payable - alreadyPaid);
        if (remaining <= 0) {
          throw new BadRequestException("Invoice has no outstanding balance");
        }

        // Declared-leg branch (product_321 P9): a customer-declared
        // pending_verify cash leg exists → the confirm FLIPS that leg (never
        // inserts a second row) and the amount must equal the declared amount
        // EXACTLY — mismatched real income goes through payment-reject.
        const legResult = await client.query<DeclaredLegRow>(
          `select id, total_amount, actor_id, channel_raw_data
             from billing.payments
            where bill_id = $1 and pay_status = 'pending_verify'
            order by created_at desc
            limit 1
            for update`,
          [invoice.id],
        );
        const declaredLeg = legResult.rows[0] ?? null;
        const credential = parseLegCredential(declaredLeg?.channel_raw_data);
        if (credential?.released)
          throw new BadRequestException("申报凭据已释放，不能确认收款。");
        let voucherOff = 0;

        if (declaredLeg) {
          const declaredAmount = toNumber(declaredLeg.total_amount);
          if (round2(input.paidAmount) !== declaredAmount) {
            throw new BadRequestException(
              `确认金额必须等于客户提交的付款金额 ${declaredAmount.toFixed(2)}；实收不符请退回付款信息（payment-reject）`,
            );
          }
          voucherOff = toNumber(credential?.voucherOff ?? 0);
          if (
            !Number.isFinite(voucherOff) ||
            voucherOff < 0 ||
            round2(input.paidAmount + voucherOff) !== remaining
          ) {
            throw new BadRequestException(
              "申报金额与当前账单不一致，请驳回申报后重新确认。",
            );
          }
        } else if (round2(input.paidAmount) !== remaining) {
          // No declared leg (legacy / post-reject manual settle): the same
          // full-amount rule — ≤ would keep breeding unterminable partial
          // orders through this side door (P9, round-3 review).
          throw new BadRequestException(
            `确认金额必须等于剩余应收 ${remaining.toFixed(2)}（系统不再受理部分到账；实收不符请线下协商退回/补齐）`,
          );
        }

        const tenantId = invoice.tenant_id;
        const currency = invoice.currency ?? ord.currency ?? "CNY";
        const payOrderNo = billingCode("PAY");
        const transactionNo = billingCode("TXN");

        // ③ append-only 资金流水。线下账单结算不改动预付款池，快照 before==after（池余额不变）。
        const poolBalance = await currentCreditsBalance(client, tenantId);
        const transactionResult = await client.query<InsertedIdRow>(
          `insert into billing.transactions (
             tenant_id, bill_id, transaction_no, trade_type, amount, currency,
             balance_before, balance_after, trade_status, related_no, remark,
             actor_type, actor_id, client_ip
           ) values (
             $1, $2, $3, 'adjust', $4, $5,
             $6, $6, 'success', $7, $8,
             'operator', $9, $10
           )
           returning id`,
          [
            tenantId,
            invoice.id,
            transactionNo,
            input.paidAmount,
            currency,
            poolBalance,
            input.transactionNo ?? payOrderNo,
            input.reason,
            actorId,
            extractClientIp(req),
          ],
        );
        const transactionId = transactionResult.rows[0]?.id ?? null;

        if (declaredLeg) {
          // ④a 翻转申报腿（pending_verify → paid，回填实收与流水）。
          await client.query(
            `update billing.payments
               set pay_status = 'paid',
                   paid_amount = $2,
                   transaction_id = $3,
                   paid_at = $4,
                   offline_pay_type = $5,
                   offline_payer_name = coalesce($6, offline_payer_name),
                   offline_pay_time = $4,
                   offline_evidence_url = coalesce($7, offline_evidence_url),
                   operate_remark = $8,
                   updated_at = now()
             where id = $1`,
            [
              declaredLeg.id,
              input.paidAmount,
              transactionId,
              input.paidAt,
              input.offlinePayType,
              input.payerName,
              input.evidenceUrl,
              input.reason,
            ],
          );

          // ④b 券 finalize（P7 终态）：代金券先落结算腿（pay_source='voucher'），
          // redemption 回填 payment_id / 折扣券回填申报时的负额行 id。凭据随腿
          // 携带（P10），此处不回查 promotion 配置。
          if (credential) {
            let voucherLegId: string | null = null;
            if (credential.creditVoucherId && voucherOff > 0) {
              const voucherLeg = await client.query<InsertedIdRow>(
                `insert into billing.payments (
                   tenant_id, bill_id, pay_order_no, pay_source,
                   total_amount, paid_amount, currency, pay_status, paid_at,
                   actor_type, actor_id, operate_remark
                 ) values ($1, $2, $3, 'voucher', $4, $4, $5, 'paid', $6,
                           'operator', $7, $8)
                 returning id`,
                [
                  tenantId,
                  invoice.id,
                  billingCode("PAY"),
                  voucherOff,
                  currency,
                  input.paidAt,
                  actorId,
                  input.reason,
                ],
              );
              voucherLegId = voucherLeg.rows[0]?.id ?? null;
            }
            const redemptionUser =
              credential.declaredBy ?? declaredLeg.actor_id;
            if (
              (credential.discountVoucherId || credential.creditVoucherId) &&
              !redemptionUser
            ) {
              // voucher_redemptions.user_id is NOT NULL FK→account.users; an
              // operator id is not a customer user — refuse rather than
              // corrupt the redemption ledger.
              throw new BadRequestException(
                "付款凭据缺少核销人，无法核销券（请退回付款信息后由客户重新提交）",
              );
            }
            // Guard above ensures non-null whenever a voucher participates.
            const scope = {
              tenantId,
              workspaceId: ord.workspace_id,
              userId: redemptionUser as string,
            };
            const finalizeInputs = [];
            if (credential.discountVoucherId) {
              finalizeInputs.push({
                orderId: ord.id,
                invoiceId: invoice.id,
                declarationPaymentId: declaredLeg.id,
                reservationId: credential.discountReservationId,
                actor: { realm: "operator" as const, id: actorId },
                voucherId: credential.discountVoucherId,
                kind: "discount" as const,
                scope,
                effectSnapshot: credential.discountEffectSnapshot ?? {},
                invoiceItemId: credential.discountItemId ?? null,
              });
            }
            if (credential.creditVoucherId) {
              finalizeInputs.push({
                orderId: ord.id,
                invoiceId: invoice.id,
                declarationPaymentId: declaredLeg.id,
                reservationId: credential.creditReservationId,
                actor: { realm: "operator" as const, id: actorId },
                voucherId: credential.creditVoucherId,
                kind: "credit_voucher" as const,
                scope,
                effectSnapshot: credential.creditEffectSnapshot ?? {},
                paymentId: voucherLegId,
              });
            }
            if (finalizeInputs.length > 0) {
              await this.promotion.finalizeReserved(client, finalizeInputs);
            }
          }
        } else {
          // ④c 无申报腿：保留原插行路径（历史遗留订单向后兼容）。
          await client.query(
            `insert into billing.payments (
               tenant_id, bill_id, transaction_id, pay_order_no, pay_source,
               offline_pay_type, offline_payer_name, offline_pay_time, offline_evidence_url,
               total_amount, paid_amount, currency, pay_status, paid_at,
               actor_type, actor_id, operate_remark
             ) values (
               $1, $2, $3, $4, 'offline',
               $5, $6, $7, $8,
               $9, $9, $10, 'paid', $7,
               'operator', $11, $12
             )`,
            [
              tenantId,
              invoice.id,
              transactionId,
              payOrderNo,
              input.offlinePayType,
              input.payerName,
              input.paidAt,
              input.evidenceUrl,
              input.paidAmount,
              currency,
              actorId,
              input.reason,
            ],
          );
        }

        // ⑤ 回写账单：累加实收（现金 + 券腿），足额转 paid（并落 paid_at）。
        // 恒等校验下必然足额；条件保留为防御。
        //
        // 不写 invoices.transaction_no：它是 `_no` 锚点列（98_column_locks 规则②），
        // platform_svc 对它没有 UPDATE 权限——2026-09-02 生产实测整条确认收款事务因
        // 此 42501 回滚（开发库以 owner 连库，列锁对 owner 无效，从没炸过）。流水与
        // 账单的关联本就在 transactions.bill_id 上，账单侧读时按它派生（billing.router）。
        const newPaid = round2(alreadyPaid + input.paidAmount + voucherOff);
        const fullySettled = newPaid >= payable;
        await client.query(
          `update billing.invoices
           set paid_amount = $2,
               bill_status = case when $3 then 'paid' else 'partial' end,
               paid_at = case when $3 then $4 else paid_at end,
               payment_method = 'offline',
               updated_at = now()
           where id = $1`,
          [invoice.id, newPaid, fullySettled, input.paidAt],
        );

        // ⑥ 订单实体：足额 → paid（段2 履约再翻 fulfilled）；部分到账停在原态、不履约，只留事件。
        if (fullySettled) {
          await client.query(
            `update billing.orders
                set status = 'paid', paid_at = coalesce($2, paid_at, now()), updated_at = now()
              where id = $1 and status in ('pending_payment', 'pending_verify')`,
            [ord.id, input.paidAt],
          );
          runStage2 = true;
        }
        await client.query(
          `insert into billing.order_events (
             order_id, event_type, from_status, to_status, actor_type, actor_id, remark, client_ip
           ) values ($1, 'payment_confirmed', $2, $3, 'operator', $4, $5, $6)`,
          [
            ord.id,
            ord.status,
            fullySettled ? "paid" : ord.status,
            actorId,
            input.reason,
            extractClientIp(req),
          ],
        );
      }

      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }

    // 段2：履约走 OrderService（独立事务）——按 intent 建订阅 / 换版本 / 延期，
    // 经 SubscriptionService 触发 provisioning webhook（product_330 §4）。
    if (runStage2) {
      await this.orders.fulfill(orderEntityId, {
        actorType: "operator",
        actorId,
        remark: input?.reason ?? "manual stage-2 re-drive",
        clientIp: extractClientIp(req),
        ...(retryStage2 ? { manualRetry: true } : {}),
      });
    }

    // 复用只读链路合成最新订单详情返回（前端期望 OrderOperationDetailRecord）。
    const detail = await this.getOrder(req, orderEntityId);
    if (!detail) {
      throw new NotFoundException("Order not found after confirmation");
    }
    return detail;
  }

  // 驳回付款申报（product_321 P9/P8b）：现金腿 pending_verify → failed（原因落 status_msg，
  //   透传用户付款页横幅）+ 完整释放编排（券回 assigned + 计价层回滚 + 凭据 released）+
  //   histories payment_rejected（TTL 重锚）。与确认同码同级（commerce:payment.settle +
  //   step-up）——驳回申报与确认收款是同一职责的正反面。
  @Post(":orderId/payment-reject")
  @RequireStepUp()
  async rejectPaymentDeclaration(
    @Req() req: Request & RequestContext,
    @Param("orderId") orderId: string,
    @Body() body: VoidOrderBody,
  ): Promise<OrderOperationDetailRecord> {
    assertCanSettleOrderPayment(req);

    const actorId = requireOperatorId(req.user?.id);
    const orderEntityId = await this.resolveOrderId(orderId);
    const reason = normalizeVoidReason(body);

    const client = await this.rwPool.connect();
    try {
      await client.query("begin");

      // 锁序 §7：先订单行，再账单，再券。
      const ordResult = await client.query<OrderLockRow>(
        `select id, tenant_id, workspace_id, status, currency
           from billing.orders
          where id = $1
          for update`,
        [orderEntityId],
      );
      const ord = ordResult.rows[0];
      if (!ord) throw new NotFoundException("Order not found");
      if (ord.status !== "pending_verify") {
        throw new BadRequestException("订单不是待核验状态，无法退回付款信息");
      }

      const invoiceResult = await client.query<InvoiceLockRow>(
        `select id, tenant_id, payable_amount, paid_amount, bill_status, currency
           from billing.invoices
          where order_id = $1 and deleted_at is null
          order by created_at desc
          limit 1
          for update`,
        [ord.id],
      );
      const invoice = invoiceResult.rows[0];
      if (!invoice) {
        throw new BadRequestException("Order has no invoice");
      }

      const legResult = await client.query<DeclaredLegRow>(
        `select id, total_amount, actor_id, channel_raw_data
           from billing.payments
          where bill_id = $1 and pay_status = 'pending_verify'
          order by created_at desc
          limit 1
          for update`,
        [invoice.id],
      );
      const declaredLeg = legResult.rows[0];
      if (!declaredLeg) {
        throw new BadRequestException("该订单没有待确认的付款信息");
      }
      const credential = parseLegCredential(declaredLeg.channel_raw_data);

      // P8b 前置守卫：本单已有 redemption（券已 finalize）说明状态错乱，拒绝
      // 自动回滚（会断 redemption FK / 事后追折），转人工。
      if (credential?.discountVoucherId || credential?.creditVoucherId) {
        const redeemed = await client.query(
          `select 1 from promotion.voucher_redemptions
            where voucher_id = any($1::uuid[]) limit 1`,
          [
            [credential.discountVoucherId, credential.creditVoucherId].filter(
              Boolean,
            ),
          ],
        );
        if (redeemed.rows[0]) {
          throw new BadRequestException(
            "本次付款使用的卡券已核销，不能自动退回付款信息（状态异常，请人工处理）",
          );
        }
      }

      // ① 现金腿 → failed（status_msg=原因，付款页横幅取 histories remark）。
      await client.query(
        `update billing.payments
            set pay_status = 'failed', status_msg = $2, closed_at = now(),
                updated_at = now()
          where id = $1`,
        [declaredLeg.id, reason],
      );

      // Release only this declaration's reservation; stale retries cannot free a later reservation.
      if (credential?.discountVoucherId || credential?.creditVoucherId) {
        await this.promotion.releaseReserved(client, {
          orderId: ord.id,
          invoiceId: invoice.id,
          declarationPaymentId: declaredLeg.id,
          discountReservationId: credential.discountReservationId,
          creditReservationId: credential.creditReservationId,
          reason: "rejected",
          actor: { realm: "operator", id: actorId },
          discountVoucherId: credential.discountVoucherId,
          creditVoucherId: credential.creditVoucherId,
        });
      }

      // ③ 计价层回滚（P8b 步 2）：软删折扣负额行 + 归还原价（缺此步 = 驳回后
      // 重申报少付差额 / 换券双重折扣，round-1 blocker）。
      await client.query(
        `update billing.invoice_items
            set deleted_at = now(), updated_at = now()
          where bill_id = $1 and item_type = 'discount' and deleted_at is null`,
        [invoice.id],
      );
      await client.query(
        `update billing.invoices i set
           total_amount = agg.total,
           payable_amount = agg.total,
           discount_amount = agg.discount_off,
           updated_at = now()
          from (
            select coalesce(sum(total_amount), 0) as total,
                   coalesce(abs(sum(total_amount) filter (where item_type = 'discount')), 0) as discount_off
              from billing.invoice_items
             where bill_id = $1 and deleted_at is null
          ) agg
         where i.id = $1`,
        [invoice.id],
      );

      // ④ 凭据 released=true（P10 防重放）。
      await client.query(
        `update billing.payments
            set channel_raw_data = jsonb_set(coalesce(channel_raw_data, '{}'::jsonb),
                                             '{settlement,released}', 'true'::jsonb),
                updated_at = now()
          where id = $1`,
        [declaredLeg.id],
      );

      // ⑤ 订单实体回到 pending_payment + order_events payment_rejected
      //   （P4 TTL 重锚 + 付款页横幅来源，remark = 驳回原因）。
      await client.query(
        `update billing.orders
            set status = 'pending_payment', declared_at = null, updated_at = now()
          where id = $1 and status = 'pending_verify'`,
        [ord.id],
      );
      await client.query(
        `insert into billing.order_events (
           order_id, event_type, from_status, to_status, actor_type, actor_id, remark, client_ip
         ) values ($1, 'payment_rejected', 'pending_verify', 'pending_payment', 'operator', $2, $3, $4)`,
        [ord.id, actorId, reason, extractClientIp(req)],
      );

      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }

    // 事务外发通知（2026-09-25）：此前驳回的唯一出口是付款页顶部那条横幅，客户不回那一
    // 页就不知道要重新申报——而倒计时已经重新开始走了。发不出去只记日志，不影响驳回结果。
    await this.orders.notifyPaymentRejected(orderEntityId, reason);

    const detail = await this.getOrder(req, orderEntityId);
    if (!detail) {
      throw new NotFoundException("Order not found after reject");
    }
    return detail;
  }

  // 作废未付订单（product_320 §4.3）：仅限 pending_payment / pending_verify 且尚无实收；
  //   已收款的订单请走结算而非作废。危码 commerce:order.void。
  //   product_321 P2：存在 pending_verify 申报腿时 repo 守卫 409（先驳回申报再作废）。
  @Post(":orderId/void")
  @RequireStepUp()
  async voidOrder(
    @Req() req: Request & RequestContext,
    @Param("orderId") orderId: string,
    @Body() body: VoidOrderBody,
  ): Promise<OrderOperationDetailRecord> {
    assertCanVoidOrder(req);

    const actorId = requireOperatorId(req.user?.id);
    const orderEntityId = await this.resolveOrderId(orderId);
    const reason = normalizeVoidReason(body);

    await this.orders.cancel(orderEntityId, {
      actorType: "operator",
      actorId,
      remark: reason,
      clientIp: extractClientIp(req),
    });

    const detail = await this.getOrder(req, orderEntityId);
    if (!detail) {
      throw new NotFoundException("Order not found after void");
    }
    return detail;
  }

  // 恢复被作废/超时关闭的未付订单（撤销 void/expire）：cancelled / expired 且无实收
  // 才可恢复（repo 守卫）；已履约订单的退量走退款（P2），不在本端点范围内。
  // 危码独立 commerce:order.restore。
  @Post(":orderId/restore")
  @RequireStepUp()
  async restoreOrder(
    @Req() req: Request & RequestContext,
    @Param("orderId") orderId: string,
    @Body() body: VoidOrderBody,
  ): Promise<OrderOperationDetailRecord> {
    assertCanRestoreOrder(req);

    const actorId = requireOperatorId(req.user?.id);
    const orderEntityId = await this.resolveOrderId(orderId);
    const reason = normalizeVoidReason(body);

    await this.orders.restore(orderEntityId, {
      actorType: "operator",
      actorId,
      remark: reason,
      clientIp: extractClientIp(req),
    });

    const detail = await this.getOrder(req, orderEntityId);
    if (!detail) {
      throw new NotFoundException("Order not found after restore");
    }
    return detail;
  }

  // ── 退款（product_330 §5，owner 决策 3）──────────────────────────────────────
  // 审核（同意 / 驳回）与执行（已按原渠道打款后）都是钱的动作，复用 commerce:payment.settle
  // + step-up；执行 = 冲正流水 + 订单 refunded + 订阅回滚到未订阅。

  @Post(":orderId/refund-audit")
  @RequireStepUp()
  async auditRefund(
    @Req() req: Request & RequestContext,
    @Param("orderId") orderId: string,
    @Body() body: RefundAuditBody,
  ): Promise<OrderOperationDetailRecord> {
    assertCanSettleOrderPayment(req);
    assertCanReadOrders(req);
    const actorId = requireOperatorId(req.user?.id);
    const decision = body?.decision;
    if (decision !== "approved" && decision !== "rejected") {
      throw new BadRequestException("decision must be approved or rejected");
    }
    const remark = normalizeVoidReason({ reason: body?.remark ?? "" });
    const { orderEntityId, refundId, expected } =
      await this.resolveRefundTarget(orderId, body);
    await this.orders.auditRefund(refundId, {
      decision,
      remark,
      operatorId: actorId,
      clientIp: extractClientIp(req),
      expected,
    });
    const detail = await this.getOrder(req, orderEntityId);
    if (!detail) throw new NotFoundException("Order not found after audit");
    return detail;
  }

  @Post(":orderId/refund-transfer")
  @RequireStepUp()
  async registerRefundTransfer(
    @Req() req: Request & RequestContext,
    @Param("orderId") orderId: string,
    @Body() body: RefundOperationBody,
  ): Promise<OrderOperationDetailRecord> {
    assertCanSettleOrderPayment(req);
    assertCanReadOrders(req);
    const actorId = requireOperatorId(req.user?.id);
    const reason = normalizeVoidReason(body);
    const transfer = parseRefundTransfer(body?.transfer);
    if (!transfer) throw new BadRequestException("请填写打款凭证");
    const { orderEntityId, refundId, expected } =
      await this.resolveRefundTarget(orderId, body);
    await this.orders.initiateRefundTransfer(
      refundId,
      { ...transfer, remark: reason },
      {
        actorType: "operator",
        actorId,
        remark: reason,
        clientIp: extractClientIp(req),
      },
      expected,
    );
    const detail = await this.getOrder(req, orderEntityId);
    if (!detail)
      throw new NotFoundException("Order not found after payout registration");
    return detail;
  }

  @Post(":orderId/refund-execute")
  @RequireStepUp()
  async executeRefund(
    @Req() req: Request & RequestContext,
    @Param("orderId") orderId: string,
    @Body() body: RefundOperationBody,
  ): Promise<OrderOperationDetailRecord> {
    assertCanSettleOrderPayment(req);
    assertCanReadOrders(req);
    const actorId = requireOperatorId(req.user?.id);
    const remark = normalizeVoidReason(body);
    const transfer = parseRefundTransfer(body?.transfer);
    const { orderEntityId, refundId, expected } =
      await this.resolveRefundTarget(orderId, body);
    await this.orders.executeRefund(
      refundId,
      {
        actorType: "operator",
        actorId,
        remark,
        clientIp: extractClientIp(req),
      },
      { expected, ...(transfer ? { transfer } : {}) },
    );
    const detail = await this.getOrder(req, orderEntityId);
    if (!detail) throw new NotFoundException("Order not found after refund");
    return detail;
  }

  /** Scope stale requests to the exact refund shown in the order detail. */
  private async resolveRefundTarget(
    orderId: string,
    body: RefundExpectationBody,
  ) {
    const expected = parseRefundExpectation(body);
    const orderEntityId = await this.resolveOrderId(orderId);
    const refund = await this.orders.getRefundForOrder(orderEntityId);
    if (!refund || refund.refundNo !== body.refundNo)
      throw new ConflictException("当前退款单已变化，请刷新后核对");
    return { orderEntityId, refundId: refund.id, expected };
  }

  /**
   * 运营发起退款（2026-09-25 批 6）：自动资格判定的**逃生口**。
   *
   * 此前运营没有任何办法给客户发起一笔退款——本路由只有审核 / 执行 / 标失败，三个都作用
   * 在已存在的退款单上；创建那一步只有客户自助那条路，而它被六条资格判定卡着。24 小时窗
   * 口一过，计费错误、服务事故、上一次误驳回、客服已答应的承诺，全都退不了。
   *
   * 放开的是**政策**（时间窗 / 是否首购 / 用量），不放开的是**事实与账目完整性**（未履约、
   * 0 元单、已有在途退款单）——判据见 service 层那段注释。
   *
   * 同码同门（`commerce:payment.settle` + step-up）：它与审核 / 执行是同一类动作，权限尺度
   * 不该有差别。要收得更紧（例如只给 super）是角色目录里把这个码从非 super 角色摘掉的事，
   * 不是这里再加一层。理由必填，会带前缀落进 refund_reason 与 order_events。
   */
  @Post(":orderId/refund-create")
  @RequireStepUp()
  async createRefund(
    @Req() req: Request & RequestContext,
    @Param("orderId") orderId: string,
    @Body() body: VoidOrderBody & { amount?: string },
  ): Promise<OrderOperationDetailRecord> {
    assertCanSettleOrderPayment(req);
    const actorId = requireOperatorId(req.user?.id);
    const orderEntityId = await this.resolveOrderId(orderId);
    const reason = normalizeVoidReason(body);
    const amount =
      typeof body?.amount === "string" && body.amount.trim()
        ? body.amount.trim()
        : undefined;
    await this.orders.createOperatorRefund({
      orderId: orderEntityId,
      reason,
      operatorId: actorId,
      ...(amount ? { amount } : {}),
      clientIp: extractClientIp(req),
    });
    const detail = await this.getOrder(req, orderEntityId);
    if (!detail)
      throw new NotFoundException("Order not found after refund create");
    return detail;
  }

  /**
   * 退款执行失败（2026-09-25）：钱**没有**打出去（账号不对、银行退回）。
   *
   * 与 refund-execute 成对、同码同级（`commerce:payment.settle` + step-up）：两个动作都
   * 在陈述「那笔钱到底怎么了」，权限尺度不该有差别。原因必填——它既是给客户那封通知的
   * 依据，也是 order_events 时间线上唯一能解释这一步的记录。
   *
   * 订单与订阅都不动。客户可以再申请一次（资格判定明确排除 failed），但 24 小时窗口仍
   * 在走，所以通知里那句「尽快联系客服」是实话，不是客套。
   */
  @Post(":orderId/refund-fail")
  @RequireStepUp()
  async failRefund(
    @Req() req: Request & RequestContext,
    @Param("orderId") orderId: string,
    @Body() body: RefundOperationBody,
  ): Promise<OrderOperationDetailRecord> {
    assertCanSettleOrderPayment(req);
    assertCanReadOrders(req);
    const actorId = requireOperatorId(req.user?.id);
    const reason = normalizeVoidReason(body);
    const { orderEntityId, refundId, expected } =
      await this.resolveRefundTarget(orderId, body);
    await this.orders.failRefund(
      refundId,
      reason,
      {
        actorType: "operator",
        actorId,
        remark: reason,
        clientIp: extractClientIp(req),
      },
      expected,
    );
    const detail = await this.getOrder(req, orderEntityId);
    if (!detail)
      throw new NotFoundException("Order not found after refund failure");
    return detail;
  }
}

// 读取租户预付款池当前余额（无池视为 0）——供流水 balance 快照。
async function currentCreditsBalance(
  client: PoolClient,
  tenantId: string,
): Promise<number> {
  const { rows } = await client.query<{ balance: string | number | null }>(
    `select balance from billing.credits where tenant_id = $1`,
    [tenantId],
  );
  return round2(toNumber(rows[0]?.balance ?? 0));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

// 可视码：{PREFIX}-{YYYYMM}-{10位}。唯一约束（uq_payments_pay_order_no / uq_transactions_transaction_no）兜底防重。
function billingCode(prefix: string): string {
  const now = new Date();
  const ym = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const suffix = randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase();
  return `${prefix}-${ym}-${suffix}`;
}

// 版本位/变体位刻意不卡：判据与理由见 governance.shared.ts 的 `UUID_RE` 注释
//（校验器不该比存储层更严；种子 id 的变体位是段值本身，如 …-4000-d000-…）。
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireOperatorId(value: string | undefined): string {
  if (!value || !UUID_RE.test(value)) {
    throw new UnauthorizedException("Invalid platform admin principal");
  }
  return value;
}

const OFFLINE_PAY_TYPES: ReadonlySet<OrderOfflinePaymentType> = new Set([
  "bank_transfer",
  "cash",
  "other",
]);

function normalizeOfflinePaymentBody(
  body: OfflinePaymentConfirmBody,
): NormalizedOfflinePayment {
  if (!body || typeof body !== "object") {
    throw new BadRequestException("Request body is required");
  }

  const rawPaidAmount = Number(body.paidAmount);
  if (!Number.isFinite(rawPaidAmount) || rawPaidAmount <= 0) {
    throw new BadRequestException("paidAmount must be a positive number");
  }
  // 资金类有且只有两位小数（owner 2026-09-03）：不再 round2 静默改数，多出来的小数直接拒绝。
  if (round2(rawPaidAmount) !== rawPaidAmount) {
    throw new BadRequestException("paidAmount 最多两位小数");
  }
  const paidAmount = rawPaidAmount;

  const offlinePayType = body.offlinePayType;
  if (!OFFLINE_PAY_TYPES.has(offlinePayType)) {
    throw new BadRequestException("Invalid offlinePayType");
  }

  const payerName =
    typeof body.payerName === "string" ? body.payerName.trim() : "";
  if (!payerName) {
    throw new BadRequestException("payerName is required");
  }

  const paidAt = parseTimestamp(body.paidAt);
  if (!paidAt) {
    throw new BadRequestException("paidAt must be a valid timestamp");
  }

  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!reason) {
    throw new BadRequestException("reason is required");
  }

  return {
    paidAmount,
    offlinePayType,
    payerName,
    paidAt,
    transactionNo: trimOrNull(body.transactionNo),
    evidenceUrl: trimOrNull(body.evidenceUrl),
    reason,
  };
}

// Stage-2 re-drive body (product_321 P8 ③): money already settled — only an
// optional reason is meaningful; declaration fields are not required.
function relaxedRedriveInput(
  body: OfflinePaymentConfirmBody | undefined,
): NormalizedOfflinePayment {
  const reason =
    body && typeof body.reason === "string" && body.reason.trim()
      ? body.reason.trim()
      : "manual stage-2 re-drive";
  return {
    paidAmount: 0,
    offlinePayType: "other",
    payerName: "",
    paidAt: new Date().toISOString(),
    transactionNo: null,
    evidenceUrl: null,
    reason,
  };
}

function trimOrNull(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeVoidReason(body: VoidOrderBody): string {
  const reason =
    body && typeof body.reason === "string" ? body.reason.trim() : "";
  if (reason.length < 4) {
    throw new BadRequestException("reason must be at least 4 characters");
  }
  return reason;
}

interface VoidOrderBody {
  reason: string;
}

interface RefundExpectationBody {
  refundNo?: unknown;
  amount?: unknown;
  currency?: unknown;
  transferAttempt?: unknown;
  refundStatus?: unknown;
}

interface RefundAuditBody extends RefundExpectationBody {
  decision?: string;
  remark?: string;
}

interface RefundOperationBody extends VoidOrderBody, RefundExpectationBody {
  transfer?: unknown;
}

function parseRefundExpectation(
  body: RefundExpectationBody,
): RefundExpectation {
  const { refundNo, amount, currency, transferAttempt, refundStatus } = body;
  if (
    typeof refundNo !== "string" ||
    !refundNo.trim() ||
    refundNo.length > 64 ||
    typeof amount !== "string" ||
    !/^\d{1,10}\.\d{2}$/.test(amount) ||
    Number(amount) <= 0 ||
    typeof currency !== "string" ||
    currency.length === 0 ||
    currency.length > 16 ||
    typeof transferAttempt !== "number" ||
    !Number.isInteger(transferAttempt) ||
    transferAttempt < 0 ||
    transferAttempt > 2_147_483_647 ||
    (refundStatus !== "pending" &&
      refundStatus !== "processing" &&
      refundStatus !== "failed")
  )
    throw new BadRequestException("退款确认信息不完整，请刷新订单后重试");
  return { amount, currency, transferAttempt, refundStatus };
}

function requiredRefundField(
  raw: unknown,
  label: string,
  maxLength: number,
): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || value.length > maxLength)
    throw new BadRequestException(`${label}须填写，最多 ${maxLength} 个字符`);
  return value;
}

function parseRefundTransfer(raw: unknown): RefundTransferInput | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new BadRequestException("打款凭证格式无效");
  const input = raw as Record<string, unknown>;
  if (input.channel !== "bank_transfer" && input.channel !== "alipay")
    throw new BadRequestException("退款渠道无效");
  const reference = requiredRefundField(input.reference, "回单号", 128);
  if (/[\r\n：→]/u.test(reference))
    throw new BadRequestException("回单号含无效字符");
  const transferDate = requiredRefundField(
    input.transferDate,
    "实际打款日期",
    10,
  );
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(transferDate) ||
    transferDate.startsWith("0000") ||
    !parseTimestamp(transferDate)?.startsWith(transferDate)
  )
    throw new BadRequestException("实际打款日期无效");
  const transfer = {
    channel: input.channel,
    reference,
    transferDate,
  } satisfies RefundTransferInput;
  if (input.recipient === undefined) return transfer;
  if (
    input.channel !== "bank_transfer" ||
    !input.recipient ||
    typeof input.recipient !== "object" ||
    Array.isArray(input.recipient)
  )
    throw new BadRequestException("收款账户格式无效");
  const account = input.recipient as Record<string, unknown>;
  return {
    ...transfer,
    recipient: {
      accountName: requiredRefundField(account.accountName, "收款户名", 128),
      bankName: requiredRefundField(account.bankName, "开户行", 128),
      bankAccount: requiredRefundField(account.bankAccount, "收款账号", 64),
    },
  };
}

function parseTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

interface OfflinePaymentConfirmBody {
  paidAmount: number;
  offlinePayType: OrderOfflinePaymentType;
  payerName: string;
  paidAt: string;
  transactionNo?: string | null;
  evidenceUrl?: string | null;
  reason: string;
}

interface NormalizedOfflinePayment {
  paidAmount: number;
  offlinePayType: OrderOfflinePaymentType;
  payerName: string;
  paidAt: string;
  transactionNo: string | null;
  evidenceUrl: string | null;
  reason: string;
}

/** billing.orders 行锁投影（product_330 P1-b2）。 */
interface OrderLockRow {
  id: string;
  tenant_id: string;
  workspace_id: string;
  status: string;
  currency: string | null;
}

/** 可确认收款的订单态：未付 / 已申报 / 已收款未履约（重驱动）。 */
const OPEN_ORDER_STATUSES: ReadonlySet<string> = new Set([
  "pending_payment",
  "pending_verify",
  "paid",
]);

interface DeclaredLegRow {
  id: string;
  total_amount: string | number | null;
  actor_id: string | null;
  channel_raw_data: unknown;
}

/** Settlement credential carried on the declared cash leg (product_321 P10). */
interface LegCredential {
  discountReservationId: string | null;
  creditReservationId: string | null;
  discountVoucherId: string | null;
  creditVoucherId: string | null;
  voucherOff: string | number | null;
  released: boolean;
  discountItemId: string | null;
  discountEffectSnapshot: Record<string, unknown> | null;
  creditEffectSnapshot: Record<string, unknown> | null;
  declaredBy: string | null;
}

function parseLegCredential(raw: unknown): LegCredential | null {
  if (!raw || typeof raw !== "object") return null;
  const settlement = (raw as { settlement?: unknown }).settlement;
  if (!settlement || typeof settlement !== "object") return null;
  const s = settlement as Record<string, unknown>;
  return {
    discountReservationId:
      typeof s.discountReservationId === "string"
        ? s.discountReservationId
        : null,
    creditReservationId:
      typeof s.creditReservationId === "string" ? s.creditReservationId : null,
    discountVoucherId:
      typeof s.discountVoucherId === "string" ? s.discountVoucherId : null,
    creditVoucherId:
      typeof s.creditVoucherId === "string" ? s.creditVoucherId : null,
    voucherOff:
      typeof s.voucherOff === "string" || typeof s.voucherOff === "number"
        ? s.voucherOff
        : null,
    released: s.released === true,
    discountItemId:
      typeof s.discountItemId === "string" ? s.discountItemId : null,
    discountEffectSnapshot:
      s.discountEffectSnapshot && typeof s.discountEffectSnapshot === "object"
        ? (s.discountEffectSnapshot as Record<string, unknown>)
        : null,
    creditEffectSnapshot:
      s.creditEffectSnapshot && typeof s.creditEffectSnapshot === "object"
        ? (s.creditEffectSnapshot as Record<string, unknown>)
        : null,
    declaredBy: typeof s.declaredBy === "string" ? s.declaredBy : null,
  };
}

interface InvoiceLockRow {
  id: string;
  tenant_id: string;
  payable_amount: string | number | null;
  paid_amount: string | number | null;
  bill_status: string;
  currency: string | null;
}

interface InsertedIdRow {
  id: string;
}

// TD-027: order is a read-only synthetic view (no order table) — order.read.
// Its one write (offline-payment-confirm) is money-in confirmation, gated as the
// 危 commerce:payment.settle (same class as payments verify) + @RequireStepUp.
function assertCanReadOrders(req: Request & RequestContext): void {
  assertAnyCapability(req, ["commerce:order.read"]);
}

function assertCanSettleOrderPayment(req: Request & RequestContext): void {
  assertAnyCapability(req, ["commerce:payment.settle"]);
}

// Void rejects an UNPAID order (no money moves) — distinct danger class from
// settle, gated on its own commerce:order.void code (product_320 §4.3).
function assertCanVoidOrder(req: Request & RequestContext): void {
  assertAnyCapability(req, ["commerce:order.void"]);
}

// Restore undoes a void/expire on a never-activated pending order — its own
// danger class (reopens a closed bill), gated on commerce:order.restore.
function assertCanRestoreOrder(req: Request & RequestContext): void {
  assertAnyCapability(req, ["commerce:order.restore"]);
}

// 申报人的邮箱 / 手机按 user:pii.read 危码脱敏（订单详情重设计 §3.3，与 accounts.router
// 同一道闸门、同一套掩码）。闸门与掩码住在 ../lib/pii-mask——同一条规则此前在这里与
// accounts.router 各有一份复制品，2026-09-28 运营待办接口要用第三份时收成一处。

/**
 * 付款时效兜底（P4）：2026-08-20 起每张单自带 payment_ttl_minutes，env 只给更早的存量行
 * 兜底。读法与 console-bff / platform-api 的超时扫描**逐字相同**（ORDER_PAYMENT_TTL_MINUTES，
 * 默认 30）。生产的 .env.admin-bff 没配这个键——但 console-bff 与 platform-api 的 example
 * 也只是注释掉的默认值，三边都落在 30；只有运营在别的服务单独调过这个值而这里没跟上，
 * 且订单还是存量无 TTL 那批，截止时刻才会对不上。
 */
function paymentTtlFallbackMinutes(): number {
  const raw = Number(process.env["ORDER_PAYMENT_TTL_MINUTES"]);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 30;
}

// ── 合成主 SELECT（product_330 P1-b2）：billing.orders 为订单主体，横向取最近账单/支付（LATERAL），
//   套餐名取 plan_versions→plans；履约后的订阅经 ord.subscription_id。
//   region 无 province/city 源列 → 空态兜底；operatorName 按 created_by_type 解 admin.operator_account。
const ORDER_BASE_SQL = `
select
  ord.id,
  ord.order_no,
  ord.status                       as order_entity_status,
  ord.intent                       as order_intent,
  ord.cycle_unit,
  ord.payable_amount               as order_payable_amount,
  ord.currency,
  ord.created_by_type,
  ord.created_at,
  ord.updated_at,
  ord.subscription_id              as fulfilled_subscription_id,
  tsub.status                      as target_subscription_status,
  -- 2026-09-27 订单详情页重构：下面这批列此前有的选了没进记录（intent）、有的根本没选。
  -- 运营要回答「什么单、卡在哪一步、我该做什么」，每一列都对应页面上一句话。
  ord.auto_renew                   as order_auto_renew,
  ord.list_amount                  as order_list_amount,
  ord.credit_amount                as order_credit_amount,
  ord.leftover_amount              as order_leftover_amount,
  ord.close_reason                 as order_close_reason,
  ord.payment_ttl_minutes          as order_payment_ttl_minutes,
  -- 付款倒计时锚点：与 pg-order.repository.findExpiredIds / console-bff 的 ttl_anchor
  -- 同一条表达式——创建时刻与最近一次驳回申报取晚者。三处若不同式，运营看到的截止
  -- 时刻就会和系统真正关单的时刻对不上。
  greatest(
    ord.created_at,
    coalesce((
      select max(e.created_at) from billing.order_events e
       where e.order_id = ord.id and e.event_type = 'payment_rejected'
    ), ord.created_at)
  )                                as ttl_anchor,
  tsub.start_at                    as target_subscription_start_at,
  tsub.end_at                      as target_subscription_end_at,
  tsub.auto_renew                  as target_subscription_auto_renew,
  -- 申报人（owner 2026-09-27：必须放，客服要能联系到人）：申报腿 actor → account.users。
  -- 只投影显示名 / 登录句柄 / 邮箱 / 手机，不投影 id——UUID 不进 payload。
  dup.display_name                 as declared_by_display_name,
  du.account                       as declared_by_account,
  du.email                         as declared_by_email,
  du.phone                         as declared_by_phone,
  bc.contact_type                  as billing_contact_type,
  bc.name                          as billing_contact_name,
  bc.email                         as billing_contact_email,
  bc.phone                         as billing_contact_phone,
  tier.tier                        as tier_code,
  tenant.id                        as tenant_id,
  tenant.tenant_no::text           as tenant_code,
  tenant.name                      as tenant_name,
  tenant.type                      as tenant_type,
  profile.industry                 as industry,
  plan.plan_code                   as plan_code,
  plan.plan_name                   as plan_name,
  op.display_name                  as operator_name,
  inv.id                           as bill_id,
  inv.bill_no                      as bill_no,
  inv.bill_status                  as bill_status,
  inv.payable_amount               as bill_payable_amount,
  inv.paid_amount                  as bill_paid_amount,
  inv.paid_at                      as bill_paid_at,
  pay.id                           as payment_id,
  pay.pay_order_no                 as payment_no,
  pay.pay_source                   as pay_source,
  pay.pay_method                   as pay_method,
  pay.pay_status                   as pay_status,
  pay.paid_amount                  as payment_paid_amount,
  pay.paid_at                      as payment_paid_at,
  -- 客户申报（product_321 P8/P10）：lateral 一直在，列曾漏出 SELECT，于是接口的
  -- declaredPayment 恒为 null——admin 上「驳回申报」按钮从来渲染不出来、确认弹窗也锁不住
  -- 申报金额（服务端仍拦，只是运营看不见为什么）。2026-09-27 生产实单抓到。
  declared.declared_channel,
  declared.declared_payer,
  declared.declared_transaction_no,
  declared.declared_remark,
  declared.declared_amount,
  declared.declared_at,
  rf.refund_id,
  rf.refund_no,
  rf.refund_amount,
  rf.refund_reason,
  rf.refund_audit_status,
  rf.refund_audit_remark,
  rf.refund_status,
  rf.refund_currency,
  rf.refund_transfer_channel,
  rf.refund_transfer_reference,
  rf.refund_transfer_date,
  rf.refund_transfer_attempt,
  rf.refund_has_recipient,
  rf.refund_payment_source,
  rf.refund_requested_at,
  rf.refund_audited_at,
  rf.refund_refunded_at
from billing.orders ord
join tenancy.tenants tenant on tenant.id = ord.tenant_id
-- 履约后的订阅（new：新建；upgrade/renew：被升级 / 被续订的那条）
left join metering.subscriptions tsub on tsub.id = ord.subscription_id
left join tenancy.tenant_profiles profile on profile.tenant_id = tenant.id
left join product.plan_versions pv on pv.id = ord.plan_version_id
left join product.plans plan on plan.id = pv.plan_id
left join admin.operator_account op
  on op.id = ord.created_by_id and ord.created_by_type = 'operator'
-- 档位 = 目标套餐版本上本产品的主组件 tier（与订阅管理页同一口径）
left join lateral (
  select pc.tier from product.plan_components pc
   where pc.plan_version_id = ord.plan_version_id and pc.product_id = ord.product_id
   order by (pc.component_role = 'primary') desc, pc.priority asc
   limit 1
) tier on true
left join lateral (
  select i.id, i.bill_no, i.bill_status, i.payable_amount, i.paid_amount, i.paid_at
  from billing.invoices i
  where i.order_id = ord.id and i.deleted_at is null
  order by i.created_at desc
  limit 1
) inv on true
left join lateral (
  select p.id, p.pay_order_no, p.pay_source, p.pay_method, p.pay_status, p.paid_amount, p.paid_at
  from billing.payments p
  where p.bill_id = inv.id
  -- Representative leg: cash before voucher (product_321 §4.2 — a paid
  -- voucher leg is newest after confirm and would shadow the cash leg,
  -- showing the reduction amount as "paid").
  order by (p.pay_source = 'voucher') asc, p.created_at desc
  limit 1
) pay on true
left join lateral (
  select p.pay_channel   as declared_channel,
         p.offline_payer_name as declared_payer,
         p.channel_transaction_no as declared_transaction_no,
         p.operate_remark as declared_remark,
         p.total_amount   as declared_amount,
         p.created_at     as declared_at,
         p.actor_type     as declared_actor_type,
         p.actor_id       as declared_actor_id
  from billing.payments p
  where p.bill_id = inv.id and p.pay_status = 'pending_verify'
  order by p.created_at desc
  limit 1
) declared on true
-- 申报人：申报腿只可能由客户写（OrderService.declare），actor_type 仍作 join 条件——
-- 裸值 actor_id 按 type 解引用是本库的边界约定（边界#2），不按 type 解就是在猜。
left join account.users du
  on du.id = declared.declared_actor_id and declared.declared_actor_type = 'customer'
left join account.user_profiles dup on dup.user_id = du.id
-- 租户联系人：账务联系人优先，没有则主联系人；其它类型（technical / legal…）不拿来凑数。
left join lateral (
  select c.contact_type, c.name, c.email, c.phone
    from tenancy.tenant_contacts c
   where c.tenant_id = tenant.id and c.contact_type in ('billing', 'primary')
   order by (c.contact_type = 'billing') desc, (c.contact_type = 'primary') desc, c.created_at asc
   limit 1
) bc on true
-- 最近一张退款单（product_330 §5）
left join lateral (
  select r.id as refund_id, r.refund_no, r.refund_amount, r.refund_reason,
         r.audit_status as refund_audit_status, r.audit_remark as refund_audit_remark,
         r.refund_status, r.currency as refund_currency,
         r.transfer_channel as refund_transfer_channel,
         r.transfer_reference as refund_transfer_reference,
         to_char(r.transfer_date, 'YYYY-MM-DD') as refund_transfer_date,
         r.transfer_attempt as refund_transfer_attempt,
         (nullif(btrim(r.recipient_account_name), '') is not null
           and nullif(btrim(r.recipient_bank_name), '') is not null
           and nullif(btrim(r.recipient_bank_account), '') is not null) as refund_has_recipient,
         case
           when p.pay_status <> 'paid' then null
           when p.pay_source = 'balance' and not exists (
             select from billing.payments rp join billing.invoices ri on ri.id = rp.bill_id
             where ri.order_id = ord.id and rp.pay_status = 'paid'
               and rp.pay_source in ('online', 'offline')
           ) then 'balance'
           when p.pay_source in ('online', 'offline') and not exists (
             select from billing.payments rp join billing.invoices ri on ri.id = rp.bill_id
             where ri.order_id = ord.id and rp.pay_status = 'paid'
               and rp.pay_source not in ('online', 'offline', 'voucher')
           ) then 'cash'
         end as refund_payment_source,
         r.created_at as refund_requested_at,
         r.audit_at as refund_audited_at, r.refund_at as refund_refunded_at
  from billing.refunds r
  join billing.payments p on p.id = r.pay_record_id
  where r.order_id = ord.id
  order by r.created_at desc, r.id desc
  limit 1
) rf on true
where true
`;

const INVOICE_ITEMS_SQL = `
select
  id,
  item_name,
  item_type,
  item_unit,
  quantity,
  unit_price,
  total_amount,
  remark
from billing.invoice_items
where bill_id = $1 and deleted_at is null
order by created_at asc
`;

const PAYMENTS_SQL = `
select
  pay.id,
  pay.pay_order_no,
  pay.pay_source,
  pay.pay_method,
  pay.offline_pay_type,
  pay.offline_payer_name,
  pay.paid_amount,
  pay.currency,
  pay.pay_status,
  pay.paid_at,
  pay.actor_type,
  op.display_name as operator_name
from billing.payments pay
left join admin.operator_account op
  on op.id = pay.actor_id and pay.actor_type = 'operator'
where pay.bill_id = $1
order by pay.created_at desc
`;

// 时间线 = 订单阶段事件（billing.order_events）∪ 履约订阅的变更历史（subscription_histories）。
// $2 = ord.subscription_id，未履约时为 null → 只有订单事件。
//
// 2026-09-27：操作者解成显示名（operator → admin.operator_account；customer → account.users
// + user_profiles，与 tenants.router 的审计段同款），**不再投影 actor_id**——此前它随行
// 下发，页面把 UUID 直接画在了运营记录里。两段各自 join 再 union：union 之后再 join 得
// 靠 actor_type 分支，两次 join 反而更直白。
const TIMELINE_SQL = `
with timeline as (
select e.id,
       e.event_type       as change_type,
       'order'            as event_group,
       e.from_status,
       e.to_status,
       e.remark,
       e.actor_type,
       e.created_at,
       op.display_name    as operator_name,
       cup.display_name   as customer_display_name,
       cu.account         as customer_account
  from billing.order_events e
  left join admin.operator_account op
    on op.id = e.actor_id and e.actor_type = 'operator'
  left join account.users cu
    on cu.id = e.actor_id and e.actor_type = 'customer'
  left join account.user_profiles cup on cup.user_id = cu.id
 where e.order_id = $1
union all
select h.id,
       h.change_type,
       'subscription'     as event_group,
       h.from_status,
       h.to_status,
       h.remark,
       h.actor_type,
       h.created_at,
       op.display_name    as operator_name,
       cup.display_name   as customer_display_name,
       cu.account         as customer_account
  from metering.subscription_histories h
  left join admin.operator_account op
    on op.id = h.actor_id and h.actor_type = 'operator'
  left join account.users cu
    on cu.id = h.actor_id and h.actor_type = 'customer'
  left join account.user_profiles cup on cup.user_id = cu.id
 where $2::uuid is not null and h.subscription_id = $2::uuid
), recent as (
  select * from timeline
   order by (event_group = 'order' and change_type = 'fulfillment_manual_required') desc,
            created_at desc, id
   limit 200
)
select * from recent order by created_at desc, id
`;

// ────────────────────────────── 映射器 ──────────────────────────────

function toIso(value: Date | string | null): string {
  if (!value) return new Date(0).toISOString();
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toIsoOrNull(value: Date | string | null): string | null {
  if (!value) return null;
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toNumber(value: string | number | null): number {
  if (value === null || value === undefined) return 0;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

// 档位中文名，与 subscriptions.router tierName 同一张表（五档 + 自定义）。
function tierLabel(tier: string | null): string {
  switch (tier) {
    case "enterprise":
      return "企业版";
    case "business":
      return "商业版";
    case "pro":
      return "专业版";
    case "starter":
      return "入门版";
    case "free":
      return "免费版";
    default:
      return tier ? "自定义" : "未设置";
  }
}

function mapTenantType(type: string): TenantOperationType {
  return type === "personal" ? "individual" : "company";
}

function mapSubscriptionStatus(status: string): SubscriptionOperationStatus {
  switch (status) {
    case "active":
      return "active";
    case "trialing":
      return "trialing";
    case "expired":
      return "expired";
    case "cancelled":
      return "cancelled";
    case "suspended":
      return "suspended";
    default:
      return "active";
  }
}

function mapCycle(cycleUnit: string): SubscriptionOperationCycle {
  if (cycleUnit === "month") return "monthly";
  if (cycleUnit === "year") return "yearly";
  return "once";
}

function mapPaySource(source: string | null): OrderPaySource {
  if (source === "online") return "online";
  if (source === "offline") return "offline";
  if (source === "voucher") return "voucher";
  if (source === "balance") return "balance";
  return "none";
}

function mapPaymentStatus(
  payStatus: string | null,
  hasInvoice: boolean,
  /** 订单侧补充：¥0 单无需支付；账单已清但无支付腿（券结清 / 回填单）按已支付。 */
  order?: { amount: number; billStatus: string | null },
): OrderPaymentStatus {
  // 部分到账是订单层面的事实，压在腿之前判。确认收款不足额时现金腿已经是 `paid`
  // （那一笔确实到账了），只看腿会把「收了一半」的单显示成「已支付」——账上还差钱。
  if (order?.billStatus === "partial") return "partial";
  if (!payStatus && order) {
    if (order.amount === 0) return "not_required";
    if (order.billStatus === "paid") return "paid";
  }
  switch (payStatus) {
    case "paid":
      return "paid";
    case "pending_verify":
      return "pending_verify";
    case "pending":
      return "pending";
    case "failed":
      return "failed";
    case "closed":
      return "closed";
    case "refunding":
      return "refunding";
    default:
      // 无支付行：有账单=待支付，无账单=无需支付
      return hasInvoice ? "unpaid" : "not_required";
  }
}

function operatorDisplay(
  operatorName: string | null,
  createdByType: string | null,
): string {
  if (operatorName) return operatorName;
  if (createdByType === "system") return "系统";
  if (createdByType === "customer") return "客户";
  return "未设置";
}

// 订单实体状态 → 运营视图状态（product_330）。partial 仍由账单态判（实体不分部分到账）。
// paid（已收款未履约）以独立态浮出（置顶集），绝不并入 confirmed——否则悬挂单在运营
// 视角"已完结"，永不被发现（product_321 §4.2 同款盲区）。
function mapEntityOrderStatus(
  entityStatus: string,
  billStatus: string | null,
): OrderOperationStatus {
  switch (entityStatus) {
    // 下面这一支必须是**恒等映射，partial 也不例外**，而且 `case` 与 `return` 之间不要
    // 插注释——check-ops-todo-alerts 按「case 紧跟 return」的文本相邻判这层对应。
    //
    // 2026-09-25 我曾改成「partial 就显示部分到账挂账」，被那条守卫拦下，它是对的：
    //   1. 告警扫的是原始态 `pending_verify`（owner 2026-09-08 裁定：告警），而
    //      `partial_pending` 那一类的裁定是**不**告警（「在等客户，不在等运营」）。
    //      一改，页面上写着等客户、邮件却照发给运营。
    //   2. 更要紧的是它不是事实：确认收款不足额之后订单停在 `pending_verify`，而
    //      `markDeclaredTx` 只接 `pending_payment` ⇒ **客户无法二次申报**。这张单唯一的
    //      出路是运营再确认一次剩余款——它等的就是运营。
    // 账上已经有钱这件事由「付款状态」那一列说（mapPaymentStatus 判 partial）。
    case "pending_verify":
      return "pending_verify";
    case "paid":
      return "paid_unprovisioned";
    case "fulfilled":
      return "confirmed";
    case "refunded":
      return "refunded";
    case "cancelled":
    case "expired":
      return "closed";
    case "pending_payment":
    default:
      return billStatus === "partial" ? "partial_pending" : "pending";
  }
}

/** mapOrderRow 的调用方上下文：只有一个开关，来自请求的能力集。 */
export interface OrderRowMapOptions {
  /** 持 user:pii.read 才给申报人明文邮箱 / 手机，否则掩码。 */
  canReadPii: boolean;
}

/** billing.orders.intent 的三值（DDL chk_orders_intent 同源）。 */
function mapIntent(value: string | null): OrderOperationRecord["intent"] {
  if (value === "upgrade" || value === "renew") return value;
  return "new";
}

/**
 * 付款截止（product_321 P4）。
 *   · 待付款且零实收：anchor + coalesce(单上的 TTL, env 兜底) —— 与超时扫描同一公式；
 *   · 待付款但账上已有钱（存量部分到账）：超时扫描永远不碰它，没有截止，返回 null；
 *   · 已申报：时钟冻结，expireAt 不给，frozen=true；
 *   · 其余状态：没有倒计时这回事，null。
 */
function derivePaymentDeadline(
  row: OrderRow,
  paidAmount: number,
): OrderOperationRecord["paymentDeadline"] {
  if (row.order_entity_status === "pending_verify") {
    return { expireAt: null, frozen: true };
  }
  if (row.order_entity_status !== "pending_payment") return null;
  if (paidAmount > 0) return null;
  const anchor = row.ttl_anchor ?? row.created_at;
  if (!anchor) return null;
  const anchorMs =
    anchor instanceof Date ? anchor.getTime() : new Date(anchor).getTime();
  if (!Number.isFinite(anchorMs)) return null;
  const ttl = row.order_payment_ttl_minutes ?? paymentTtlFallbackMinutes();
  return {
    expireAt: new Date(anchorMs + ttl * 60_000).toISOString(),
    frozen: false,
  };
}

export function mapOrderRow(
  row: OrderRow,
  options: OrderRowMapOptions = { canReadPii: false },
): OrderOperationRecord {
  const hasInvoice = Boolean(row.bill_id);
  // 订单金额 = 订单实体的应付（product_330）——不看订阅行 pay_amount（它是"本周期实付"，
  // 升级/续订履约后会被改写，不再代表这张单）。
  const amount = toNumber(row.order_payable_amount);
  // Invoice truth for money collected (product_321 §4.2) — the representative
  // leg's paid_amount is one leg, not the order's total income.
  const paidAmount = toNumber(row.bill_paid_amount ?? row.payment_paid_amount);
  const orderStatus = mapEntityOrderStatus(
    row.order_close_reason === "noncash_reversal"
      ? "cancelled"
      : row.order_entity_status,
    row.bill_status,
  );
  const closed = orderStatus === "closed";
  // 未履约的订单没有订阅：在途 → suspended（权益未开）；已关闭 → cancelled。
  // 履约后看被建 / 被升级 / 被续订的那条订阅。
  const subscriptionStatus: SubscriptionOperationStatus =
    row.target_subscription_status
      ? mapSubscriptionStatus(row.target_subscription_status)
      : closed
        ? "cancelled"
        : "suspended";
  // Restorable = an unpaid order that was voided/expired (never fulfilled).
  // paidAmount>0 also blocks it defensively, mirroring the write-path guard.
  const restorable =
    (row.order_entity_status === "cancelled" ||
      row.order_entity_status === "expired") &&
    paidAmount === 0;
  return {
    id: row.id,
    orderNo: row.order_no,
    tenantId: row.tenant_id,
    tenantCode: row.tenant_code,
    tenantName: row.tenant_name,
    tenantType: mapTenantType(row.tenant_type),
    region: "未设置",
    // 所属行业:console 存的是 core-utils 清单码,这里翻成中文标签;历史自由文本原样显示
    industry: row.industry ? industryLabel(row.industry) : "未设置",
    solutionCode: null,
    solutionName: "未设置",
    servicePlanCode: row.plan_code ?? "",
    servicePlanName: row.plan_name ?? "未设置",
    tierName: tierLabel(row.tier_code),
    // 未履约订单没有订阅 → 空串（前端按空值不渲染订阅入口）。
    subscriptionId: row.fulfilled_subscription_id ?? "",
    subscriptionStatus,
    cycleType: mapCycle(row.cycle_unit),
    orderStatus,
    restorable,
    paymentStatus: mapPaymentStatus(row.pay_status, hasInvoice, {
      amount,
      billStatus: row.bill_status,
    }),
    paySource: mapPaySource(row.pay_source),
    payMethod: row.pay_method,
    billId: row.bill_id,
    billNo: row.bill_no,
    billStatus: row.bill_status,
    paymentId: row.payment_id,
    paymentNo: row.payment_no,
    amount,
    paidAmount,
    currency: row.currency ?? "CNY",
    operatorName: operatorDisplay(row.operator_name, row.created_by_type),
    operationHint:
      row.order_close_reason === "noncash_reversal"
        ? "服务已撤销，无现金退款；卡券按原政策处理。"
        : (OPERATION_HINTS[orderStatus] ?? ""),
    declaredPayment: row.declared_at
      ? {
          channel: row.declared_channel,
          payerName: row.declared_payer,
          transactionNo: row.declared_transaction_no,
          remark: row.declared_remark,
          amount: toNumber(row.declared_amount),
          declaredAt: toIso(row.declared_at),
        }
      : null,
    intent: mapIntent(row.order_intent),
    autoRenew: row.order_auto_renew === true,
    listAmount: toNumber(row.order_list_amount),
    creditAmount: toNumber(row.order_credit_amount),
    leftoverAmount: toNumber(row.order_leftover_amount),
    closeReason: row.order_close_reason ?? null,
    paymentDeadline: derivePaymentDeadline(row, paidAmount),
    // 申报人：以 users 行是否 join 到为准——登录句柄 account 是 NOT NULL 列，join 到了
    // 它一定有值；显示名可空，回落到句柄。没有申报腿 / 人已被清 → null。
    declaredBy:
      row.declared_by_account || row.declared_by_display_name
        ? {
            displayName:
              row.declared_by_display_name ?? row.declared_by_account ?? null,
            email: row.declared_by_email
              ? options.canReadPii
                ? row.declared_by_email
                : maskEmail(row.declared_by_email)
              : null,
            phone: options.canReadPii
              ? (row.declared_by_phone ?? null)
              : maskPhone(row.declared_by_phone ?? null),
          }
        : null,
    billingContact:
      row.billing_contact_type && row.billing_contact_name
        ? {
            contactType: row.billing_contact_type,
            name: row.billing_contact_name,
            email: row.billing_contact_email ?? null,
            phone: row.billing_contact_phone ?? null,
          }
        : null,
    // 履约后才有订阅行（chk_orders_fulfilled：subscription_id 与 fulfilled 同生）。
    fulfilledSubscription: row.target_subscription_status
      ? {
          status: mapSubscriptionStatus(row.target_subscription_status),
          startAt: toIsoOrNull(row.target_subscription_start_at ?? null),
          endAt: toIsoOrNull(row.target_subscription_end_at ?? null),
          autoRenew: row.target_subscription_auto_renew === true,
        }
      : null,
    refund: row.refund_id
      ? {
          id: row.refund_id,
          refundNo: row.refund_no ?? "",
          amount: toNumber(row.refund_amount),
          reason: row.refund_reason,
          auditStatus: (row.refund_audit_status ??
            "pending") as OrderRefundSummary["auditStatus"],
          auditRemark: row.refund_audit_remark,
          refundStatus: (row.refund_status ??
            "pending") as OrderRefundSummary["refundStatus"],
          currency: row.refund_currency ?? row.currency ?? "CNY",
          transferChannel: row.refund_transfer_channel,
          transferReference: row.refund_transfer_reference,
          transferDate: row.refund_transfer_date,
          transferAttempt: row.refund_transfer_attempt ?? 0,
          hasRecipient: row.refund_has_recipient === true,
          paymentSource: row.refund_payment_source,
          requestedAt: toIso(row.refund_requested_at),
          auditedAt: toIsoOrNull(row.refund_audited_at),
          refundedAt: toIsoOrNull(row.refund_refunded_at),
        }
      : null,
    createdAt: toIso(row.created_at),
    confirmedAt: toIsoOrNull(row.payment_paid_at ?? row.bill_paid_at),
    updatedAt: toIso(row.updated_at),
  };
}

const OPERATION_HINTS: Partial<Record<OrderOperationStatus, string>> = {
  pending: "待客户完成支付",
  pending_verify: "客户已提交付款信息，请核对到账后确认或退回",
  paid_unprovisioned: "已收款未开通（自愈中/需人工重驱动）",
  partial_pending: "已收到部分款项，等待客户提交剩余付款信息或线下协商",
  refunded: "款项已退回，本单不再履约",
};

function mapInvoiceItemRow(row: InvoiceItemRow): OrderInvoiceItemRecord {
  return {
    id: row.id,
    itemName: row.item_name,
    itemType: row.item_type,
    itemUnit: row.item_unit,
    quantity: toNumber(row.quantity),
    unitPrice: toNumber(row.unit_price),
    totalAmount: toNumber(row.total_amount),
    remark: row.remark,
  };
}

function mapOfflinePayType(
  value: string | null,
): OrderOfflinePaymentType | null {
  if (value === "bank_transfer") return "bank_transfer";
  if (value === "cash") return "cash";
  if (!value) return null;
  return "other";
}

function mapPaymentRow(row: PaymentRow): OrderPaymentRecord {
  return {
    id: row.id,
    paymentNo: row.pay_order_no,
    paySource: mapPaySource(row.pay_source),
    payMethod: row.pay_method,
    offlinePayType: mapOfflinePayType(row.offline_pay_type),
    offlinePayerName: row.offline_payer_name,
    paidAmount: toNumber(row.paid_amount),
    currency: row.currency ?? "CNY",
    paymentStatus: mapPaymentStatus(row.pay_status, true),
    paidAt: toIsoOrNull(row.paid_at),
    operatorName: operatorDisplay(row.operator_name, row.actor_type),
    remark: null,
  };
}

const TIMELINE_TONES: Record<string, OrderOperationEvent["tone"]> = {
  // 订单阶段（billing.order_events，十三种；created 与订阅段共用一档）
  cancelled: "danger",
  order_expired: "danger",
  payment_rejected: "warning",
  payment_declared: "neutral",
  payment_confirmed: "success",
  fulfilled: "success",
  fulfillment_retry_failed: "warning",
  fulfillment_manual_required: "danger",
  fulfillment_manual_failed: "warning",
  restored: "neutral",
  refund_requested: "warning",
  refund_approved: "neutral",
  refund_rejected: "warning",
  refunded: "danger",
  refund_failed: "danger",
  // 订阅阶段（subscription_histories）
  created: "success",
  renewed: "success",
  upgraded: "success",
  activated: "success",
  downgraded: "warning",
};

function mapActorType(value: string | null): OrderOperationEvent["actorType"] {
  if (value === "customer" || value === "operator") return value;
  return "system";
}

/**
 * 时间线一行：机器词（kind / group / 状态）+ 操作者显示名 + 原始备注，句子由界面按 kind
 * 拼（i18n）。title / description / actor 三个旧字段照旧下发给还没改造的读者。
 */
export function mapHistoryRow(row: HistoryRow): OrderOperationEvent {
  const tone: OrderOperationEvent["tone"] =
    TIMELINE_TONES[row.change_type] ?? "neutral";
  const actorType = mapActorType(row.actor_type);
  // 显示名回落到登录句柄；系统事件与查不到的人一律 null，界面自己写「系统」。
  const actorName =
    actorType === "operator"
      ? row.operator_name || null
      : actorType === "customer"
        ? row.customer_display_name || row.customer_account || null
        : null;
  return {
    id: row.id,
    kind: row.change_type,
    group: row.event_group === "subscription" ? "subscription" : "order",
    actorType,
    actorName,
    at: toIso(row.created_at),
    fromStatus: row.from_status ?? null,
    toStatus: row.to_status ?? null,
    remark: row.remark ?? null,
    tone,
    title: row.change_type,
    description:
      row.remark ??
      [row.from_status, row.to_status].filter(Boolean).join(" → "),
    actor: row.actor_type,
  };
}

// ────────────────────────────── 行接口 ──────────────────────────────

export interface OrderRow {
  id: string;
  order_no: string;
  /** billing.orders.status（product_330 订单实体状态机） */
  order_entity_status: string;
  order_intent: string;
  cycle_unit: string;
  order_payable_amount: string | number | null;
  currency: string | null;
  created_by_type: string | null;
  created_at: Date | string | null;
  updated_at: Date | string | null;
  /** 履约后指向的订阅（new 新建 / upgrade、renew 原订阅）；未履约 null */
  fulfilled_subscription_id: string | null;
  target_subscription_status: string | null;
  // ── 2026-09-27 订单详情页重构 ──
  order_auto_renew: boolean | null;
  order_list_amount: string | number | null;
  order_credit_amount: string | number | null;
  order_leftover_amount: string | number | null;
  order_close_reason: string | null;
  order_payment_ttl_minutes: number | null;
  /** greatest(created_at, 最近 payment_rejected)；SQL 算好，映射只加 TTL */
  ttl_anchor: Date | string | null;
  target_subscription_start_at?: Date | string | null;
  target_subscription_end_at?: Date | string | null;
  target_subscription_auto_renew?: boolean | null;
  declared_by_display_name?: string | null;
  declared_by_account?: string | null;
  declared_by_email?: string | null;
  declared_by_phone?: string | null;
  billing_contact_type?: string | null;
  billing_contact_name?: string | null;
  billing_contact_email?: string | null;
  billing_contact_phone?: string | null;
  /** 目标套餐在本产品上的档位（plan_components.tier）；无 → 自定义 */
  tier_code: string | null;
  tenant_id: string;
  tenant_code: string;
  tenant_name: string;
  tenant_type: string;
  industry: string | null;
  plan_code: string | null;
  plan_name: string | null;
  operator_name: string | null;
  bill_id: string | null;
  bill_no: string | null;
  bill_status: string | null;
  bill_payable_amount: string | number | null;
  bill_paid_amount: string | number | null;
  bill_paid_at: Date | string | null;
  payment_id: string | null;
  payment_no: string | null;
  pay_source: string | null;
  pay_method: string | null;
  pay_status: string | null;
  payment_paid_amount: string | number | null;
  payment_paid_at: Date | string | null;
  declared_channel: string | null;
  declared_payer: string | null;
  declared_transaction_no: string | null;
  declared_remark: string | null;
  declared_amount: string | number | null;
  declared_at: Date | string | null;
  // 最近一张退款单（product_330 §5）
  refund_id: string | null;
  refund_no: string | null;
  refund_amount: string | number | null;
  refund_reason: string | null;
  refund_audit_status: string | null;
  refund_audit_remark: string | null;
  refund_status: string | null;
  refund_currency: string | null;
  refund_transfer_channel: OrderRefundSummary["transferChannel"];
  refund_transfer_reference: string | null;
  refund_transfer_date: string | null;
  refund_transfer_attempt: number | null;
  refund_has_recipient: boolean | null;
  refund_payment_source: OrderRefundSummary["paymentSource"];
  refund_requested_at: Date | string | null;
  refund_audited_at: Date | string | null;
  refund_refunded_at: Date | string | null;
}

interface InvoiceItemRow {
  id: string;
  item_name: string;
  item_type: string;
  item_unit: string | null;
  quantity: string | number | null;
  unit_price: string | number | null;
  total_amount: string | number | null;
  remark: string | null;
}

interface PaymentRow {
  id: string;
  pay_order_no: string;
  pay_source: string | null;
  pay_method: string | null;
  offline_pay_type: string | null;
  offline_payer_name: string | null;
  paid_amount: string | number | null;
  currency: string | null;
  pay_status: string | null;
  paid_at: Date | string | null;
  actor_type: string | null;
  operator_name: string | null;
}

export interface HistoryRow {
  id: string;
  change_type: string;
  /** order = billing.order_events；subscription = metering.subscription_histories */
  event_group: string;
  from_status: string | null;
  to_status: string | null;
  remark: string | null;
  actor_type: string;
  created_at: Date | string | null;
  /** actor_type='operator' 时 admin.operator_account.display_name */
  operator_name: string | null;
  /** actor_type='customer' 时 account.user_profiles.display_name / users.account */
  customer_display_name: string | null;
  customer_account: string | null;
}
