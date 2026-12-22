import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import { COMMERCE_PG_POOL } from "../tokens";
import { scopeCondition } from "@vxture-platform/shared";
import type {
  InvoiceRecord,
  InvoiceItemRecord,
  InvoiceDetail,
  CreditRecord,
  ListInvoicesParams,
  ListInvoicesResult,
  CreateInvoiceInput,
  TenantBillingOverview,
  UpdateInvoiceStatusInput,
} from "../types/billing.types";

interface InvoiceRow {
  id: string;
  tenant_id: string;
  bill_no: string;
  subscription_id: string | null;
  bill_cycle: string;
  cycle_start_date: Date;
  cycle_end_date: Date;
  total_amount: string;
  discount_amount: string;
  payable_amount: string;
  paid_amount: string;
  currency: string;
  bill_status: string;
  bill_type: string | null;
  paid_at: Date | null;
  payment_method: string | null;
  transaction_no: string | null;
  operator_id: string | null;
  operate_remark: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

interface InvoiceItemRow {
  id: string;
  bill_id: string;
  tenant_id: string;
  workspace_id: string | null;
  product_id: string | null;
  metric_key: string | null;
  subscription_id: string | null;
  item_name: string;
  item_type: string;
  item_unit: string | null;
  quantity: string;
  unit_price: string;
  total_amount: string;
  usage_summary_ref: string | null;
  remark: string | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

interface CreditRow {
  id: string;
  tenant_id: string;
  currency: string;
  balance: string;
  total_granted: string;
  total_consumed: string;
  version: number;
  updated_at: Date;
}

interface PaymentLockRow {
  id: string;
  tenant_id: string;
  bill_id: string;
  pay_status: string;
  pay_source: string | null;
  pay_channel: string | null;
  total_amount: string;
  paid_amount: string | null;
  currency: string | null;
  pay_order_no: string;
}

interface InvoiceLockRow {
  id: string;
  payable_amount: string;
  paid_amount: string | null;
  bill_status: string;
}

@Injectable()
export class PgBillingRepository {
  constructor(@Inject(COMMERCE_PG_POOL) private readonly pool: Pool) {}

  // ── Ledger payment transactions ────────────────────────────────────────────

  async verifyLedgerPayment(
    targetId: string,
    actorId: string,
    remark: string | null,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");

      const payResult = await client.query<PaymentLockRow>(
        `select id, tenant_id, bill_id, pay_status, pay_source, pay_channel,
                total_amount, paid_amount, currency, pay_order_no
           from billing.payments
          where id = $1
          for update`,
        [targetId],
      );
      const payment = payResult.rows[0];
      if (!payment) {
        throw new NotFoundException("Payment not found");
      }
      if (
        payment.pay_status !== "pending" &&
        payment.pay_status !== "pending_verify"
      ) {
        throw new BadRequestException(
          `Payment in status ${payment.pay_status} cannot be verified`,
        );
      }

      await assertBillCanBeHandledInLedger(client, payment.bill_id);

      const invoiceResult = await client.query<InvoiceLockRow>(
        `select id, payable_amount, paid_amount, bill_status
           from billing.invoices
          where id = $1 and deleted_at is null
          for update`,
        [payment.bill_id],
      );
      const invoice = invoiceResult.rows[0];
      if (!invoice) {
        throw new BadRequestException("Related invoice not found");
      }

      const settleAmount = payment.total_amount;

      // Snapshot the prepaid balance on both sides of this postpaid receipt.
      const txnResult = await client.query<{ id: string }>(
        `insert into billing.transactions (
            tenant_id, bill_id, transaction_no, trade_type, source_method,
            amount, currency, balance_before, balance_after, trade_status,
            related_no, remark, actor_type, actor_id
         ) values (
            $1, $2,
            'TXN-' || to_char(now(), 'YYYYMM') || '-' ||
              lpad((floor(random() * 100000000))::bigint::text, 8, '0'),
            'recharge', $3, $4::numeric, $5,
            coalesce((select balance from billing.credits where tenant_id = $1), 0),
            coalesce((select balance from billing.credits where tenant_id = $1), 0),
            'success', $6, $7, 'operator', $8
         )
         returning id`,
        [
          payment.tenant_id,
          payment.bill_id,
          normalizeSourceMethod(payment.pay_source),
          settleAmount,
          payment.currency ?? "CNY",
          payment.pay_order_no,
          remark ?? "线下支付核销",
          actorId,
        ],
      );
      const transactionId = txnResult.rows[0]?.id ?? null;

      await client.query(
        `update billing.payments set
            pay_status     = 'paid',
            paid_amount    = total_amount,
            paid_at        = now(),
            transaction_id = $2,
            actor_type     = 'operator',
            actor_id       = $3,
            operate_remark = coalesce($4, operate_remark),
            status_msg     = coalesce($4, status_msg),
            updated_at     = now()
          where id = $1`,
        [targetId, transactionId, actorId, remark],
      );

      await client.query(
        `update billing.invoices set
            paid_amount = paid_amount + $2::numeric,
            bill_status = case
              when (paid_amount + $2::numeric) >= payable_amount then 'paid'
              else 'partial'
            end,
            paid_at = case
              when (paid_amount + $2::numeric) >= payable_amount then now()
              else paid_at
            end,
            updated_at = now()
          where id = $1`,
        [payment.bill_id, settleAmount],
      );

      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async rejectLedgerPayment(
    targetId: string,
    actorId: string,
    remark: string | null,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");

      const payResult = await client.query<{
        pay_status: string;
        bill_id: string;
      }>(
        `select pay_status, bill_id from billing.payments where id = $1 for update`,
        [targetId],
      );
      const payment = payResult.rows[0];
      if (!payment) {
        throw new NotFoundException("Payment not found");
      }
      if (
        payment.pay_status !== "pending" &&
        payment.pay_status !== "pending_verify"
      ) {
        throw new BadRequestException(
          `Payment in status ${payment.pay_status} cannot be rejected`,
        );
      }

      await assertBillCanBeHandledInLedger(client, payment.bill_id);

      await client.query(
        `update billing.payments set
            pay_status     = 'failed',
            status_msg     = coalesce($2, status_msg),
            operate_remark = coalesce($2, operate_remark),
            closed_at      = now(),
            actor_type     = 'operator',
            actor_id       = $3,
            updated_at     = now()
          where id = $1`,
        [targetId, remark, actorId],
      );

      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  // ── Invoice and credit queries ─────────────────────────────────────────────

  /** 租户账单概览:状态计数 + 累计实收 + 本月实付,一次往返、库内聚合。 */
  async getTenantBillingOverview(
    tenantId: string,
  ): Promise<TenantBillingOverview> {
    const res = await this.pool.query<{
      total: string;
      paid: string;
      unpaid: string;
      overdue: string;
      cancelled: string;
      paid_total: string;
      paid_this_month: string;
      currency: string | null;
    }>(
      `select count(*)::text as total,
              count(*) filter (where i.bill_status = 'paid')::text as paid,
              count(*) filter (where i.bill_status in ('unpaid', 'paying', 'partial'))::text as unpaid,
              count(*) filter (where i.bill_status = 'overdue')::text as overdue,
              count(*) filter (where i.bill_status = 'cancelled')::text as cancelled,
              coalesce(sum(i.paid_amount), 0)::numeric(14,2)::text as paid_total,
              (select coalesce(sum(p.paid_amount), 0)::numeric(14,2)::text
                 from billing.payments p
                where p.tenant_id = $1 and p.pay_status = 'paid'
                  and p.paid_at >= date_trunc('month', now())
                  and p.paid_at <  date_trunc('month', now()) + interval '1 month') as paid_this_month,
              (select i2.currency from billing.invoices i2
                where i2.tenant_id = $1 and i2.deleted_at is null
                order by i2.created_at desc limit 1) as currency
         from billing.invoices i
        where i.tenant_id = $1 and i.deleted_at is null`,
      [tenantId],
    );
    const r = res.rows[0];
    return {
      total: Number(r?.total ?? 0),
      paid: Number(r?.paid ?? 0),
      unpaid: Number(r?.unpaid ?? 0),
      overdue: Number(r?.overdue ?? 0),
      cancelled: Number(r?.cancelled ?? 0),
      paidTotal: r?.paid_total ?? "0.00",
      paidThisMonth: r?.paid_this_month ?? "0.00",
      currency: r?.currency ?? null,
    };
  }

  async listInvoices(params: ListInvoicesParams): Promise<ListInvoicesResult> {
    const conditions: string[] = ["i.deleted_at is null"];
    const values: unknown[] = [];
    let idx = 1;

    // 归属谓词由 scopeCondition 统一构造（一个实现，所有共用仓储复用）：客户面给
    // tenant/workspace，运营面给 platform 档——不加谓词，但必须写理由。
    const scoped = scopeCondition("i", params.scope, idx);
    if (scoped.condition) {
      conditions.push(scoped.condition);
      values.push(...scoped.values);
    }
    idx = scoped.nextParamIndex;
    if (params.billStatus) {
      conditions.push(`i.bill_status = $${idx++}`);
      values.push(params.billStatus);
    }
    if (params.billCycle) {
      conditions.push(`i.bill_cycle = $${idx++}`);
      values.push(params.billCycle);
    }
    if (params.billType) {
      conditions.push(`i.bill_type = $${idx++}`);
      values.push(params.billType);
    }

    const where = conditions.join(" and ");
    const page = params.page ?? 1;
    const pageSize = params.pageSize ?? 20;
    const offset = (page - 1) * pageSize;

    const [countResult, rowsResult] = await Promise.all([
      this.pool.query<{ count: string }>(
        `select count(*) as count from billing.invoices i where ${where}`,
        values,
      ),
      this.pool.query<InvoiceRow>(
        `select i.*
         from billing.invoices i
         where ${where}
         order by i.created_at desc
         limit $${idx} offset $${idx + 1}`,
        [...values, pageSize, offset],
      ),
    ]);

    return {
      total: parseInt(countResult.rows[0]?.count ?? "0", 10),
      items: rowsResult.rows.map(this.mapInvoice),
    };
  }

  /**
   * Sum this month's outstanding postpaid invoices without mixing currencies.
   * @param tenantId - Authorized tenant whose receivables are requested.
   * @returns Amounts due per currency; an empty array means no unpaid postpaid bill.
   */
  async getMonthlyPostpaidDue(
    tenantId: string,
  ): Promise<{ balance: string; currency: string }[]> {
    return (
      await this.pool.query<{ balance: string; currency: string }>(
        `select sum(greatest(i.payable_amount - i.paid_amount, 0))::numeric(14,2)::text as balance,
              i.currency
         from billing.invoices i
        where i.tenant_id = $1 and i.deleted_at is null
          and i.bill_cycle = to_char(now() at time zone 'UTC', 'YYYYMM')
          and i.bill_type = 'normal'
          and i.bill_status in ('unpaid', 'paying', 'partial', 'overdue')
        group by i.currency`,
        [tenantId],
      )
    ).rows;
  }

  async getInvoiceById(id: string): Promise<InvoiceRecord | null> {
    const result = await this.pool.query<InvoiceRow>(
      `select * from billing.invoices where id = $1 and deleted_at is null limit 1`,
      [id],
    );
    const row = result.rows[0];
    return row ? this.mapInvoice(row) : null;
  }

  async getInvoiceDetail(id: string): Promise<InvoiceDetail | null> {
    const [invoiceResult, itemsResult] = await Promise.all([
      this.pool.query<InvoiceRow>(
        `select * from billing.invoices where id = $1 and deleted_at is null limit 1`,
        [id],
      ),
      this.pool.query<InvoiceItemRow>(
        `select * from billing.invoice_items where bill_id = $1 and deleted_at is null order by created_at`,
        [id],
      ),
    ]);

    const invoice = invoiceResult.rows[0];
    if (!invoice) return null;

    return {
      ...this.mapInvoice(invoice),
      items: itemsResult.rows.map(this.mapItem),
    };
  }

  async createInvoice(input: CreateInvoiceInput): Promise<InvoiceDetail> {
    const client = await this.pool.connect();
    try {
      await client.query("begin");

      const totalAmount = input.items.reduce((s, i) => s + i.totalAmount, 0);
      const billNo = generateBillNo(input.billCycle);

      const invoiceResult = await client.query<InvoiceRow>(
        `insert into billing.invoices (
          tenant_id, bill_no, subscription_id, bill_cycle,
          cycle_start_date, cycle_end_date,
          total_amount, discount_amount, payable_amount, paid_amount,
          currency, bill_status, bill_type, created_by_type, created_by_id, created_at, updated_at
        ) values (
          $1, $2, $3, $4, $5, $6,
          $7, 0, $7, 0,
          $8, 'unpaid', $9, 'system', $10, now(), now()
        ) returning *`,
        [
          input.tenantId,
          billNo,
          input.subscriptionId ?? null,
          input.billCycle,
          input.cycleStartDate,
          input.cycleEndDate,
          totalAmount,
          input.currency ?? "CNY",
          input.billType ?? "normal",
          input.createdBy ?? null,
        ],
      );

      const invoice = invoiceResult.rows[0]!;

      const items: InvoiceItemRecord[] = [];
      for (const item of input.items) {
        const itemResult = await client.query<InvoiceItemRow>(
          `insert into billing.invoice_items (
            bill_id, tenant_id, workspace_id, product_id, metric_key, subscription_id,
            item_name, item_type, item_unit, quantity, unit_price, total_amount,
            remark, created_at, updated_at
          ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now(), now())
          returning *`,
          [
            invoice.id,
            input.tenantId,
            item.workspaceId ?? null,
            item.productId ?? null,
            item.metricKey ?? null,
            item.subscriptionId ?? null,
            item.itemName,
            item.itemType,
            item.itemUnit ?? null,
            item.quantity,
            item.unitPrice,
            item.totalAmount,
            item.remark ?? null,
          ],
        );
        items.push(this.mapItem(itemResult.rows[0]!));
      }

      await client.query("commit");
      return { ...this.mapInvoice(invoice), items };
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }
  }

  async updateInvoiceStatus(
    id: string,
    input: UpdateInvoiceStatusInput,
  ): Promise<InvoiceRecord | null> {
    // transaction_no 不在 SET 列表里：它是 `_no` 锚点列（98_column_locks 规则②），
    // 应用角色 platform_svc 对它没有 UPDATE 权限——列级权限按 SET 列表判，哪怕值是
    // NULL/coalesce 也会整条 42501。流水↔账单的关联在 transactions.bill_id 上，
    // 读侧按它派生；input.transactionNo 仅用于流水行，不再回写账单。
    const result = await this.pool.query<InvoiceRow>(
      `update billing.invoices set
        bill_status   = $2,
        paid_at       = coalesce($3, paid_at),
        payment_method = coalesce($4, payment_method),
        operate_remark = coalesce($5, operate_remark),
        paid_amount   = coalesce($6, paid_amount),
        updated_at    = now()
       where id = $1 and deleted_at is null
       returning *`,
      [
        id,
        input.billStatus,
        input.paidAt ?? null,
        input.paymentMethod ?? null,
        input.operateRemark ?? null,
        input.paidAmount ?? null,
      ],
    );
    const row = result.rows[0];
    return row ? this.mapInvoice(row) : null;
  }

  async getCreditByTenantId(tenantId: string): Promise<CreditRecord | null> {
    const result = await this.pool.query<CreditRow>(
      `select * from billing.credits where tenant_id = $1 limit 1`,
      [tenantId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      currency: row.currency,
      balance: row.balance,
      totalGranted: row.total_granted,
      totalConsumed: row.total_consumed,
      version: row.version,
      updatedAt: row.updated_at,
    };
  }

  private mapInvoice(row: InvoiceRow): InvoiceRecord {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      billNo: row.bill_no,
      subscriptionId: row.subscription_id,
      billCycle: row.bill_cycle,
      cycleStartDate: row.cycle_start_date,
      cycleEndDate: row.cycle_end_date,
      totalAmount: row.total_amount,
      discountAmount: row.discount_amount,
      payableAmount: row.payable_amount,
      paidAmount: row.paid_amount,
      currency: row.currency,
      billStatus: row.bill_status,
      billType: row.bill_type,
      paidAt: row.paid_at,
      paymentMethod: row.payment_method,
      transactionNo: row.transaction_no,
      operatorId: row.operator_id,
      operateRemark: row.operate_remark,
      createdBy: row.created_by,
      updatedBy: row.updated_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at,
    };
  }

  private mapItem(row: InvoiceItemRow): InvoiceItemRecord {
    return {
      id: row.id,
      billId: row.bill_id,
      tenantId: row.tenant_id,
      workspaceId: row.workspace_id,
      productId: row.product_id,
      metricKey: row.metric_key,
      subscriptionId: row.subscription_id,
      itemName: row.item_name,
      itemType: row.item_type,
      itemUnit: row.item_unit,
      quantity: row.quantity,
      unitPrice: row.unit_price,
      totalAmount: row.total_amount,
      usageSummaryRef: row.usage_summary_ref,
      remark: row.remark,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at,
    };
  }
}

/** Keep invoices requiring order fulfillment or add-on quota grants in their purchase flows. */
async function assertBillCanBeHandledInLedger(
  client: PoolClient,
  billId: string | null,
): Promise<void> {
  if (!billId) return;
  const res = await client.query<{ order_no: string; is_addon: boolean }>(
    `select o.order_no, false as is_addon
       from billing.invoices i
       join billing.orders o on o.id = i.order_id
      where i.id = $1
        and o.status in ('pending_payment', 'pending_verify', 'paid')
      union all
     select ap.order_no, true as is_addon
       from metering.addon_purchases ap
      where ap.invoice_id = $1
      limit 1`,
    [billId],
  );
  const hit = res.rows[0];
  if (hit) {
    throw new ConflictException(
      hit.is_addon
        ? `该账单关联加油包订单（${hit.order_no}），请从加油包订单处理收款`
        : `该账单关联在途订单（${hit.order_no}），请从订单侧处理：确认收款走 offline-payment-confirm，退回付款信息走 payment-reject`,
    );
  }
}

function normalizeSourceMethod(value: string | null): string {
  if (
    value === "online" ||
    value === "offline" ||
    value === "voucher" ||
    value === "balance"
  )
    return value;
  return "operator";
}

function generateBillNo(billCycle: string): string {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `INV-${billCycle}-${ts}${rand}`;
}
