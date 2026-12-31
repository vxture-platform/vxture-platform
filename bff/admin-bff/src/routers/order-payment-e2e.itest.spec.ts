/**
 * order-payment-e2e.itest.spec.ts - Legacy order regression on a batch-owned database.
 * @package @vxture/bff-admin
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-11-20
 * Only voucher-admin.mjs supplies the isolated target and run marker.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BadRequestException, ConflictException, Module } from "@nestjs/common";
import type { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { escapeLiteral, Pool } from "pg";
import type { NextFunction, Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { EventEmitter, once as waitForEvent } from "node:events";
import {
  AddonService,
  OrderService,
  PgAddonRepository,
  PgOrderRepository,
  PgSubscriptionRepository,
  SubscriptionService,
} from "@vxture/service-subscription";
import {
  PgPromotionRepository,
  PromotionService,
} from "@vxture/service-promotion";
import {
  PgProvisioningRepository,
  ProvisioningService,
} from "@vxture/service-provisioning";
// ⚠️ 跨层引用: Exercise the Notice writer used by Admin's commercial dispatcher.
import { PgNoticeRepository } from "@vxture/service-notice";
import {
  NotificationDispatcher,
  OperatorMirror,
  OperatorMirrorOutboxRepository,
  broadcastAnnouncements,
} from "@vxture/service-notification";
import { OrdersRouter } from "./orders.router";
import { AddonOrdersRouter } from "./addon-orders.router";
// ⚠️ 跨层引用: Exercise the Billing transaction with the route contract.
import { BillingService, PgBillingRepository } from "@vxture/service-billing";
import { PaymentsRouter } from "./payments.router";
import { CommercialRouter } from "./commercial.router";
import { SubscriptionsRouter } from "./subscriptions.router";
import {
  ADMIN_BFF_RO_POOL,
  ADMIN_BFF_RW_POOL,
  ADMIN_BILLING_SETTLEMENT_POOL,
} from "../tokens";
import { billingSettlementPoolProvider } from "../providers/pools.module";
import {
  ADMIN_ORDER_SERVICE,
  ADMIN_SUBSCRIPTION_SERVICE,
  billingServiceProvider,
  operatorSubscriptionServiceProvider,
} from "../providers/commerce-services.provider";
import type {
  OrderOperationDetailRecord,
  RequestContext,
} from "../types/console.types";

function refundBody({ refund }: OrderOperationDetailRecord) {
  if (!refund) throw new Error("Expected a refund on the order");
  return {
    refundNo: refund.refundNo,
    amount: refund.amount.toFixed(2),
    currency: refund.currency,
    transferAttempt: refund.transferAttempt,
    refundStatus: refund.refundStatus,
    reason: "e2e verified payout",
  };
}

function payout() {
  return {
    channel: "alipay",
    reference: `E2E-${randomUUID()}`,
    transferDate: "2026-12-16",
  };
}

const RUN = process.env.ORDER_PAYMENT_E2E === "1";
const DB = process.env.VOUCHER_ADMIN_OWNED_DATABASE_URL ?? "";
const RUN_ID = process.env.VOUCHER_ADMIN_OWNED_RUN_ID ?? "";

const OPERATOR = "11111111-1111-4111-8111-111111111111";

function req(
  capabilities: string[],
  operatorId = OPERATOR,
): Request & RequestContext {
  return {
    user: { id: operatorId },
    capabilities,
    ip: "127.0.0.1",
    headers: {},
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as Request & RequestContext;
}

const CAPS_SETTLE = ["commerce:order.read", "commerce:payment.settle"];
const CAPS_PROMO = ["promotion:campaign.manage"];

describe.runIf(RUN)("product_321 isolated order regression", () => {
  let pool: Pool;
  let orderService: OrderService;
  let subscriptionsService: SubscriptionService;
  let promotion: PromotionService;
  let orders: OrdersRouter;
  let payments: PaymentsRouter;
  let commercial: CommercialRouter;

  let userId: string;
  let tenantId: string;
  let planVersionId: string;
  let customerNotifier: NotificationDispatcher;
  let workspaceRoleId: string;

  const CONFIRM = (paidAmount: number) => ({
    paidAmount,
    offlinePayType: "bank_transfer" as const,
    payerName: "E2E Walkthrough Co",
    paidAt: new Date().toISOString(),
    reason: "e2e walkthrough settle",
  });

  /** 每单独立工作空间：一个 (workspace × product) 只允许一张在途单。 */
  async function mkWorkspace(): Promise<string> {
    const ws = await pool.query<{ id: string }>(
      `insert into tenancy.workspaces (tenant_id, name, is_default)
       values ($1, $2, false) returning id`,
      [tenantId, `e2e-${Date.now()}-${Math.random().toFixed(6)}`],
    );
    await pool.query(
      "insert into tenancy.workspace_memberships(tenant_id,workspace_id,user_id,role_id,role_scope) values($1,$2,$3,$4,'workspace')",
      [tenantId, ws.rows[0]!.id, userId, workspaceRoleId],
    );
    return ws.rows[0]!.id;
  }

  async function mkOrder(price = 1200, autoRenew?: boolean): Promise<string> {
    const { order } = await orderService.createOrder({
      tenantId,
      workspaceId: await mkWorkspace(),
      planVersionId,
      cycleUnit: "month",
      price,
      createdBy: userId,
      intent: "new",
      itemName: "Arda Pro (e2e)",
      ...(autoRenew === undefined ? {} : { autoRenew }),
    });
    return order.id;
  }

  async function mkVoucher(
    kind: "discount" | "credit_voucher",
    effect: Record<string, unknown>,
    returnPolicy?: "full_reversal_only",
  ): Promise<{ batchId: string; voucherId: string }> {
    const { batchId } = await commercial.createVoucherBatch(req(CAPS_PROMO), {
      idempotencyKey: randomUUID(),
      reason: "e2e batch",
      kind,
      name: `e2e ${kind} ${Date.now()}-${Math.random().toFixed(6)}`,
      effect,
      ...(returnPolicy ? { returnPolicy } : {}),
      totalCount: 10,
      perUserLimit: 10,
      validFrom: new Date(Date.now() - 60_000).toISOString(),
      validUntil: new Date(Date.now() + 86_400_000).toISOString(),
      tenantId,
    });
    await commercial.actOnVoucherBatch(
      req(CAPS_PROMO, "22222222-2222-4222-8222-222222222222"),
      batchId,
      {
        action: "review",
        expectedRevision: (
          await commercial.voucherBatchDetail(req(CAPS_PROMO), batchId)
        ).revision,
        idempotencyKey: randomUUID(),
        reason: "e2e review",
      },
    );
    await commercial.assignVouchers(req(CAPS_PROMO), {
      idempotencyKey: randomUUID(),
      reason: "e2e assignment",
      batchId,
      count: 1,
      targetUserId: userId,
    });
    const row = await pool.query<{ id: string }>(
      `select id from promotion.vouchers where batch_id = $1 limit 1`,
      [batchId],
    );
    return { batchId, voucherId: row.rows[0]!.id };
  }

  /** 无券申报（支付宝）。 */
  async function declare(orderId: string) {
    return orderService.declarePayment({
      orderId,
      tenantId,
      userId,
      payChannel: "alipay",
    });
  }

  /** 运营足额确认收款。 */
  async function confirm(orderId: string, amount: number) {
    return orders.confirmOfflinePayment(
      req(CAPS_SETTLE),
      orderId,
      CONFIRM(amount),
    );
  }

  async function orderFacts(orderId: string) {
    const ord = await pool.query<{
      status: string;
      subscription_id: string | null;
      sub_status: string | null;
    }>(
      `select o.status, o.subscription_id, s.status as sub_status
         from billing.orders o
         left join metering.subscriptions s on s.id = o.subscription_id
        where o.id = $1`,
      [orderId],
    );
    const inv = await pool.query<{
      id: string;
      bill_status: string;
      total_amount: string;
      payable_amount: string;
      paid_amount: string;
      discount_amount: string;
    }>(
      `select id, bill_status, total_amount, payable_amount, paid_amount, discount_amount
         from billing.invoices where order_id = $1
        order by created_at desc limit 1`,
      [orderId],
    );
    const legs = await pool.query<{
      pay_source: string;
      pay_status: string;
      total_amount: string;
      paid_amount: string;
    }>(
      `select pay_source, pay_status, total_amount, paid_amount
         from billing.payments where bill_id = $1 order by created_at asc`,
      [inv.rows[0]?.id],
    );
    return {
      orderStatus: ord.rows[0]?.status,
      subscriptionId: ord.rows[0]?.subscription_id ?? null,
      subStatus: ord.rows[0]?.sub_status ?? null,
      invoice: inv.rows[0],
      legs: legs.rows,
    };
  }

  async function orderEvents(orderId: string, type: string) {
    return pool.query<{ actor_type: string; remark: string | null }>(
      `select actor_type, remark from billing.order_events
        where order_id = $1 and event_type = $2 order by created_at asc`,
      [orderId, type],
    );
  }

  function buildOrderWorker(connection: Pool) {
    const repository = new PgOrderRepository(connection);
    const subscriptions = new PgSubscriptionRepository(connection);
    const provisioner = new ProvisioningService(
      new PgProvisioningRepository(connection),
      {
        maxAttempts: 1,
        backoffBaseSec: 1,
        backoffCapSec: 1,
        leaseSeconds: 1,
        batchSize: 1,
        timeoutMs: 1000,
      },
      { resolve: () => null },
      { deliveryFailed: () => {} },
    );
    const promotionService = new PromotionService(
      new PgPromotionRepository(connection),
    );
    const service = new OrderService(
      repository,
      subscriptions,
      new SubscriptionService(subscriptions, provisioner),
      promotionService,
    );
    return { repository, service, promotionService };
  }

  beforeAll(async () => {
    const target = new URL(DB);
    if (
      target.protocol !== "postgresql:" ||
      target.hostname !== "127.0.0.1" ||
      !target.port ||
      target.pathname !== "/postgres" ||
      !/^[a-f0-9-]{36}$/.test(RUN_ID)
    )
      throw new Error("Only the batch-owned loopback database is permitted");
    pool = new Pool({
      connectionString: DB,
      connectionTimeoutMillis: 10000,
      statement_timeout: 20000,
    });
    const marker = await pool.query<{ id: string }>(
      "select id from public.codex_voucher_run",
    );
    expect(marker.rows).toEqual([{ id: RUN_ID }]);
    const provisioning = new ProvisioningService(
      new PgProvisioningRepository(pool),
      {
        maxAttempts: 1,
        backoffBaseSec: 1,
        backoffCapSec: 1,
        leaseSeconds: 1,
        batchSize: 1,
        timeoutMs: 1000,
      },
      { resolve: () => null },
      { deliveryFailed: () => {} },
    );
    promotion = new PromotionService(new PgPromotionRepository(pool));
    const subRepo = new PgSubscriptionRepository(pool);
    const subscriptions = new SubscriptionService(subRepo, provisioning);
    subscriptionsService = subscriptions;
    orderService = new OrderService(
      new PgOrderRepository(pool),
      subRepo,
      subscriptions,
      promotion,
    );
    // P2-g：客户通知（站内；邮件 sender 不注入 → 只落 inbox + inapp 账本）
    const logger = { warn: () => {} };
    const notifier = new NotificationDispatcher(pool, {
      mail: null,
      operatorMirror: new OperatorMirror(pool, logger),
      // P2-i：短信走假 sender + 一个模板码，验证账本落 sms 行（真阿里云在生产由 env 决定）
      sms: { sendTemplate: async () => "BIZ-e2e" },
      smsTemplates: { "order.fulfilled": "SMS_E2E" },
      logger,
    });
    orderService.setCustomerNotifier(notifier);
    subscriptions.setCustomerNotifier(notifier);
    customerNotifier = notifier;
    orders = new OrdersRouter(pool, pool, orderService, promotion);
    payments = new PaymentsRouter(
      pool,
      new BillingService(new PgBillingRepository(pool)),
    );
    commercial = new CommercialRouter(pool, pool);

    // Fixtures: user + tenant + default workspace (sample seed is skipped
    // locally — no password hash — so mint bare rows; FKs are all satisfied).
    const runTag = `${Date.now()}`.slice(-9);
    const user = await pool.query<{ id: string }>(
      `insert into account.users (account, phone, phone_verified_at)
       values ($1, $2, now()) returning id`,
      [`e2e-payer-${runTag}`, `138${runTag.padStart(8, "0")}`],
    );
    userId = user.rows[0]!.id;
    const tenant = await pool.query<{ id: string }>(
      `insert into tenancy.tenants (name, type, owner_user_id)
       values ('E2E Tenant', 'personal', $1) returning id`,
      [userId],
    );
    tenantId = tenant.rows[0]!.id;
    const tenantRoleId = randomUUID();
    workspaceRoleId = randomUUID();
    await pool.query(
      "insert into access.roles(id,role_code,scope) values($1::uuid,$1::text,'tenant'),($2::uuid,$2::text,'workspace')",
      [tenantRoleId, workspaceRoleId],
    );
    await pool.query(
      "insert into tenancy.tenant_memberships(tenant_id,user_id,role_id,role_scope) values($1,$2,$3,'tenant')",
      [tenantId, userId, tenantRoleId],
    );
    // default workspace（租户不变式）；订单各用独立工作空间（mkWorkspace）
    await pool.query(
      `insert into tenancy.workspaces (tenant_id, name, is_default)
       values ($1, 'default', true)`,
      [tenantId],
    );
    const pv = await pool.query<{ id: string }>(
      `select pv.id from product.plan_versions pv
         join product.plans pl on pl.current_version_id = pv.id
        where pl.plan_code = 'arda-pro' limit 1`,
    );
    planVersionId = pv.rows[0]!.id;
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
  });

  it("§8.1 无券整单：下单 → 申报 → 足额确认 → 订单履约 + 订阅生效 + webhook 入队", async () => {
    const orderId = await mkOrder();
    const before = await orderFacts(orderId);
    expect(before.orderStatus).toBe("pending_payment");
    expect(before.subscriptionId).toBeNull(); // P1-b2：下单不建订阅行

    const declared = await orderService.declarePayment({
      orderId,
      tenantId,
      userId,
      payChannel: "alipay",
    });
    expect(declared.outcome).toBe("declared");
    expect(declared.cashDue).toBe("1200.00");
    expect((await orderFacts(orderId)).orderStatus).toBe("pending_verify");

    const detail = await orders.confirmOfflinePayment(
      req(CAPS_SETTLE),
      orderId,
      CONFIRM(1200),
    );
    expect(detail.orderStatus).toBe("confirmed");
    const facts = await orderFacts(orderId);
    expect(facts.orderStatus).toBe("fulfilled");
    expect(facts.subStatus).toBe("active");
    expect(facts.invoice?.bill_status).toBe("paid");
    // provisioning enqueue landed (delivery to arda = production item)
    const events = await pool.query(
      `select 1 from provisioning.webhook_deliveries d
        join metering.subscriptions s on s.workspace_id = d.workspace_id
       where s.id = $1 limit 1`,
      [facts.subscriptionId],
    );
    expect(events.rows.length).toBeGreaterThan(0);
  }, 30_000);

  it("§8.2 折扣券+代金券复合：金额分解正确、确认后 redemption 回填、paid=Σ腿", async () => {
    const orderId = await mkOrder(1200);
    const discount = await mkVoucher("discount", {
      discount_type: "percent",
      value: 20,
    });
    const credit = await mkVoucher("credit_voucher", { amount_cents: 10000 });

    const declared = await orderService.declarePayment({
      orderId,
      tenantId,
      userId,
      payChannel: "bank_transfer",
      discountVoucherId: discount.voucherId,
      creditVoucherId: credit.voucherId,
    });
    // 1200 − 240 (20%) − 100 = 860
    expect(declared.cashDue).toBe("860.00");

    await orders.confirmOfflinePayment(req(CAPS_SETTLE), orderId, CONFIRM(860));
    const facts = await orderFacts(orderId);
    expect(facts.orderStatus).toBe("fulfilled");
    expect(facts.subStatus).toBe("active");
    expect(Number(facts.invoice?.payable_amount)).toBe(960);
    expect(Number(facts.invoice?.paid_amount)).toBe(960);
    const paidLegSum = facts.legs
      .filter((l) => l.pay_status === "paid")
      .reduce((s, l) => s + Number(l.paid_amount), 0);
    expect(paidLegSum).toBe(960);
    expect(
      facts.legs.some(
        (l) => l.pay_source === "voucher" && l.pay_status === "paid",
      ),
    ).toBe(true);

    const ledgerRows = await payments.listPayments(
      req(["commerce:payment.read"]),
    );
    const mixedPayments = ledgerRows.filter(
      (row) => row.billId === facts.invoice?.id,
    );
    expect(mixedPayments).toHaveLength(2);
    expect(mixedPayments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          paySource: "offline",
          paidAmount: 860,
          billPayableAmount: 960,
          billPaidAmount: 960,
          reconciliationStatus: "normal",
        }),
        expect.objectContaining({
          paySource: "voucher",
          paidAmount: 100,
          billPayableAmount: 960,
          billPaidAmount: 960,
          reconciliationStatus: "normal",
        }),
      ]),
    );

    const redemptions = await pool.query<{
      kind: string;
      invoice_item_id: string | null;
      payment_id: string | null;
    }>(
      `select kind, invoice_item_id, payment_id from promotion.voucher_redemptions
        where voucher_id = any($1::uuid[]) order by kind`,
      [[credit.voucherId, discount.voucherId]],
    );
    expect(redemptions.rows).toHaveLength(2);
    const disc = redemptions.rows.find((r) => r.kind === "discount");
    const cred = redemptions.rows.find((r) => r.kind === "credit_voucher");
    expect(disc?.invoice_item_id).toBeTruthy();
    expect(cred?.payment_id).toBeTruthy();
  }, 30_000);

  it("§8.3 全额代金券：申报即履约（actor=customer），已清账单重复申报幂等", async () => {
    const orderId = await mkOrder(100);
    const credit = await mkVoucher("credit_voucher", { amount_cents: 10000 });
    const declared = await orderService.declarePayment({
      orderId,
      tenantId,
      userId,
      payChannel: "alipay",
      creditVoucherId: credit.voucherId,
    });
    expect(declared.outcome).toBe("activated");
    const facts = await orderFacts(orderId);
    expect(facts.orderStatus).toBe("fulfilled");
    expect(facts.subStatus).toBe("active");
    expect(facts.invoice?.bill_status).toBe("paid");
    const confirmed = await orderEvents(orderId, "payment_confirmed");
    expect(confirmed.rows[0]?.actor_type).toBe("customer");

    // Hang-window re-submit: cleared invoice → already_settled, no double spend.
    const again = await orderService.declarePayment({
      orderId,
      tenantId,
      userId,
      payChannel: "alipay",
    });
    expect(again.outcome).toBe("already_settled");
  }, 30_000);

  it("§8.3b 悬挂对账：段1已清（orders=paid）、段2未跑 → reconcile 自愈履约", async () => {
    const orderId = await mkOrder(50);
    // Simulate the crash window: stage 1 landed (invoice paid, order paid), stage 2 never ran.
    await pool.query(
      `update billing.invoices set bill_status='paid', paid_amount=payable_amount,
              paid_at=now() where order_id=$1`,
      [orderId],
    );
    await pool.query(
      `update billing.orders set status='paid', paid_at=now() - interval '10 minutes',
              updated_at=now() - interval '10 minutes' where id=$1`,
      [orderId],
    );
    const healed = await orderService.reconcileHungPaid(2, 50);
    expect(healed).toBeGreaterThan(0);
    const facts = await orderFacts(orderId);
    expect(facts.orderStatus).toBe("fulfilled");
    expect(facts.subStatus).toBe("active");
  }, 30_000);

  it("recovers a committed cash and voucher payment with a fresh worker", async () => {
    const orderId = await mkOrder(150);
    const voucher = await mkVoucher("credit_voucher", { amount_cents: 5000 });
    await orderService.declarePayment({
      orderId,
      tenantId,
      userId,
      payChannel: "bank_transfer",
      creditVoucherId: voucher.voucherId,
    });

    const operatorPool = new Pool({
      connectionString: DB,
      options: "-c role=svc_admin_bff",
    });
    const workerPool = new Pool({
      connectionString: DB,
      options: "-c role=svc_platform_api",
    });
    try {
      const router = new OrdersRouter(
        operatorPool,
        operatorPool,
        orderService,
        promotion,
      );
      const interrupted = vi
        .spyOn(orderService, "fulfill")
        .mockRejectedValueOnce(
          new Error("controlled stop after payment commit"),
        );
      try {
        await expect(
          router.confirmOfflinePayment(req(CAPS_SETTLE), orderId, CONFIRM(100)),
        ).rejects.toThrow("controlled stop after payment commit");
      } finally {
        interrupted.mockRestore();
      }

      const before = await orderFacts(orderId);
      expect(before).toMatchObject({
        orderStatus: "paid",
        subscriptionId: null,
        invoice: { bill_status: "paid", paid_amount: "150.00" },
      });
      expect(before.legs).toHaveLength(2);
      expect(before.legs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pay_source: "offline",
            pay_status: "paid",
            paid_amount: "100.00",
          }),
          expect.objectContaining({
            pay_source: "voucher",
            pay_status: "paid",
            paid_amount: "50.00",
          }),
        ]),
      );

      const readSettlement = async () =>
        (
          await pool.query(
            `select
             (select count(*)::int from billing.transactions where bill_id = $1 and trade_type = 'adjust' and actor_type = 'operator' and amount = 100) as cash_rows,
             (select count(*)::int from promotion.voucher_redemptions where voucher_id = $2) as redemptions,
             (select status from promotion.vouchers where id = $2) as voucher_status`,
            [before.invoice!.id, voucher.voucherId],
          )
        ).rows;
      const settlement = await readSettlement();
      expect(settlement).toEqual([
        { cash_rows: 1, redemptions: 1, voucher_status: "redeemed" },
      ]);
      expect((await orderEvents(orderId, "fulfilled")).rows).toHaveLength(0);

      const { service: worker } = buildOrderWorker(workerPool);
      await worker.reconcileHungPaid(0, 50);
      const recovered = await orderFacts(orderId);
      expect(recovered).toMatchObject({
        orderStatus: "fulfilled",
        subscriptionId: expect.any(String),
        subStatus: "active",
        invoice: before.invoice,
      });
      await worker.reconcileHungPaid(0, 50);
      expect(await orderFacts(orderId)).toEqual(recovered);
      expect((await orderEvents(orderId, "fulfilled")).rows).toHaveLength(1);
      expect(
        (await orderEvents(orderId, "payment_confirmed")).rows,
      ).toHaveLength(1);
      expect(await readSettlement()).toEqual(settlement);
    } finally {
      await Promise.all([operatorPool.end(), workerPool.end()]);
    }
  }, 30_000);

  it("keeps the automatic handoff across restarts and reuses Admin fulfillment without recollecting payment", async () => {
    const orderId = await mkOrder(150);
    const voucher = await mkVoucher("credit_voucher", { amount_cents: 5000 });
    const operator = new Pool({
      connectionString: DB,
      options: "-c role=svc_admin_bff",
    });
    const backend = new Pool({
      connectionString: DB,
      options: "-c role=svc_platform_api",
    });
    const approval = req(CAPS_SETTLE);
    const initial = buildOrderWorker(operator);
    const admin = new OrdersRouter(
      operator,
      operator,
      initial.service,
      initial.promotionService,
    );
    const fault = new Error("controlled failure after entitlement writes");
    const fail = (worker: ReturnType<typeof buildOrderWorker>) =>
      vi.spyOn(worker.repository, "markFulfilled").mockRejectedValue(fault);
    const settleWithoutFulfillment = async (id: string, cash: number) => {
      const interrupted = vi
        .spyOn(initial.service, "fulfill")
        .mockRejectedValueOnce(fault);
      try {
        await expect(
          admin.confirmOfflinePayment(approval, id, CONFIRM(cash)),
        ).rejects.toThrow(fault.message);
      } finally {
        interrupted.mockRestore();
      }
    };
    try {
      await orderService.declarePayment({
        orderId,
        tenantId,
        userId,
        payChannel: "bank_transfer",
        creditVoucherId: voucher.voucherId,
      });
      await settleWithoutFulfillment(orderId, 100);
      const provisioningEvents = () =>
        pool.query(
          `select d.id from provisioning.webhook_deliveries d
             join billing.orders o on d.workspace_id = o.workspace_id
            where o.id = $1 and d.event_type = 'tenant.provisioned'`,
          [orderId],
        );
      const before = await orderFacts(orderId);
      expect(before).toMatchObject({
        orderStatus: "paid",
        subscriptionId: null,
      });

      const first = buildOrderWorker(backend);
      const second = buildOrderWorker(backend);
      const selected = await first.repository.findHungPaidIds(0, 20);
      expect(selected).toContain(orderId);
      const firstFault = fail(first);
      const secondFault = fail(second);
      vi.spyOn(first.repository, "findHungPaidIds").mockResolvedValueOnce([
        orderId,
      ]);
      vi.spyOn(second.repository, "findHungPaidIds").mockResolvedValueOnce([
        orderId,
      ]);
      expect(
        await Promise.all([
          first.service.reconcileHungPaid(0),
          second.service.reconcileHungPaid(0),
        ]),
      ).toEqual([0, 0]);
      expect(firstFault.mock.calls.length + secondFault.mock.calls.length).toBe(
        1,
      );
      expect(
        (await orderEvents(orderId, "fulfillment_retry_failed")).rows,
      ).toHaveLength(1);

      const ageRetryEvents = () =>
        pool.query(
          `update billing.order_events set created_at = statement_timestamp() - interval '5 minutes'
          where order_id=$1 and event_type='fulfillment_retry_failed'`,
          [orderId],
        );
      const restarted = buildOrderWorker(backend);
      expect(await restarted.repository.findHungPaidIds(0, 20)).not.toContain(
        orderId,
      );
      await ageRetryEvents();
      fail(restarted);
      expect(await restarted.service.reconcileHungPaid(0)).toBe(0);
      await ageRetryEvents();
      const third = buildOrderWorker(backend);
      fail(third);
      expect(await third.service.reconcileHungPaid(0)).toBe(0);
      expect(
        (await orderEvents(orderId, "fulfillment_retry_failed")).rows,
      ).toHaveLength(2);
      expect(
        (await orderEvents(orderId, "fulfillment_manual_required")).rows,
      ).toEqual([{ actor_type: "system", remark: "attempt_failed" }]);
      expect(await orderFacts(orderId)).toEqual(before);
      expect((await provisioningEvents()).rows).toEqual([]);

      const next = await mkOrder(50);
      await declare(next);
      await settleWithoutFulfillment(next, 50);
      const healthy = buildOrderWorker(backend);
      expect(await healthy.repository.findHungPaidIds(0, 1)).toEqual([next]);
      expect(await healthy.service.reconcileHungPaid(0, 1)).toBe(1);
      expect((await orderFacts(next)).orderStatus).toBe("fulfilled");
      const manualFault = fail(initial);
      await expect(
        admin.confirmOfflinePayment(approval, orderId, CONFIRM(0)),
      ).rejects.toThrow(fault.message);
      manualFault.mockRestore();
      const pending = await admin.getOrder(approval, orderId);
      expect(pending?.operationTimeline).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "fulfillment_manual_required",
            remark: "attempt_failed",
          }),
          expect.objectContaining({
            kind: "fulfillment_manual_failed",
            actorType: "operator",
          }),
        ]),
      );
      const completed = await admin.confirmOfflinePayment(
        approval,
        orderId,
        CONFIRM(0),
      );
      expect(completed.orderStatus).toBe("confirmed");
      expect(await healthy.service.reconcileHungPaid(0)).toBe(0);
      expect((await orderEvents(orderId, "fulfilled")).rows).toHaveLength(1);
      expect(
        (await orderEvents(orderId, "payment_confirmed")).rows,
      ).toHaveLength(1);
      const after = await orderFacts(orderId);
      expect(after).toMatchObject({
        invoice: before.invoice,
        legs: before.legs,
        subStatus: "active",
      });
      const { rows } = await pool.query(
        `select (select count(*)::int from billing.transactions where bill_id=$1 and trade_type='adjust' and amount=100) as cash,
                (select count(*)::int from promotion.voucher_redemptions where voucher_id=$2) as vouchers,
                (select count(*)::int from metering.subscriptions where current_order_id=$3) as entitlements`,
        [before.invoice!.id, voucher.voucherId, orderId],
      );
      expect(rows).toEqual([{ cash: 1, vouchers: 1, entitlements: 1 }]);
      expect((await provisioningEvents()).rows).toHaveLength(1);
    } finally {
      await Promise.all([operator.end(), backend.end()]);
    }
  }, 30_000);

  it("§8.4/8.5 驳回：invoice 还原原价、券释放、TTL 重锚；换券重申报金额正确", async () => {
    const orderId = await mkOrder(1200);
    const v1 = await mkVoucher("discount", {
      discount_type: "percent",
      value: 20,
    });
    await orderService.declarePayment({
      orderId,
      tenantId,
      userId,
      payChannel: "alipay",
      discountVoucherId: v1.voucherId,
    });
    let facts = await orderFacts(orderId);
    expect(Number(facts.invoice?.payable_amount)).toBe(960);

    await orders.rejectPaymentDeclaration(req(CAPS_SETTLE), orderId, {
      reason: "未查到对应转账记录（e2e）",
    });
    facts = await orderFacts(orderId);
    // Pricing rollback: payable restored, discount mirror zeroed, leg failed.
    expect(facts.orderStatus).toBe("pending_payment");
    expect(Number(facts.invoice?.payable_amount)).toBe(1200);
    expect(Number(facts.invoice?.discount_amount)).toBe(0);
    expect(facts.legs.some((l) => l.pay_status === "failed")).toBe(true);
    const voucher = await pool.query<{ status: string; used_count: number }>(
      `select status, used_count from promotion.vouchers where id = $1`,
      [v1.voucherId],
    );
    expect(voucher.rows[0]).toEqual({ status: "assigned", used_count: 0 });
    const rejected = await orderEvents(orderId, "payment_rejected");
    expect(rejected.rows.length).toBe(1);
    expect(rejected.rows[0]?.remark).toBe("未查到对应转账记录（e2e）");

    // Re-declare with a DIFFERENT voucher: exactly one live discount row.
    const v2 = await mkVoucher("discount", {
      discount_type: "fixed",
      value: 30000,
    });
    const redeclared = await orderService.declarePayment({
      orderId,
      tenantId,
      userId,
      payChannel: "alipay",
      discountVoucherId: v2.voucherId,
    });
    expect(redeclared.cashDue).toBe("900.00"); // 1200 − 300
    const liveDiscountRows = await pool.query(
      `select 1 from billing.invoice_items
        where bill_id = $1 and item_type = 'discount' and deleted_at is null`,
      [facts.invoice!.id],
    );
    expect(liveDiscountRows.rows.length).toBe(1);
  }, 30_000);

  it("§8.5b 释放幂等：驳回后同券被另一单占用，旧单关单不误放", async () => {
    const orderA = await mkOrder(500);
    const v = await mkVoucher("discount", {
      discount_type: "percent",
      value: 10,
    });
    await orderService.declarePayment({
      orderId: orderA,
      tenantId,
      userId,
      payChannel: "alipay",
      discountVoucherId: v.voucherId,
    });
    await orders.rejectPaymentDeclaration(req(CAPS_SETTLE), orderA, {
      reason: "e2e stale credential setup",
    });
    // Voucher now reserved by order B.
    const orderB = await mkOrder(500);
    await orderService.declarePayment({
      orderId: orderB,
      tenantId,
      userId,
      payChannel: "alipay",
      discountVoucherId: v.voucherId,
    });
    // Closing order A (stale credential on its failed leg) must NOT free B's hold.
    await orderService.cancel(orderA, {
      actorType: "customer",
      actorId: userId,
    });
    const voucher = await pool.query<{ status: string }>(
      `select status from promotion.vouchers where id = $1`,
      [v.voucherId],
    );
    expect(voucher.rows[0]?.status).toBe("reserved");
  }, 30_000);

  it("§8.6 超时：无申报超期关单（expired），有申报/实收豁免", async () => {
    const stale = await mkOrder(200);
    await pool.query(
      `update billing.orders set created_at = now() - interval '2 hours'
        where id = $1`,
      [stale],
    );
    const declaredButStale = await mkOrder(200);
    await pool.query(
      `update billing.orders set created_at = now() - interval '2 hours'
        where id = $1`,
      [declaredButStale],
    );
    await orderService.declarePayment({
      orderId: declaredButStale,
      tenantId,
      userId,
      payChannel: "alipay",
    });

    await orderService.sweepExpired(30, 100);

    const closed = await orderFacts(stale);
    expect(closed.orderStatus).toBe("expired");
    const expiredEvents = await orderEvents(stale, "order_expired");
    expect(expiredEvents.rows.length).toBe(1);

    const exempt = await orderFacts(declaredButStale);
    expect(exempt.orderStatus).toBe("pending_verify"); // declared → clock frozen
  }, 30_000);

  it("§8.7 取消边界：已申报订单 cancel 409；恢复过期单回到待付款", async () => {
    const orderId = await mkOrder(300);
    await declare(orderId);
    await expect(
      orderService.cancel(orderId, {
        actorType: "customer",
        actorId: userId,
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    const other = await mkOrder(300);
    await orderService.cancel(other, {
      actorType: "customer",
      actorId: userId,
    });
    expect((await orderFacts(other)).orderStatus).toBe("cancelled");
    await orderService.restore(other, {
      actorType: "operator",
      actorId: OPERATOR,
    });
    expect((await orderFacts(other)).orderStatus).toBe("pending_payment");
  }, 30_000);

  it("§8.8 在途唯一：同工作空间同产品第二张单 409（PENDING_ORDER_EXISTS）", async () => {
    const ws = await mkWorkspace();
    const mk = () =>
      orderService.createOrder({
        tenantId,
        workspaceId: ws,
        planVersionId,
        cycleUnit: "month",
        price: 100,
        createdBy: userId,
        intent: "new",
        itemName: "Arda Pro (e2e dup)",
      });
    await mk();
    await expect(mk()).rejects.toBeInstanceOf(ConflictException);
  }, 30_000);

  it("§8.9 并发：同一张券两个订单同时 declare，恰一成功", async () => {
    const v = await mkVoucher("credit_voucher", { amount_cents: 5000 });
    const orderA = await mkOrder(400);
    const orderB = await mkOrder(400);
    const results = await Promise.allSettled([
      orderService.declarePayment({
        orderId: orderA,
        tenantId,
        userId,
        payChannel: "alipay",
        creditVoucherId: v.voucherId,
      }),
      orderService.declarePayment({
        orderId: orderB,
        tenantId,
        userId,
        payChannel: "alipay",
        creditVoucherId: v.voucherId,
      }),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const failed = results.filter((r) => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
  }, 30_000);

  it("§8.10 金额不符：确认金额≠申报额被拒；无腿路径恒等校验", async () => {
    const orderId = await mkOrder(860);
    await orderService.declarePayment({
      orderId,
      tenantId,
      userId,
      payChannel: "bank_transfer",
    });
    await expect(
      orders.confirmOfflinePayment(req(CAPS_SETTLE), orderId, CONFIRM(500)),
    ).rejects.toBeInstanceOf(BadRequestException);

    // No-leg path (post-reject): exact-remaining enforced.
    await orders.rejectPaymentDeclaration(req(CAPS_SETTLE), orderId, {
      reason: "e2e amount mismatch",
    });
    await expect(
      orders.confirmOfflinePayment(req(CAPS_SETTLE), orderId, CONFIRM(500)),
    ).rejects.toBeInstanceOf(BadRequestException);
    const detail = await orders.confirmOfflinePayment(
      req(CAPS_SETTLE),
      orderId,
      CONFIRM(860),
    );
    expect(detail.orderStatus).toBe("confirmed");
  }, 30_000);

  it("§8.11 存量 partial：cashDue 扣减已收", async () => {
    const orderId = await mkOrder(1000);
    await pool.query(
      `update billing.invoices set paid_amount = 400, bill_status = 'partial'
        where order_id = $1`,
      [orderId],
    );
    const declared = await orderService.declarePayment({
      orderId,
      tenantId,
      userId,
      payChannel: "alipay",
    });
    expect(declared.cashDue).toBe("600.00");
  }, 30_000);

  it("§8.12 升级单履约：原订阅换版本、周期重锚、订单指向原订阅", async () => {
    // free → pro on one workspace: first a ¥0 'new' order fulfilled by instant settle.
    const ws = await mkWorkspace();
    const freePv = await pool.query<{ id: string }>(
      `select pv.id from product.plan_versions pv
         join product.plans pl on pl.current_version_id = pv.id
        where pl.plan_code = 'arda-free' limit 1`,
    );
    const freeVersion = freePv.rows[0]?.id;
    if (!freeVersion) throw new Error("Isolated free tier fixture missing");
    const free = await orderService.createOrder({
      tenantId,
      workspaceId: ws,
      planVersionId: freeVersion,
      cycleUnit: "month",
      price: 0,
      createdBy: userId,
      intent: "new",
      itemName: "Arda Free (e2e)",
    });
    const freeDeclared = await orderService.declarePayment({
      orderId: free.order.id,
      tenantId,
      userId,
      payChannel: "alipay",
    });
    expect(freeDeclared.outcome).toBe("activated");
    const freeFacts = await orderFacts(free.order.id);
    expect(freeFacts.subStatus).toBe("active");

    const up = await orderService.createOrder({
      tenantId,
      workspaceId: ws,
      planVersionId,
      cycleUnit: "year",
      price: 9600,
      createdBy: userId,
      intent: "upgrade",
      fromSubscriptionId: freeFacts.subscriptionId!,
      itemName: "Arda Pro (e2e upgrade)",
    });
    await orderService.declarePayment({
      orderId: up.order.id,
      tenantId,
      userId,
      payChannel: "bank_transfer",
    });
    await orders.confirmOfflinePayment(
      req(CAPS_SETTLE),
      up.order.id,
      CONFIRM(9600),
    );
    const upFacts = await orderFacts(up.order.id);
    expect(upFacts.orderStatus).toBe("fulfilled");
    expect(upFacts.subscriptionId).toBe(freeFacts.subscriptionId);
    const subRow = await pool.query<{
      plan_version_id: string;
      cycle_unit: string;
      paid_amount: string;
      current_order_id: string | null;
    }>(
      `select plan_version_id, cycle_unit, paid_amount, current_order_id
         from metering.subscriptions where id = $1`,
      [freeFacts.subscriptionId],
    );
    expect(subRow.rows[0]).toMatchObject({
      plan_version_id: planVersionId,
      cycle_unit: "year",
      current_order_id: up.order.id,
    });
    expect(Number(subRow.rows[0]?.paid_amount)).toBe(9600);
    // 同产品只有一条在用订阅（没有第二条镜像行）
    const live = await pool.query(
      `select 1 from metering.subscriptions
        where workspace_id = $1 and status = 'active' and deleted_at is null`,
      [ws],
    );
    expect(live.rows.length).toBe(1);
  }, 30_000);

  it("§8.17 升级折抵（P2-a）：付费→付费，折抵随单落库、账单负行、履约后订阅换档实付=应付", async () => {
    const versionOf = async (code: string) =>
      (
        await pool.query<{ id: string }>(
          `select pv.id from product.plan_versions pv
             join product.plans pl on pl.current_version_id = pv.id
            where pl.plan_code = $1 limit 1`,
          [code],
        )
      ).rows[0]?.id;
    const starter = await versionOf("arda-starter");
    const business = await versionOf("arda-business");
    if (!starter || !business)
      throw new Error("Isolated upgrade tier fixtures missing");

    const ws = await mkWorkspace();
    const first = await orderService.createOrder({
      tenantId,
      workspaceId: ws,
      planVersionId: starter,
      cycleUnit: "month",
      price: 1200,
      createdBy: userId,
      intent: "new",
      itemName: "Arda Starter (e2e)",
    });
    await declare(first.order.id);
    await confirm(first.order.id, 1200);
    const subId = (await orderFacts(first.order.id)).subscriptionId!;

    // 报价与下单同一函数：刚开通 → r≈1，未消耗 → u=1（若有消耗性池），credit ≈ P_old
    const quote = await orderService.quoteUpgrade(subId, 3000);
    expect(quote.credit).toBeGreaterThan(1100);
    expect(quote.credit).toBeLessThanOrEqual(1200);
    expect(quote.payable).toBeCloseTo(3000 - quote.credit, 2);

    const up = await orderService.createOrder({
      tenantId,
      workspaceId: ws,
      planVersionId: business,
      cycleUnit: "month",
      price: 3000,
      createdBy: userId,
      intent: "upgrade",
      fromSubscriptionId: subId,
      itemName: "Arda Business (e2e upgrade)",
    });
    expect(Number(up.order.listAmount)).toBe(3000);
    expect(Number(up.order.creditAmount)).toBeCloseTo(quote.credit, 0);
    expect(Number(up.order.payableAmount)).toBeCloseTo(quote.payable, 0);
    expect(up.order.proration).toMatchObject({ pOld: 1200, pNew: 3000 });
    const items = await pool.query<{ item_type: string; total_amount: string }>(
      `select item_type, total_amount from billing.invoice_items
        where bill_id = $1 and deleted_at is null order by item_type`,
      [up.invoiceId],
    );
    expect(items.rows.map((i) => i.item_type)).toEqual([
      "credit_adjustment",
      "subscription_fee",
    ]);
    expect(Number(items.rows[0]!.total_amount)).toBeCloseTo(-quote.credit, 0);
    const inv = (await orderFacts(up.order.id)).invoice!;
    expect(Number(inv.payable_amount)).toBeCloseTo(quote.payable, 0);

    // 付应付额 → 履约：换档到 business，实付 = 应付（折抵后），周期重锚
    const payable = Number(up.order.payableAmount);
    await declare(up.order.id);
    await confirm(up.order.id, payable);
    const after = await pool.query<{
      plan_version_id: string;
      paid_amount: string;
      status: string;
    }>(
      `select plan_version_id, paid_amount, status from metering.subscriptions where id = $1`,
      [subId],
    );
    expect(after.rows[0]).toMatchObject({
      plan_version_id: business,
      status: "active",
    });
    expect(Number(after.rows[0]!.paid_amount)).toBeCloseTo(payable, 2);
  }, 30_000);

  it("§8.18 24h 退款（P2-b）：资格 → 申请 → 审核通过 → 执行 → 订单 refunded、订阅回到未订阅、冲正流水", async () => {
    const orderId = await mkOrder(1200);
    await declare(orderId);
    await confirm(orderId, 1200);
    const facts = await orderFacts(orderId);
    expect(facts.orderStatus).toBe("fulfilled");

    const e = await orderService.getRefundEligibility(orderId);
    expect(e.eligible).toBe(true);
    expect(e.amount).toBe("1200.00");

    const req1 = await orderService.requestRefund(orderId, {
      userId,
      reason: "e2e refund",
    });
    expect(req1.auditStatus).toBe("pending");
    // 同一订单不能再申请
    await expect(
      orderService.requestRefund(orderId, { userId, reason: "again" }),
    ).rejects.toBeInstanceOf(ConflictException);

    // 未审核不能执行
    const pending = (await orders.getOrder(req(CAPS_SETTLE), orderId))!;
    await expect(
      orders.executeRefund(req(CAPS_SETTLE), orderId, {
        ...refundBody(pending),
        transfer: payout(),
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    const approved = await orders.auditRefund(req(CAPS_SETTLE), orderId, {
      ...refundBody(pending),
      decision: "approved",
      remark: "e2e approve",
    });
    expect(approved.refund?.auditStatus).toBe("approved");

    await expect(
      orders.executeRefund(req(CAPS_SETTLE), orderId, refundBody(approved)),
    ).rejects.toBeInstanceOf(ConflictException);
    const transfer = payout();
    const transferring = await orders.registerRefundTransfer(
      req(CAPS_SETTLE),
      orderId,
      {
        ...refundBody(approved),
        transfer,
      },
    );
    expect(transferring.refund).toMatchObject({
      amount: 1200,
      refundStatus: "processing",
      transferAttempt: 1,
      transferReference: transfer.reference,
      transferDate: transfer.transferDate,
    });
    await expect(
      orders.executeRefund(req(CAPS_SETTLE), orderId, refundBody(approved)),
    ).rejects.toBeInstanceOf(ConflictException);
    const done = await orders.executeRefund(
      req(CAPS_SETTLE),
      orderId,
      refundBody(transferring),
    );
    expect(done.orderStatus).toBe("refunded");
    expect(done.refund?.refundStatus).toBe("success");
    const after = await orderFacts(orderId);
    expect(after.orderStatus).toBe("refunded");
    expect(after.subStatus).toBe("cancelled");
    const txn = await pool.query<{ amount: string; trade_type: string }>(
      `select amount, trade_type from billing.transactions
        where tenant_id = $1 and related_no = $2`,
      [tenantId, req1.refundNo],
    );
    expect(txn.rows).toEqual([{ amount: "-1200.00", trade_type: "refund" }]);
    const events = await orderEvents(orderId, "refunded");
    expect(events.rows.length).toBe(1);
  }, 30_000);

  describe("operator subscription actions over HTTP", () => {
    let app: INestApplication;
    let adminDb: Pool;
    let lifecycle: SubscriptionService;
    let baseUrl: string;

    beforeAll(async () => {
      adminDb = new Pool({
        connectionString: DB,
        options: "-c role=svc_admin_bff",
        connectionTimeoutMillis: 10000,
        statement_timeout: 20000,
      });
      const provisioning = new ProvisioningService(
        new PgProvisioningRepository(adminDb),
        {
          maxAttempts: 1,
          backoffBaseSec: 1,
          backoffCapSec: 1,
          leaseSeconds: 1,
          batchSize: 1,
          timeoutMs: 1000,
        },
        { resolve: () => null },
        { deliveryFailed: () => {} },
      );
      lifecycle = new SubscriptionService(
        new PgSubscriptionRepository(adminDb),
        provisioning,
      );

      @Module({
        controllers: [SubscriptionsRouter],
        providers: [
          { provide: ADMIN_BFF_RO_POOL, useValue: adminDb },
          { provide: ADMIN_BFF_RW_POOL, useValue: adminDb },
          { provide: ADMIN_SUBSCRIPTION_SERVICE, useValue: lifecycle },
          { provide: ADMIN_ORDER_SERVICE, useValue: orderService },
          operatorSubscriptionServiceProvider,
        ],
      })
      class RenewalTestModule {}

      app = await NestFactory.create(RenewalTestModule, {
        logger: false,
        abortOnError: false,
      });
      app.use((request: Request, _response: Response, next: NextFunction) => {
        Object.assign(request, {
          user: { id: request.header("x-test-operator") ?? OPERATOR },
          capabilities: ["commerce:subscription.manage"],
        });
        next();
      });
      await app.listen(0, "127.0.0.1");
      baseUrl = await app.getUrl();
    });

    afterAll(async () => {
      try {
        await app?.close();
      } finally {
        await adminDb?.end();
      }
    });

    async function fixture() {
      const id = randomUUID();
      const workspaceId = await mkWorkspace();
      await pool.query(
        `insert into metering.subscriptions (
           id, tenant_id, workspace_id, plan_version_id, subscription_kind,
           cycle_unit, start_at, end_at, created_by_type, created_by_id
         ) values ($1,$2,$3,$4,'paid','month',
           date_trunc('day',now()),date_trunc('day',now()) + interval '60 days',
           'operator',$5)`,
        [id, tenantId, workspaceId, planVersionId, OPERATOR],
      );
      const { rows } = await pool.query<{
        before: Date;
        once: Date;
        twice: Date;
      }>(
        `select end_at as before, end_at + interval '1 month' as once,
                end_at + interval '1 month' + interval '1 month' as twice
           from metering.subscriptions where id = $1`,
        [id],
      );
      return { id, ...rows[0]! };
    }

    async function expectRenewals(
      id: string,
      endAt: Date,
      renewals: number,
      keyed = renewals,
    ) {
      const { rows } = await pool.query<{
        end_at: Date;
        histories: number;
        keyed: number;
        events: number;
        notices: Date[];
      }>(
        `select s.end_at,
                (select count(*)::int from metering.subscription_histories h
                   where h.subscription_id = s.id and h.change_type = 'renewed') as histories,
                (select count(h.renewal_request_id)::int from metering.subscription_histories h
                   where h.subscription_id = s.id) as keyed,
                (select count(*)::int from provisioning.webhook_deliveries d
                   where d.workspace_id = s.workspace_id
                     and d.event_type = 'subscription_changed') as events,
                array(select n.end_at from metering.operator_subscription_notices n
                        where n.subscription_id = s.id order by n.position) as notices
           from metering.subscriptions s where s.id = $1`,
        [id],
      );
      expect(rows[0]).toEqual({
        end_at: endAt,
        histories: renewals,
        keyed,
        events: renewals,
        notices: renewals ? expect.arrayContaining([endAt]) : [],
      });
      expect(rows[0]?.notices).toHaveLength(renewals);
    }

    async function post(
      id: string,
      renewalRequestId?: string,
      options: { reason?: string; signal?: AbortSignal; actor?: string } = {},
    ) {
      const headers = new Headers({ "content-type": "application/json" });
      if (options.actor) headers.set("x-test-operator", options.actor);
      const response = await fetch(
        `${baseUrl}/api/subscriptions/${id}/actions`,
        {
          method: "POST",
          headers,
          signal: options.signal ?? AbortSignal.timeout(10000),
          body: JSON.stringify({
            action: "renew",
            reason: options.reason ?? "confirmed contract renewal",
            renewalRequestId,
          }),
        },
      );
      await response.text();
      return response.status;
    }

    it("replays a committed renewal when the first HTTP response is lost", async () => {
      const { id, once } = await fixture();
      const requestId = randomUUID();
      const checkpoint = new EventEmitter();
      const committed = waitForEvent(checkpoint, "committed");
      const releaseFirst = waitForEvent(checkpoint, "release");
      const controller = new AbortController();
      const prototype = SubscriptionsRouter.prototype as unknown as {
        loadSubscriptionDetail(id: string): Promise<unknown>;
      };
      const original = prototype.loadSubscriptionDetail;
      const readDetail = vi.spyOn(prototype, "loadSubscriptionDetail");
      readDetail.mockImplementationOnce(async function (
        this: SubscriptionsRouter,
        id,
      ) {
        checkpoint.emit("committed");
        await releaseFirst;
        return original.call(this, id);
      });
      const first = post(id, requestId, {
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(10000),
        ]),
      }).catch((error: unknown) => error);
      try {
        await Promise.race([
          committed,
          first.then(() => {
            throw new Error(
              "The first response finished before the commit checkpoint",
            );
          }),
        ]);
        controller.abort();
        expect(await first).toMatchObject({ name: "AbortError" });
        const replay = await post(id, requestId, {
          reason: "  confirmed contract renewal  ",
        });
        expect(replay).toBe(201);
        await expectRenewals(id, once, 1);
      } finally {
        controller.abort();
        checkpoint.emit("release");
        readDetail.mockRestore();
      }
    });

    it("serializes concurrent copies and applies a separate confirmed renewal", async () => {
      const { id, once, twice } = await fixture();
      const requestId = randomUUID();
      const copies = await Promise.all([
        post(id, requestId),
        post(id, requestId),
      ]);
      expect(copies).toEqual([201, 201]);
      await expectRenewals(id, once, 1);
      expect(await post(id, randomUUID())).toBe(201);
      await expectRenewals(id, twice, 2);
    });

    it("rejects a conflicting reason and an invalid renewal request ID", async () => {
      const { id, once } = await fixture();
      const requestId = randomUUID();
      expect(await post(id, "invalid")).toBe(400);
      expect(await post(id, requestId)).toBe(201);
      expect(await post(id, requestId, { reason: "different renewal" })).toBe(
        409,
      );
      await expectRenewals(id, once, 1);
    });

    it("allows the same request ID for another operator and subscription", async () => {
      const first = await fixture();
      const second = await fixture();
      const requestId = randomUUID();
      expect(await post(first.id, requestId)).toBe(201);
      expect(await post(second.id, requestId)).toBe(201);
      expect(await post(first.id, requestId, { actor: randomUUID() })).toBe(
        201,
      );
      await expectRenewals(first.id, first.twice, 2);
      await expectRenewals(second.id, second.once, 1);
    });

    it("allows a retry after the first transaction rolls back its history and event", async () => {
      const { id, before, once } = await fixture();
      const requestId = randomUUID();
      const apply = lifecycle.applyExternalStatusChange.bind(lifecycle);
      const fail = vi
        .spyOn(lifecycle, "applyExternalStatusChange")
        .mockImplementationOnce(async (...args) => {
          await apply(...args);
          throw new Error(
            "Injected failure after writing the entitlement event",
          );
        });
      try {
        expect(await post(id, requestId)).toBe(500);
        await expectRenewals(id, before, 0);
        expect(await post(id, requestId)).toBe(201);
        await expectRenewals(id, once, 1);
      } finally {
        fail.mockRestore();
      }
    });

    it("rolls back the term, history, and product event when the notice insert fails", async () => {
      const { id, before, once } = await fixture();
      const requestId = randomUUID();
      await pool.query(`
        create function metering.spec_reject_operator_notice() returns trigger language plpgsql as $$
        begin raise exception 'synthetic notice insert failure'; end $$;
        create trigger spec_reject_operator_notice before insert on metering.operator_subscription_notices
        for each row execute function metering.spec_reject_operator_notice();
      `);
      try {
        expect(await post(id, requestId)).toBe(500);
        await expectRenewals(id, before, 0);
      } finally {
        await pool.query(`drop trigger spec_reject_operator_notice on metering.operator_subscription_notices;
                          drop function metering.spec_reject_operator_notice()`);
      }
      expect(await post(id, requestId)).toBe(201);
      await expectRenewals(id, once, 1);
    });

    it("audits estimate edits only while the subscription suspension is open", async () => {
      const { id } = await fixture();
      const expectedResumeAt = "2040-01-02T03:04:05.000Z";
      const send = (method: "PATCH" | "POST", path: string, body: object) =>
        fetch(`${baseUrl}/api/subscriptions/${id}/${path}`, {
          method,
          headers: { "content-type": "application/json" },
          signal: AbortSignal.timeout(10000),
          body: JSON.stringify(body),
        });

      const suspend = await send("POST", "actions", {
        action: "suspend",
        suspendReason: "platform_ops",
      });
      expect(suspend.status, await suspend.text()).toBe(201);

      const edit = await send("PATCH", "suspension", { expectedResumeAt });
      expect(edit.status).toBe(200);
      expect(await edit.json()).toMatchObject({
        suspension: { expectedResumeAt },
      });

      const resume = await send("POST", "actions", { action: "resume" });
      expect(resume.status, await resume.text()).toBe(201);

      const closed = await send("PATCH", "suspension", {
        expectedResumeAt: null,
      });
      expect(closed.status, await closed.text()).toBe(409);

      const { rows } = await pool.query(
        `select h.actor_type, h.actor_id, h.from_status, h.to_status, h.remark,
                (select count(*)::int from metering.operator_subscription_notices n
                  where n.subscription_id = h.subscription_id) as notices
           from metering.subscription_histories h
          where h.subscription_id = $1 and h.change_type = 'suspension_updated'`,
        [id],
      );
      expect(rows).toEqual([
        {
          actor_type: "operator",
          actor_id: OPERATOR,
          from_status: "suspended",
          to_status: "suspended",
          remark: `预计恢复时间改为 ${expectedResumeAt}`,
          notices: 2,
        },
      ]);
    });

    it("continues accepting requests from older clients without a request ID", async () => {
      const { id, once } = await fixture();
      expect(await post(id)).toBe(201);
      await expectRenewals(id, once, 1, 0);
    });
  });

  describe("manual refunds under the Admin runtime role", () => {
    let adminDb: Pool;
    let adminOrders: OrdersRouter;
    let adminPromotion: PromotionService;

    beforeAll(() => {
      adminDb = new Pool({
        connectionString: DB,
        options: "-c role=svc_admin_bff",
        statement_timeout: 20000,
      });
      const subRepo = new PgSubscriptionRepository(adminDb);
      adminPromotion = new PromotionService(new PgPromotionRepository(adminDb));
      const adminService = new OrderService(
        new PgOrderRepository(adminDb),
        subRepo,
        subscriptionsService,
        adminPromotion,
      );
      adminOrders = new OrdersRouter(
        adminDb,
        adminDb,
        adminService,
        adminPromotion,
      );
    });

    afterAll(async () => adminDb.end());

    async function approvedRefund(
      useVoucher = false,
      returnPolicy?: "full_reversal_only",
    ) {
      const orderId = await mkOrder(300);
      if (useVoucher) {
        const credit = await mkVoucher(
          "credit_voucher",
          { amount_cents: 10000 },
          returnPolicy,
        );
        await orderService.declarePayment({
          orderId,
          tenantId,
          userId,
          payChannel: "bank_transfer",
          creditVoucherId: credit.voucherId,
        });
      } else {
        await declare(orderId);
      }
      await confirm(orderId, useVoucher ? 200 : 300);
      const requested = await orderService.requestRefund(orderId, {
        userId,
        reason: "e2e manual refund",
      });
      const pending = (await adminOrders.getOrder(req(CAPS_SETTLE), orderId))!;
      const approved = await adminOrders.auditRefund(
        req(CAPS_SETTLE),
        orderId,
        {
          ...refundBody(pending),
          decision: "approved",
          remark: "e2e approved",
        },
      );
      return { orderId, approved, requested };
    }

    it("requires a fresh review of the exact refund shown in the order detail", async () => {
      const orderId = await mkOrder(300);
      await declare(orderId);
      await confirm(orderId, 300);
      await orderService.requestRefund(orderId, {
        userId,
        reason: "First refund request",
      });

      const pending = (await adminOrders.getOrder(req(CAPS_SETTLE), orderId))!;
      const review = {
        ...refundBody(pending),
        decision: "approved",
        remark: "Reviewed refund details",
      };
      await expect(
        adminOrders.auditRefund(req(CAPS_SETTLE), orderId, {
          decision: review.decision,
          remark: review.remark,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      for (const changed of [
        { amount: "299.99" },
        { currency: "USD" },
        { refundStatus: "processing" },
        { transferAttempt: 1 },
      ]) {
        await expect(
          adminOrders.auditRefund(req(CAPS_SETTLE), orderId, {
            ...review,
            ...changed,
          }),
        ).rejects.toBeInstanceOf(ConflictException);
      }
      expect((await orderEvents(orderId, "refund_approved")).rows).toEqual([]);

      const rejected = await adminOrders.auditRefund(
        req(CAPS_SETTLE),
        orderId,
        {
          ...review,
          decision: "rejected",
        },
      );
      expect(rejected.refund?.auditStatus).toBe("rejected");

      const replacement = await adminOrders.createRefund(
        req(CAPS_SETTLE),
        orderId,
        { reason: "Review the replacement request" },
      );
      expect(replacement.refund?.refundNo).not.toBe(pending.refund?.refundNo);
      await expect(
        adminOrders.auditRefund(req(CAPS_SETTLE), orderId, review),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(
        (await adminOrders.getOrder(req(CAPS_SETTLE), orderId))?.refund,
      ).toMatchObject({
        refundNo: replacement.refund?.refundNo,
        auditStatus: "pending",
      });
      expect((await orderEvents(orderId, "refund_approved")).rows).toEqual([]);

      const refreshed = await adminOrders.auditRefund(
        req(CAPS_SETTLE),
        orderId,
        {
          ...review,
          ...refundBody(replacement),
        },
      );
      expect(refreshed.refund?.auditStatus).toBe("approved");
      expect((await orderEvents(orderId, "refund_approved")).rows).toHaveLength(
        1,
      );
      expect((await orderEvents(orderId, "refund_rejected")).rows).toHaveLength(
        1,
      );
    });

    it("recovers voucher and entitlement effects after cash refund without repeating any leg", async () => {
      const { orderId, approved, requested } = await approvedRefund(
        true,
        "full_reversal_only",
      );
      const subscriptionId = (await orderFacts(orderId)).subscriptionId;
      expect(subscriptionId).toBeTruthy();
      const interrupted = vi
        .spyOn(subscriptionsService, "cancelSubscription")
        .mockRejectedValueOnce(
          new Error("controlled interruption after cash refund committed"),
        );
      try {
        const done = await adminOrders.executeRefund(
          req(CAPS_SETTLE),
          orderId,
          {
            ...refundBody(approved),
            transfer: payout(),
          },
        );
        expect(done.refund?.refundStatus).toBe("success");
        expect(interrupted).toHaveBeenCalledTimes(1);
      } finally {
        interrupted.mockRestore();
      }
      expect(await orderFacts(orderId)).toMatchObject({
        orderStatus: "refunded",
        subStatus: "active",
      });
      const compensation = () =>
        pool.query(
          `select status, replacement_voucher_id from promotion.voucher_compensations
          where order_id=$1 and compensation_type='refund_replacement'`,
          [orderId],
        );
      expect((await compensation()).rows).toEqual([
        { status: "pending", replacement_voucher_id: null },
      ]);
      const backend = new Pool({
        connectionString: DB,
        options: "-c role=svc_platform_api",
      });
      try {
        const first = buildOrderWorker(backend);
        const second = buildOrderWorker(backend);
        const recovered = await Promise.all([
          first.service.reconcileRefundSettlements(),
          second.service.reconcileRefundSettlements(),
        ]);
        expect(recovered.reduce((total, count) => total + count, 0)).toBe(1);
        expect(
          await buildOrderWorker(backend).service.reconcileRefundSettlements(),
        ).toBe(0);
      } finally {
        await backend.end();
      }
      expect(await orderFacts(orderId)).toMatchObject({
        orderStatus: "refunded",
        subStatus: "cancelled",
      });
      expect((await compensation()).rows).toEqual([
        { status: "completed", replacement_voucher_id: expect.any(String) },
      ]);
      const { rows } = await pool.query(
        `select (select count(*)::int from billing.transactions where related_no=$1 and trade_type='refund') as cash,
                (select count(*)::int from metering.subscription_histories where subscription_id=$2 and to_status='cancelled') as cancellations`,
        [requested.refundNo, subscriptionId],
      );
      expect(rows).toEqual([{ cash: 1, cancellations: 1 }]);
    }, 30_000);

    it("commits one cash reversal for concurrent confirmations of a cash and voucher order", async () => {
      const { orderId, approved, requested } = await approvedRefund(true);
      expect(approved.refund?.amount).toBe(200);
      const transfer = {
        ...payout(),
        channel: "bank_transfer",
        recipient: {
          accountName: "Test recipient",
          bankName: "Test bank",
          bankAccount: "1234567890",
        },
      };
      const body = { ...refundBody(approved), transfer };
      const values = await Promise.all([
        adminOrders.executeRefund(req(CAPS_SETTLE), orderId, body),
        adminOrders.executeRefund(req(CAPS_SETTLE), orderId, body),
      ]);
      for (const value of values) {
        expect(value.refund).toMatchObject({
          refundStatus: "success",
          transferAttempt: 1,
          transferReference: transfer.reference,
          paymentSource: "cash",
        });
        expect(JSON.stringify(value)).not.toContain(
          transfer.recipient.bankAccount,
        );
      }
      const txn = await pool.query(
        "select amount::text from billing.transactions where related_no=$1 and trade_type='refund'",
        [requested.refundNo],
      );
      expect(txn.rows).toEqual([{ amount: "-200.00" }]);
      expect(
        (await orderEvents(orderId, "refund_transfer_initiated")).rows,
      ).toHaveLength(1);
      expect((await orderEvents(orderId, "refunded")).rows).toHaveLength(1);
      await expect(
        adminOrders.executeRefund(req(CAPS_SETTLE), orderId, {
          ...body,
          transfer: { ...transfer, reference: payout().reference },
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    }, 30000);

    it("reacquires a failed payout's allocations and rejects stale attempts and amounts", async () => {
      const { orderId, approved, requested } = await approvedRefund();
      const before = refundBody(approved);
      const firstPayout = payout();
      await expect(
        adminOrders.executeRefund(req(CAPS_SETTLE), orderId, {
          ...before,
          amount: "301.00",
          transfer: firstPayout,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      const first = await adminOrders.registerRefundTransfer(
        req(CAPS_SETTLE),
        orderId,
        {
          ...before,
          transfer: firstPayout,
        },
      );
      const failed = await adminOrders.failRefund(
        req(CAPS_SETTLE),
        orderId,
        refundBody(first),
      );
      expect(failed.refund?.refundStatus).toBe("failed");
      await expect(
        adminOrders.executeRefund(req(CAPS_SETTLE), orderId, {
          ...refundBody(failed),
          transfer: firstPayout,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      const second = await adminOrders.registerRefundTransfer(
        req(CAPS_SETTLE),
        orderId,
        {
          ...refundBody(failed),
          transfer: payout(),
        },
      );
      await expect(
        adminOrders.executeRefund(req(CAPS_SETTLE), orderId, refundBody(first)),
      ).rejects.toBeInstanceOf(ConflictException);
      await expect(
        adminOrders.failRefund(req(CAPS_SETTLE), orderId, refundBody(first)),
      ).rejects.toBeInstanceOf(ConflictException);
      await expect(
        adminOrders.executeRefund(
          req(CAPS_SETTLE),
          orderId,
          refundBody(second),
        ),
      ).resolves.toMatchObject({
        orderStatus: "refunded",
        refund: { transferAttempt: 2 },
      });
      expect(
        (
          await pool.query(
            "select status from billing.refund_allocations where refund_id=$1",
            [requested.id],
          )
        ).rows,
      ).toEqual([{ status: "succeeded" }]);
      const other = await approvedRefund();
      await expect(
        adminOrders.executeRefund(req(CAPS_SETTLE), other.orderId, {
          ...refundBody(other.approved),
          transfer: firstPayout,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    }, 30000);

    it("rolls back evidence, the reversal and order status if compensation cannot be queued", async () => {
      const { orderId, approved, requested } = await approvedRefund();
      const body = { ...refundBody(approved), transfer: payout() };
      const injected = new Error("injected compensation failure");
      vi.spyOn(
        adminPromotion,
        "queueRefundCompensations",
      ).mockRejectedValueOnce(injected);
      await expect(
        adminOrders.executeRefund(req(CAPS_SETTLE), orderId, body),
      ).rejects.toThrow(injected);
      expect(
        (await adminOrders.getOrder(req(CAPS_SETTLE), orderId))?.refund,
      ).toMatchObject({
        refundStatus: "pending",
        transferAttempt: 0,
        transferReference: null,
      });
      expect(
        (await orderEvents(orderId, "refund_transfer_initiated")).rows,
      ).toHaveLength(0);
      expect(
        (
          await pool.query(
            "select id from billing.transactions where related_no=$1 and trade_type='refund'",
            [requested.refundNo],
          )
        ).rowCount,
      ).toBe(0);
      await expect(
        adminOrders.executeRefund(req(CAPS_SETTLE), orderId, body),
      ).resolves.toMatchObject({ orderStatus: "refunded" });
    }, 30000);

    it("rolls back direct confirmation when a receipt belongs to another refund", async () => {
      const first = await approvedRefund();
      const second = await approvedRefund();
      const transfer = payout();
      await adminOrders.executeRefund(req(CAPS_SETTLE), first.orderId, {
        ...refundBody(first.approved),
        transfer,
      });
      await expect(
        adminOrders.executeRefund(req(CAPS_SETTLE), second.orderId, {
          ...refundBody(second.approved),
          transfer,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(
        (await adminOrders.getOrder(req(CAPS_SETTLE), second.orderId))?.refund,
      ).toMatchObject({
        refundStatus: "pending",
        transferAttempt: 0,
        transferReference: null,
      });
      expect((await orderEvents(second.orderId, "refunded")).rows).toHaveLength(
        0,
      );
    }, 30000);
  });

  it("§8.18b 退款窗口外不可退：履约超过 24 小时", async () => {
    const orderId = await mkOrder(300);
    await declare(orderId);
    await confirm(orderId, 300);
    await pool.query(
      `update billing.orders set fulfilled_at = now() - interval '25 hours' where id = $1`,
      [orderId],
    );
    const e = await orderService.getRefundEligibility(orderId);
    expect(e.eligible).toBe(false);
    expect(e.reasons).toContain("window_elapsed");
  }, 30_000);

  it("§8.19 自动续费默认关、随单留痕（owner 2026-09-03）：不带 → 订阅关；确认页开 → 订阅开；续费单可改回关", async () => {
    // 默认：下单不带 autoRenew → 订单 false → 履约后订阅 auto_renew=false
    const plain = await mkOrder(100);
    const plainOrder = await orderService.getOrder(plain);
    expect(plainOrder.autoRenew).toBe(false);
    await declare(plain);
    await confirm(plain, 100);
    const plainSub = (await orderFacts(plain)).subscriptionId!;
    const r1 = await pool.query<{ auto_renew: boolean }>(
      `select auto_renew from metering.subscriptions where id = $1`,
      [plainSub],
    );
    expect(r1.rows[0]!.auto_renew).toBe(false);

    // 确认页开启 → 订单 true → 履约后订阅开
    const optIn = await mkOrder(100, true);
    expect((await orderService.getOrder(optIn)).autoRenew).toBe(true);
    await declare(optIn);
    await confirm(optIn, 100);
    const optInSub = (await orderFacts(optIn)).subscriptionId!;
    const r2 = await pool.query<{ auto_renew: boolean }>(
      `select auto_renew from metering.subscriptions where id = $1`,
      [optInSub],
    );
    expect(r2.rows[0]!.auto_renew).toBe(true);

    // 续费单（客户手动续，确认页关掉）→ 履约后订阅改回关，并留 auto_renew_off 历史
    const { order: renew } = await orderService.createOrder({
      tenantId,
      workspaceId: (
        await pool.query<{ workspace_id: string }>(
          `select workspace_id from metering.subscriptions where id = $1`,
          [optInSub],
        )
      ).rows[0]!.workspace_id,
      planVersionId,
      cycleUnit: "month",
      price: 100,
      createdBy: userId,
      intent: "renew",
      fromSubscriptionId: optInSub,
      itemName: "Arda Pro (e2e)",
      autoRenew: false,
    });
    await declare(renew.id);
    await confirm(renew.id, 100);
    const r3 = await pool.query<{ auto_renew: boolean }>(
      `select auto_renew from metering.subscriptions where id = $1`,
      [optInSub],
    );
    expect(r3.rows[0]!.auto_renew).toBe(false);
    const hist = await pool.query(
      `select 1 from metering.subscription_histories
        where subscription_id = $1 and change_type = 'auto_renew_off'`,
      [optInSub],
    );
    expect(hist.rows.length).toBe(1);
  }, 60_000);

  it("§8.20 客户通知（P2-g）：付款申报与履约各一条；退款四阶段各一条；重复履约不重复通知", async () => {
    const orderId = await mkOrder(300);
    await declare(orderId);
    await confirm(orderId, 300);
    const inbox = await pool.query<{
      template_code: string;
      link: string | null;
      read_at: Date | null;
    }>(
      `select template_code, link, read_at from support.inbox_messages
        where reference_type = 'order' and reference_id = $1 order by created_at`,
      [orderId],
    );
    expect(inbox.rows.map((r) => r.template_code)).toEqual([
      "order.payment_declared",
      "order.fulfilled",
    ]);
    for (const message of inbox.rows) {
      expect(message.link).toBe(`/subscribe/pay/${orderId}`);
      expect(message.read_at).toBeNull();
    }
    const mirrorQueue = new OperatorMirrorOutboxRepository(pool);
    const noticeWriter = new PgNoticeRepository(pool);
    while (
      (await mirrorQueue.deliverNext((notice, client) =>
        noticeWriter.createSystemNotice(notice, client),
      )) !== "empty"
    ) {
      // The isolated fixture contains only snapshots from this suite.
    }
    const operatorNotices = await pool.query(
      `select reference_id, target_planes from admin.operator_notices
        where reference_type = 'customer_event' and reference_id = any($1::text[])
        order by reference_id`,
      [
        [
          `order.fulfilled:order:${orderId}`,
          `order.payment_declared:order:${orderId}`,
        ],
      ],
    );
    expect(operatorNotices.rows).toEqual([
      {
        reference_id: `order.fulfilled:order:${orderId}`,
        target_planes: ["admin"],
      },
      {
        reference_id: `order.payment_declared:order:${orderId}`,
        target_planes: ["admin"],
      },
    ]);
    const logs = await pool.query<{
      template_code: string;
      channel: string;
      status: string;
      provider_message_id: string | null;
    }>(
      `select template_code, channel, status, provider_message_id from support.notification_logs
        where reference_type = 'order' and reference_id = $1 order by template_code, channel`,
      [orderId],
    );
    expect(logs.rows).toEqual([
      {
        template_code: "order.fulfilled",
        channel: "inapp",
        status: "delivered",
        provider_message_id: null,
      },
      {
        template_code: "order.fulfilled",
        channel: "sms",
        status: "sent",
        provider_message_id: "BIZ-e2e",
      },
      {
        template_code: "order.payment_declared",
        channel: "inapp",
        status: "delivered",
        provider_message_id: null,
      },
    ]);

    // 幂等履约（已 fulfilled 直接返回）不再通知
    await orderService.fulfill(orderId, { actorType: "system", actorId: null });
    const again = await pool.query(
      `select 1 from support.inbox_messages where reference_type = 'order' and reference_id = $1`,
      [orderId],
    );
    expect(again.rows.length).toBe(2);

    // Each refund stage has one receipt, including the actual transfer initiation.
    const req1 = await orderService.requestRefund(orderId, {
      userId,
      reason: "e2e notify",
    });
    const pending = (await orders.getOrder(req(CAPS_SETTLE), orderId))!;
    await orders.auditRefund(req(CAPS_SETTLE), orderId, {
      ...refundBody(pending),
      decision: "approved",
      remark: "e2e approve",
    });
    const transferring = await orderService.initiateRefundTransfer(
      req1.id,
      { channel: "alipay", reference: `E2E-${randomUUID()}` },
      { actorType: "operator", actorId: OPERATOR },
    );
    expect(transferring.refundStatus).toBe("processing");
    const refundDetail = (await orders.getOrder(req(CAPS_SETTLE), orderId))!;
    await orders.executeRefund(
      req(CAPS_SETTLE),
      orderId,
      refundBody(refundDetail),
    );
    const refundInbox = await pool.query<{ template_code: string }>(
      `select template_code from support.inbox_messages
        where reference_type = 'refund' and reference_id like $1 order by created_at`,
      [`${req1.id}:%`],
    );
    expect(refundInbox.rows.map((r) => r.template_code)).toEqual([
      "refund.requested",
      "refund.approved_original_channel",
      "refund.transfer_initiated",
      "refund.completed_original_channel",
    ]);
  }, 60_000);

  it("§8.21 公告推送（P2-h）：published 且到点的公告 → 目标租户 owner 站内一条；重跑不重复；meta.broadcast_at 打标", async () => {
    const ann = await pool.query<{ id: string }>(
      `insert into admin.announcements
         (announcement_type, severity, status, lang, title, content, cta_url, target_plans, target_tenant_types, publish_at, created_by)
       values ('maintenance', 'info', 'published', 'zh-CN', 'e2e 公告', '周六 02:00 升级。', 'https://vxture.com/status', '{}', '{}', now() - interval '1 minute', $1)
       returning id`,
      [OPERATOR],
    );
    const annId = ann.rows[0]!.id;
    const first = await broadcastAnnouncements(pool, customerNotifier);
    expect(first.announcements).toBeGreaterThanOrEqual(1);
    const inbox = await pool.query<{ title: string; link: string | null }>(
      `select title, link from support.inbox_messages
        where reference_type = 'announcement' and reference_id = $1 and account_id = $2`,
      [annId, userId],
    );
    expect(inbox.rows).toEqual([
      { title: "e2e 公告", link: "https://vxture.com/status" },
    ]);
    const meta = await pool.query<{ meta: { broadcast_at?: string } | null }>(
      `select meta from admin.announcements where id = $1`,
      [annId],
    );
    expect(meta.rows[0]!.meta?.broadcast_at).toBeTruthy();
    // 再跑：已打标，不再扫到；即使扫到，收件人级唯一键也挡住（本租户 owner 仍只有一条）
    const again = await broadcastAnnouncements(pool, customerNotifier);
    const stillOne = await pool.query(
      `select 1 from support.inbox_messages
        where reference_type = 'announcement' and reference_id = $1 and account_id = $2`,
      [annId, userId],
    );
    expect(stillOne.rows.length).toBe(1);
    expect(again.tenants).toBe(0);
  }, 60_000);

  it("§8.13 发券边界：超发 409、per_user_limit 409、门槛字段拒绝", async () => {
    const { batchId } = await mkVoucher("discount", {
      discount_type: "percent",
      value: 5,
    });
    // total_count=10, 1 already assigned → 10 more over-issues.
    await expect(
      commercial.assignVouchers(req(CAPS_PROMO), {
        idempotencyKey: randomUUID(),
        reason: "e2e assignment",
        batchId,
        count: 10,
        targetUserId: userId,
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    await expect(
      commercial.createVoucherBatch(req(CAPS_PROMO), {
        idempotencyKey: randomUUID(),
        reason: "e2e batch",
        kind: "discount",
        name: "e2e gated",
        effect: {
          discount_type: "percent",
          value: 10,
          applicable_plan_ids: ["x"],
        },
        totalCount: 1,
        validFrom: new Date().toISOString(),
        validUntil: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  }, 30_000);

  it("§8.14 台账封堵：在途订单腿 verify/reject 均 409 引导订单侧", async () => {
    const orderId = await mkOrder(700);
    await declare(orderId);
    const leg = await pool.query<{ id: string }>(
      `select p.id from billing.payments p
        join billing.invoices i on i.id = p.bill_id
        where i.order_id = $1 and p.pay_status = 'pending_verify'`,
      [orderId],
    );
    const legId = leg.rows[0]!.id;
    const ledgerCaps = [
      "commerce:payment.read",
      "commerce:payment.manage",
      "commerce:payment.settle",
    ];
    await expect(
      payments.verifyPayment(req(ledgerCaps), legId, { remark: "e2e" }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      payments.rejectPayment(req(ledgerCaps), legId, { remark: "e2e-reject" }),
    ).rejects.toBeInstanceOf(ConflictException);
  }, 30_000);

  describe("add-on orders and ledger collections", () => {
    const ledgerCaps = ["commerce:payment.settle", "commerce:payment.manage"];
    let consoleDb: Pool;
    let adminDb: Pool;
    let addons: AddonService;
    let addonOrders: AddonOrdersRouter;
    let ledger: PaymentsRouter;
    let ledgerApp: INestApplication;
    let settlementDb: Pool;
    let ledgerUrl: string;
    let capabilities = ledgerCaps;

    beforeAll(async () => {
      const config = { connectionString: DB, statement_timeout: 20000 };
      consoleDb = new Pool({ ...config, options: "-c role=svc_console_bff" });
      adminDb = new Pool({ ...config, options: "-c role=svc_admin_bff" });
      addons = new AddonService(new PgAddonRepository(consoleDb));
      addonOrders = new AddonOrdersRouter(
        new AddonService(new PgAddonRepository(adminDb)),
      );
      const url = new URL(DB);
      url.username = "svc_billing_settlement";
      url.password = "";
      vi.stubEnv("BILLING_SETTLEMENT_DATABASE_URL", url.href);

      @Module({
        controllers: [PaymentsRouter],
        providers: [
          { provide: ADMIN_BFF_RO_POOL, useValue: adminDb },
          { provide: ADMIN_BFF_RW_POOL, useValue: adminDb },
          billingSettlementPoolProvider,
          billingServiceProvider,
        ],
      })
      class LedgerTestModule {}

      ledgerApp = await NestFactory.create(LedgerTestModule, {
        logger: false,
        abortOnError: false,
      });
      ledgerApp.use(
        (request: Request, _response: Response, next: NextFunction) => {
          Object.assign(request, { user: { id: OPERATOR }, capabilities });
          next();
        },
      );
      await ledgerApp.listen(0, "127.0.0.1");
      ledgerUrl = await ledgerApp.getUrl();
      ledger = ledgerApp.get(PaymentsRouter);
      settlementDb = ledgerApp.get<Pool>(ADMIN_BILLING_SETTLEMENT_POOL);
    });

    afterAll(async () => {
      try {
        await ledgerApp?.close();
      } finally {
        vi.unstubAllEnvs();
        await Promise.all([
          consoleDb?.end(),
          adminDb?.end(),
          settlementDb?.end(),
        ]);
      }
    });

    async function createAddon() {
      const [pack] = await addons.listPacks();
      expect(pack).toBeDefined();
      const purchase = await addons.createOrder({
        tenantId,
        workspaceId: await mkWorkspace(),
        packCode: pack!.packCode,
        createdBy: userId,
      });
      expect(purchase.invoiceId).toBeTruthy();
      return { purchase, billId: purchase.invoiceId! };
    }

    async function assertSettled(purchaseId: string, paymentId?: string) {
      const result = await pool.query(
        `select p.id, p.pay_status, p.pay_source, i.bill_status, ap.status,
                t.id is not null and t.amount = p.paid_amount
                  and i.paid_amount = i.payable_amount as receipt_matches,
                (select count(*)::int from billing.transactions where bill_id = i.id) as receipts,
                (select count(*)::int from metering.quota_pools
                  where workspace_id = ap.workspace_id and pool_source = 'addon_purchase') as grants
           from metering.addon_purchases ap
           join billing.invoices i on i.id = ap.invoice_id
           join billing.payments p on p.bill_id = i.id
           join metering.quota_pools q on q.id = ap.quota_pool_id and q.workspace_id = ap.workspace_id
           left join billing.transactions t on t.id = p.transaction_id and t.bill_id = i.id
          where ap.id = $1`,
        [purchaseId],
      );
      expect(result.rows).toEqual([
        {
          id: paymentId ?? expect.any(String),
          pay_status: "paid",
          pay_source: "offline",
          bill_status: "paid",
          status: "completed",
          receipt_matches: true,
          receipts: 1,
          grants: 1,
        },
      ]);
    }

    it("creates a same-day invoice and settles an undeclared payment once under concurrent confirmation", async () => {
      const { purchase, billId } = await createAddon();
      const dates = await pool.query(
        `select cycle_start_date = current_date and cycle_end_date = current_date
                and bill_cycle = to_char(current_date, 'YYYYMM') as cycle_matches
           from billing.invoices where id = $1`,
        [billId],
      );
      expect(dates.rows).toEqual([{ cycle_matches: true }]);
      const confirm = () =>
        addonOrders.confirm(req(CAPS_SETTLE), purchase.id, {});
      const results = await Promise.all([confirm(), confirm()]);
      expect(results.map(({ settled }) => settled).sort()).toEqual([
        false,
        true,
      ]);
      expect((await confirm()).settled).toBe(false);
      await assertSettled(purchase.id);
    });

    it("blocks both ledger actions and settles the original add-on declaration", async () => {
      const { purchase, billId } = await createAddon();
      await addons.declarePayment({
        orderNo: purchase.orderNo,
        tenantId,
        payChannel: "bank",
        actorId: userId,
      });
      const payment = await pool.query<{ id: string }>(
        "select id from billing.payments where bill_id = $1",
        [billId],
      );
      const paymentId = payment.rows[0]!.id;
      await expect(
        ledger.verifyPayment(req(ledgerCaps), paymentId, {}),
      ).rejects.toBeInstanceOf(ConflictException);
      await expect(
        ledger.rejectPayment(req(ledgerCaps), paymentId, {}),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(
        (await addonOrders.confirm(req(CAPS_SETTLE), purchase.id, {})).settled,
      ).toBe(true);
      await assertSettled(purchase.id, paymentId);
    });

    it("leaves a conflicting declaration intact for reconciliation", async () => {
      const { purchase, billId } = await createAddon();
      await addons.declarePayment({
        orderNo: purchase.orderNo,
        tenantId,
        payChannel: "bank",
        actorId: userId,
      });
      await pool.query(
        "update billing.payments set total_amount = total_amount + 1 where bill_id = $1",
        [billId],
      );
      await expect(
        addonOrders.confirm(req(CAPS_SETTLE), purchase.id, {}),
      ).rejects.toBeInstanceOf(ConflictException);
      const facts = await pool.query(
        `select p.pay_status, p.transaction_id, p.total_amount = i.payable_amount + 1 as evidence_preserved,
                ap.status, ap.quota_pool_id,
                (select count(*)::int from billing.transactions where bill_id = i.id) as receipts
           from metering.addon_purchases ap
           join billing.invoices i on i.id = ap.invoice_id
           join billing.payments p on p.bill_id = i.id
          where ap.id = $1`,
        [purchase.id],
      );
      expect(facts.rows).toEqual([
        {
          pay_status: "pending_verify",
          transaction_id: null,
          evidence_preserved: true,
          status: "pending_payment",
          quota_pool_id: null,
          receipts: 0,
        },
      ]);
    });

    it("rejects an inconsistent invoice and rolls back collection if the quota insert fails", async () => {
      const { purchase, billId } = await createAddon();
      const confirm = () =>
        addonOrders.confirm(req(CAPS_SETTLE), purchase.id, {});
      await pool.query(
        "update billing.invoices set paid_amount = 1 where id = $1",
        [billId],
      );
      await expect(confirm()).rejects.toBeInstanceOf(ConflictException);
      await pool.query(
        "update billing.invoices set paid_amount = 0 where id = $1",
        [billId],
      );

      // Force the final domain write to fail after the payment and receipt writes.
      await pool.query(
        `alter table metering.quota_pools add constraint n02_addon_test_quota_rejection
           check (workspace_id <> ${escapeLiteral(purchase.workspaceId)}
                  or pool_source <> 'addon_purchase') not valid`,
      );
      try {
        await expect(confirm()).rejects.toMatchObject({ code: "23514" });
      } finally {
        await pool.query(
          "alter table metering.quota_pools drop constraint n02_addon_test_quota_rejection",
        );
      }
      const facts = await pool.query(
        `select ap.status, ap.quota_pool_id, i.bill_status, i.paid_amount::text,
                (select count(*)::int from billing.transactions where bill_id = i.id) as receipts,
                (select count(*)::int from billing.payments where bill_id = i.id) as payments
           from metering.addon_purchases ap join billing.invoices i on i.id = ap.invoice_id
          where ap.id = $1`,
        [purchase.id],
      );
      expect(facts.rows).toEqual([
        {
          status: "pending_payment",
          quota_pool_id: null,
          bill_status: "unpaid",
          paid_amount: "0.00",
          receipts: 0,
          payments: 0,
        },
      ]);
    });

    async function createIndependentInvoice() {
      const invoice = await pool.query<{ id: string }>(
        `insert into billing.invoices (
           tenant_id, bill_no, bill_cycle, cycle_start_date, cycle_end_date,
           total_amount, payable_amount, paid_amount, currency, bill_status, bill_type, created_by_type
         ) values ($1, $2, to_char(current_date, 'YYYYMM'), current_date, current_date,
                   15, 15, 0, 'CNY', 'unpaid', 'one_off', 'system') returning id`,
        [tenantId, `INV-${randomUUID()}`],
      );
      const invoiceId = invoice.rows[0]!.id;
      async function addPayment(amount: number) {
        const payment = await pool.query<{ id: string }>(
          `insert into billing.payments (tenant_id, bill_id, pay_order_no, pay_source, total_amount, pay_status)
           values ($1, $2, $3, 'offline', $4, 'pending_verify') returning id`,
          [tenantId, invoiceId, `PAY-${randomUUID()}`, amount],
        );
        return payment.rows[0]!.id;
      }
      return { invoiceId, addPayment };
    }

    it("confirms an invoice over HTTP with the dedicated role and enforces route capabilities", async () => {
      expect(
        (await settlementDb.query("select current_user,session_user")).rows,
      ).toEqual([
        {
          current_user: "svc_billing_settlement",
          session_user: "svc_billing_settlement",
        },
      ]);
      await expect(
        settlementDb.query(
          "update billing.orders set status=status where false",
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        settlementDb.query("delete from billing.transactions where false"),
      ).rejects.toMatchObject({ code: "42501" });

      const { addPayment } = await createIndependentInvoice();
      const paymentId = await addPayment(15);
      const verify = () =>
        fetch(`${ledgerUrl}/api/payments/${paymentId}/verify`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });

      capabilities = [];
      try {
        expect((await verify()).status).toBe(403);
      } finally {
        capabilities = ledgerCaps;
      }
      const response = await verify();
      expect(response.status).toBe(201);
      await expect(response.json()).resolves.toMatchObject({
        id: paymentId,
        paymentStatus: "paid",
        billPaidAmount: 15,
        transactionId: expect.any(String),
      });
    });

    it("reconciles partial, exact and excess receipts across an independent invoice", async () => {
      const { invoiceId, addPayment } = await createIndependentInvoice();
      async function states() {
        const rows = await ledger.listPayments(req(ledgerCaps));
        return Object.fromEntries(
          rows
            .filter((row) => row.billId === invoiceId)
            .map((row) => [row.id, row.reconciliationStatus]),
        );
      }

      const first = await addPayment(5);
      const second = await addPayment(10);
      const excess = await addPayment(1);
      const partial = await ledger.verifyPayment(req(ledgerCaps), first, {});
      expect(partial).toMatchObject({
        paymentStatus: "paid",
        billPaidAmount: 5,
        reconciliationStatus: "partial",
        transactionId: expect.any(String),
      });
      expect(await states()).toEqual({
        [first]: "partial",
        [second]: "pending_verify",
        [excess]: "pending_verify",
      });

      const exact = await ledger.verifyPayment(req(ledgerCaps), second, {});
      expect(exact).toMatchObject({
        billPaidAmount: 15,
        reconciliationStatus: "normal",
      });
      expect(await states()).toEqual({
        [first]: "normal",
        [second]: "normal",
        [excess]: "pending_verify",
      });

      const overpaid = await ledger.verifyPayment(req(ledgerCaps), excess, {});
      expect(overpaid).toMatchObject({
        billPaidAmount: 16,
        reconciliationStatus: "overpaid",
      });
      expect(await states()).toEqual({
        [first]: "overpaid",
        [second]: "overpaid",
        [excess]: "overpaid",
      });
    });

    it("records one receipt on concurrent verification and rejects a separate payment without moving money", async () => {
      const { invoiceId, addPayment } = await createIndependentInvoice();
      const settledId = await addPayment(5);
      const rejectedId = await addPayment(10);
      const verify = () => ledger.verifyPayment(req(ledgerCaps), settledId, {});
      const results = await Promise.allSettled([verify(), verify()]);
      expect(
        results.filter((item) => item.status === "fulfilled"),
      ).toHaveLength(1);
      const duplicate = results.find((item) => item.status === "rejected");
      expect(duplicate?.reason).toBeInstanceOf(BadRequestException);

      await expect(
        ledger.rejectPayment(req(ledgerCaps), rejectedId, {
          remark: "  bank mismatch  ",
        }),
      ).resolves.toMatchObject({ paymentStatus: "failed" });

      const facts = await pool.query(
        `select i.bill_status, i.paid_amount::text,
                p.actor_type, p.actor_id, p.operate_remark, p.closed_at is not null as closed,
                p.transaction_id, (select count(*)::int from billing.transactions where bill_id = i.id) as receipts
           from billing.invoices i join billing.payments p on p.bill_id = i.id
          where i.id = $1 and p.id = $2`,
        [invoiceId, rejectedId],
      );
      expect(facts.rows).toEqual([
        {
          bill_status: "partial",
          paid_amount: "5.00",
          actor_type: "operator",
          actor_id: OPERATOR,
          operate_remark: "bank mismatch",
          closed: true,
          transaction_id: null,
          receipts: 1,
        },
      ]);
    });

    it("rolls back the receipt and payment when posting the invoice fails, then can retry", async () => {
      const { invoiceId, addPayment } = await createIndependentInvoice();
      const paymentId = await addPayment(15);
      const verify = () => ledger.verifyPayment(req(ledgerCaps), paymentId, {});
      await pool.query(
        `alter table billing.invoices add constraint n08_ledger_test_invoice_posting
           check (id <> ${escapeLiteral(invoiceId)} or paid_amount = 0) not valid`,
      );
      try {
        await expect(verify()).rejects.toMatchObject({ code: "23514" });
      } finally {
        await pool.query(
          "alter table billing.invoices drop constraint n08_ledger_test_invoice_posting",
        );
      }

      const facts = await pool.query(
        `select i.bill_status, i.paid_amount::text, p.pay_status, p.transaction_id,
                (select count(*)::int from billing.transactions where bill_id = i.id) as receipts
           from billing.invoices i join billing.payments p on p.bill_id = i.id
          where i.id = $1 and p.id = $2`,
        [invoiceId, paymentId],
      );
      expect(facts.rows).toEqual([
        {
          bill_status: "unpaid",
          paid_amount: "0.00",
          pay_status: "pending_verify",
          transaction_id: null,
          receipts: 0,
        },
      ]);
      await expect(verify()).resolves.toMatchObject({
        paymentStatus: "paid",
        billPaidAmount: 15,
        transactionId: expect.any(String),
      });
    });
  });

  it("§8.15 自动续费（¥0）：到期前 lead 窗口内系统开单、结清、履约，到期日顺延一个周期", async () => {
    const freePv = await pool.query<{ id: string }>(
      `select pv.id from product.plan_versions pv
         join product.plans pl on pl.current_version_id = pv.id
        where pl.plan_code = 'arda-free' limit 1`,
    );
    const freeVersion = freePv.rows[0]?.id;
    if (!freeVersion) throw new Error("Isolated free tier fixture missing");
    const ws = await mkWorkspace();
    const free = await orderService.createOrder({
      tenantId,
      workspaceId: ws,
      planVersionId: freeVersion,
      cycleUnit: "month",
      price: 0,
      createdBy: userId,
      intent: "new",
      itemName: "Arda Free (e2e auto-renew)",
    });
    await orderService.declarePayment({
      orderId: free.order.id,
      tenantId,
      userId,
      payChannel: "alipay",
    });
    const subId = (await orderFacts(free.order.id)).subscriptionId!;
    // 把到期日拉到 1 天后（lead 7 天内），保证 auto_renew 开
    const soon = new Date(Date.now() + 86_400_000);
    await pool.query(
      `update metering.subscriptions set end_at = $2, auto_renew = true where id = $1`,
      [subId, soon],
    );
    const pass = await orderService.runAutoRenewalPass({
      leadDays: 7,
      graceDays: 3,
    });
    expect(pass.fulfilled).toBeGreaterThanOrEqual(1);

    const after = await pool.query<{
      end_at: Date;
      status: string;
      current_order_id: string | null;
    }>(
      `select end_at, status, current_order_id from metering.subscriptions where id = $1`,
      [subId],
    );
    // 顺延：新 end ≈ 旧 end + 1 month（以旧 end 为基，不是 now）
    expect(after.rows[0]!.status).toBe("active");
    expect(after.rows[0]!.end_at.getTime()).toBeGreaterThan(
      soon.getTime() + 27 * 86_400_000,
    );
    const renewOrder = await pool.query<{
      status: string;
      intent: string;
      created_by_type: string;
    }>(
      `select status, intent, created_by_type from billing.orders where id = $1`,
      [after.rows[0]!.current_order_id],
    );
    expect(renewOrder.rows[0]).toEqual({
      status: "fulfilled",
      intent: "renew",
      created_by_type: "system",
    });

    // 幂等：同一 lead 窗口内再跑不重复开单
    const again = await orderService.runAutoRenewalPass({
      leadDays: 7,
      graceDays: 3,
    });
    const dup = await pool.query(
      `select 1 from billing.orders where from_subscription_id = $1 and intent = 'renew'`,
      [subId],
    );
    expect(dup.rows.length).toBe(1);
    expect(again.created).toBe(0);
  }, 30_000);

  it("§8.16 付费到期：续订单挂待付款、到期扫描翻 expired、付款履约复活", async () => {
    const orderId = await mkOrder(1200);
    await declare(orderId);
    await confirm(orderId, 1200);
    const subId = (await orderFacts(orderId)).subscriptionId!;
    // 到期不续（auto_renew 关）：到期扫描翻 expired，权益按 DEACTIVATED 走钩子
    await pool.query(
      `update metering.subscriptions set end_at = now() - interval '1 hour', auto_renew = false
        where id = $1`,
      [subId],
    );
    const expired = await subscriptionsService.sweepExpiredSubscriptions(500);
    expect(expired).toBeGreaterThanOrEqual(1);
    const st = await pool.query<{ status: string }>(
      `select status from metering.subscriptions where id = $1`,
      [subId],
    );
    expect(st.rows[0]!.status).toBe("expired");

    // 过期后客户手动续订同档 → 付款履约 = 复活（从 now 起算一个周期）
    const renew = await orderService.createOrder({
      tenantId,
      workspaceId: (
        await pool.query<{ workspace_id: string }>(
          `select workspace_id from metering.subscriptions where id = $1`,
          [subId],
        )
      ).rows[0]!.workspace_id,
      planVersionId,
      cycleUnit: "month",
      price: 1200,
      createdBy: userId,
      intent: "renew",
      fromSubscriptionId: subId,
      itemName: "Arda Pro (e2e renew)",
    });
    await orderService.declarePayment({
      orderId: renew.order.id,
      tenantId,
      userId,
      payChannel: "alipay",
    });
    await orders.confirmOfflinePayment(
      req(CAPS_SETTLE),
      renew.order.id,
      CONFIRM(1200),
    );
    const revived = await pool.query<{
      status: string;
      end_at: Date;
      current_order_id: string | null;
    }>(
      `select status, end_at, current_order_id from metering.subscriptions where id = $1`,
      [subId],
    );
    expect(revived.rows[0]!.status).toBe("active");
    expect(revived.rows[0]!.end_at.getTime()).toBeGreaterThan(
      Date.now() + 27 * 86_400_000,
    );
    expect(revived.rows[0]!.current_order_id).toBe(renew.order.id);
    // 到期扫描不会把刚复活的行再扫掉
    await subscriptionsService.sweepExpiredSubscriptions(500);
    const still = await pool.query<{ status: string }>(
      `select status from metering.subscriptions where id = $1`,
      [subId],
    );
    expect(still.rows[0]!.status).toBe("active");
  }, 30_000);
});
