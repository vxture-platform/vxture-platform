/**
 * pg-order.repository.ts — 订单实体（billing.orders）数据访问（product_330 P1-b2）
 * @package @vxture/service-subscription
 *
 * 订单阶段的一切写入都锁 billing.orders 行（不再借订阅行当订单）：下单、申报、收款、
 * 履约、取消、恢复、超时、自愈。账单经 invoices.order_id 关联；事件写 billing.order_events。
 * 对订阅行的改动只有"履约条款"（applySubscriptionTerms）——它由 OrderService 在订阅服务
 * 完成版本切换 / 建行 / 续期之后调用，把周期、实付、current_order_id 落到订阅上。
 */
import {
  settlementCents,
  type WalletSettlementPort,
} from "../types/wallet-settlement.types";
import { randomUUID } from "node:crypto";
import { ConflictException, Inject, Injectable } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import { COMMERCE_PG_POOL } from "../tokens";
import type {
  CreateOrderInput,
  CreateOrderResult,
  OrderActor,
  OrderActorType,
  OrderEventRecord,
  OrderIntent,
  OrderInvoice,
  OrderRecord,
  OrderStatus,
  RefundPolicy,
  RefundRecipient,
  RefundRecordView,
  RefundExpectation,
  RefundTransferInput,
} from "../types/order.types";
import { maskBankAccount } from "../bank-account-mask";
import {
  readRefundSources,
  prepareRefundCalculation,
  insertRefundAllocations,
  validateRefundAllocations,
  type RefundCalculation,
} from "./refund-settlement";
import type { RefundSource } from "../money/refund-sources";

interface OrderRow {
  id: string;
  order_no: string;
  tenant_id: string;
  workspace_id: string;
  product_id: string;
  plan_version_id: string;
  intent: string;
  cycle_unit: string;
  cycle_count: number;
  from_subscription_id: string | null;
  subscription_id: string | null;
  list_amount: string;
  credit_amount: string;
  payable_amount: string;
  leftover_amount: string;
  currency: string;
  proration: Record<string, unknown> | null;
  status: string;
  payment_ttl_minutes: number | null;
  auto_renew: boolean;
  declared_at: Date | null;
  paid_at: Date | null;
  fulfilled_at: Date | null;
  closed_at: Date | null;
  close_reason: string | null;
  created_by_type: string;
  created_by_id: string | null;
  operator_remark: string | null;
  created_at: Date;
  updated_at: Date;
}

// Use the same eligibility predicate in the scan and after locking the order.
const FULFILLMENT_RETRY_STATE = `
  select count(*) filter (where e.event_type = 'fulfillment_retry_failed')::int as attempts,
         max(e.created_at) as last_failed_at,
         coalesce(bool_or(e.event_type = 'fulfillment_manual_required'), false) as manual_required
    from billing.order_events e
   where e.order_id = o.id
     and e.event_type in ('fulfillment_retry_failed', 'fulfillment_manual_required')`;

const FULFILLMENT_RETRY_DUE = `o.status = 'paid'
  and coalesce(o.paid_at, o.updated_at) + make_interval(mins => $1) <= statement_timestamp()
  and not recovery.manual_required
  and (recovery.last_failed_at is null or
       recovery.last_failed_at + make_interval(mins => recovery.attempts) <= statement_timestamp())`;

interface AutoRenewCandidateRow {
  id: string;
  tenant_id: string;
  workspace_id: string;
  product_id: string;
  plan_version_id: string;
  cycle_unit: string;
  cycle_count: number;
  end_at: Date;
  status: string;
  subscription_kind: string;
  created_by_id: string | null;
  currency: string | null;
  plan_name: string;
  price: string | null;
}

interface RefundTransferWrite extends RefundTransferInput {
  refund: Pick<RefundRecordView, "id" | "refundNo" | "orderId">;
  order: Pick<OrderRecord, "id" | "status">;
  actor: OrderActor;
  expected?: RefundExpectation;
}

interface RefundRow {
  bill_id: string;
  pay_record_id: string;
  id: string;
  tenant_id: string;
  order_id: string | null;
  refund_no: string;
  refund_amount: string;
  currency: string | null;
  refund_reason: string | null;
  audit_status: string;
  audit_remark: string | null;
  audit_at: Date | null;
  refund_status: string;
  refund_at: Date | null;
  created_at: Date;
  // 「已发起转账」段（2026-12-01）
  transfer_channel: string | null;
  transfer_reference: string | null;
  transfer_initiated_at: Date | null;
  transfer_initiated_by: string | null;
  /** pg 把 `date` 解析成本地午夜的 Date；也可能是 text（显式 ::text 投影时）。 */
  transfer_date: Date | string | null;
  transfer_attempt: number | string | null;
  payout_account_id: string | null;
  payout_account_label: string | null;
  recipient_account_name: string | null;
  recipient_bank_name: string | null;
  recipient_bank_account: string | null;
}

/**
 * `date` 列 → `YYYY-MM-DD`。node-pg 把 DATE 解析成**本地**午夜的 Date，所以要按本地分量取回，
 * 用 toISOString 会在东八区把日期往前拨一天。
 */
function dateOnly(value: Date | string | null): string | null {
  if (!value) return null;
  if (typeof value === "string") return value.slice(0, 10);
  const y = value.getFullYear();
  const m = String(value.getMonth() + 1).padStart(2, "0");
  const d = String(value.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function assertRefundExpectation(
  row: RefundRow,
  expected: RefundExpectation,
  recordedState: string = expected.refundStatus,
  recordedAttempt = expected.transferAttempt,
): void {
  if (
    row.currency !== expected.currency ||
    settlementCents(row.refund_amount) !== settlementCents(expected.amount) ||
    row.refund_status !== recordedState ||
    Number(row.transfer_attempt ?? 0) !== recordedAttempt
  )
    throw new ConflictException(
      "退款单金额、币种或打款状态已变化，请刷新后核对",
    );
}

/** A completed request can be replayed only against the same confirmed payout. */
function assertCompletedRefund(
  row: RefundRow,
  expected: RefundExpectation,
  transfer: RefundTransferInput | undefined,
): void {
  const attempt = expected.transferAttempt + (transfer ? 1 : 0);
  assertRefundExpectation(row, expected, "success", attempt);
  if (
    transfer &&
    (row.transfer_channel !== transfer.channel ||
      row.transfer_reference !== transfer.reference ||
      dateOnly(row.transfer_date) !== transfer.transferDate ||
      row.payout_account_label !== (transfer.payoutAccountLabel ?? null) ||
      (transfer.recipient &&
        (row.recipient_account_name !== transfer.recipient.accountName ||
          row.recipient_bank_name !== transfer.recipient.bankName ||
          row.recipient_bank_account !== transfer.recipient.bankAccount)))
  )
    throw new ConflictException("退款已使用其他打款凭证确认，请刷新后核对");
  if (
    (transfer && expected.refundStatus === "processing") ||
    (!transfer &&
      expected.refundStatus !==
        (row.transfer_channel === "balance" ? "pending" : "processing"))
  )
    throw new ConflictException("退款状态已变化，请刷新后核对");
}

function mapRefund(r: RefundRow): RefundRecordView {
  const recipient =
    r.recipient_account_name &&
    r.recipient_bank_name &&
    r.recipient_bank_account
      ? {
          accountName: r.recipient_account_name,
          bankName: r.recipient_bank_name,
          bankAccount: r.recipient_bank_account,
        }
      : null;
  return {
    id: r.id,
    refundNo: r.refund_no,
    orderId: r.order_id ?? "",
    amount: r.refund_amount,
    currency: r.currency ?? "CNY",
    reason: r.refund_reason,
    auditStatus: r.audit_status as RefundRecordView["auditStatus"],
    auditRemark: r.audit_remark,
    refundStatus: r.refund_status as RefundRecordView["refundStatus"],
    requestedAt: r.created_at,
    auditedAt: r.audit_at,
    refundedAt: r.refund_at,
    transferChannel:
      (r.transfer_channel as RefundRecordView["transferChannel"]) ?? null,
    transferReference: r.transfer_reference ?? null,
    transferInitiatedAt: r.transfer_initiated_at ?? null,
    transferInitiatedBy: r.transfer_initiated_by ?? null,
    transferDate: dateOnly(r.transfer_date ?? null),
    transferAttempt: Number(r.transfer_attempt ?? 0),
    payoutAccountId: r.payout_account_id ?? null,
    payoutAccountLabel: r.payout_account_label ?? null,
    recipient,
  };
}

/**
 * 23505 按约束名分流成 409（2026-12-01）。两道库级门各有自己的话：
 *   uq_refunds_one_live_per_order —— 该订单另有在途退款单（先处置它）；
 *   uq_refunds_transfer_reference —— 该流水号已登记在别的退款单上。
 * 不是这两个约束的 23505 原样抛出（那是别的问题，不该被说成这两句）。
 */
function isUniqueViolation(
  err: unknown,
  constraint: string,
): err is Error & { code: string; constraint: string } {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "23505" &&
    (err as { constraint?: unknown }).constraint === constraint
  );
}

/** 退款判定输入（product_330 §5）。 */
export interface RefundBasis {
  /** Actual wallet debit; voucher value must never become refundable wallet funds. */
  balancePaidAmount?: number;
  sources?: RefundSource[];
  /** 同工作区×产品、履约时间更早的已履约/已退款订单数（>0 = 不是首次购买） */
  earlierFulfilledCount: number;
  /** 消耗性配额已用比 [0,1]（无池 0） */
  usageRatio: number;
  /**
   * 套餐主组件的消耗性权重 α；null = 套餐没声明（调用方用 DEFAULT_CONSUMABLE_SHARE）。
   *
   * 2026-09-25 折算退加的：退多少要按「消耗掉的配额占价钱的几成」算，而那个比例就是
   * 升级折抵用的同一个 α（`plan_components.quota._pricing.consumable_share`）。两处取同
   * 一个值、同一个来源——分头各取一次迟早漂成两套定价。
   */
  consumableShare: number | null;
  payRecordId: string | null;
  /**
   * 那条现金腿的付款渠道（billing.payments.pay_channel：'bank' / 'alipay'，2026-12-01）。
   * 客户申请退款时「银行付的单必须填收款账户」这条规则按它判；null = 没有现金腿或渠道没记。
   */
  payChannel: string | null;
  invoiceId: string | null;
  /** 未被驳回/失败的既有退款单 */
  existingRefundId: string | null;
}

export interface CancellationSettlementActor {
  actorType: "customer" | "operator";
  actorId: string;
  clientIp: string | null;
}

export type CancellationOutcome =
  | "refund_requested"
  | "voucher_reversed"
  | "no_charge"
  | "window_elapsed"
  | "not_eligible"
  | "existing_refund"
  | "manual_review";

export interface CancellationSettlement {
  subscription_id: string;
  order_id: string;
  actor_type: CancellationSettlementActor["actorType"];
  actor_id: string;
  client_ip: string | null;
  cancelled_at: Date;
  window_hours: number;
  usage_ratio: number;
  consumable_share: number;
  first_purchase: boolean;
  had_refund: boolean;
  outcome: CancellationOutcome | "pending";
  refund_id: string | null;
}

const CANCELLATION_NOTICE_OUTCOMES =
  "('refund_requested', 'voucher_reversed', 'no_charge', 'window_elapsed')";

/** 折抵三输入（product_330 §4.1）。 */
export interface ProrationBasis {
  paidAmount: number;
  startAt: Date;
  endAt: Date | null;
  /** 主组件 quota._pricing.consumable_share；未配置 null → 默认值 */
  consumableShare: number | null;
  /** 消耗性池剩余比 [0,1]；null = 没有消耗性池 */
  usageRemainingRatio: number | null;
}

export interface AutoRenewCandidate {
  subscriptionId: string;
  tenantId: string;
  workspaceId: string;
  productId: string;
  planVersionId: string;
  cycleUnit: string;
  cycleCount: number;
  endAt: Date;
  status: string;
  kind: string;
  createdById: string | null;
  currency: string;
  planName: string;
  /** 同周期价目（NUMERIC 字符串）；null = 无价目，不能自动续 */
  price: string | null;
}

interface InvoiceRow {
  id: string;
  bill_no: string;
  bill_status: string;
  total_amount: string;
  payable_amount: string;
  paid_amount: string;
  currency: string;
}

interface EventRow {
  id: string;
  order_id: string;
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  actor_type: string;
  actor_id: string | null;
  remark: string | null;
  client_ip: string | null;
  created_at: Date;
}

/** 可视码 {PREFIX}-{YYYYMM}-{10位}（与 admin billingCode 同规；唯一约束兜底）。 */
function visibleCode(prefix: string): string {
  const now = new Date();
  const ym = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const suffix = randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase();
  return `${prefix}-${ym}-${suffix}`;
}

const OPEN_STATUSES: readonly OrderStatus[] = [
  "pending_payment",
  "pending_verify",
  "paid",
];

@Injectable()
export class PgOrderRepository {
  /**
   * Check effect ownership before a refund recovery attempt.
   * @param orderId - Reversed order.
   * @param subscriptionId - Subscription receiving the rollback.
   * @returns Whether the subscription still points at the original order.
   */
  async isCurrentSubscriptionOrder(
    orderId: string,
    subscriptionId: string,
  ): Promise<boolean> {
    return !!(
      await this.pool.query(
        "select id from metering.subscriptions where id=$1 and current_order_id=$2",
        [subscriptionId, orderId],
      )
    ).rows[0];
  }

  /**
   * Find reversed effects requiring recovery without moving money again.
   * @param limit - Maximum orders per recovery pass.
   * @returns Reversed order IDs whose current subscription is still live.
   */
  async findRefundRecoveryOrders(limit = 100): Promise<string[]> {
    return (
      await this.pool.query<{ id: string }>(
        `select o.id from billing.orders o join metering.subscriptions s on s.id=o.subscription_id
      where o.status='refunded' and s.current_order_id=o.id and s.status not in ('cancelled','expired') order by o.closed_at,o.id limit $1`,
        [limit],
      )
    ).rows.map((r) => r.id);
  }

  /**
   * Close a fully reversed noncash order without manufacturing a cash refund.
   * @param client - Order transaction holding the effect and source locks.
   * @param orderId - Reversed source order.
   * @param actor - Actual cancellation executor.
   * @returns Resolves after the explicit noncash completion event is recorded.
   */
  async markNonCashReversedTx(
    client: PoolClient,
    orderId: string,
    actor: OrderActor,
  ): Promise<void> {
    await client.query(
      "update billing.orders set status='refunded',closed_at=now(),close_reason='noncash_reversal',updated_at=now() where id=$1 and status='fulfilled'",
      [orderId],
    );
    await this.insertEventTx(client, {
      orderId,
      eventType: "noncash_reversed",
      fromStatus: "fulfilled",
      toStatus: "refunded",
      actorType: actor.actorType,
      actorId: actor.actorId,
      remark: "服务已撤销，无现金退款；卡券按原政策处理。",
      clientIp: actor.clientIp ?? null,
    });
  }
  constructor(@Inject(COMMERCE_PG_POOL) private readonly pool: Pool) {}

  private walletSettlement: WalletSettlementPort | null = null;

  /** Inject the source wallet from the application composition root. */
  setWalletSettlement(port: WalletSettlementPort | null): void {
    this.walletSettlement = port;
  }

  async getById(
    id: string,
    transaction?: PoolClient,
  ): Promise<OrderRecord | null> {
    const res = await (transaction ?? this.pool).query<OrderRow>(
      `select * from billing.orders where id = $1 limit 1`,
      [id],
    );
    const row = res.rows[0];
    return row ? this.mapOrder(row) : null;
  }

  async getByOrderNo(orderNo: string): Promise<OrderRecord | null> {
    const res = await this.pool.query<OrderRow>(
      `select * from billing.orders where order_no = $1 limit 1`,
      [orderNo],
    );
    const row = res.rows[0];
    return row ? this.mapOrder(row) : null;
  }

  /** Read original collected money, excluding voucher legs and refund offsets. */
  async getSettledPaymentAmount(orderId: string): Promise<string> {
    const result = await this.pool.query<{ amount: string }>(
      `select coalesce(sum(p.paid_amount), 0)::text as amount
         from (
           select id from billing.invoices
            where order_id = $1 and deleted_at is null
            order by created_at desc limit 1
         ) i
         left join billing.payments p on p.bill_id = i.id
          and p.pay_status = 'paid' and p.pay_source <> 'voucher'
        group by i.id`,
      [orderId],
    );
    const row = result.rows[0];
    if (!row)
      throw new ConflictException("Order settlement invoice is missing");
    return row.amount;
  }

  /** 同工作区同产品的在途订单（pending_payment / pending_verify / paid）。 */
  async findOpenOrderForProduct(
    workspaceId: string,
    productCode: string,
    client?: PoolClient,
  ): Promise<OrderRecord | null> {
    const res = await (client ?? this.pool).query<OrderRow>(
      `select o.* from billing.orders o
         join product.products p on p.id = o.product_id
        where o.workspace_id = $1 and p.product_code = $2
          and o.status = any($3::text[])
        order by o.created_at desc limit 1`,
      [workspaceId, productCode, [...OPEN_STATUSES]],
    );
    const row = res.rows[0];
    return row ? this.mapOrder(row) : null;
  }

  /**
   * Create an order, invoice, line items and creation event atomically.
   * @param input - Verified purchase terms; no subscription is created yet.
   * @param transaction - Optional caller-owned transaction; never committed or released here.
   * @returns The new order and invoice identifiers.
   * @throws {ConflictException} When a held subscription or open order occupies the slot.
   */
  async createOrder(
    input: CreateOrderInput,
    transaction?: PoolClient,
  ): Promise<CreateOrderResult> {
    const client = transaction ?? (await this.pool.connect());
    try {
      if (!transaction) await client.query("begin");
      // Share the workspace acquisition lock with direct voucher subscriptions.
      await client.query(
        "select id from tenancy.workspaces where id=$1 for no key update",
        [input.workspaceId],
      );
      await this.assertNoOtherSubscription(
        input.workspaceId,
        input.planVersionId,
        input.intent === "new" ? undefined : input.fromSubscriptionId,
        client,
      );
      const orderNo = visibleCode("ORD");
      const billNo = visibleCode("INV");
      const currency = input.currency ?? "CNY";
      const createdByType: OrderActorType = input.createdByType ?? "customer";
      // 升级折抵（P2-a）：标价 → 折抵 → 应付 / 溢出；无折抵时 应付 = 标价。
      const credit = input.proration?.credit ?? 0;
      const payable = input.proration?.payable ?? input.price;
      const leftover = input.proration?.leftover ?? 0;
      const creditApplied =
        Math.round(Math.min(credit, input.price) * 100) / 100;

      let orderRow: OrderRow;
      try {
        const res = await client.query<OrderRow>(
          `insert into billing.orders (
             order_no, tenant_id, workspace_id, product_id, plan_version_id, intent,
             cycle_unit, cycle_count, from_subscription_id,
             list_amount, credit_amount, payable_amount, leftover_amount, currency, proration,
             status, payment_ttl_minutes, auto_renew, created_by_type, created_by_id, created_at, updated_at
           ) values (
             $1, $2, $3,
             (select pc.product_id from product.plan_components pc
               where pc.plan_version_id = $4 and pc.component_role = 'primary'
               order by pc.priority asc, pc.sort_order asc limit 1),
             $4, $5, $6, 1, $7,
             $8, $13, $14, $15, $9, $16::jsonb,
             'pending_payment', $10, $17, $12, $11, now(), now()
           ) returning *`,
          [
            orderNo,
            input.tenantId,
            input.workspaceId,
            input.planVersionId,
            input.intent,
            input.cycleUnit,
            input.intent === "new" ? null : (input.fromSubscriptionId ?? null),
            input.price,
            currency,
            input.paymentTtlMinutes ?? null,
            input.createdBy,
            createdByType,
            credit,
            payable,
            leftover,
            input.proration ? JSON.stringify(input.proration.snapshot) : null,
            input.autoRenew ?? false,
          ],
        );
        orderRow = res.rows[0]!;
      } catch (err) {
        if ((err as { code?: string }).code === "23505") {
          throw new ConflictException({
            code: "PENDING_ORDER_EXISTS",
            message: "该工作区在此产品上已有在途订单，请先完成付款或取消该订单",
          });
        }
        if ((err as { code?: string }).code === "23502") {
          // product_id 子查询为空：套餐版本没有主组件
          throw new ConflictException("套餐版本缺少主组件产品，无法下单");
        }
        throw err;
      }

      const invoice = await client.query<{ id: string }>(
        `insert into billing.invoices (
           tenant_id, bill_no, subscription_id, order_id, bill_cycle,
           cycle_start_date, cycle_end_date,
           total_amount, payable_amount, paid_amount, currency,
           bill_status, bill_type, created_by_type, created_by_id, operate_remark,
           created_at, updated_at
         ) values (
           $1, $2, $3, $4, to_char(now(), 'YYYYMM'),
           now()::date, (now() + ('1 ' || $5)::interval)::date,
           $6, $6, 0, $7,
           'unpaid', 'normal', $10, $8, $9,
           now(), now()
         ) returning id`,
        [
          input.tenantId,
          billNo,
          orderRow.from_subscription_id,
          orderRow.id,
          input.cycleUnit,
          payable,
          currency,
          input.createdBy,
          // 意图的权威是 billing.orders.intent（product_330）；账单备注不再塞机器 JSON。
          null,
          createdByType,
        ],
      );
      const invoiceId = invoice.rows[0]!.id;

      // 折抵负行（credit_adjustment）：账单总额 = 标价 + (−折抵) = 应付；不用 discount 类型，
      // 券的预留 / 释放 / 驳回回滚只动 discount 行，折抵行不受影响。
      if (creditApplied > 0) {
        await client.query(
          `insert into billing.invoice_items (
             bill_id, tenant_id, workspace_id, subscription_id,
             item_name, item_type, quantity, unit_price, total_amount, remark, created_at, updated_at
           ) values ($1, $2, $3, $4, '升级折抵', 'credit_adjustment', 1, $5, $5, $6, now(), now())`,
          [
            invoiceId,
            input.tenantId,
            input.workspaceId,
            orderRow.from_subscription_id,
            -creditApplied,
            `product_330 §4.1 proration of ${orderRow.from_subscription_id}`,
          ],
        );
      }

      await client.query(
        `insert into billing.invoice_items (
           bill_id, tenant_id, workspace_id, subscription_id,
           item_name, item_type, quantity, unit_price, total_amount, created_at, updated_at
         ) values ($1, $2, $3, $4, $5, 'subscription_fee', 1, $6, $6, now(), now())`,
        [
          invoiceId,
          input.tenantId,
          input.workspaceId,
          orderRow.from_subscription_id,
          input.itemName,
          input.price,
        ],
      );

      await this.insertEventTx(client, {
        orderId: orderRow.id,
        eventType: "created",
        fromStatus: null,
        toStatus: "pending_payment",
        actorType: createdByType,
        actorId: input.createdBy,
        remark: JSON.stringify({ intent: input.intent, price: input.price }),
      });

      if (!transaction) await client.query("commit");
      return { order: this.mapOrder(orderRow), invoiceId, billNo };
    } catch (err) {
      if (!transaction) await client.query("rollback");
      throw err;
    } finally {
      if (!transaction) client.release();
    }
  }

  /**
   * 申报事务：锁 orders 行 FOR UPDATE → 锁最新账单（order_id）FOR UPDATE，把两者交给编排；
   * resolve commit、throw rollback。锁序：订单 → 账单 → 券（§7 规则 1）。
   */
  async withOrderTx<T>(
    orderId: string,
    fn: (ctx: {
      client: PoolClient;
      order: OrderRecord;
      invoice: OrderInvoice | null;
    }) => Promise<T>,
    transaction?: PoolClient,
  ): Promise<T> {
    const client = transaction ?? (await this.pool.connect());
    try {
      if (!transaction) await client.query("begin");
      const res = await client.query<OrderRow>(
        `select * from billing.orders where id = $1 for update`,
        [orderId],
      );
      const row = res.rows[0];
      if (!row) throw new ConflictException("订单不存在");
      const invoice = await this.lockInvoiceTx(client, orderId);
      const out = await fn({ client, order: this.mapOrder(row), invoice });
      if (!transaction) await client.query("commit");
      return out;
    } catch (err) {
      if (!transaction) await client.query("rollback");
      throw err;
    } finally {
      if (!transaction) client.release();
    }
  }

  /**
   * Serialize fulfillment with order creation and voucher acquisition.
   * @param workspaceId - Cost center already bound to the locked order.
   * @param transaction - Caller-owned order transaction.
   * @returns Resolves once the workspace acquisition lock is held.
   */
  async lockFulfillmentWorkspace(
    workspaceId: string,
    transaction: PoolClient,
  ): Promise<void> {
    await transaction.query(
      "select id from tenancy.workspaces where id=$1 for no key update",
      [workspaceId],
    );
  }

  async lockInvoiceTx(
    client: PoolClient,
    orderId: string,
  ): Promise<OrderInvoice | null> {
    const res = await client.query<InvoiceRow>(
      `select id, bill_no, bill_status, total_amount, payable_amount, paid_amount, currency
         from billing.invoices
        where order_id = $1 and deleted_at is null
        order by created_at desc limit 1
        for update`,
      [orderId],
    );
    const inv = res.rows[0];
    return inv
      ? {
          id: inv.id,
          billNo: inv.bill_no,
          billStatus: inv.bill_status,
          totalAmount: inv.total_amount,
          payableAmount: inv.payable_amount,
          paidAmount: inv.paid_amount,
          currency: inv.currency,
        }
      : null;
  }

  /** Honor the latest rejection anchor rather than expiring a reopened payment window. */
  async isPaymentExpiredTx(
    client: PoolClient,
    order: OrderRecord,
  ): Promise<boolean> {
    if (order.paymentTtlMinutes === null) return false;
    const result = await client.query<{ expired: boolean }>(
      `select greatest($2::timestamptz, coalesce(max(created_at),$2::timestamptz))
         + make_interval(mins => $3) <= now() as expired
       from billing.order_events where order_id=$1 and event_type='payment_rejected'`,
      [order.id, order.createdAt, order.paymentTtlMinutes],
    );
    return result.rows[0]?.expired === true;
  }

  async markDeclaredTx(client: PoolClient, orderId: string): Promise<void> {
    await client.query(
      `update billing.orders
          set status = 'pending_verify', declared_at = now(), updated_at = now()
        where id = $1 and status = 'pending_payment'`,
      [orderId],
    );
  }

  async markPaidTx(
    client: PoolClient,
    orderId: string,
    paidAt: Date | null = null,
  ): Promise<void> {
    await client.query(
      `update billing.orders
          set status = 'paid', paid_at = coalesce($2, paid_at, now()), updated_at = now()
        where id = $1 and status in ('pending_payment', 'pending_verify')`,
      [orderId, paidAt],
    );
  }

  async markRejectedTx(client: PoolClient, orderId: string): Promise<void> {
    await client.query(
      `update billing.orders
          set status = 'pending_payment', declared_at = null, updated_at = now()
        where id = $1 and status = 'pending_verify'`,
      [orderId],
    );
  }

  /** CAS paid → fulfilled；返回是否本次翻转（false = 已履约或不在 paid）。 */
  async markFulfilled(
    orderId: string,
    subscriptionId: string,
    actor: OrderActor,
    transaction?: PoolClient,
  ): Promise<boolean> {
    const client = transaction ?? (await this.pool.connect());
    try {
      if (!transaction) await client.query("begin");
      const res = await client.query<{ id: string }>(
        `update billing.orders
            set status = 'fulfilled', subscription_id = $2,
                fulfilled_at = now(), closed_at = null, close_reason = null, updated_at = now()
          where id = $1 and status = 'paid'
          returning id`,
        [orderId, subscriptionId],
      );
      const flipped = Boolean(res.rows[0]);
      if (flipped) {
        await this.insertEventTx(client, {
          orderId,
          eventType: "fulfilled",
          fromStatus: "paid",
          toStatus: "fulfilled",
          actorType: actor.actorType,
          actorId: actor.actorId,
          remark: actor.remark ?? `subscription ${subscriptionId}`,
          clientIp: actor.clientIp ?? null,
        });
      }
      if (!transaction) await client.query("commit");
      return flipped;
    } catch (err) {
      if (!transaction) await client.query("rollback");
      throw err;
    } finally {
      if (!transaction) client.release();
    }
  }

  /**
   * 通知展示用的套餐 / 产品名（P2-g）：主组件产品名 + 套餐名；查不到用占位，通知不因目录缺失而失败。
   */
  /**
   * 两个版本的「套餐同一性」与目标版本的在售状态——续订/升级的判据来源
   * （owner 2026-09-22）。
   *
   * ── 为什么判据是套餐不是版本 ──
   * 原来 createOrder 用 `from.planVersionId === input.planVersionId` 判「要不要
   * 升级」。套餐一旦发布新版本，阶梯送的就是新版本 id，于是**同一档的老客户想续期
   * 会被判成升级**：周期从现在重置、走折抵报价、订阅被重钉到新版，界面还写着
   * 「升级」，全程不报错。判据用错了粒度——续订问的是「还是不是这个套餐」。
   *
   * ── 目标版本必须是当前在售版 ──
   * 续订 = 重新签一次，签的是现在在售的那一版（owner 裁定）。顺带把两件事挡住：
   *   套餐已退役          → 不能续（退役的语义是服务到本周期为止，不再续）
   *   目标不是当前版      → 不许续到一个陈旧版本上去
   */
  /**
   * 换档/续订的目标解析。**同时回两边的档位**（2026-09-24）：`upgrade` 必须判方向，
   * 而判方向需要「从哪一档到哪一档」——此前这里只回「是不是同一个套餐」，于是
   * Starter → Free 也算换档、也就当成了升级。
   *
   * 两个 `plan_components` 走 LEFT JOIN：缺组件行不该让整条查询回 0 行——那会把
   * 「这个套餐没有 primary 组件」说成「套餐版本不存在」，指向完全错误的方向。
   * 拿不到档位时回 null，由 service 按**拒绝**处理（比不出高低就不能放行）。
   */
  async resolveRenewTarget(
    fromPlanVersionId: string,
    toPlanVersionId: string,
    client?: PoolClient,
  ): Promise<{
    samePlan: boolean;
    sameProduct: boolean;
    toIsCurrent: boolean;
    toPlanStatus: string;
    toPlanCode: string;
    fromTier: string | null;
    toTier: string | null;
  } | null> {
    const res = await (client ?? this.pool).query<{
      same_plan: boolean;
      same_product: boolean;
      to_is_current: boolean;
      to_plan_status: string;
      to_plan_code: string;
      from_tier: string | null;
      to_tier: string | null;
    }>(
      `select (pv_from.plan_id = pv_to.plan_id)      as same_plan,
              (pc_from.product_id = pc_to.product_id) as same_product,
              (pl_to.current_version_id = pv_to.id)  as to_is_current,
              pl_to.status                           as to_plan_status,
              pl_to.plan_code                        as to_plan_code,
              pc_from.tier                           as from_tier,
              pc_to.tier                             as to_tier
         from product.plan_versions pv_from
         cross join product.plan_versions pv_to
         join product.plans pl_to on pl_to.id = pv_to.plan_id
         left join product.plan_components pc_from
           on pc_from.plan_version_id = pv_from.id
          and pc_from.component_role = 'primary'
         left join product.plan_components pc_to
           on pc_to.plan_version_id = pv_to.id
          and pc_to.component_role = 'primary'
        where pv_from.id = $1 and pv_to.id = $2`,
      [fromPlanVersionId, toPlanVersionId],
    );
    return res.rows[0]
      ? {
          samePlan: res.rows[0].same_plan,
          sameProduct: res.rows[0].same_product,
          toIsCurrent: res.rows[0].to_is_current,
          toPlanStatus: res.rows[0].to_plan_status,
          toPlanCode: res.rows[0].to_plan_code,
          fromTier: res.rows[0].from_tier,
          toTier: res.rows[0].to_tier,
        }
      : null;
  }

  /**
   * Reject a second primary purchase, including a same-tier purchase.
   * Bundled components never occupy a product's direct-purchase slot.
   * @param workspaceId - Verified purchase workspace.
   * @param planVersionId - Target plan version.
   * @param excludeSubscriptionId - Subscription explicitly renewed or upgraded.
   * @param client - Existing order transaction, when available.
   * @returns Resolves when no other held subscription covers the product.
   * @throws {ConflictException} When the purchase would duplicate an existing subscription.
   */
  async assertNoOtherSubscription(
    workspaceId: string,
    planVersionId: string,
    excludeSubscriptionId?: string,
    client?: PoolClient,
  ): Promise<void> {
    const { rows } = await (client ?? this.pool).query<{ status: string }>(
      `select s.status
         from metering.subscriptions s
         join product.plan_components old_pc on old_pc.plan_version_id = s.plan_version_id
          and old_pc.component_role = 'primary'
         join product.plan_components new_pc on new_pc.product_id = old_pc.product_id
          and new_pc.component_role = 'primary'
        where s.workspace_id = $1 and new_pc.plan_version_id = $2
          and s.deleted_at is null
          and s.status in ('active', 'trialing', 'expiring', 'overdue', 'suspended')
          and ($3::uuid is null or s.id <> $3)
        limit 1`,
      [workspaceId, planVersionId, excludeSubscriptionId ?? null],
    );
    if (rows.length > 0) {
      throw new ConflictException({
        code:
          rows[0]!.status === "suspended"
            ? "SUBSCRIPTION_SUSPENDED"
            : "SUBSCRIPTION_ALREADY_EXISTS",
        message:
          rows[0]!.status === "suspended"
            ? "该产品订阅已暂停，请联系支持恢复，不能重复下单。"
            : "该工作空间已订阅此产品，不能重复购买。请明确选择续订或升级。",
      });
    }
  }

  async getPlanDisplay(
    planVersionId: string,
  ): Promise<{ productName: string; planName: string }> {
    const res = await this.pool.query<{
      plan_name: string | null;
      product_name: string | null;
    }>(
      `select pl.plan_name, pr.product_name
         from product.plan_versions pv
         join product.plans pl on pl.id = pv.plan_id
         left join lateral (
           select pc.product_id from product.plan_components pc
            where pc.plan_version_id = pv.id and pc.component_role = 'primary'
            order by pc.priority asc, pc.sort_order asc limit 1
         ) pc on true
         left join product.products pr on pr.id = pc.product_id
        where pv.id = $1`,
      [planVersionId],
    );
    const r = res.rows[0];
    return {
      productName: r?.product_name ?? "—",
      planName: r?.plan_name ?? "—",
    };
  }

  /**
   * 自动续费候选（product_330 P2-c）：auto_renew 开、在用族、非试用、end_at 落在 leadDays 内，
   * 同产品没有在途订单，且 leadDays 窗口内没为它开过续订单（避免关单后反复重开）。
   * 带同周期价目（缺价目 = 自定义/企业档 → 调用方跳过并记日志）与套餐名。
   */
  async findAutoRenewCandidates(
    leadDays: number,
    limit: number,
  ): Promise<AutoRenewCandidate[]> {
    const res = await this.pool.query<AutoRenewCandidateRow>(
      `select s.id, s.tenant_id, s.workspace_id, s.product_id, s.plan_version_id,
              s.cycle_unit, s.cycle_count, s.end_at, s.status, s.subscription_kind,
              s.created_by_id, s.currency,
              pl.plan_name,
              pp.price::text as price
         from metering.subscriptions s
         join product.plan_versions pv on pv.id = s.plan_version_id
         join product.plans pl on pl.id = pv.plan_id
         left join product.plan_prices pp
           on pp.plan_version_id = s.plan_version_id
          and pp.cycle_unit = s.cycle_unit and pp.cycle_count = s.cycle_count
          and pp.currency = coalesce(s.currency, 'CNY')
        where s.auto_renew = true
          and s.deleted_at is null
          and s.subscription_kind <> 'trial'
          and s.status in ('active', 'expiring', 'overdue')
          and s.cycle_unit <> 'perpetual'
          and s.end_at is not null
          and s.end_at <= now() + make_interval(days => $1)
          and s.product_id is not null
          and not exists (
            select 1 from billing.orders o
             where o.workspace_id = s.workspace_id and o.product_id = s.product_id
               and o.status in ('pending_payment', 'pending_verify', 'paid')
          )
          and not exists (
            select 1 from billing.orders o
             where o.from_subscription_id = s.id and o.intent = 'renew'
               and o.created_at > now() - make_interval(days => $1)
          )
        order by s.end_at asc
        limit $2`,
      [leadDays, limit],
    );
    return res.rows.map((r) => ({
      subscriptionId: r.id,
      tenantId: r.tenant_id,
      workspaceId: r.workspace_id,
      productId: r.product_id,
      planVersionId: r.plan_version_id,
      cycleUnit: r.cycle_unit,
      cycleCount: r.cycle_count,
      endAt: r.end_at,
      status: r.status,
      kind: r.subscription_kind,
      createdById: r.created_by_id,
      currency: r.currency ?? "CNY",
      planName: r.plan_name,
      price: r.price,
    }));
  }

  /** 已收款（¥0 即时结清）：在订单事务内把账单记 paid、订单翻 paid。 */
  async settleZeroOrderTx(
    client: PoolClient,
    order: OrderRecord,
    invoiceId: string,
    actor: OrderActor,
  ): Promise<void> {
    await client.query(
      `update billing.invoices
          set bill_status = 'paid', paid_at = now(), payment_method = 'voucher', updated_at = now()
        where id = $1 and bill_status in ('unpaid', 'partial')`,
      [invoiceId],
    );
    await this.markPaidTx(client, order.id);
    await this.insertEventTx(client, {
      orderId: order.id,
      eventType: "payment_confirmed",
      fromStatus: order.status,
      toStatus: "paid",
      actorType: actor.actorType,
      actorId: actor.actorId,
      remark: actor.remark ?? "zero-amount order settled",
      clientIp: actor.clientIp ?? null,
    });
  }

  /**
   * 升级折抵的三个输入（product_330 §4.1）：原订阅本周期实付、周期起止、消耗性池剩余比
   * （消耗性 = 产品 pool 型 metric 或平台 counter 型；按额度加权）、主组件 consumable_share。
   */
  async getProrationBasis(
    subscriptionId: string,
    client?: PoolClient,
  ): Promise<ProrationBasis | null> {
    const res = await (client ?? this.pool).query<{
      paid_amount: string | null;
      pay_amount: string | null;
      start_at: Date;
      end_at: Date | null;
      consumable_share: string | null;
      pool_limit: string | null;
      pool_remaining: string | null;
    }>(
      `select s.paid_amount, s.pay_amount, s.start_at, s.end_at,
              pc.quota #>> '{_pricing,consumable_share}' as consumable_share,
              pools.pool_limit, pools.pool_remaining
         from metering.subscriptions s
         left join lateral (
           select quota from product.plan_components
            where plan_version_id = s.plan_version_id and component_role = 'primary'
            order by priority asc, sort_order asc limit 1
         ) pc on true
         left join lateral (
           select sum(qp.quota_limit)::text as pool_limit,
                  sum(greatest(0, qp.quota_limit - qp.quota_used))::text as pool_remaining
             from metering.quota_pools qp
            where qp.subscription_id = s.id and qp.status = 'active'
              and qp.pool_source = 'subscription' and qp.quota_limit > 0
              and (
                exists (select 1 from product.product_metrics pm
                         where pm.product_id = qp.product_id and pm.metric_key = qp.metric_key
                           and pm.merge_strategy = 'pool')
                or exists (select 1 from product.platform_metrics plm
                            where plm.metric_key = qp.metric_key and plm.kind = 'counter')
              )
         ) pools on true
        where s.id = $1 and s.deleted_at is null`,
      [subscriptionId],
    );
    const r = res.rows[0];
    if (!r) return null;
    const limit = Number(r.pool_limit ?? 0);
    return {
      paidAmount: Number(r.paid_amount ?? r.pay_amount ?? 0),
      startAt: r.start_at,
      endAt: r.end_at,
      consumableShare:
        r.consumable_share !== null &&
        Number.isFinite(Number(r.consumable_share))
          ? Number(r.consumable_share)
          : null,
      usageRemainingRatio:
        limit > 0 ? Number(r.pool_remaining ?? 0) / limit : null,
    };
  }

  /** Grant a separate, non-cash source once, using the locked persisted order. */
  async grantLeftoverToPrepaid(
    order: OrderRecord,
    actor: OrderActor,
    transaction?: PoolClient,
  ): Promise<boolean> {
    const client = transaction ?? (await this.pool.connect());
    try {
      if (!transaction) await client.query("begin");
      const current = (
        await client.query<OrderRow>(
          "select * from billing.orders where id=$1 for update",
          [order.id],
        )
      ).rows[0];
      if (!current || current.tenant_id !== order.tenantId)
        throw new ConflictException("折抵订单归属不匹配");
      const cents = settlementCents(current.leftover_amount);
      if (!cents) {
        if (!transaction) await client.query("commit");
        return false;
      }
      if (
        current.intent !== "upgrade" ||
        !["paid", "fulfilled"].includes(current.status)
      )
        throw new ConflictException("只有已付款升级订单可以发放折抵结余");
      if (!this.walletSettlement)
        throw new ConflictException("余额来源账本未接入");
      const key = "order-leftover:" + current.id;
      const prior = (
        await client.query<{ amount: string }>(
          "select l.amount::text from billing.wallet_operations o join billing.credits c on c.id=o.credit_id join billing.wallet_lots l on l.operation_id=o.id where c.tenant_id=$1 and c.currency=$2 and o.idempotency_key=$3 and o.action='bonus' and l.kind='bonus'",
          [current.tenant_id, current.currency, key],
        )
      ).rows[0];
      if (prior) {
        if (settlementCents(prior.amount) !== cents)
          throw new ConflictException("原折抵来源金额不匹配");
        if (!transaction) await client.query("commit");
        return false;
      }
      const legacy = await client.query(
        "select id from billing.transactions where tenant_id=$1 and related_no=$2 and trade_type='grant' limit 1",
        [current.tenant_id, current.order_no],
      );
      if (legacy.rows.length)
        throw new ConflictException("历史折抵来源待核对，不能重复发放");
      await this.walletSettlement.postInTransaction(
        client,
        {
          tenantId: current.tenant_id,
          currency: current.currency,
          actorType: actor.actorType,
          actorId: actor.actorId ?? current.tenant_id,
        },
        { action: "bonus", amountCents: cents, idempotencyKey: key },
      );
      if (!transaction) await client.query("commit");
      return true;
    } catch (error) {
      if (!transaction) await client.query("rollback");
      throw error;
    } finally {
      if (!transaction) client.release();
    }
  }

  // ── 退款（product_330 §5）────────────────────────────────────────────────────

  /**
   * Snapshot the current order and usage before the cancellation trigger retires the pools.
   * @param transaction - Caller-owned transaction holding the subscription row lock.
   * @param subscriptionId - Subscription transitioning to cancelled.
   * @param actor - Actual cancellation actor and audit address.
   * @param defaultConsumableShare - Fallback for plans without an explicit cost weight.
   * @returns Resolves when the intent is durable on the caller's connection.
   * @throws {Error} When the snapshot cannot be recorded.
   */
  async recordCancellationSettlement(
    transaction: PoolClient,
    subscriptionId: string,
    actor: CancellationSettlementActor,
    defaultConsumableShare: number,
  ): Promise<void> {
    // FK checks need a key-share lock. Never wait for an order writer while holding the
    // subscription lock: order writers take the locks in the opposite direction.
    const orderId = (
      await transaction.query<{ id: string }>(
        `select o.id from metering.subscriptions s
          join billing.orders o on o.id = s.current_order_id
         where s.id = $1 for key share of o nowait`,
        [subscriptionId],
      )
    ).rows[0]?.id;
    if (!orderId) return;

    // Match the consumption path's lock order so in-flight usage is counted once.
    await transaction.query(
      `select id from metering.quota_pools
        where subscription_id = $1 and status = 'active'
        order by priority asc, (component_role = 'bundled') desc, effective_at asc, id asc
        for update`,
      [subscriptionId],
    );
    const policy = await this.getRefundPolicy(transaction);
    const basis = await this.getRefundBasis(orderId, transaction, false);
    if (!basis)
      throw new Error("Cancellation order disappeared during snapshot");
    await transaction.query(
      `insert into billing.subscription_cancellation_settlements
         (subscription_id, order_id, actor_type, actor_id, client_ip, cancelled_at,
          window_hours, usage_ratio, consumable_share, first_purchase, had_refund)
       values ($1,$2,$3,$4,$5,statement_timestamp(),$6,$7,$8,$9,$10)`,
      [
        subscriptionId,
        orderId,
        actor.actorType,
        actor.actorId,
        actor.clientIp,
        policy.windowHours,
        Math.max(0, Math.min(1, basis.usageRatio)),
        Math.max(
          0,
          Math.min(1, basis.consumableShare ?? defaultConsumableShare),
        ),
        basis.earlierFulfilledCount === 0,
        basis.existingRefundId !== null,
      ],
    );
  }

  /** List due financial work and any outcome awaiting a notification attempt. */
  async listCancellationSettlements(limit: number): Promise<string[]> {
    const result = await this.pool.query<{ subscription_id: string }>(
      `select subscription_id from (
         (select subscription_id, retry_at as due_at
            from billing.subscription_cancellation_settlements
           where outcome = 'pending' and retry_at <= now()
           order by retry_at, subscription_id limit $1)
         union all
         (select subscription_id, settled_at as due_at
            from billing.subscription_cancellation_settlements
           where outcome in ` +
        CANCELLATION_NOTICE_OUTCOMES +
        ` and notification_attempted_at is null and retry_at <= now()
           order by settled_at, subscription_id limit $1)
       ) due order by due_at, subscription_id limit $1`,
      [limit],
    );
    return result.rows.map((row) => row.subscription_id);
  }

  /** Serialize the financial effects and outcome on a worker-owned connection. */
  async withCancellationSettlement<T>(
    subscriptionId: string,
    work: (
      intent: CancellationSettlement,
      transaction: PoolClient,
    ) => Promise<T>,
  ): Promise<T | null> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const { rows } = await client.query<CancellationSettlement>(
        `select * from billing.subscription_cancellation_settlements
          where subscription_id = $1 and
            ((outcome = 'pending' and retry_at <= now())
             or (outcome in ` +
          CANCELLATION_NOTICE_OUTCOMES +
          ` and notification_attempted_at is null and retry_at <= now()))
          for update skip locked`,
        [subscriptionId],
      );
      const result = rows[0] ? await work(rows[0], client) : null;
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  /** Record the outcome alongside the financial write that produced it. */
  async finishCancellationSettlement(
    transaction: PoolClient,
    subscriptionId: string,
    outcome: CancellationOutcome,
    refundId: string | null = null,
    reason: string | null = null,
  ): Promise<void> {
    await transaction.query(
      `update billing.subscription_cancellation_settlements
          set outcome = $2, refund_id = $3, failure_code = $4, settled_at = now()
        where subscription_id = $1 and outcome = 'pending'`,
      [subscriptionId, outcome, refundId, reason],
    );
  }

  /** Back off after an infrastructure failure so later rows remain reachable. */
  async deferCancellationSettlement(
    subscriptionId: string,
    notice = false,
  ): Promise<void> {
    await this.pool.query(
      `update billing.subscription_cancellation_settlements
          set retry_at = now() + interval '1 minute',
              failure_code = case when $2 then failure_code else 'retryable_failure' end
        where subscription_id = $1 and
          (($2 and outcome in ` +
        CANCELLATION_NOTICE_OUTCOMES +
        ` and notification_attempted_at is null)
            or (not $2 and outcome = 'pending'))`,
      [subscriptionId, notice],
    );
  }

  /** Record completion of the best-effort notification attempt separately from accounting. */
  async recordCancellationNoticeAttempt(subscriptionId: string): Promise<void> {
    await this.pool.query(
      `update billing.subscription_cancellation_settlements set notification_attempted_at = now()
        where subscription_id = $1 and notification_attempted_at is null`,
      [subscriptionId],
    );
  }

  /** 平台参数：refund.window_hours（int，默认 24）/ refund.max_usage_ratio（默认 0.10）。 */
  async getRefundPolicy(transaction?: PoolClient): Promise<RefundPolicy> {
    const res = await (transaction ?? this.pool).query<{
      config_key: string;
      config_value: string;
    }>(
      `select config_key, config_value from admin.settings
        where config_key in ('refund.window_hours', 'refund.max_usage_ratio')`,
    );
    const map = new Map(res.rows.map((r) => [r.config_key, r.config_value]));
    const hours = Number(map.get("refund.window_hours"));
    const ratio = Number(map.get("refund.max_usage_ratio"));
    return {
      windowHours: Number.isFinite(hours) && hours > 0 ? hours : 24,
      maxUsageRatio: Number.isFinite(ratio) && ratio >= 0 ? ratio : 0.1,
    };
  }

  /**
   * 退款判定的三输入 + 落单所需引用：是否该工作区×产品的首笔已履约订单、消耗性配额已用比、
   * 已付现金腿（退款单 pay_record_id NOT NULL）、账单、既有退款单。
   */
  async getRefundBasis(
    orderId: string,
    transaction?: PoolClient,
    includeSources = true,
  ): Promise<RefundBasis | null> {
    const query = transaction ?? this.pool;
    const res = await query.query<{
      balance_paid_amount: string | null;
      earlier_fulfilled: string;
      usage_used: string | null;
      usage_limit: string | null;
      cancellation_usage_ratio: number | null;
      consumable_share: string | null;
      pay_record_id: string | null;
      pay_channel: string | null;
      invoice_id: string | null;
      existing_refund: string | null;
    }>(
      `select
         (select sum(p.paid_amount)::text from billing.payments p
           join billing.invoices i on i.id = p.bill_id
          where i.order_id = o.id and p.pay_source = 'balance' and p.pay_status = 'paid') as balance_paid_amount,
         (select count(*) from billing.orders p
           where p.workspace_id = o.workspace_id and p.product_id = o.product_id
             and p.status in ('fulfilled', 'refunded') and p.id <> o.id
             and p.fulfilled_at < o.fulfilled_at)::text as earlier_fulfilled,
         pools.usage_used, pools.usage_limit, cs.usage_ratio as cancellation_usage_ratio,
         -- α：与 getProrationBasis 同一个来源（主组件的 _pricing.consumable_share）。
         -- 折算退与升级折抵必须取同一个值，否则同一套餐两处定价会漂。
         coalesce(cs.consumable_share::text, pc.quota #>> '{_pricing,consumable_share}') as consumable_share,
         (select p.id from billing.payments p
           join billing.invoices i on i.id = p.bill_id
          where i.order_id = o.id and p.pay_status = 'paid'
          order by (p.pay_source = 'voucher') asc, p.paid_at desc nulls last limit 1) as pay_record_id,
         -- 同一条腿的渠道（与上面同一个排序取同一行）：退款申请按它判「银行付的单要填收款账户」。
         (select p.pay_channel from billing.payments p
           join billing.invoices i on i.id = p.bill_id
          where i.order_id = o.id and p.pay_status = 'paid'
          order by (p.pay_source = 'voucher') asc, p.paid_at desc nulls last limit 1) as pay_channel,
         (select i.id from billing.invoices i
           where i.order_id = o.id and i.deleted_at is null
           order by i.created_at desc limit 1) as invoice_id,
         (select r.id from billing.refunds r
           where r.order_id = o.id
             and not (r.audit_status = 'rejected' or r.refund_status = 'failed')
           order by r.created_at desc limit 1) as existing_refund
       from billing.orders o
       left join metering.subscriptions s on s.id = o.subscription_id
       left join billing.subscription_cancellation_settlements cs
         on cs.subscription_id = s.id and cs.order_id = o.id
       left join lateral (
         select quota from product.plan_components
          where plan_version_id = s.plan_version_id and component_role = 'primary'
          order by priority asc, sort_order asc limit 1
       ) pc on true
       left join lateral (
         select sum(qp.quota_used)::text as usage_used, sum(qp.quota_limit)::text as usage_limit
           from metering.quota_pools qp
          where qp.subscription_id = o.subscription_id and qp.status = 'active'
            and qp.pool_source = 'subscription' and qp.quota_limit > 0
            and (
              exists (select 1 from product.product_metrics pm
                       where pm.product_id = qp.product_id and pm.metric_key = qp.metric_key
                         and pm.merge_strategy = 'pool')
              or exists (select 1 from product.platform_metrics plm
                          where plm.metric_key = qp.metric_key and plm.kind = 'counter')
            )
       ) pools on true
       where o.id = $1`,
      [orderId],
    );
    const r = res.rows[0];
    if (!r) return null;
    const limit = Number(r.usage_limit ?? 0);
    const share =
      r.consumable_share === null ? null : Number(r.consumable_share);
    return {
      ...(r.balance_paid_amount != null
        ? { balancePaidAmount: Number(r.balance_paid_amount) }
        : {}),
      ...(includeSources
        ? { sources: await readRefundSources(query, orderId) }
        : {}),
      earlierFulfilledCount: Number(r.earlier_fulfilled),
      usageRatio:
        r.cancellation_usage_ratio ??
        (limit > 0 ? Number(r.usage_used ?? 0) / limit : 0),
      consumableShare: Number.isFinite(share as number) ? share : null,
      payRecordId: r.pay_record_id,
      payChannel: r.pay_channel,
      invoiceId: r.invoice_id,
      existingRefundId: r.existing_refund,
    };
  }

  async getRefundByOrder(orderId: string): Promise<RefundRecordView | null> {
    const res = await this.pool.query<RefundRow>(
      `select * from billing.refunds where order_id = $1 order by created_at desc, id desc limit 1`,
      [orderId],
    );
    const row = res.rows[0];
    return row ? mapRefund(row) : null;
  }

  async getRefundById(
    refundId: string,
    transaction?: PoolClient,
  ): Promise<RefundRecordView | null> {
    const res = await (transaction ?? this.pool).query<RefundRow>(
      `select * from billing.refunds where id = $1 limit 1`,
      [refundId],
    );
    const row = res.rows[0];
    return row ? mapRefund(row) : null;
  }

  /** 客户申请：refunds(pending/pending) + order_events(refund_requested)，一个事务。 */
  async createRefundRequest(
    input: {
      order: OrderRecord;
      invoiceId: string;
      payRecordId: string;
      /**
       * 退款金额（元字符串）。2026-09-25 起由**调用方算好传进来**（折算退），此前这里写死
       * 取 `order.payableAmount`。缺省仍回落到实付，保住既有调用点的行为。
       */
      amount?: string;
      /** 'normal' = 全额，'partial' = 少于实付。判据是金额，不是反过来。 */
      refundType?: "normal" | "partial";
      reason: string | null;
      userId: string;
      /**
       * 发起人身份。`created_by_type` 此前**写死 customer**——运营代客户退订接上来之后，
       * 那会把 operator 的 id 标成 customer，而按边界#2 这个 id 要按 type 去
       * `account.users` 解引用，解不到人。所以身份必须跟着 id 一起传。
       */
      createdByType?: "customer" | "operator";
      clientIp?: string | null;
      /**
       * 客户申请时填的收款账户（2026-12-01）。银行付的单必填、支付宝付的单选填——那条规则在
       * 调用方（console-bff 的 refund-request）判；这里只落列。运营发起转账前可改正。
       */
      recipient?: RefundRecipient | null;
      costPolicy?: { alpha: number; usage: number };
      rejectCancellationIntent?: boolean;
    },
    transaction?: PoolClient,
  ): Promise<RefundRecordView> {
    const client = transaction ?? (await this.pool.connect());
    try {
      if (!transaction) await client.query("begin");
      const calculation = await prepareRefundCalculation(
        client,
        input.order.id,
        Math.round(Number(input.amount ?? input.order.payableAmount) * 100),
        input.costPolicy?.alpha ?? 0,
        input.costPolicy?.usage ?? 0,
      );
      if (
        input.rejectCancellationIntent &&
        input.order.subscriptionId &&
        (
          await client.query(
            `select 1 from billing.subscription_cancellation_settlements
              where subscription_id = $1 and order_id = $2
                and (outcome = 'pending' or usage_ratio <> $3 or consumable_share <> $4)`,
            [
              input.order.subscriptionId,
              input.order.id,
              input.costPolicy?.usage,
              input.costPolicy?.alpha,
            ],
          )
        ).rows.length
      ) {
        throw new ConflictException("退订退款由系统处理，请在订单详情查看进度");
      }
      if (
        ![...calculation.cash, ...(calculation.wallet ?? [])].some(
          (s) => s.id === input.payRecordId,
        ) ||
        !(
          await client.query(
            "select p.id from billing.payments p join billing.invoices i on i.id=p.bill_id where p.id=$1 and i.id=$2 and i.order_id=$3 and i.tenant_id=$4 and i.deleted_at is null",
            [
              input.payRecordId,
              input.invoiceId,
              input.order.id,
              input.order.tenantId,
            ],
          )
        ).rows[0]
      )
        throw new ConflictException("退款来源与账单不一致");
      const res = await client
        .query<RefundRow>(
          `insert into billing.refunds (
             tenant_id, bill_id, pay_record_id, order_id, refund_no,
             refund_amount, currency, refund_reason, refund_type,
             audit_status, refund_status, created_by_type, created_by_id,
             recipient_account_name, recipient_bank_name, recipient_bank_account,
             created_at, updated_at, calculation_snapshot
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $10,
                     'pending', 'pending', $11, $9, $12, $13, $14, now(), now(), $15::jsonb)
           returning *`,
          [
            input.order.tenantId,
            input.invoiceId,
            input.payRecordId,
            input.order.id,
            visibleCode("RFD"),
            input.amount ?? input.order.payableAmount,
            input.order.currency,
            input.reason,
            input.userId,
            input.refundType ?? "normal",
            input.createdByType ?? "customer",
            input.recipient?.accountName ?? null,
            input.recipient?.bankName ?? null,
            input.recipient?.bankAccount ?? null,
            JSON.stringify(calculation),
          ],
        )
        .catch((err: unknown) => {
          /* 库级门兜底（应用层 existing_refund 判定在前）：并发两次申请只有一张能落地。 */
          if (isUniqueViolation(err, "uq_refunds_one_live_per_order")) {
            throw new ConflictException("该订单已有在途退款单");
          }
          throw err;
        });
      await insertRefundAllocations(client, res.rows[0]!.id, calculation);
      await this.insertEventTx(client, {
        orderId: input.order.id,
        eventType: "refund_requested",
        fromStatus: input.order.status,
        toStatus: input.order.status,
        actorType: input.createdByType ?? "customer",
        actorId: input.userId,
        remark: input.reason,
        clientIp: input.clientIp ?? null,
      });
      if (!transaction) await client.query("commit");
      return mapRefund(res.rows[0]!);
    } catch (err) {
      if (!transaction) await client.query("rollback");
      throw err;
    } finally {
      if (!transaction) client.release();
    }
  }

  /** Record a review only while the selected refund is still pending. */
  async auditRefund(input: {
    refund: RefundRecordView;
    order: OrderRecord;
    decision: "approved" | "rejected";
    remark: string;
    operatorId: string;
    clientIp?: string | null;
    expected?: RefundExpectation;
  }): Promise<RefundRecordView> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query(
        "select id from billing.orders where id=$1 for update",
        [input.order.id],
      );
      const {
        rows: [current],
      } = await client.query<RefundRow>(
        `select * from billing.refunds
          where id = $1 and order_id = $2 and audit_status = 'pending'
          for update`,
        [input.refund.id, input.order.id],
      );
      if (!current) throw new ConflictException("退款申请不是待审核状态");
      if (input.expected) assertRefundExpectation(current, input.expected);
      if (input.decision === "approved")
        await validateRefundAllocations(
          client,
          input.refund.id,
          input.order.id,
        );
      const res = await client.query<RefundRow>(
        `update billing.refunds
            set audit_status = $2, audit_remark = $3, auditor_id = $4, audit_at = now(), updated_at = now()
          where id = $1 and audit_status = 'pending'
          returning *`,
        [input.refund.id, input.decision, input.remark, input.operatorId],
      );
      const row = res.rows[0];
      if (!row) throw new ConflictException("退款申请不是待审核状态");
      if (input.decision === "rejected")
        await client.query(
          "update billing.refund_allocations set status='released',updated_at=now() where refund_id=$1 and status='reserved'",
          [input.refund.id],
        );
      await this.insertEventTx(client, {
        orderId: input.order.id,
        eventType:
          input.decision === "approved" ? "refund_approved" : "refund_rejected",
        fromStatus: input.order.status,
        toStatus: input.order.status,
        actorType: "operator",
        actorId: input.operatorId,
        remark: input.remark,
        clientIp: input.clientIp ?? null,
      });
      await client.query("commit");
      return mapRefund(row);
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }
  }

  /** Register a cash payout and append its evidence while holding the order lock. */
  async markRefundTransferInitiated(
    input: RefundTransferWrite,
  ): Promise<RefundRecordView> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query(
        "select id from billing.orders where id=$1 for update",
        [input.order.id],
      );
      const source = await client.query<RefundRow>(
        `select r.* from billing.refunds r join billing.orders o on o.id=r.order_id
         join billing.invoices i on i.id=r.bill_id and i.order_id=o.id
         join billing.payments p on p.id=r.pay_record_id and p.bill_id=i.id
         where r.id=$1 and o.id=$2 and o.status='fulfilled' and i.deleted_at is null and r.tenant_id=o.tenant_id and p.tenant_id=o.tenant_id and i.tenant_id=o.tenant_id
           and r.currency=o.currency and p.currency=o.currency and i.currency=o.currency
           and p.pay_source in ('online','offline') and p.pay_status='paid'
           and r.refund_amount>0
           and not exists(select from billing.payments b join billing.invoices bi on bi.id=b.bill_id
             where bi.order_id=o.id and b.pay_status='paid' and b.pay_source not in ('online','offline','voucher'))
         for update of r`,
        [input.refund.id, input.order.id],
      );
      const current = source.rows[0];
      if (!current) throw new ConflictException("原付款来源不能发起现金退款");
      if (input.expected) assertRefundExpectation(current, input.expected);
      await validateRefundAllocations(client, input.refund.id, input.order.id);
      const refund = await this.recordRefundTransferTx(client, input);
      await client.query("commit");
      return refund;
    } catch (err) {
      await client.query("rollback");
      throw await this.refundTransferConflict(client, err, input.refund, input);
    } finally {
      client.release();
    }
  }

  /** Record payout evidence on a caller-owned connection after validating allocations. */
  private async recordRefundTransferTx(
    client: PoolClient,
    input: RefundTransferWrite,
  ): Promise<RefundRecordView> {
    // Keep prior receipts reserved after a failed payout is superseded. The
    // transaction lock serializes attempts to record the same channel and receipt.
    await client.query(
      "select pg_advisory_xact_lock(hashtextextended($1, 0))",
      [JSON.stringify(["refund-payout", input.channel, input.reference])],
    );
    const previous = await client.query(
      `select 1 from billing.order_events
        where event_type = 'refund_transfer_initiated'
          and split_part(split_part(substring(remark from '^#[0-9]+ (.*)$'),
            ' → ', 1), '：', 1) = $1
        limit 1`,
      [`${input.channel} ${input.reference}`],
    );
    if (previous.rows.length)
      throw new ConflictException("该回单号已登记，请核对实际打款凭证");
    const res = await client.query<RefundRow>(
      `update billing.refunds
              set refund_status          = 'processing',
                  transfer_attempt       = transfer_attempt + 1,
                  transfer_channel       = $2,
                  transfer_reference     = $3,
                  transfer_date          = coalesce($4::date, current_date),
                  transfer_initiated_at  = now(),
                  transfer_initiated_by  = $5,
                  payout_account_label   = $6,
                  recipient_account_name = coalesce($7, recipient_account_name),
                  recipient_bank_name    = coalesce($8, recipient_bank_name),
                  recipient_bank_account = coalesce($9, recipient_bank_account),
                  updated_at             = now()
            where id = $1 and order_id = $10 and audit_status = 'approved'
              and refund_status in ('pending', 'failed')
              and (transfer_channel, transfer_reference) is distinct from ($2::varchar, $3::varchar)
              and (not $11::boolean or $2 <> 'bank_transfer' or (
                nullif(btrim(coalesce($7, recipient_account_name)), '') is not null
                and nullif(btrim(coalesce($8, recipient_bank_name)), '') is not null
                and nullif(btrim(coalesce($9, recipient_bank_account)), '') is not null
              ))
            returning *`,
      [
        input.refund.id,
        input.channel,
        input.reference,
        input.transferDate ?? null,
        input.actor.actorId,
        input.payoutAccountLabel ?? null,
        input.recipient?.accountName ?? null,
        input.recipient?.bankName ?? null,
        input.recipient?.bankAccount ?? null,
        input.order.id,
        Boolean(input.expected),
      ],
    );
    const row = res.rows[0];
    if (!row)
      throw new ConflictException(
        "退款单状态或回单已变化，或银行收款资料不完整，请核对后重试",
      );
    const refund = mapRefund(row);
    await this.insertEventTx(client, {
      orderId: input.order.id,
      eventType: "refund_transfer_initiated",
      fromStatus: input.order.status,
      toStatus: input.order.status,
      actorType: input.actor.actorType,
      actorId: input.actor.actorId,
      // Keep account numbers masked in the order timeline.
      remark:
        `#${refund.transferAttempt} ${refund.transferChannel} ${refund.transferReference}` +
        (refund.recipient
          ? ` → ${maskBankAccount(refund.recipient.bankAccount)}`
          : "") +
        (input.remark ? `：${input.remark}` : ""),
      clientIp: input.actor.clientIp ?? null,
    });
    return refund;
  }

  /** Translate unique-constraint failures on a rolled-back connection. */
  private async refundTransferConflict(
    client: PoolClient,
    err: unknown,
    refund: RefundTransferWrite["refund"],
    transfer: RefundTransferInput,
  ): Promise<unknown> {
    if (isUniqueViolation(err, "uq_refunds_transfer_reference")) {
      const other = await client.query<{ refund_no: string }>(
        `select refund_no from billing.refunds
          where transfer_channel = $1 and transfer_reference = $2 limit 1`,
        [transfer.channel, transfer.reference],
      );
      return new ConflictException(
        `该流水号已登记在退款单 ${other.rows[0]?.refund_no ?? "（查不到）"}`,
      );
    }
    if (isUniqueViolation(err, "uq_refunds_one_live_per_order")) {
      const other = await client.query<{ refund_no: string }>(
        `select refund_no from billing.refunds
          where order_id = $1 and id <> $2
            and audit_status <> 'rejected' and refund_status <> 'failed'
          order by created_at desc limit 1`,
        [refund.orderId, refund.id],
      );
      return new ConflictException(
        `该订单另有在途退款单 ${other.rows[0]?.refund_no ?? "（查不到）"}，先处置它`,
      );
    }
    return err;
  }

  /** Return true only for a settled balance leg without an external cash leg. */
  async isBalancePaidOrder(
    orderId: string,
    client: Pick<PoolClient, "query"> = this.pool,
  ): Promise<boolean> {
    const result = await client.query<{ balance_paid: boolean }>(
      `select exists(select 1 from billing.payments p join billing.invoices i on i.id=p.bill_id
         where i.order_id=$1 and p.pay_source='balance' and p.pay_status='paid')
       and not exists(select 1 from billing.payments p join billing.invoices i on i.id=p.bill_id
         where i.order_id=$1 and p.pay_source in ('online','offline') and p.pay_status='paid') as balance_paid`,
      [orderId],
    );
    return result.rows[0]?.balance_paid === true;
  }

  /**
   * Complete an approved refund with an immutable reversal ledger entry. Wallet
   * refunds credit the original tenant; external refunds retain their transfer workflow.
   * Order locking prevents duplicate credits, and all money changes roll back together.
   */
  async executeRefund(input: {
    refund: RefundRecordView;
    order: OrderRecord;
    actor: OrderActor;
    expected?: RefundExpectation;
    transfer?: RefundTransferInput;
    afterSettlement?: (
      client: PoolClient,
      calculation: RefundCalculation,
      refundedCashCents: number,
      refundedWalletCents: number,
    ) => Promise<void>;
  }): Promise<{
    refund: RefundRecordView;
    order: OrderRecord;
    alreadySettled?: true;
  }> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const lock = await client.query<OrderRow>(
        `select * from billing.orders where id = $1 for update`,
        [input.order.id],
      );
      const ord = lock.rows[0];
      if (!ord) throw new ConflictException("订单不存在");
      if (ord.tenant_id !== input.order.tenantId)
        throw new ConflictException("退款订单归属不匹配");
      const current = (
        await client.query<
          RefundRow & { calculation_snapshot: RefundCalculation | null }
        >("select * from billing.refunds where id=$1 for update", [
          input.refund.id,
        ])
      ).rows[0];
      if (
        !current ||
        current.order_id !== ord.id ||
        current.tenant_id !== ord.tenant_id ||
        current.currency !== ord.currency
      )
        throw new ConflictException("退款单归属或币种不匹配");
      if (current.audit_status !== "approved")
        throw new ConflictException("退款单不是已审核可执行状态");
      if (
        input.expected &&
        current.refund_status === "success" &&
        ord.status === "refunded"
      ) {
        assertCompletedRefund(current, input.expected, input.transfer);
        await client.query("commit");
        return {
          refund: mapRefund(current),
          order: this.mapOrder(ord),
          alreadySettled: true,
        };
      }
      if (ord.status !== "fulfilled")
        throw new ConflictException("只有已履约的订单可以退款");
      if (input.expected) assertRefundExpectation(current, input.expected);
      const balancePaid = await this.isBalancePaidOrder(ord.id, client);
      if (balancePaid && input.transfer)
        throw new ConflictException("余额支付订单仅可退回原租户余额");
      if (
        input.transfer
          ? current.refund_status !== "pending" &&
            current.refund_status !== "failed"
          : current.refund_status !== "processing" &&
            !(balancePaid && current.refund_status === "pending")
      )
        throw new ConflictException("退款单不是已审核可执行状态");
      const amountCents = settlementCents(current.refund_amount);
      if (!amountCents) throw new ConflictException("退款金额必须大于零");
      // Freeze all payment evidence before taking the wallet lock.
      await client.query(
        "select id from billing.invoices where order_id=$1 order by id for update",
        [ord.id],
      );
      const legs = (
        await client.query<{
          id: string;
          bill_id: string;
          pay_source: string;
          paid_amount: string;
          currency: string;
          tenant_id: string;
          invoice_tenant_id: string;
          invoice_currency: string;
          invoice_deleted_at: Date | null;
          consumption_id: string | null;
          debit: string | null;
        }>(
          `select p.id,p.bill_id,p.pay_source,p.paid_amount::text,p.currency,p.tenant_id,o.id consumption_id,
          i.tenant_id invoice_tenant_id,i.currency invoice_currency,i.deleted_at invoice_deleted_at,
          (select (-sum(e.amount))::text from billing.wallet_entries e where e.operation_id=o.id and e.entry_type='consume') debit
        from billing.payments p join billing.invoices i on i.id=p.bill_id
        left join billing.transactions t on t.id=p.transaction_id and t.bill_id=i.id and t.tenant_id=p.tenant_id
          and t.currency=p.currency and t.trade_type='consume' and t.trade_status='success' and t.amount=-p.paid_amount
        left join billing.wallet_operations o on o.transaction_id=t.id and o.action='consume'
          and o.credit_id=(select id from billing.credits where tenant_id=p.tenant_id and currency=p.currency)
        where i.order_id=$1 and p.pay_status='paid'
        order by p.id for update of p`,
          [ord.id],
        )
      ).rows;
      if (
        !legs.length ||
        legs.some(
          (p) =>
            p.tenant_id !== ord.tenant_id ||
            p.currency !== ord.currency ||
            p.invoice_tenant_id !== ord.tenant_id ||
            p.invoice_currency !== ord.currency ||
            p.invoice_deleted_at !== null ||
            !["balance", "online", "offline", "voucher"].includes(p.pay_source),
        )
      )
        throw new ConflictException("原付款来源无法核实");
      if (!balancePaid && legs.some((p) => p.pay_source === "balance"))
        throw new ConflictException("混合余额付款不能转为现金退款");
      const source = legs.find(
        (p) => p.id === current.pay_record_id && p.bill_id === current.bill_id,
      );
      if (!source) throw new ConflictException("退款单未绑定原付款");
      if (!balancePaid || current.calculation_snapshot)
        await validateRefundAllocations(client, current.id, ord.id);
      if (input.afterSettlement && !current.calculation_snapshot)
        throw new ConflictException("退款来源计算凭据缺失，不能自动补券");
      let transactionId: string;
      if (balancePaid) {
        const balanceLegs = legs.filter((p) => p.pay_source === "balance");
        if (
          balanceLegs.length !== 1 ||
          source !== balanceLegs[0] ||
          !source.consumption_id ||
          source.debit === null ||
          settlementCents(source.debit) !==
            settlementCents(source.paid_amount) ||
          amountCents > settlementCents(source.paid_amount)
        )
          throw new ConflictException("原余额付款范围或来源无法核实");
        if (!this.walletSettlement)
          throw new ConflictException("余额来源账本未接入");
        const receipt = await this.walletSettlement.postInTransaction(
          client,
          {
            tenantId: ord.tenant_id,
            currency: ord.currency,
            actorType: input.actor.actorType,
            actorId: input.actor.actorId ?? ord.tenant_id,
          },
          {
            action: "restore",
            amountCents,
            consumptionId: source.consumption_id,
            invoiceId: source.bill_id,
            idempotencyKey: "order-refund:" + current.id,
          },
        );
        transactionId = receipt.transactionId;
      } else {
        if (
          !["online", "offline"].includes(source.pay_source) ||
          current.transfer_channel === "balance"
        )
          throw new ConflictException("该来源不能执行现金退款");
        if (input.transfer) {
          await this.recordRefundTransferTx(client, {
            ...input.transfer,
            refund: input.refund,
            order: { id: ord.id, status: "fulfilled" },
            actor: input.actor,
            ...(input.expected ? { expected: input.expected } : {}),
          });
        } else if (
          input.expected &&
          (!current.transfer_initiated_at ||
            !current.transfer_reference ||
            (current.transfer_channel !== "bank_transfer" &&
              current.transfer_channel !== "alipay"))
        ) {
          throw new ConflictException("请先核对并登记现金退款凭证");
        }
        const wallet = (
          await client.query<{ balance: string }>(
            "select balance::text from billing.credits where tenant_id=$1 for update",
            [ord.tenant_id],
          )
        ).rows[0];
        const balance = wallet?.balance ?? "0.00";
        const txn = await client.query<{ id: string }>(
          `insert into billing.transactions(tenant_id,bill_id,transaction_no,trade_type,amount,currency,balance_before,balance_after,trade_status,related_no,remark,actor_type,actor_id,client_ip)
           values($1,$2,$3,'refund',-$4::numeric,$5,$6,$6,'success',$7,$8,$9,$10,$11) returning id`,
          [
            ord.tenant_id,
            current.bill_id,
            visibleCode("TXN"),
            current.refund_amount,
            ord.currency,
            balance,
            current.refund_no,
            "refund of order " + ord.order_no,
            input.actor.actorType,
            input.actor.actorId,
            input.actor.clientIp ?? null,
          ],
        );
        transactionId = txn.rows[0]!.id;
      }
      const leftover = settlementCents(ord.leftover_amount);
      if (leftover) {
        if (!this.walletSettlement)
          throw new ConflictException("余额来源账本未接入");
        const original = (
          await client.query<{ lot_id: string; amount: string }>(
            `select l.id lot_id,l.amount::text from billing.wallet_operations o join billing.credits c on c.id=o.credit_id
           join billing.wallet_lots l on l.operation_id=o.id where c.tenant_id=$1 and c.currency=$2
             and o.idempotency_key=$3 and o.action='bonus' and l.kind='bonus'`,
            [ord.tenant_id, ord.currency, "order-leftover:" + ord.id],
          )
        ).rows[0];
        if (!original || settlementCents(original.amount) !== leftover)
          throw new ConflictException("原折抵赠额来源无法核实，不能自动冲回");
        await this.walletSettlement.postInTransaction(
          client,
          {
            tenantId: ord.tenant_id,
            currency: ord.currency,
            actorType: input.actor.actorType,
            actorId: input.actor.actorId ?? ord.tenant_id,
          },
          {
            action: "reclaim",
            lotId: original.lot_id,
            amountCents: leftover,
            idempotencyKey: "order-leftover-refund:" + current.id,
          },
        );
      }
      const refundRow = await client.query<RefundRow>(
        `update billing.refunds
            set refund_status = 'success', refund_at = now(), transaction_id = $2, updated_at = now(),
                transfer_channel = case when $3::boolean then 'balance' else transfer_channel end,
                transfer_initiated_at = case when $3::boolean then now() else transfer_initiated_at end,
                transfer_initiated_by = case when $3::boolean then $4::uuid else transfer_initiated_by end
          where id = $1 and audit_status = 'approved' and (refund_status = 'processing' or (refund_status = 'pending' and $3::boolean))
          returning *`,
        [current.id, transactionId, balancePaid, input.actor.actorId],
      );
      const refund = refundRow.rows[0];
      if (!refund) throw new ConflictException("退款单不是转账处理中状态");
      const updated = await client.query<OrderRow>(
        `update billing.orders
            set status = 'refunded', closed_at = now(), close_reason = 'refunded', updated_at = now()
          where id = $1 returning *`,
        [ord.id],
      );
      await this.insertEventTx(client, {
        orderId: ord.id,
        eventType: "refunded",
        fromStatus: "fulfilled",
        toStatus: "refunded",
        actorType: input.actor.actorType,
        actorId: input.actor.actorId,
        remark: input.actor.remark ?? `refund ${refund.refund_no}`,
        clientIp: input.actor.clientIp ?? null,
      });
      await client.query(
        "update billing.refund_allocations set status='succeeded',updated_at=now() where refund_id=$1 and status='reserved'",
        [current.id],
      );
      if (input.afterSettlement && current.calculation_snapshot)
        await input.afterSettlement(
          client,
          current.calculation_snapshot,
          balancePaid ? 0 : amountCents,
          balancePaid ? amountCents : 0,
        );
      await client.query("commit");
      return {
        refund: mapRefund(refund),
        order: this.mapOrder(updated.rows[0]!),
      };
    } catch (err) {
      await client.query("rollback");
      throw input.transfer
        ? await this.refundTransferConflict(
            client,
            err,
            input.refund,
            input.transfer,
          )
        : err;
    } finally {
      client.release();
    }
  }

  /**
   * 退款执行失败（2026-09-25）——`executeRefund` 的另一半。
   *
   * 钱走线下对公汇款人工打，打不出去是真会发生的（账号不对、银行退回）。此前
   * `refund_status` 的 `failed` **全仓零写入方**：失败之后库里看不出、客户不知道、运营
   * 也没有重试的抓手，那笔单会一直显示「已审核待执行」。
   *
   * 闸门与成功路同一套（`audit_status='approved'` + `refund_status in (pending,
   * processing)`），所以并发下「一个人点成功、一个人点失败」只有一方能落地，另一方 0 行。
   * 订单状态**不动**：钱没退出去，这张单还是已完成；失败原因落 order_events（append-only，
   * 与 `refunded` 事件同一条时间线），不新开一列。
   */
  async markRefundFailed(input: {
    refund: Pick<RefundRecordView, "id" | "refundNo">;
    order: Pick<OrderRecord, "id" | "status">;
    reason: string;
    actor: OrderActor;
    expected?: RefundExpectation;
  }): Promise<RefundRecordView> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query(
        "select id from billing.orders where id=$1 for update",
        [input.order.id],
      );
      const res = await client.query<RefundRow>(
        `update billing.refunds
            set refund_status = 'failed', updated_at = now()
          where id = $1 and order_id = $2 and audit_status = 'approved'
            and refund_status in ('pending', 'processing')
            and ($3::int is null or (
              transfer_attempt = $3 and refund_status = $4
              and refund_amount = $5::numeric and currency = $6
            ))
          returning *`,
        [
          input.refund.id,
          input.order.id,
          input.expected?.transferAttempt ?? null,
          input.expected?.refundStatus ?? null,
          input.expected?.amount ?? null,
          input.expected?.currency ?? null,
        ],
      );
      const row = res.rows[0];
      if (!row)
        throw new ConflictException("退款单状态或打款批次已变化，请刷新后核对");
      await client.query(
        "update billing.refund_allocations set status='released',updated_at=now() where refund_id=$1 and status='reserved'",
        [input.refund.id],
      );
      const failed = mapRefund(row);
      await this.insertEventTx(client, {
        orderId: input.order.id,
        eventType: "refund_failed",
        // 订单状态没变——事件记的是钱那一侧的事，不是订单迁移。
        fromStatus: input.order.status,
        toStatus: input.order.status,
        actorType: input.actor.actorType,
        actorId: input.actor.actorId,
        /*
         * 2026-12-01 起带「第几次 渠道 流水号」：再次发起会覆盖 transfer_reference，不记进
         * 事件就只能靠顺序推哪张回单失败了。没发起过（pending → failed）就是 #0，渠道与
         * 流水号留 `-`。
         */
        remark:
          `refund ${input.refund.refundNo} failed ` +
          `(#${failed.transferAttempt} ${failed.transferChannel ?? "-"} ${failed.transferReference ?? "-"}): ` +
          input.reason,
        clientIp: input.actor.clientIp ?? null,
      });
      await client.query("commit");
      return failed;
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }
  }

  async listRefunds(
    status?: "pending" | "approved" | "rejected",
  ): Promise<(RefundRecordView & { orderNo: string; tenantId: string })[]> {
    const res = await this.pool.query<RefundRow & { order_no: string }>(
      `select r.*, o.order_no from billing.refunds r
         join billing.orders o on o.id = r.order_id
        where ($1::text is null or r.audit_status = $1)
        order by r.created_at desc limit 200`,
      [status ?? null],
    );
    return res.rows.map((r) => ({
      ...mapRefund(r),
      orderNo: r.order_no,
      tenantId: r.tenant_id,
    }));
  }

  /**
   * 履约条款落到订阅（product_330 §4）：
   *  - new     ：paid_amount / current_order_id（行本身由 SubscriptionService.createSubscription 建）
   *  - upgrade ：cycle 取订单、start=now、end=now+周期、pay/paid_amount=订单实付、current_order_id；周期池重锚
   *  - renew   ：cycle 取订单、pay/paid_amount、current_order_id（end 已由服务层延长）
   */
  async applySubscriptionTerms(
    subscriptionId: string,
    terms: {
      mode: OrderIntent;
      cycleUnit: string;
      cycleCount: number;
      payAmount: string;
      orderId: string;
      /**
       * 这次续期是否**重起服务期**（2026-09-26，owner 决策）。
       *
       * 配额锚点 ≡ 服务期起点：在用续订是接着旧 `end_at` 往后延、这一期的起点没变，
       * 配额刷新日就不该变；过期后复活是新的一期从现在开始，锚点跟着走才对。
       * 判据在 `@shared` 的 `renewalRestartsPeriod`——admin 的「续期确认」也问同一个问题。
       *
       * `upgrade` 不看这个字段：它本来就显式把 `start_at` 拨到 now，服务期一定重起。
       */
      restartsPeriod?: boolean;
    },
    transaction?: PoolClient,
  ): Promise<void> {
    const client = transaction ?? (await this.pool.connect());
    try {
      if (!transaction) await client.query("begin");
      if (terms.mode === "upgrade") {
        // 周期区间单独传参（同一 $n 既当列值又当拼接字符串会让 pg 推不出类型）。
        await client.query(
          `update metering.subscriptions
              set cycle_unit = $2, cycle_count = $3,
                  start_at = now(),
                  end_at = now() + $6::interval,
                  pay_amount = $4, paid_amount = $4,
                  current_order_id = $5, updated_at = now()
            where id = $1 and deleted_at is null`,
          [
            subscriptionId,
            terms.cycleUnit,
            terms.cycleCount,
            terms.payAmount,
            terms.orderId,
            `${terms.cycleCount} ${terms.cycleUnit}`,
          ],
        );
        await this.reanchorPeriodicPoolsTx(client, subscriptionId);
      } else if (terms.mode === "renew") {
        await client.query(
          `update metering.subscriptions
              set cycle_unit = $2, cycle_count = $3,
                  pay_amount = $4, paid_amount = $4,
                  current_order_id = $5, updated_at = now()
            where id = $1 and deleted_at is null`,
          [
            subscriptionId,
            terms.cycleUnit,
            terms.cycleCount,
            terms.payAmount,
            terms.orderId,
          ],
        );
        // 续订 = 新周期（product_330 P2-c）：按周期发放的消耗性池（reset_period='none'、
        // pool_source='subscription'）归零重发——归零走 quota_pool_resets 审计（与月度归零同款，
        // 保 quota_used 可重建）；周期池（day/month）重锚到 now。
        await client.query(
          `insert into metering.quota_pool_resets (pool_id, period_start, used_before_reset, reset_at)
           select id, coalesce(current_period_start, period_anchor, effective_at), quota_used, now()
             from metering.quota_pools
            where subscription_id = $1 and status = 'active'
              and pool_source = 'subscription' and reset_period = 'none' and quota_used > 0`,
          [subscriptionId],
        );
        await client.query(
          `update metering.quota_pools
              set quota_used = 0, effective_at = now(), updated_at = now()
            where subscription_id = $1 and status = 'active'
              and pool_source = 'subscription' and reset_period = 'none' and quota_used > 0`,
          [subscriptionId],
        );
        /* 周期池只在**服务期重起**时重锚（owner 2026-09-26）。在用续订服务期是连续的
           （end_at 从旧值往后延），这一期的起点没变，客户的刷新日就不该跟着动——此前
           两种情形合用一条分支一律重锚，于是 15 号订的客户在 17 号续一次，刷新日就永久
           变成 17 号，每续一次漂一次。非周期池（reset_period='none'）不受影响：它们按
           「一期一发」归零重发，与锚点无关。 */
        if (terms.restartsPeriod) {
          await this.reanchorPeriodicPoolsTx(client, subscriptionId);
        }
      } else {
        await client.query(
          `update metering.subscriptions
              set paid_amount = $2, current_order_id = $3, updated_at = now()
            where id = $1 and deleted_at is null`,
          [subscriptionId, terms.payAmount, terms.orderId],
        );
      }
      if (!transaction) await client.query("commit");
    } catch (err) {
      if (!transaction) await client.query("rollback");
      throw err;
    } finally {
      if (!transaction) client.release();
    }
  }

  /**
   * 关闭未付订单（客户取消 / 运营作废 / TTL 过期）：账单 cancelled、折扣行软删、订单
   * cancelled|expired。已有实收或在途申报腿 → 409（先驳回申报 / 走结算）。
   */
  async cancelOrder(
    orderId: string,
    actor: OrderActor,
    kind: "cancelled" | "expired",
    lifecycleId?: string,
    beforeClose?: (client: PoolClient, invoice: OrderInvoice) => Promise<void>,
  ): Promise<OrderRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const res = await client.query<OrderRow>(
        `select * from billing.orders where id = $1 for update`,
        [orderId],
      );
      const row = res.rows[0];
      if (!row) throw new ConflictException("订单不存在");
      if (row.status !== "pending_payment" && row.status !== "pending_verify") {
        if (
          lifecycleId &&
          row.status === "cancelled" &&
          actor.actorType === "customer"
        ) {
          const previous = await client.query(
            `select 1 from billing.order_events where order_id=$1 and event_type='cancelled'
              and actor_type='customer' and actor_id=$2 and remark=$3 limit 1`,
            [orderId, actor.actorId, `account_deletion:${lifecycleId}`],
          );
          if (previous.rows[0]) {
            await client.query("commit");
            return this.mapOrder(row);
          }
        }
        throw new ConflictException("订单不是待付款状态，不能取消");
      }
      const invoice = await this.lockInvoiceTx(client, orderId);
      if (
        invoice &&
        (invoice.billStatus === "paid" || Number(invoice.paidAmount) > 0)
      ) {
        throw new ConflictException("订单已收到支付，不能取消（请走结算流程）");
      }
      if (invoice) {
        const leg = await client.query(
          `select 1 from billing.payments
            where bill_id = $1 and pay_status = 'pending_verify' limit 1`,
          [invoice.id],
        );
        if (leg.rows[0]) {
          throw new ConflictException(
            "付款信息已提交，等待确认中，暂不能取消（请先由运营退回付款信息）",
          );
        }
        await beforeClose?.(client, invoice);
        await client.query(
          `update billing.invoice_items set deleted_at = now(), updated_at = now()
            where bill_id = $1 and item_type = 'discount' and deleted_at is null`,
          [invoice.id],
        );
        await client.query(
          `update billing.invoices set bill_status = 'cancelled', updated_at = now() where id = $1`,
          [invoice.id],
        );
      }
      const closeReason =
        kind === "expired"
          ? "ttl_expired"
          : actor.actorType === "customer"
            ? "customer_cancel"
            : "operator_void";
      const updated = await client.query<OrderRow>(
        `update billing.orders
            set status = $2, closed_at = now(), close_reason = $3, updated_at = now()
          where id = $1 returning *`,
        [orderId, kind, closeReason],
      );
      await this.insertEventTx(client, {
        orderId,
        eventType: kind === "expired" ? "order_expired" : "cancelled",
        fromStatus: row.status,
        toStatus: kind,
        actorType: actor.actorType,
        actorId: actor.actorId,
        remark: lifecycleId
          ? `account_deletion:${lifecycleId}`
          : (actor.remark ?? null),
        clientIp: actor.clientIp ?? null,
      });
      await client.query("commit");
      return this.mapOrder(updated.rows[0]!);
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }
  }

  /** 恢复被作废 / 过期的未付订单 → pending_payment（有实收不可恢复）。 */
  async restoreOrder(orderId: string, actor: OrderActor): Promise<OrderRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const res = await client.query<OrderRow>(
        `select * from billing.orders where id = $1 for update`,
        [orderId],
      );
      const row = res.rows[0];
      if (!row) throw new ConflictException("订单不存在");
      if (row.status !== "cancelled" && row.status !== "expired") {
        throw new ConflictException("订单不是可恢复的已关闭状态");
      }
      const invoice = await this.lockInvoiceTx(client, orderId);
      if (invoice && Number(invoice.paidAmount) > 0) {
        throw new ConflictException("订单已有支付记录，不能恢复");
      }
      await this.assertNoOtherSubscription(
        row.workspace_id,
        row.plan_version_id,
        row.intent === "new"
          ? undefined
          : (row.from_subscription_id ?? undefined),
        client,
      );
      if (invoice) {
        await client.query(
          `update billing.invoice_items set deleted_at = null, updated_at = now()
            where bill_id = $1 and item_type = 'discount' and deleted_at is not null`,
          [invoice.id],
        );
        await client.query(
          `update billing.invoices set bill_status = 'unpaid', updated_at = now() where id = $1`,
          [invoice.id],
        );
      }
      // 在途订单唯一索引：同产品又有了新的在途单 → 23505 → 409
      let updated: OrderRow;
      try {
        const upd = await client.query<OrderRow>(
          `update billing.orders
              set status = 'pending_payment', closed_at = null, close_reason = null, updated_at = now()
            where id = $1 returning *`,
          [orderId],
        );
        updated = upd.rows[0]!;
      } catch (err) {
        if ((err as { code?: string }).code === "23505") {
          throw new ConflictException(
            "该工作区在此产品上已有另一张在途订单，不能恢复本单",
          );
        }
        throw err;
      }
      await this.insertEventTx(client, {
        orderId,
        eventType: "restored",
        fromStatus: row.status,
        toStatus: "pending_payment",
        actorType: actor.actorType,
        actorId: actor.actorId,
        remark: actor.remark ?? null,
        clientIp: actor.clientIp ?? null,
      });
      await client.query("commit");
      return this.mapOrder(updated);
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * 超时候选（P4 全守卫）：pending_payment、零实收、无在途申报腿、
   * greatest(created_at, 最近一次 payment_rejected 事件) + TTL ≤ now。
   */
  async findExpiredIds(
    fallbackTtlMinutes: number,
    limit: number,
  ): Promise<string[]> {
    const res = await this.pool.query<{ id: string }>(
      `select o.id
         from billing.orders o
         left join lateral (
           select id, paid_amount from billing.invoices i
            where i.order_id = o.id and i.deleted_at is null
            order by i.created_at desc limit 1
         ) inv on true
        where o.status = 'pending_payment'
          and coalesce(inv.paid_amount, 0) = 0
          and not exists (
            select 1 from billing.payments p
             where p.bill_id = inv.id and p.pay_status = 'pending_verify'
          )
          and greatest(
            o.created_at,
            coalesce((select max(e.created_at) from billing.order_events e
                       where e.order_id = o.id and e.event_type = 'payment_rejected'), o.created_at)
          ) + make_interval(mins => coalesce(o.payment_ttl_minutes, $1)) <= now()
        order by o.created_at asc
        limit $2`,
      [fallbackTtlMinutes, limit],
    );
    return res.rows.map((r) => r.id);
  }

  /** Find paid orders due for an automatic fulfillment attempt. */
  async findHungPaidIds(
    minAgeMinutes: number,
    limit: number,
  ): Promise<string[]> {
    const res = await this.pool.query<{ id: string }>(
      `select o.id from billing.orders o
        cross join lateral (${FULFILLMENT_RETRY_STATE}) recovery
        where ${FULFILLMENT_RETRY_DUE}
        order by o.created_at, o.id
        limit $2`,
      [minAgeMinutes, limit],
    );
    return res.rows.map((r) => r.id);
  }

  /** Recheck eligibility with the order row locked before attempting any effects. */
  async getFulfillmentRetryAttemptsTx(
    client: PoolClient,
    orderId: string,
    minAgeMinutes: number,
  ): Promise<number | null> {
    const result = await client.query<{ attempts: number }>(
      `select recovery.attempts from billing.orders o
        cross join lateral (${FULFILLMENT_RETRY_STATE}) recovery
        where o.id = $2 and ${FULFILLMENT_RETRY_DUE}`,
      [minAgeMinutes, orderId],
    );
    return result.rows[0]?.attempts ?? null;
  }

  async insertEventTx(
    client: PoolClient,
    input: {
      orderId: string;
      eventType: string;
      fromStatus: string | null;
      toStatus: string | null;
      actorType: OrderActorType;
      actorId: string | null;
      remark?: string | null;
      clientIp?: string | null;
      occurredAtStatementTime?: boolean;
    },
  ): Promise<void> {
    await client.query(
      `insert into billing.order_events (
         order_id, event_type, from_status, to_status, actor_type, actor_id, remark, client_ip, created_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8,
         case when $9 then statement_timestamp() else now() end)`,
      [
        input.orderId,
        input.eventType,
        input.fromStatus,
        input.toStatus,
        input.actorType,
        input.actorId,
        input.remark ?? null,
        input.clientIp ?? null,
        input.occurredAtStatementTime ?? false,
      ],
    );
  }

  async insertEvent(
    input: Parameters<PgOrderRepository["insertEventTx"]>[1],
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await this.insertEventTx(client, input);
    } finally {
      client.release();
    }
  }

  async listEvents(orderId: string, limit = 200): Promise<OrderEventRecord[]> {
    const res = await this.pool.query<EventRow>(
      `select * from billing.order_events where order_id = $1
        order by created_at desc limit $2`,
      [orderId, limit],
    );
    return res.rows.map((r) => ({
      id: r.id,
      orderId: r.order_id,
      eventType: r.event_type,
      fromStatus: r.from_status,
      toStatus: r.to_status,
      actorType: r.actor_type,
      actorId: r.actor_id,
      remark: r.remark,
      clientIp: r.client_ip,
      createdAt: r.created_at,
    }));
  }

  async latestRejectReason(orderId: string): Promise<string | null> {
    const res = await this.pool.query<{ remark: string | null }>(
      `select remark from billing.order_events
        where order_id = $1 and event_type = 'payment_rejected'
        order by created_at desc limit 1`,
      [orderId],
    );
    return res.rows[0]?.remark ?? null;
  }

  /** 新周期起点：周期池（day/month）锚点与当前期起点都拨到 now（升级 / 续订共用）。 */
  private async reanchorPeriodicPoolsTx(
    client: PoolClient,
    subscriptionId: string,
  ): Promise<void> {
    await client.query(
      `update metering.quota_pools
          set period_anchor = now(), current_period_start = now(), updated_at = now()
        where subscription_id = $1 and status = 'active' and reset_period <> 'none'`,
      [subscriptionId],
    );
  }

  private mapOrder(row: OrderRow): OrderRecord {
    return {
      id: row.id,
      orderNo: row.order_no,
      tenantId: row.tenant_id,
      workspaceId: row.workspace_id,
      productId: row.product_id,
      planVersionId: row.plan_version_id,
      intent: row.intent as OrderIntent,
      cycleUnit: row.cycle_unit,
      cycleCount: row.cycle_count,
      fromSubscriptionId: row.from_subscription_id,
      subscriptionId: row.subscription_id,
      listAmount: row.list_amount,
      creditAmount: row.credit_amount,
      payableAmount: row.payable_amount,
      leftoverAmount: row.leftover_amount,
      currency: row.currency,
      proration: row.proration,
      status: row.status as OrderStatus,
      paymentTtlMinutes: row.payment_ttl_minutes,
      autoRenew: row.auto_renew,
      declaredAt: row.declared_at,
      paidAt: row.paid_at,
      fulfilledAt: row.fulfilled_at,
      closedAt: row.closed_at,
      closeReason: row.close_reason,
      createdByType: row.created_by_type as OrderActorType,
      createdById: row.created_by_id,
      operatorRemark: row.operator_remark,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
