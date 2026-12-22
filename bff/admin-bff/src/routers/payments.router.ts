/**
 * payments.router.ts - 支付流水运营路由
 * @package @vxture/bff-admin
 *
 * Description: 支付流水读接口，接 billing.payments join billing.invoices（取账单号/状态/金额）
 *   + join tenancy.tenants（取租户码/名/类型）+ left join tenancy.tenant_profiles（行业）。
 *   前端契约见 portals/admin/src/api/admin-bff.ts::fetchPaymentOperations → GET /api/payments。
 *   Billing owns the verify and reject transactions. This router handles operator authorization and response mapping.
 *
 * 18-schema remap（cutover 后）：commerce→billing（表复数）；tenant.tenant→tenancy.tenants，
 *   展示字段迁 tenancy.tenant_profiles。金融例外：billing.payments 无 deleted_at（作废走 pay_status），
 *   故列表不加软删过滤；billing.invoices 有 deleted_at 但仍内联（bill_id NOT NULL，行仍在）。
 *   新库无 province/city → region 走空态兜底；operatorName 无来源（actor_id 裸值）→ 默认兜底。
 *
 * @author AI-Generated
 * @date 2026-07-04
 * @version 1.0
 *
 * @copyright Vxture Team
 *
 * @layer Application
 * @category Router
 */

import {
  Body,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Req,
  UnauthorizedException,
} from "@nestjs/common";
import type { Request } from "express";
import type { Pool } from "pg";
// ⚠️ 跨层引用: Billing owns the ledger payment commands.
import type { BillingService } from "@vxture/service-billing";
import { assertAnyCapability } from "../auth/capability";
import { RequireStepUp } from "../auth/step-up.decorator";
import { ADMIN_BILLING_SERVICE } from "../providers/commerce-services.provider";
import { ADMIN_BFF_RO_POOL } from "../tokens";
import type {
  BillingBillStatus,
  BillingBillType,
  OrderOfflinePaymentType,
  OrderPaySource,
  OrderPaymentStatus,
  PaymentOperationRecord,
  PaymentReconciliationStatus,
  RequestContext,
  TenantOperationType,
} from "../types/console.types";
import { industryLabel } from "@vxture/core-utils";

@Controller("api/payments")
export class PaymentsRouter {
  constructor(
    @Inject(ADMIN_BFF_RO_POOL) private readonly pool: Pool,
    @Inject(ADMIN_BILLING_SERVICE) private readonly billing: BillingService,
  ) {}

  @Get()
  async listPayments(
    @Req() req: Request & RequestContext,
  ): Promise<PaymentOperationRecord[]> {
    assertCanReadPayments(req);

    const { rows } = await this.pool.query<PaymentRow>(PAYMENTS_SQL);
    return rows.map(mapPaymentRow);
  }

  @Post(":paymentId/verify")
  @RequireStepUp()
  async verifyPayment(
    @Req() req: Request & RequestContext,
    @Param("paymentId") paymentId: string,
    @Body() body: PaymentActionBody,
  ): Promise<PaymentOperationRecord> {
    assertCanSettlePayments(req);
    const actorId = requireUuid(
      req.user?.id,
      "Invalid platform admin principal",
    );
    const targetId = requireUuid(paymentId, "Invalid payment id");
    const remark = normalizeRemark(body?.remark);

    await this.billing.verifyLedgerPayment(targetId, actorId, remark);

    return this.loadPaymentRecord(targetId);
  }

  @Post(":paymentId/reject")
  async rejectPayment(
    @Req() req: Request & RequestContext,
    @Param("paymentId") paymentId: string,
    @Body() body: PaymentActionBody,
  ): Promise<PaymentOperationRecord> {
    assertCanManagePayments(req);
    const actorId = requireUuid(
      req.user?.id,
      "Invalid platform admin principal",
    );
    const targetId = requireUuid(paymentId, "Invalid payment id");
    const remark = normalizeRemark(body?.remark);

    await this.billing.rejectLedgerPayment(targetId, actorId, remark);

    return this.loadPaymentRecord(targetId);
  }

  // 写后回读单条支付明细（RO 池，同库读己写），复用列表映射。
  // 这条回读约定原先指 admin-roles.router；那个路由随治理平面 cutover 迁去 arche 了
  // （2026-09-08 删），同款写法在 arche-bff/src/routers/admin-roles.router.ts。
  private async loadPaymentRecord(
    paymentId: string,
  ): Promise<PaymentOperationRecord> {
    const { rows } = await this.pool.query<PaymentRow>(PAYMENT_DETAIL_SQL, [
      paymentId,
    ]);
    const row = rows[0];
    if (!row) {
      throw new NotFoundException("Payment not found");
    }
    return mapPaymentRow(row);
  }
}

// TD-027: payment domain codes. reject = routine manage (no money movement).
// verify (核销) = 危 payment.settle: confirms cash received, appends the
// append-only transaction ledger and marks the invoice paid — effectively
// irreversible, hence a dedicated code + @RequireStepUp.
function assertCanReadPayments(req: Request & RequestContext): void {
  assertAnyCapability(req, [
    "commerce:payment.read",
    "commerce:payment.manage",
  ]);
}

function assertCanManagePayments(req: Request & RequestContext): void {
  assertAnyCapability(req, ["commerce:payment.manage"]);
}

function assertCanSettlePayments(req: Request & RequestContext): void {
  assertAnyCapability(req, ["commerce:payment.settle"]);
}

function toIso(value: Date | string | null): string {
  if (!value) return new Date(0).toISOString();
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toIsoNullable(value: Date | string | null): string | null {
  if (!value) return null;
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toNumber(value: string | number | null): number {
  if (value === null) return 0;
  const parsed = typeof value === "number" ? value : Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

// billing.invoices.bill_status → BillingBillStatus（同集，兜底 unpaid）
const BILL_STATUSES: ReadonlySet<BillingBillStatus> = new Set([
  "unpaid",
  "paying",
  "paid",
  "partial",
  "cancelled",
  "overdue",
]);
function normalizeBillStatus(value: string | null): BillingBillStatus | null {
  if (!value) return null;
  return BILL_STATUSES.has(value as BillingBillStatus)
    ? (value as BillingBillStatus)
    : "unpaid";
}

// billing.invoices.bill_type（normal/one_off/adjustment/prepaid_statement）
// → BillingBillType（normal/adjust/supplement/prepaid）
function normalizeBillType(value: string | null): BillingBillType | null {
  if (!value) return null;
  if (value === "adjustment") return "adjust";
  if (value === "prepaid_statement") return "prepaid";
  if (value === "one_off") return "supplement";
  return "normal";
}

// Preserve every settled payment source, including vouchers and wallet debits.
function normalizePaySource(value: string | null): OrderPaySource {
  if (
    value === "online" ||
    value === "offline" ||
    value === "voucher" ||
    value === "balance"
  )
    return value;
  return "none";
}

// billing.payments.offline_pay_type（bank_transfer/cash/check）
// → OrderOfflinePaymentType（bank_transfer/cash/other）
function normalizeOfflinePayType(
  value: string | null,
): OrderOfflinePaymentType | null {
  if (!value) return null;
  if (value === "bank_transfer" || value === "cash") return value;
  return "other";
}

// billing.payments.pay_status（pending/pending_verify/paid/failed/closed/refunding）
// 皆属 OrderPaymentStatus 超集，直接透传（兜底 pending）
const PAYMENT_STATUSES: ReadonlySet<OrderPaymentStatus> = new Set([
  "not_required",
  "unpaid",
  "pending",
  "pending_verify",
  "paid",
  "partial",
  "failed",
  "closed",
  "refunding",
]);
function normalizePaymentStatus(value: string | null): OrderPaymentStatus {
  if (!value) return "pending";
  return PAYMENT_STATUSES.has(value as OrderPaymentStatus)
    ? (value as OrderPaymentStatus)
    : "pending";
}

// Settlement uses the invoice total, including every payment source.
function deriveReconciliationStatus(
  payStatus: OrderPaymentStatus,
  billStatus: BillingBillStatus | null,
  paymentPaidAmount: number,
  billPaidAmount: number,
  billPayableAmount: number,
): PaymentReconciliationStatus {
  if (billStatus === "cancelled") return "bill_cancelled";
  if (payStatus === "failed") return "failed";
  if (payStatus === "pending_verify") return "pending_verify";
  // Keep flagging a single overpaid record even if a legacy invoice total is stale.
  if (Math.max(paymentPaidAmount, billPaidAmount) > billPayableAmount)
    return "overpaid";
  if (payStatus === "paid" && billPaidAmount < billPayableAmount)
    return "partial";
  return "normal";
}

function mapPaymentRow(row: PaymentRow): PaymentOperationRecord {
  const billStatus = normalizeBillStatus(row.bill_status);
  const paymentStatus = normalizePaymentStatus(row.pay_status);
  const paidAmount = toNumber(row.paid_amount);
  const billPayableAmount = toNumber(row.bill_payable_amount);
  const billPaidAmount = toNumber(row.bill_paid_amount);
  return {
    id: row.id,
    paymentNo: row.pay_order_no,
    tenantId: row.tenant_id,
    tenantCode: row.tenant_code,
    tenantName: row.tenant_name,
    tenantType: normalizeTenantType(row.tenant_type),
    region: "未设置",
    // 所属行业:console 存的是 core-utils 清单码,这里翻成中文标签;历史自由文本原样显示
    industry: row.industry ? industryLabel(row.industry) : "未设置",
    billId: row.bill_id,
    billNo: row.bill_no,
    billStatus,
    billType: normalizeBillType(row.bill_type),
    billPayableAmount,
    billPaidAmount,
    subscriptionId: row.subscription_id,
    orderNo: null,
    servicePlanName: null,
    tierName: null,
    paySource: normalizePaySource(row.pay_source),
    payChannel: row.pay_channel,
    payMethod: row.pay_method,
    offlinePayType: normalizeOfflinePayType(row.offline_pay_type),
    offlinePayerName: row.offline_payer_name,
    totalAmount: toNumber(row.total_amount),
    paidAmount,
    currency: row.currency ?? "CNY",
    paymentStatus,
    reconciliationStatus: deriveReconciliationStatus(
      paymentStatus,
      billStatus,
      paidAmount,
      billPaidAmount,
      billPayableAmount,
    ),
    transactionId: row.transaction_id,
    transactionNo: row.transaction_no,
    channelOrderNo: row.channel_order_no,
    channelTransactionNo: row.channel_transaction_no,
    offlineEvidenceUrl: row.offline_evidence_url,
    statusMessage: row.status_msg,
    remark: row.operate_remark,
    operatorName: "系统",
    paidAt: toIsoNullable(row.paid_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function normalizeTenantType(value: string | null): TenantOperationType {
  return value === "personal" ? "individual" : "company";
}

const PAYMENTS_SQL = `
select
  p.id,
  p.pay_order_no,
  p.tenant_id,
  t.tenant_no::text                as tenant_code,
  t.name                           as tenant_name,
  t.type                           as tenant_type,
  profile.industry,
  p.bill_id,
  inv.bill_no,
  inv.bill_status,
  inv.bill_type,
  inv.payable_amount               as bill_payable_amount,
  inv.paid_amount                  as bill_paid_amount,
  inv.subscription_id,
  p.pay_source,
  p.pay_channel,
  p.pay_method,
  p.offline_pay_type,
  p.offline_payer_name,
  p.total_amount,
  p.paid_amount,
  p.currency,
  p.pay_status,
  p.status_msg,
  p.transaction_id,
  -- 交易号对外一律给可视码（owner 铁律：任何界面不展示 UUID，导出的 CSV 也算）。
  -- transaction_id 是域内真 FK，留着给写路径用；上屏的是 tx.transaction_no。
  tx.transaction_no,
  p.channel_order_no,
  p.channel_transaction_no,
  p.offline_evidence_url,
  p.operate_remark,
  p.paid_at,
  p.created_at,
  p.updated_at
from billing.payments p
join billing.invoices inv on inv.id = p.bill_id
join tenancy.tenants t on t.id = p.tenant_id
left join tenancy.tenant_profiles profile on profile.tenant_id = t.id
left join billing.transactions tx on tx.id = p.transaction_id
order by p.created_at desc
limit 500
`;

// ── 写路径辅助（核销/驳回） ──────────────────────────────────────────────────

// 版本位/变体位刻意不卡：判据与理由见 governance.shared.ts 的 `UUID_RE` 注释
//（校验器不该比存储层更严；种子 id 的变体位是段值本身，如 …-4000-d000-…）。
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUuid(value: string | undefined, message: string): string {
  if (!value || !UUID_RE.test(value)) {
    throw new UnauthorizedException(message);
  }
  return value;
}

// 备注归一：去空白，空串→null，截断到 transactions.remark(varchar 512) 上限。
function normalizeRemark(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > 512 ? trimmed.slice(0, 512) : trimmed;
}

interface PaymentActionBody {
  remark?: unknown;
}

// 单条回读：与 PAYMENTS_SQL 同列同 join，仅按 p.id 过滤（不改动既有列表 SQL）。
const PAYMENT_DETAIL_SQL = `
select
  p.id,
  p.pay_order_no,
  p.tenant_id,
  t.tenant_no::text                as tenant_code,
  t.name                           as tenant_name,
  t.type                           as tenant_type,
  profile.industry,
  p.bill_id,
  inv.bill_no,
  inv.bill_status,
  inv.bill_type,
  inv.payable_amount               as bill_payable_amount,
  inv.paid_amount                  as bill_paid_amount,
  inv.subscription_id,
  p.pay_source,
  p.pay_channel,
  p.pay_method,
  p.offline_pay_type,
  p.offline_payer_name,
  p.total_amount,
  p.paid_amount,
  p.currency,
  p.pay_status,
  p.status_msg,
  p.transaction_id,
  -- 交易号对外一律给可视码（owner 铁律：任何界面不展示 UUID，导出的 CSV 也算）。
  -- transaction_id 是域内真 FK，留着给写路径用；上屏的是 tx.transaction_no。
  tx.transaction_no,
  p.channel_order_no,
  p.channel_transaction_no,
  p.offline_evidence_url,
  p.operate_remark,
  p.paid_at,
  p.created_at,
  p.updated_at
from billing.payments p
join billing.invoices inv on inv.id = p.bill_id
join tenancy.tenants t on t.id = p.tenant_id
left join tenancy.tenant_profiles profile on profile.tenant_id = t.id
left join billing.transactions tx on tx.id = p.transaction_id
where p.id = $1
limit 1
`;

interface PaymentRow {
  id: string;
  pay_order_no: string;
  tenant_id: string;
  tenant_code: string;
  tenant_name: string;
  tenant_type: string | null;
  industry: string | null;
  bill_id: string | null;
  bill_no: string | null;
  bill_status: string | null;
  bill_type: string | null;
  bill_payable_amount: string | number | null;
  bill_paid_amount: string | number | null;
  subscription_id: string | null;
  pay_source: string | null;
  pay_channel: string | null;
  pay_method: string | null;
  offline_pay_type: string | null;
  offline_payer_name: string | null;
  total_amount: string | number | null;
  paid_amount: string | number | null;
  currency: string | null;
  pay_status: string | null;
  status_msg: string | null;
  transaction_id: string | null;
  transaction_no: string | null;
  channel_order_no: string | null;
  channel_transaction_no: string | null;
  offline_evidence_url: string | null;
  operate_remark: string | null;
  paid_at: Date | string | null;
  created_at: Date | string | null;
  updated_at: Date | string | null;
}
