import { describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { ConflictException, NotFoundException } from "@nestjs/common";
import { OrderService, composeAutoRenewNotice } from "./order.service";
import type { OrderRecord, RefundRecordView } from "../types/order.types";
import type {
  ProrationBasis,
  RefundBasis,
} from "../repository/pg-order.repository";
import type { CustomerNotifyInput } from "./customer-notifier";

// product_330 P1-b2 — order orchestration over the order entity. The repo and
// SubscriptionService are mocked: what is asserted is the dispatch/guard logic
// (intent → which subscription primitive, which terms mode, which fallbacks).

const WS = "ws-1";
const PV_FREE = "pv-free";
const PV_PRO = "pv-pro";
/** 同一个套餐的下一版——续订跨版本那一组用它。 */
const PV_PRO_V2 = "pv-pro-v2";
/** 降档那一组用它（starter 在 free 之上、pro 之下）。 */
const PV_STARTER = "pv-starter";

/** PV 常量 → 档位。桩用它回 fromTier/toTier；未登记的按 null（=不可比）。 */
function tierOf(pv: string): string | null {
  if (pv === PV_FREE) return "free";
  if (pv === PV_STARTER) return "starter";
  if (pv === PV_PRO || pv === PV_PRO_V2) return "pro";
  return null;
}

function order(over: Partial<OrderRecord> = {}): OrderRecord {
  return {
    id: "ord-1",
    orderNo: "ORD-202609-AAAAAAAAAA",
    tenantId: "t-1",
    workspaceId: WS,
    productId: "prod-1",
    planVersionId: PV_PRO,
    intent: "new",
    cycleUnit: "month",
    cycleCount: 1,
    fromSubscriptionId: null,
    subscriptionId: null,
    listAmount: "100.00",
    creditAmount: "0.00",
    payableAmount: "100.00",
    leftoverAmount: "0.00",
    currency: "CNY",
    proration: null,
    status: "paid",
    paymentTtlMinutes: 30,
    autoRenew: false,
    declaredAt: null,
    paidAt: new Date(),
    fulfilledAt: null,
    closedAt: null,
    closeReason: null,
    createdByType: "customer",
    createdById: "u-1",
    operatorRemark: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  };
}

function sub(over: Record<string, unknown> = {}) {
  return {
    id: "sub-1",
    tenantId: "t-1",
    workspaceId: WS,
    planVersionId: PV_FREE,
    status: "active",
    endAt: null,
    autoRenew: false,
    ...over,
  };
}

function refundView(over: Partial<RefundRecordView> = {}): RefundRecordView {
  return {
    id: "rfd-1",
    refundNo: "RFD-202609-AAAAAAAAAA",
    orderId: "ord-1",
    amount: "100.00",
    currency: "CNY",
    reason: null,
    auditStatus: "pending",
    auditRemark: null,
    refundStatus: "pending",
    requestedAt: new Date(),
    auditedAt: null,
    refundedAt: null,
    transferChannel: null,
    transferReference: null,
    transferInitiatedAt: null,
    transferInitiatedBy: null,
    transferDate: null,
    transferAttempt: 0,
    payoutAccountId: null,
    payoutAccountLabel: null,
    recipient: null,
    ...over,
  };
}

/** 已发起过一次银行转账的退款单（processing）。 */
function transferringView(over: Partial<RefundRecordView> = {}) {
  return refundView({
    auditStatus: "approved",
    refundStatus: "processing",
    transferChannel: "bank_transfer",
    transferReference: "BANK-REF-1",
    transferInitiatedAt: new Date(),
    transferInitiatedBy: "op",
    transferDate: "2026-12-01",
    transferAttempt: 1,
    recipient: {
      accountName: "张三",
      bankName: "中国银行",
      bankAccount: "6222021234567891234",
    },
    ...over,
  });
}

function build(orderRow: OrderRecord, fromSub: Record<string, unknown> | null) {
  const transaction = {
    query: vi.fn(),
    release: vi.fn(),
  } as unknown as PoolClient;
  const boundaries: string[] = [];
  const orders = {
    withOrderTx: vi.fn(
      async <T>(
        _id: string,
        fn: (ctx: {
          client: PoolClient;
          order: OrderRecord;
          invoice: null;
        }) => Promise<T>,
      ): Promise<T> => {
        boundaries.push("begin");
        try {
          const value = await fn({
            client: transaction,
            order: orderRow,
            invoice: null,
          });
          boundaries.push("commit");
          return value;
        } catch (error) {
          boundaries.push("rollback");
          throw error;
        }
      },
    ),
    lockFulfillmentWorkspace: vi.fn(async () => undefined),
    getById: vi.fn(async () => orderRow),
    getSettledPaymentAmount: vi.fn(
      async (_orderId: string) => orderRow.payableAmount,
    ),
    createOrder: vi.fn(async () => ({
      order: orderRow,
      invoiceId: "inv-1",
      billNo: "INV-1",
    })),
    assertNoOtherSubscription: vi.fn(async (): Promise<void> => undefined),
    findOpenOrderForProduct: vi.fn(async () => null),
    applySubscriptionTerms: vi.fn(async () => undefined),
    markFulfilled: vi.fn(async () => true),
    cancelOrder: vi.fn(async () => ({ ...orderRow, status: "cancelled" })),
    restoreOrder: vi.fn(async () => orderRow),
    getProrationBasis: vi.fn(
      async (_id: string): Promise<ProrationBasis> => ({
        paidAmount: 100,
        startAt: new Date(Date.now() - 15 * 86_400_000),
        endAt: new Date(Date.now() + 15 * 86_400_000),
        consumableShare: null,
        usageRemainingRatio: 0.8,
      }),
    ),
    /* 展示数据:通知的 build 会问它要产品名 / 套餐名。放进这里而不是事后赋值——
       事后赋值不进桩对象的类型,type-check 会红(CI 抓到过)。 */
    getPlanDisplay: vi.fn(async () => ({
      productName: "Arda",
      planName: "Pro",
    })),
    /* 续订/升级的判据来源（2026-09-22 起按**套餐**判，不按版本）。默认答「同一个
       套餐、目标就是当前在售版」——各用例按需覆写。 */
    resolveRenewTarget: vi.fn(async (fromId: string, toId: string) => ({
      sameProduct: true,
      samePlan: fromId === toId || (fromId === PV_PRO && toId === PV_PRO_V2),
      toIsCurrent: true,
      toPlanStatus: "active",
      toPlanCode: "arda-pro",
      /* 档位由 PV 常量推出来（2026-09-24 起 upgrade 判方向，桩不给档位的话连
         合法的升级都会被判成「不可比」）。 */
      fromTier: tierOf(fromId),
      toTier: tierOf(toId),
    })),
    grantLeftoverToPrepaid: vi.fn(async () => true),
    getRefundPolicy: vi.fn(async () => ({
      windowHours: 24,
      maxUsageRatio: 0.1,
    })),
    getRefundBasis: vi.fn(
      async (_id: string): Promise<RefundBasis> => ({
        earlierFulfilledCount: 0,
        usageRatio: 0.02,
        /* α：与升级折抵同一个来源。桩给 0.5（默认值），于是折算退能被算出来——
           不给的话折算那一半在测试里根本跑不到。 */
        consumableShare: 0.5,
        payRecordId: "pay-1",
        payChannel: "bank",
        invoiceId: "inv-1",
        existingRefundId: null,
      }),
    ),
    /* 退订结算要先按订阅找到它的当前订单（2026-09-25）。默认有单——没单那一支单独覆写。 */
    recordCancellationSettlement: vi.fn(async () => undefined),
    listCancellationSettlements: vi.fn(async (): Promise<string[]> => []),
    withCancellationSettlement: vi.fn(),
    finishCancellationSettlement: vi.fn(async () => undefined),
    recordCancellationNoticeAttempt: vi.fn(async () => undefined),
    deferCancellationSettlement: vi.fn(async () => undefined),
    getRefundByOrder: vi.fn(async (): Promise<RefundRecordView | null> => null),
    isCurrentSubscriptionOrder: vi.fn(async () => true),
    findRefundRecoveryOrders: vi.fn(async () => []),
    getRefundById: vi.fn(async (): Promise<RefundRecordView | null> => null),
    createRefundRequest: vi.fn(async () => refundView()),
    auditRefund: vi.fn(async () => refundView({ auditStatus: "approved" })),
    isBalancePaidOrder: vi.fn(async () => false),
    executeRefund: vi.fn(async () => ({
      refund: refundView({ auditStatus: "approved", refundStatus: "success" }),
      order: { ...orderRow, status: "refunded" },
    })),
    markRefundFailed: vi.fn(async () =>
      refundView({ auditStatus: "approved", refundStatus: "failed" }),
    ),
    markRefundTransferInitiated: vi.fn(async () => transferringView()),
    findExpiredIds: vi.fn(
      async (_ttl: number, _limit: number): Promise<string[]> => [],
    ),
    findHungPaidIds: vi.fn(
      async (_age: number, _limit: number): Promise<string[]> => [],
    ),
    getFulfillmentRetryAttemptsTx: vi.fn(
      async (): Promise<number | null> => null,
    ),
    insertEventTx: vi.fn(async () => undefined),
  };
  const subscriptions = {
    getSubscription: vi.fn(async (id: string) => {
      if (fromSub && id === fromSub.id) return fromSub;
      if (id === "sub-orphan") return sub({ id, planVersionId: PV_PRO });
      if (id === "sub-new")
        return sub({ id: "sub-new", planVersionId: PV_PRO });
      throw new NotFoundException(`订阅 ${id} 不存在`);
    }),
    assertTierAvailable: vi.fn(
      async (_ws: string, _pv: string): Promise<void> => undefined,
    ),
    createSubscription: vi.fn(async (_input: Record<string, unknown>) =>
      sub({ id: "sub-new", planVersionId: PV_PRO }),
    ),
    // 缺省「没有孤儿订阅」= 正常首次履约，走建订阅那条路（2026-09-07 事故后加的
    // 幂等分支；要验认领路径的用例自己 mockResolvedValueOnce 一条订阅）。
    findUnclaimedLiveForProduct: vi.fn(
      async (
        _ws: string,
        _pv: string,
      ): Promise<ReturnType<typeof sub> | null> => null,
    ),
    upgradeSubscription: vi.fn(
      async (_id: string, _pv: string, _actor?: string, _remark?: string) =>
        sub({ planVersionId: PV_PRO }),
    ),
    updateSubscription: vi.fn(
      async (_id: string, _input: Record<string, unknown>) => sub(),
    ),
    setAutoRenew: vi.fn(
      async (_id: string, enabled: boolean, _p: Record<string, unknown>) =>
        sub({ autoRenew: enabled }),
    ),
    notifyOrderTermsChanged: vi.fn(async () => undefined),
  };
  const service = new OrderService(
    orders as never,
    {} as never,
    subscriptions as never,
    {} as never,
  );
  return { service, orders, subscriptions, transaction, boundaries };
}

describe("OrderService.createOrder guards", () => {
  it("new: checks tier availability, never needs a source subscription", async () => {
    const { service, orders, subscriptions } = build(
      order({ status: "pending_payment" }),
      null,
    );
    await service.createOrder({
      tenantId: "t-1",
      workspaceId: WS,
      planVersionId: PV_PRO,
      cycleUnit: "month",
      price: 100,
      createdBy: "u-1",
      intent: "new",
      itemName: "Pro",
    });
    expect(subscriptions.assertTierAvailable).toHaveBeenCalledWith(WS, PV_PRO);
    expect(orders.createOrder).toHaveBeenCalledTimes(1);
  });

  it("new: refuses a duplicate before persisting an order", async () => {
    const { service, orders } = build(order(), null);
    orders.assertNoOtherSubscription.mockRejectedValueOnce(
      new ConflictException({ code: "SUBSCRIPTION_ALREADY_EXISTS" }),
    );
    await expect(
      service.createOrder({
        tenantId: "t-1",
        workspaceId: WS,
        planVersionId: PV_PRO,
        cycleUnit: "year",
        price: 1,
        createdBy: "u-1",
        intent: "new",
        itemName: "Pro",
      }),
    ).rejects.toMatchObject({
      response: { code: "SUBSCRIPTION_ALREADY_EXISTS" },
    });
    expect(orders.createOrder).not.toHaveBeenCalled();
  });

  it.each(["renew", "upgrade"] as const)(
    "%s rejects a source subscription for another product",
    async (intent) => {
      const { service, orders } = build(
        order(),
        sub({ planVersionId: PV_FREE }),
      );
      orders.resolveRenewTarget.mockResolvedValueOnce({
        sameProduct: false,
        samePlan: false,
        toIsCurrent: true,
        toPlanStatus: "active",
        toPlanCode: "other-pro",
        fromTier: "free",
        toTier: "pro",
      });
      await expect(
        service.createOrder({
          tenantId: "t-1",
          workspaceId: WS,
          planVersionId: PV_PRO,
          cycleUnit: "year",
          price: 1,
          createdBy: "u-1",
          intent,
          itemName: "Pro",
          fromSubscriptionId: "sub-1",
        }),
      ).rejects.toMatchObject({ response: { code: "PLAN_PRODUCT_MISMATCH" } });
      expect(orders.createOrder).not.toHaveBeenCalled();
    },
  );

  it.each(["expiring", "overdue"])(
    "%s subscriptions can upgrade without opening a second subscription",
    async (status) => {
      const { service, orders } = build(
        order(),
        sub({ planVersionId: PV_FREE, status }),
      );
      await service.createOrder({
        tenantId: "t-1",
        workspaceId: WS,
        planVersionId: PV_PRO,
        cycleUnit: "year",
        price: 1,
        createdBy: "u-1",
        intent: "upgrade",
        itemName: "Pro",
        fromSubscriptionId: "sub-1",
      });
      expect(orders.assertNoOtherSubscription).toHaveBeenCalledWith(
        WS,
        PV_PRO,
        "sub-1",
        undefined,
      );
      expect(orders.createOrder).toHaveBeenCalledOnce();
    },
  );

  it("upgrade: 409 当目标是同一个套餐（换档才叫升级，延期用续订）", async () => {
    const { service } = build(order(), sub({ planVersionId: PV_PRO }));
    await expect(
      service.createOrder({
        tenantId: "t-1",
        workspaceId: WS,
        planVersionId: PV_PRO,
        cycleUnit: "month",
        price: 100,
        createdBy: "u-1",
        intent: "upgrade",
        fromSubscriptionId: "sub-1",
        itemName: "Pro",
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it("upgrade: 409 when the source subscription is not live", async () => {
    const { service } = build(order(), sub({ status: "expired" }));
    await expect(
      service.createOrder({
        tenantId: "t-1",
        workspaceId: WS,
        planVersionId: PV_PRO,
        cycleUnit: "month",
        price: 100,
        createdBy: "u-1",
        intent: "upgrade",
        fromSubscriptionId: "sub-1",
        itemName: "Pro",
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  /*
   * 降档不允许（owner 2026-09-24）。这一组是 ORD-202609-63E0E32517 的回归：
   * 生产上一张 0 元 Free 单被当作「升级」，就地把付费 Starter 订阅改写成 Free、
   * 周期重置，`cashDue=0` 即时结清，全程零报错。
   */
  it("upgrade: 409 NOT_AN_UPGRADE —— starter → free 是降档（本次事故的正路径）", async () => {
    const { service, orders } = build(
      order(),
      sub({ planVersionId: PV_STARTER, status: "active" }),
    );
    await expect(
      service.createOrder({
        tenantId: "t-1",
        workspaceId: WS,
        planVersionId: PV_FREE,
        cycleUnit: "month",
        price: 0,
        createdBy: "u-1",
        intent: "upgrade",
        fromSubscriptionId: "sub-1",
        itemName: "Free",
      }),
    ).rejects.toMatchObject({
      response: { code: "NOT_AN_UPGRADE" },
    });
    /* 拒了就不能落单——否则客户在订单列表里看到一张自己没法处理的单。 */
    expect(orders.createOrder).not.toHaveBeenCalled();
  });

  it("upgrade: 409 —— pro → starter 同样是降档（不是只挡 free）", async () => {
    const { service } = build(
      order(),
      sub({ planVersionId: PV_PRO, status: "active" }),
    );
    await expect(
      service.createOrder({
        tenantId: "t-1",
        workspaceId: WS,
        planVersionId: PV_STARTER,
        cycleUnit: "month",
        price: 1,
        createdBy: "u-1",
        intent: "upgrade",
        fromSubscriptionId: "sub-1",
        itemName: "Starter",
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it("upgrade: free → pro 照旧放行（别把这道门装成墙）", async () => {
    const { service, orders } = build(
      order(),
      sub({ planVersionId: PV_FREE, status: "active" }),
    );
    await service.createOrder({
      tenantId: "t-1",
      workspaceId: WS,
      planVersionId: PV_PRO,
      cycleUnit: "month",
      price: 100,
      createdBy: "u-1",
      intent: "upgrade",
      fromSubscriptionId: "sub-1",
      itemName: "Pro",
    });
    expect(orders.createOrder).toHaveBeenCalled();
  });

  it("upgrade: 档位比不出高低时拒（TIER_NOT_COMPARABLE，fail closed）", async () => {
    const { service, orders } = build(
      order(),
      sub({ planVersionId: "pv-unknown", status: "active" }),
    );
    await expect(
      service.createOrder({
        tenantId: "t-1",
        workspaceId: WS,
        planVersionId: PV_PRO,
        cycleUnit: "month",
        price: 100,
        createdBy: "u-1",
        intent: "upgrade",
        fromSubscriptionId: "sub-1",
        itemName: "Pro",
      }),
    ).rejects.toMatchObject({
      response: { code: "TIER_NOT_COMPARABLE" },
    });
    expect(orders.createOrder).not.toHaveBeenCalled();
  });

  it("renew: 409 on a plan mismatch (renew is same-plan; switching tiers is an upgrade)", async () => {
    const { service } = build(order(), sub({ planVersionId: PV_FREE }));
    await expect(
      service.createOrder({
        tenantId: "t-1",
        workspaceId: WS,
        planVersionId: PV_PRO,
        cycleUnit: "month",
        price: 100,
        createdBy: "u-1",
        intent: "renew",
        fromSubscriptionId: "sub-1",
        itemName: "Pro",
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  /*
   * 续订跨版本（owner 2026-09-22）。
   *
   * 套餐一旦发布新版本，阶梯送的就是新版本 id。此前判据按 `planVersionId` 比，于是
   * 同一档的老客户想续期被判成升级——周期从现在重置、走折抵报价、订阅被重钉到新版，
   * 界面还写「升级」，全程不报错。现在判据按**套餐**比。
   *
   * 而跨版本要客户确认过差异才放行：客户要有知情权与决策权（尤其价格增减、配额增减）。
   * 这道闸门同时是**自动续订的护栏**——自动续费引擎送不出这个确认，于是天然跨不了版本。
   */
  function renewInput(over: Record<string, unknown> = {}) {
    return {
      tenantId: "t-1",
      workspaceId: WS,
      planVersionId: PV_PRO_V2,
      cycleUnit: "month",
      price: 100,
      createdBy: "u-1",
      intent: "renew" as const,
      fromSubscriptionId: "sub-1",
      itemName: "Pro",
      ...over,
    };
  }

  it("续订跨版本：带上确认 → 放行", async () => {
    const { service, orders } = build(
      order({ intent: "renew" }),
      sub({ planVersionId: PV_PRO }),
    );
    await service.createOrder(renewInput({ acceptVersionChangeFrom: PV_PRO }));
    expect(orders.createOrder).toHaveBeenCalledTimes(1);
  });

  it("续订跨版本：没带确认 → 409 VERSION_CHANGE_NOT_ACKNOWLEDGED，且不落单", async () => {
    const { service, orders } = build(
      order({ intent: "renew" }),
      sub({ planVersionId: PV_PRO }),
    );
    const err = await service
      .createOrder(renewInput())
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      code: "VERSION_CHANGE_NOT_ACKNOWLEDGED",
    });
    expect(orders.createOrder).not.toHaveBeenCalled();
  });

  it("续订跨版本：确认的是**别的**版本 → 仍然拒（期间又发版，旧确认失效）", async () => {
    const { service, orders } = build(
      order({ intent: "renew" }),
      sub({ planVersionId: PV_PRO }),
    );
    const err = await service
      .createOrder(renewInput({ acceptVersionChangeFrom: "pv-stale" }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(orders.createOrder).not.toHaveBeenCalled();
  });

  it("续订不跨版本：不需要确认（别给正常续订平白加一道门）", async () => {
    const { service, orders } = build(
      order({ intent: "renew" }),
      sub({ planVersionId: PV_PRO }),
    );
    await service.createOrder(renewInput({ planVersionId: PV_PRO }));
    expect(orders.createOrder).toHaveBeenCalledTimes(1);
  });

  it("续订到已退役的套餐 → 409 PLAN_RETIRED（服务到本周期为止，不再续）", async () => {
    const { service, orders } = build(
      order({ intent: "renew" }),
      sub({ planVersionId: PV_PRO }),
    );
    orders.resolveRenewTarget.mockResolvedValueOnce({
      sameProduct: true,
      samePlan: true,
      toIsCurrent: true,
      toPlanStatus: "deprecated",
      toPlanCode: "arda-pro",
      fromTier: "pro",
      toTier: "pro",
    });
    const err = await service
      .createOrder(renewInput({ planVersionId: PV_PRO }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      code: "PLAN_RETIRED",
    });
    expect(orders.createOrder).not.toHaveBeenCalled();
  });

  it("续订到陈旧版本（不是当前在售版）→ 409", async () => {
    const { service, orders } = build(
      order({ intent: "renew" }),
      sub({ planVersionId: PV_PRO }),
    );
    orders.resolveRenewTarget.mockResolvedValueOnce({
      sameProduct: true,
      samePlan: true,
      toIsCurrent: false,
      toPlanStatus: "active",
      toPlanCode: "arda-pro",
      fromTier: "pro",
      toTier: "pro",
    });
    await expect(
      service.createOrder(renewInput({ planVersionId: PV_PRO })),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(orders.createOrder).not.toHaveBeenCalled();
  });

  it("renew: an expired same-plan subscription is renewable (revival path)", async () => {
    const { service, orders } = build(
      order({ intent: "renew" }),
      sub({ planVersionId: PV_PRO, status: "expired" }),
    );
    await service.createOrder({
      tenantId: "t-1",
      workspaceId: WS,
      planVersionId: PV_PRO,
      cycleUnit: "month",
      price: 100,
      createdBy: "u-1",
      intent: "renew",
      fromSubscriptionId: "sub-1",
      itemName: "Pro",
    });
    expect(orders.createOrder).toHaveBeenCalledTimes(1);
  });
});

describe("OrderService upgrade proration (P2-a)", () => {
  /*
   * 退订之后的钱与消息（owner 2026-09-25：「站在客户视角，退订就是退款」）。
   * 三条分支各一条——它们对客户是三件不同的事，混在一起就等于什么都没说清。
   * 当前策略：24 小时内全额退、超过不退。
   */
  it("settles with the original cancellation time and usage after the window elapsed", async () => {
    const now = Date.now();
    const {
      service,
      orders,
      transaction: client,
    } = build(
      order({
        status: "fulfilled",
        subscriptionId: "sub-1",
        fulfilledAt: new Date(now - 30 * 3_600_000),
      }),
      sub(),
    );
    const refund = refundView();
    const notifier = { notify: vi.fn(async () => undefined) };
    service.setCustomerNotifier(notifier);
    orders.getRefundById.mockResolvedValue(refund);
    orders.listCancellationSettlements.mockResolvedValue(["sub-1"]);
    vi.mocked(client.query).mockResolvedValue({
      rows: [{ valid: true }],
    } as never);
    orders.withCancellationSettlement.mockImplementation(
      async (
        _id: string,
        work: (
          intent: Record<string, unknown>,
          client: PoolClient,
        ) => Promise<unknown>,
      ) =>
        work(
          {
            subscription_id: "sub-1",
            order_id: "ord-1",
            actor_type: "customer",
            actor_id: "u-1",
            client_ip: null,
            cancelled_at: new Date(now - 8 * 3_600_000),
            window_hours: 24,
            usage_ratio: 0.5,
            consumable_share: 0.5,
            first_purchase: true,
            had_refund: false,
            outcome: "pending",
            refund_id: null,
          },
          client,
        ),
    );
    expect(await service.reconcileCancellationSettlements()).toBe(1);
    expect(orders.createRefundRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        costPolicy: { alpha: 0.5, usage: 0.5 },
        userId: "u-1",
      }),
      client,
    );
    expect(orders.finishCancellationSettlement).toHaveBeenCalledWith(
      client,
      "sub-1",
      "refund_requested",
      refund.id,
      null,
    );
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        templateCode: "subscription.cancelled_refunded",
        recipients: ["u-1"],
      }),
    );
  });

  it("preserves the financial intent when a worker transaction fails", async () => {
    const { service, orders } = build(order(), sub());
    orders.listCancellationSettlements.mockResolvedValue(["sub-1"]);
    orders.withCancellationSettlement.mockRejectedValueOnce(
      new Error("connection lost"),
    );
    await expect(service.reconcileCancellationSettlements()).rejects.toThrow(
      "1 cancellation settlement",
    );
    expect(orders.deferCancellationSettlement).toHaveBeenCalledWith("sub-1");
    expect(orders.createRefundRequest).not.toHaveBeenCalled();
  });

  it("createOrder(upgrade) attaches the quote: credit = P_old × ((1−α)r + αu), payable = P_new − credit", async () => {
    const { service, orders } = build(
      order({ intent: "upgrade", fromSubscriptionId: "sub-1" }),
      sub({ planVersionId: PV_FREE, status: "active" }),
    );
    await service.createOrder({
      tenantId: "t-1",
      workspaceId: WS,
      planVersionId: PV_PRO,
      cycleUnit: "month",
      price: 300,
      createdBy: "u-1",
      intent: "upgrade",
      fromSubscriptionId: "sub-1",
      itemName: "Pro",
    });
    const input = (
      orders.createOrder as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls[0]![0] as {
      proration: { credit: number; payable: number; leftover: number };
    };
    // 30-day cycle, ~15 days left (r≈0.5), u=0.8, α default 0.5 → 100×(0.25+0.4)=65
    // 剩余天数向下取整：夹在 14/30（63.33）与 15/30（65）之间，不依赖用例执行时刻
    expect(input.proration.credit).toBeGreaterThanOrEqual(63.33);
    expect(input.proration.credit).toBeLessThanOrEqual(65);
    expect(input.proration.payable).toBeCloseTo(
      300 - input.proration.credit,
      2,
    );
    expect(input.proration.leftover).toBe(0);
  });

  it("quoteUpgrade: a subscription with no consumable pools credits by time only", async () => {
    const { service, orders } = build(order(), sub());
    orders.getProrationBasis.mockResolvedValueOnce({
      paidAmount: 120,
      startAt: new Date(Date.now() - 292 * 86_400_000),
      endAt: new Date(Date.now() + 73 * 86_400_000),
      consumableShare: null,
      usageRemainingRatio: null,
    });
    const q = await service.quoteUpgrade("sub-1", 240);
    expect(q.alpha).toBe(0);
    expect(q.credit).toBeCloseTo(24, 0);
  });

  it("fulfill(upgrade) grants the leftover to the prepaid balance after the plan switch", async () => {
    const { service, orders } = build(
      order({
        intent: "upgrade",
        fromSubscriptionId: "sub-1",
        payableAmount: "0.00",
        creditAmount: "150.00",
        leftoverAmount: "50.00",
      }),
      sub({ planVersionId: PV_FREE, status: "active" }),
    );
    await service.fulfill("ord-1", { actorType: "operator", actorId: "op" });
    expect(orders.grantLeftoverToPrepaid).toHaveBeenCalledWith(
      expect.objectContaining({ id: "ord-1" }),
      expect.objectContaining({ actorType: "operator" }),
      expect.objectContaining({ query: expect.any(Function) }),
    );
  });

  /*
   * 续订落账要把订阅**重钉到订单那一版**（owner 2026-09-22：续订 = 重新签一次，
   * 签的是现在在售的那一版）。不重钉的话「小改开新版本」永远触达不到存量客户——
   * 那正是 owner 最初想改已发布套餐的原因。
   *
   * 两面都写：跨版本要重钉，不跨版本不许白写一次（`toPlanVersionId` 不该出现）。
   */
  it("fulfill(renew) 跨版本：把订阅重钉到订单那一版", async () => {
    const { service, subscriptions } = build(
      order({
        intent: "renew",
        fromSubscriptionId: "sub-1",
        planVersionId: PV_PRO_V2,
      }),
      sub({ planVersionId: PV_PRO, status: "active" }),
    );
    await service.fulfill("ord-1", { actorType: "customer", actorId: "u-1" });
    expect(subscriptions.updateSubscription).toHaveBeenCalledWith(
      "sub-1",
      expect.objectContaining({ toPlanVersionId: PV_PRO_V2 }),
      expect.objectContaining({ query: expect.any(Function) }),
    );
  });

  it("fulfill(renew) 不跨版本：不带 toPlanVersionId（别白写一次）", async () => {
    const { service, subscriptions } = build(
      order({
        intent: "renew",
        fromSubscriptionId: "sub-1",
        planVersionId: PV_PRO,
      }),
      sub({ planVersionId: PV_PRO, status: "active" }),
    );
    await service.fulfill("ord-1", { actorType: "customer", actorId: "u-1" });
    const call = subscriptions.updateSubscription.mock.calls.find(
      (c: unknown[]) => c[0] === "sub-1",
    );
    expect(call?.[1]).not.toHaveProperty("toPlanVersionId");
  });

  it("fulfill(upgrade) with no leftover never touches the prepaid balance", async () => {
    const { service, orders } = build(
      order({ intent: "upgrade", fromSubscriptionId: "sub-1" }),
      sub({ planVersionId: PV_FREE, status: "active" }),
    );
    await service.fulfill("ord-1", { actorType: "operator", actorId: "op" });
    expect(orders.grantLeftoverToPrepaid).not.toHaveBeenCalled();
  });

  // 2026-09-07 生产事故：建订阅成功、回写条款失败（列级 GRANT 滞后 → 42501），订阅
  // 生效而订单停在 paid。此后每次重试再建一条，撞 uidx_subscriptions_live_per_product
  // 的 23505，永远好不了。重试必须认领上一次留下的那条，而不是再建。
  it("fulfill(new) 认领上次中断留下的孤儿订阅，不再新建", async () => {
    const { service, orders, subscriptions } = build(
      order({ intent: "new" }),
      null,
    );
    subscriptions.findUnclaimedLiveForProduct.mockResolvedValueOnce(
      sub({ id: "sub-orphan", planVersionId: PV_PRO }),
    );

    await service.fulfill("ord-1", { actorType: "system", actorId: null });

    expect(subscriptions.createSubscription).not.toHaveBeenCalled();
    expect(orders.applySubscriptionTerms).toHaveBeenCalledWith(
      "sub-orphan",
      expect.objectContaining({ mode: "new", orderId: "ord-1" }),
      expect.objectContaining({ query: expect.any(Function) }),
    );
    expect(orders.markFulfilled).toHaveBeenCalledWith(
      "ord-1",
      "sub-orphan",
      expect.anything(),
      expect.objectContaining({ query: expect.any(Function) }),
    );
  });

  it("fulfill(new) 没有孤儿订阅时照常新建", async () => {
    const { service, subscriptions } = build(order({ intent: "new" }), null);
    await service.fulfill("ord-1", { actorType: "system", actorId: null });
    expect(subscriptions.createSubscription).toHaveBeenCalledTimes(1);
  });

  // markFulfilled 是 CAS：0 行说明订单没翻。此前返回值被丢掉，调用方以为成功。
  it("markFulfilled 未翻动订单且订单仍非 fulfilled 时抛错，不再静默成功", async () => {
    const { service, orders } = build(order({ intent: "new" }), null);
    orders.markFulfilled.mockResolvedValueOnce(false);
    await expect(
      service.fulfill("ord-1", { actorType: "system", actorId: null }),
    ).rejects.toThrow(/履约未落地/);
  });
});

describe("OrderService refund (P2-b, owner 决策 3)", () => {
  const fulfilled = (over: Partial<OrderRecord> = {}) =>
    order({
      status: "fulfilled",
      subscriptionId: "sub-new",
      fulfilledAt: new Date(Date.now() - 2 * 3_600_000),
      ...over,
    });

  it("eligible: fulfilled new order, first purchase, inside the window, low usage, paid > 0", async () => {
    const { service } = build(fulfilled(), null);
    const e = await service.getRefundEligibility("ord-1");
    expect(e.eligible).toBe(true);
    expect(e.reasons).toEqual([]);
    /*
     * 2026-09-25 折算退：可退金额不再恒等于实付。桩里已用 2% 配额、α=0.5 ⇒
     * 100 × (1 − 0.5×0.02) = 99.00，平台留下 1.00（那 2% 配额的成本）。
     * 这一行原来断言 100.00——改口径就该改到断言上。
     */
    expect(e.amount).toBe("99.00");
    expect(e.paidAmount).toBe("100.00");
    expect(e.keptAmount).toBe("1.00");
    expect(e.windowEndsAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("一点没用就是全额退（与折算前的行为一致）", async () => {
    const { service, orders } = build(fulfilled(), null);
    orders.getRefundBasis.mockResolvedValueOnce({
      earlierFulfilledCount: 0,
      usageRatio: 0,
      consumableShare: 0.5,
      payRecordId: "pay-1",
      payChannel: "bank",
      invoiceId: "inv-1",
      existingRefundId: null,
    });
    const e = await service.getRefundEligibility("ord-1");
    expect(e.amount).toBe("100.00");
    expect(e.keptAmount).toBe("0.00");
  });

  it("配额用尽且 α=1 → 不可退，原因是 fully_consumed（不开一张 ¥0 的退款单）", async () => {
    const { service, orders } = build(fulfilled(), null);
    orders.getRefundBasis.mockResolvedValueOnce({
      earlierFulfilledCount: 0,
      usageRatio: 1,
      consumableShare: 1,
      payRecordId: "pay-1",
      payChannel: "bank",
      invoiceId: "inv-1",
      existingRefundId: null,
    });
    const e = await service.getRefundEligibility("ord-1");
    expect(e.eligible).toBe(false);
    expect(e.reasons).toContain("fully_consumed");
    // zero_amount 是「这张单本来就是 0 元」，与「折算成 0」不是一回事，不许混用。
    expect(e.reasons).not.toContain("zero_amount");
  });

  it("折算后的金额与类型一起传给仓储（partial 判金额，不判类型）", async () => {
    const { service, orders } = build(fulfilled(), null);
    await service.requestRefund("ord-1", { userId: "u-1", reason: null });
    expect(orders.createRefundRequest).toHaveBeenCalledWith(
      expect.objectContaining({ amount: "99.00", refundType: "partial" }),
    );
  });

  it("lists every failing condition: window elapsed + not first + usage + upgrade intent + existing refund", async () => {
    const { service, orders } = build(
      fulfilled({
        intent: "upgrade",
        fromSubscriptionId: "sub-1",
        fulfilledAt: new Date(Date.now() - 30 * 3_600_000),
      }),
      null,
    );
    orders.getRefundBasis.mockResolvedValueOnce({
      earlierFulfilledCount: 1,
      usageRatio: 0.5,
      consumableShare: 0.5,
      payRecordId: "pay-1",
      payChannel: "bank",
      invoiceId: "inv-1",
      existingRefundId: "rfd-0",
    });
    const e = await service.getRefundEligibility("ord-1");
    expect(e.eligible).toBe(false);
    expect(e.reasons).toEqual(
      expect.arrayContaining([
        "not_first_purchase",
        "window_elapsed",
        "refund_exists",
      ]),
    );
    /*
     * 2026-09-25：用量**不再是**不可退的理由（owner：折算退）。用掉 50% 配额的答案是
     * 「退一半多」，不是「一分不退」。这条断言此前要求 `usage_over_threshold` 在列，
     * 现在要求它**不在**——改口径就该改到这一行上，不是把它留着当摆设。
     */
    expect(e.reasons).not.toContain("usage_over_threshold");
    // α=0.5、已用 50% ⇒ 退 100 × (1 − 0.5×0.5) = 75.00
    expect(e.amount).toBe("75.00");
    expect(e.keptAmount).toBe("25.00");
  });

  it("zero-amount and not-yet-fulfilled orders are never refundable", async () => {
    const { service } = build(
      order({ status: "paid", payableAmount: "0.00" }),
      null,
    );
    const e = await service.getRefundEligibility("ord-1");
    expect(e.reasons).toEqual(
      expect.arrayContaining(["not_fulfilled", "zero_amount"]),
    );
  });

  it("requestRefund: 409 when ineligible, creates the refund row when eligible", async () => {
    const { service, orders } = build(fulfilled(), null);
    const r = await service.requestRefund("ord-1", {
      userId: "u-1",
      reason: "changed my mind",
    });
    expect(r.refundNo).toMatch(/^RFD-/);
    expect(orders.createRefundRequest).toHaveBeenCalledWith(
      expect.objectContaining({ payRecordId: "pay-1", invoiceId: "inv-1" }),
    );
    orders.getRefundBasis.mockResolvedValue({
      earlierFulfilledCount: 1,
      usageRatio: 0,
      consumableShare: 0.5,
      payRecordId: "pay-1",
      payChannel: "bank",
      invoiceId: "inv-1",
      existingRefundId: null,
    });
    await expect(
      service.requestRefund("ord-1", { userId: "u-1", reason: null }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it("executeRefund: refuses an unapproved request; on approved runs the money tx then cancels the subscription", async () => {
    const { service, orders, subscriptions } = build(fulfilled(), null);
    (subscriptions as unknown as Record<string, unknown>).cancelSubscription =
      vi.fn(async () => sub({ id: "sub-new", status: "cancelled" }));
    orders.getRefundById.mockResolvedValueOnce(refundView());
    await expect(
      service.executeRefund("rfd-1", { actorType: "operator", actorId: "op" }),
    ).rejects.toBeInstanceOf(ConflictException);

    // 2026-12-01 起执行 = 确认到账，只认 processing（已发起转账）的单。
    orders.getRefundById.mockResolvedValueOnce(transferringView());
    const out = await service.executeRefund("rfd-1", {
      actorType: "operator",
      actorId: "op",
    });
    expect(out.order.status).toBe("refunded");
    expect(orders.executeRefund).toHaveBeenCalledTimes(1);
    expect(
      (
        subscriptions as unknown as {
          cancelSubscription: ReturnType<typeof vi.fn>;
        }
      ).cancelSubscription,
    ).toHaveBeenCalledWith(
      "sub-new",
      "op",
      expect.stringContaining("refund reversal"),
      "operator",
      "ord-1",
    );
  });

  /*
   * 退款执行失败（2026-09-25，批 3）。此前这条路根本不存在：`refund_status` 的 `failed`
   * 全仓零写入方，打款失败之后库里看不出、客户不知道、运营也没有重试的抓手。
   */
  /*
   * 运营发起退款（批 6）：自动资格判定的逃生口。此前运营**没有任何办法**给客户发起退款，
   * 24 小时窗口一过，计费错误 / 服务事故 / 误驳回全都退不了。
   *
   * 这组用例的重点是那条分界：放开的是**政策**（时间窗 / 首购 / 用量），不放开的是
   * **事实与账目完整性**（未履约 / 0 元单 / 已有在途退款单）。
   */
  it("跳过三条政策判定：过了窗口、非首购、用量超阈值照样能发起", async () => {
    const { service, orders } = build(
      fulfilled({
        intent: "upgrade",
        fromSubscriptionId: "sub-1",
        fulfilledAt: new Date(Date.now() - 30 * 3_600_000), // 早过 24h
      }),
      null,
    );
    orders.getRefundBasis.mockResolvedValue({
      earlierFulfilledCount: 3, // 非首购
      usageRatio: 0.9, // 用量远超旧阈值
      consumableShare: 0.5,
      payRecordId: "pay-1",
      payChannel: "bank",
      invoiceId: "inv-1",
      existingRefundId: null,
    });

    // 同一张单走客户自助必被拒——对照组，证明这条路确实绕过了那三条。
    const e = await service.getRefundEligibility("ord-1");
    expect(e.eligible).toBe(false);

    const r = await service.createOperatorRefund({
      orderId: "ord-1",
      reason: "服务中断补偿",
      operatorId: "op-1",
    });
    expect(r.refundNo).toMatch(/^RFD-/);
    expect(orders.createRefundRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        createdByType: "operator",
        // 金额缺省取折算值：α=0.5、已用 90% ⇒ 100 × (1 − 0.45) = 55.00
        amount: "55.00",
        refundType: "partial",
      }),
    );
  });

  it("运营可以显式覆盖金额（事故补偿按全额退）", async () => {
    const { service, orders } = build(fulfilled(), null);
    await service.createOperatorRefund({
      orderId: "ord-1",
      reason: "事故全额补偿",
      operatorId: "op-1",
      amount: "100.00",
    });
    expect(orders.createRefundRequest).toHaveBeenCalledWith(
      expect.objectContaining({ amount: "100.00", refundType: "normal" }),
    );
  });

  it("rejects operator refunds that would convert voucher value into wallet funds", async () => {
    const { service, orders } = build(fulfilled(), null);
    orders.getRefundBasis.mockResolvedValue({
      balancePaidAmount: 60,
      earlierFulfilledCount: 0,
      usageRatio: 0,
      consumableShare: 0.5,
      payRecordId: "pay-1",
      payChannel: null,
      invoiceId: "inv-1",
      existingRefundId: null,
    });
    await expect(
      service.createOperatorRefund({
        orderId: "ord-1",
        reason: "full refund",
        operatorId: "op-1",
        amount: "100.00",
      }),
    ).rejects.toThrow("退款金额不能超过实付 60.00");
    expect(orders.createRefundRequest).not.toHaveBeenCalled();
  });

  it("金额不得超过实付", async () => {
    const { service } = build(fulfilled(), null);
    await expect(
      service.createOperatorRefund({
        orderId: "ord-1",
        reason: "手滑多打了一位",
        operatorId: "op-1",
        amount: "1000.00",
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it.each([
    ["未履约的单", { status: "paid" as const }],
    ["0 元单", { payableAmount: "0.00" }],
  ])("不放开：%s 仍然拒绝（那是事实，不是政策）", async (_label, over) => {
    const { service, orders } = build(fulfilled(over), null);
    await expect(
      service.createOperatorRefund({
        orderId: "ord-1",
        reason: "不管什么理由都不该过",
        operatorId: "op-1",
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(orders.createRefundRequest).not.toHaveBeenCalled();
  });

  it("不放开：已有在途退款单仍然拒绝（否则同一笔钱退两次）", async () => {
    const { service, orders } = build(fulfilled(), null);
    orders.getRefundBasis.mockResolvedValue({
      earlierFulfilledCount: 0,
      usageRatio: 0,
      consumableShare: 0.5,
      payRecordId: "pay-1",
      payChannel: "bank",
      invoiceId: "inv-1",
      existingRefundId: "rfd-0",
    });
    await expect(
      service.createOperatorRefund({
        orderId: "ord-1",
        reason: "重复发起",
        operatorId: "op-1",
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(orders.createRefundRequest).not.toHaveBeenCalled();
  });

  it("failRefund: 未审的单不能标失败", async () => {
    const { service, orders } = build(fulfilled(), null);
    orders.getRefundById.mockResolvedValueOnce(refundView());
    await expect(
      service.failRefund("rfd-1", "银行退回", {
        actorType: "operator",
        actorId: "op",
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(orders.markRefundFailed).not.toHaveBeenCalled();
  });

  it("failRefund: 已成功的单不能再标失败", async () => {
    const { service, orders } = build(fulfilled(), null);
    orders.getRefundById.mockResolvedValueOnce(
      refundView({ auditStatus: "approved", refundStatus: "success" }),
    );
    await expect(
      service.failRefund("rfd-1", "银行退回", {
        actorType: "operator",
        actorId: "op",
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(orders.markRefundFailed).not.toHaveBeenCalled();
  });

  it("failRefund: 已是失败的单不再落 0 行，当场 409（去再次发起）", async () => {
    const { service, orders } = build(fulfilled(), null);
    orders.getRefundById.mockResolvedValueOnce(
      refundView({ auditStatus: "approved", refundStatus: "failed" }),
    );
    await expect(
      service.failRefund("rfd-1", "银行退回", {
        actorType: "operator",
        actorId: "op",
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(orders.markRefundFailed).not.toHaveBeenCalled();
  });

  it("failRefund: 审过的单标失败 —— 订单与订阅都不动，客户收到通知", async () => {
    const { service, orders, subscriptions } = build(fulfilled(), null);
    (subscriptions as unknown as Record<string, unknown>).cancelSubscription =
      vi.fn(async () => sub({ id: "sub-new", status: "cancelled" }));
    const notifier = { notify: vi.fn(async () => undefined) };
    service.setCustomerNotifier(notifier);
    orders.getRefundById.mockResolvedValueOnce(
      refundView({ auditStatus: "approved" }),
    );

    const out = await service.failRefund("rfd-1", "银行退回，户名不符", {
      actorType: "operator",
      actorId: "op",
    });

    expect(out.refundStatus).toBe("failed");
    expect(orders.markRefundFailed).toHaveBeenCalledTimes(1);
    // 钱没退出去 ⇒ 订单不转 refunded、订阅不回滚。这两条是本用例的要点。
    expect(orders.executeRefund).not.toHaveBeenCalled();
    expect(
      (
        subscriptions as unknown as {
          cancelSubscription: ReturnType<typeof vi.fn>;
        }
      ).cancelSubscription,
    ).not.toHaveBeenCalled();
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({ templateCode: "refund.failed" }),
    );
  });

  it("executeRefund is idempotent once the refund succeeded", async () => {
    const { service, orders } = build(fulfilled({ status: "refunded" }), null);
    orders.getRefundById.mockResolvedValueOnce(
      refundView({ auditStatus: "approved", refundStatus: "success" }),
    );
    await service.executeRefund("rfd-1", {
      actorType: "system",
      actorId: null,
    });
    expect(orders.executeRefund).not.toHaveBeenCalled();
  });
});

/*
 * 「已发起转账」这一段（2026-12-01，设计 A）。此前 refund_status 只被写成 success / failed，
 * processing 零写入方；failed 之后的「重新打款」是死承诺。这组用例钉状态机：
 *   pending ──发起──▶ processing ──确认到账──▶ success
 *      └──失败──▶ failed ──再次发起──▶ processing（attempt + 1）
 * 以及通知的去重键带第几次、approved / completed 两条按处境分句。
 * 两个部分唯一索引（同一回单 / 一张订单一张活单）在仓储层按约束名分流成 409，那一半在
 * 真库 itest（refund-transfer.itest.spec）里证，这里只证服务把仓储抛出的 409 原样放行。
 */
describe("OrderService refund transfer step（2026-12-01）", () => {
  const fulfilled = (over: Partial<OrderRecord> = {}) =>
    order({
      status: "fulfilled",
      subscriptionId: "sub-new",
      fulfilledAt: new Date(Date.now() - 2 * 3_600_000),
      ...over,
    });
  const actor = { actorType: "operator" as const, actorId: "op" };
  const bankInput = {
    channel: "bank_transfer" as const,
    reference: "BANK-REF-1",
    transferDate: "2026-12-01",
    recipient: {
      accountName: "张三",
      bankName: "中国银行",
      bankAccount: "6222021234567891234",
    },
  };

  it("initiate: 未审的单不能发起", async () => {
    const { service, orders } = build(fulfilled(), null);
    orders.getRefundById.mockResolvedValueOnce(refundView());
    await expect(
      service.initiateRefundTransfer("rfd-1", bankInput, actor),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(orders.markRefundTransferInitiated).not.toHaveBeenCalled();
  });

  it("initiate: 已在 processing 的单再发起 → 409（双击「已发起」）", async () => {
    const { service, orders } = build(fulfilled(), null);
    orders.getRefundById.mockResolvedValueOnce(transferringView());
    await expect(
      service.initiateRefundTransfer("rfd-1", bankInput, actor),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(orders.markRefundTransferInitiated).not.toHaveBeenCalled();
  });

  it("initiate: 已成功的单不能再发起", async () => {
    const { service, orders } = build(fulfilled(), null);
    orders.getRefundById.mockResolvedValueOnce(
      transferringView({ refundStatus: "success" }),
    );
    await expect(
      service.initiateRefundTransfer("rfd-1", bankInput, actor),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it("initiate: 银行转账没有收款账户（单上没有、本次也没给）→ 409，不碰仓储", async () => {
    const { service, orders } = build(fulfilled(), null);
    orders.getRefundById.mockResolvedValueOnce(
      refundView({ auditStatus: "approved" }),
    );
    await expect(
      service.initiateRefundTransfer(
        "rfd-1",
        { channel: "bank_transfer", reference: "BANK-REF-1" },
        actor,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(orders.markRefundTransferInitiated).not.toHaveBeenCalled();
  });

  it("initiate: 支付宝不要求收款账户（owner 决策 1：原渠道优先、银行始终可选）", async () => {
    const { service, orders } = build(fulfilled(), null);
    orders.getRefundById.mockResolvedValueOnce(
      refundView({ auditStatus: "approved" }),
    );
    orders.markRefundTransferInitiated.mockResolvedValueOnce(
      transferringView({
        transferChannel: "alipay",
        transferReference: "ALI-1",
        recipient: null,
      }),
    );
    const out = await service.initiateRefundTransfer(
      "rfd-1",
      { channel: "alipay", reference: "ALI-1" },
      actor,
    );
    expect(out.refundStatus).toBe("processing");
    expect(orders.markRefundTransferInitiated).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "alipay", reference: "ALI-1" }),
    );
  });

  it("initiate: pending → processing，发「退款已打出」，引用 id 带第几次", async () => {
    const { service, orders } = build(fulfilled(), null);
    const notifier = { notify: vi.fn(async () => undefined) };
    service.setCustomerNotifier(notifier);
    orders.getRefundById.mockResolvedValueOnce(
      refundView({ auditStatus: "approved" }),
    );
    const out = await service.initiateRefundTransfer("rfd-1", bankInput, actor);
    expect(out.refundStatus).toBe("processing");
    expect(out.transferAttempt).toBe(1);
    expect(orders.markRefundTransferInitiated).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "bank_transfer",
        reference: "BANK-REF-1",
        transferDate: "2026-12-01",
        recipient: bankInput.recipient,
        actor,
      }),
    );
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        templateCode: "refund.transfer_initiated",
        reference: { type: "refund", id: "rfd-1:transfer_initiated:1" },
        params: expect.objectContaining({ date: "2026-12-01" }),
      }),
    );
  });

  it("initiate: failed → 再次发起，用单上已有的收款账户，attempt 变 2，通知键也变", async () => {
    const { service, orders } = build(fulfilled(), null);
    const notifier = { notify: vi.fn(async () => undefined) };
    service.setCustomerNotifier(notifier);
    orders.getRefundById.mockResolvedValueOnce(
      transferringView({ refundStatus: "failed" }),
    );
    orders.markRefundTransferInitiated.mockResolvedValueOnce(
      transferringView({ transferReference: "BANK-REF-2", transferAttempt: 2 }),
    );
    const out = await service.initiateRefundTransfer(
      "rfd-1",
      { channel: "bank_transfer", reference: "BANK-REF-2" },
      actor,
    );
    expect(out.transferAttempt).toBe(2);
    // 本次没给收款账户 → 仓储收到 null（保留单上已有的），不是把门关上。
    expect(orders.markRefundTransferInitiated).toHaveBeenCalledWith(
      expect.objectContaining({ reference: "BANK-REF-2", recipient: null }),
    );
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        reference: { type: "refund", id: "rfd-1:transfer_initiated:2" },
      }),
    );
  });

  it("initiate: 仓储按约束名抛出的 409（同一回单 / 另有活单）原样放行", async () => {
    const { service, orders } = build(fulfilled(), null);
    orders.getRefundById.mockResolvedValueOnce(
      refundView({ auditStatus: "approved" }),
    );
    orders.markRefundTransferInitiated.mockRejectedValueOnce(
      new ConflictException("该订单另有在途退款单 RFD-B，先处置它"),
    );
    await expect(
      service.initiateRefundTransfer("rfd-1", bankInput, actor),
    ).rejects.toThrow("RFD-B");
  });

  it("executeRefund: 没发起过转账（pending）→ 409，不动钱", async () => {
    const { service, orders } = build(fulfilled(), null);
    orders.getRefundById.mockResolvedValueOnce(
      refundView({ auditStatus: "approved" }),
    );
    await expect(service.executeRefund("rfd-1", actor)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(orders.executeRefund).not.toHaveBeenCalled();
  });

  it("executeRefund: failed 的单也不能直接确认到账（要先再次发起）", async () => {
    const { service, orders } = build(fulfilled(), null);
    orders.getRefundById.mockResolvedValueOnce(
      transferringView({ refundStatus: "failed" }),
    );
    await expect(service.executeRefund("rfd-1", actor)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(orders.executeRefund).not.toHaveBeenCalled();
  });

  it("executeRefund: 银行转账 → refund.completed（退回到你提供的收款账户）", async () => {
    const { service, orders, subscriptions } = build(fulfilled(), null);
    (subscriptions as unknown as Record<string, unknown>).cancelSubscription =
      vi.fn(async () => sub({ id: "sub-new", status: "cancelled" }));
    const notifier = { notify: vi.fn(async () => undefined) };
    service.setCustomerNotifier(notifier);
    orders.getRefundById.mockResolvedValueOnce(
      refundView({ auditStatus: "approved" }),
    );
    orders.executeRefund.mockResolvedValueOnce({
      refund: transferringView({ refundStatus: "success" }),
      order: { ...fulfilled(), status: "refunded" },
    });
    await service.executeRefund("rfd-1", actor, {
      expected: {
        amount: "100.00",
        currency: "CNY",
        transferAttempt: 0,
        refundStatus: "pending",
      },
      transfer: bankInput,
    });
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        templateCode: "refund.completed",
        reference: { type: "refund", id: "rfd-1:completed" },
      }),
    );
  });

  it("executeRefund: 支付宝 → refund.completed_original_channel（已退回原付款渠道）", async () => {
    const { service, orders, subscriptions } = build(fulfilled(), null);
    (subscriptions as unknown as Record<string, unknown>).cancelSubscription =
      vi.fn(async () => sub({ id: "sub-new", status: "cancelled" }));
    const notifier = { notify: vi.fn(async () => undefined) };
    service.setCustomerNotifier(notifier);
    orders.getRefundById.mockResolvedValueOnce(
      transferringView({ transferChannel: "alipay", recipient: null }),
    );
    await service.executeRefund("rfd-1", actor);
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        templateCode: "refund.completed_original_channel",
      }),
    );
  });

  it("auditRefund(approved): 单上有收款账户 → refund.approved；没有 → *_original_channel", async () => {
    const { service, orders } = build(fulfilled(), null);
    const notifier = { notify: vi.fn(async () => undefined) };
    service.setCustomerNotifier(notifier);
    orders.getRefundById.mockResolvedValueOnce(
      refundView({
        recipient: {
          accountName: "张三",
          bankName: "中国银行",
          bankAccount: "6222021234567891234",
        },
      }),
    );
    await service.auditRefund("rfd-1", {
      decision: "approved",
      remark: "符合条件",
      operatorId: "op",
    });
    expect(notifier.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ templateCode: "refund.approved" }),
    );

    orders.getRefundById.mockResolvedValueOnce(refundView());
    await service.auditRefund("rfd-1", {
      decision: "approved",
      remark: "符合条件",
      operatorId: "op",
    });
    expect(notifier.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        templateCode: "refund.approved_original_channel",
      }),
    );
  });

  it("failRefund: 通知引用 id 带第几次（第二次失败不会被第一次的去重键吞掉）", async () => {
    const { service, orders } = build(fulfilled(), null);
    const notifier = { notify: vi.fn(async () => undefined) };
    service.setCustomerNotifier(notifier);
    orders.getRefundById.mockResolvedValueOnce(transferringView());
    orders.markRefundFailed.mockResolvedValueOnce(
      transferringView({ refundStatus: "failed", transferAttempt: 2 }),
    );
    await service.failRefund("rfd-1", "银行退回", actor);
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        templateCode: "refund.failed",
        reference: { type: "refund", id: "rfd-1:failed:2" },
      }),
    );
  });

  it("requestRefund: 客户填的收款账户原样落到仓储", async () => {
    const { service, orders } = build(fulfilled(), null);
    await service.requestRefund("ord-1", {
      userId: "u-1",
      reason: null,
      recipient: bankInput.recipient,
    });
    expect(orders.createRefundRequest).toHaveBeenCalledWith(
      expect.objectContaining({ recipient: bankInput.recipient }),
    );
  });
});

describe("OrderService.fulfill", () => {
  // Settlement notifications report collected money without changing subscription terms.
  describe.each(["new", "renew"] as const)(
    "%s settlement notification",
    (intent) => {
      it.each([
        ["no voucher", "1.00", "1.00", "¥1.00"],
        ["discount", "1.00", "0.80", "¥0.80"],
        ["credit voucher and mixed payments", "100.00", "60.00", "¥60.00"],
        ["full voucher", "100.00", "0.00", "¥0.00"],
        ["zero order", "0.00", "0.00", "¥0.00"],
      ])(
        "%s uses paid non-voucher legs",
        async (_label, payable, collected, expected) => {
          const { service, orders } = build(
            order({
              intent,
              payableAmount: payable,
              fromSubscriptionId: intent === "renew" ? "sub-1" : null,
            }),
            intent === "renew" ? sub({ planVersionId: PV_PRO }) : null,
          );
          orders.getSettledPaymentAmount.mockResolvedValueOnce(collected);
          const notify = vi.fn(
            async (_input: CustomerNotifyInput) => undefined,
          );
          service.setCustomerNotifier({ notify });
          await service.fulfill("ord-1", {
            actorType: "customer",
            actorId: "u-1",
          });
          expect(
            orders.getSettledPaymentAmount,
          ).toHaveBeenCalledExactlyOnceWith("ord-1");
          expect(notify).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              templateCode:
                intent === "renew" ? "subscription.renewed" : "order.fulfilled",
              params: expect.objectContaining({ amount: expected }),
            }),
          );
          expect(orders.applySubscriptionTerms).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({ payAmount: payable }),
            expect.objectContaining({ query: expect.any(Function) }),
          );
        },
      );

      it("does not report the nominal price when settlement cannot be read", async () => {
        const { service, orders } = build(order({ intent }), null);
        orders.getSettledPaymentAmount.mockRejectedValueOnce(
          new Error("settlement unavailable"),
        );
        const notify = vi.fn(async (_input: CustomerNotifyInput) => undefined);
        service.setCustomerNotifier({ notify });
        await expect(
          service.fulfill("ord-1", { actorType: "system", actorId: null }),
        ).resolves.toBeDefined();
        expect(orders.markFulfilled).toHaveBeenCalledOnce();
        expect(notify).not.toHaveBeenCalled();
      });
    },
  );

  it("does not reload settlement or resend a notification for an already fulfilled order", async () => {
    const { service, orders } = build(
      order({ status: "fulfilled", subscriptionId: "sub-new" }),
      null,
    );
    const notify = vi.fn(async (_input: CustomerNotifyInput) => undefined);
    service.setCustomerNotifier({ notify });
    await service.fulfill("ord-1", { actorType: "system", actorId: null });
    expect(orders.getSettledPaymentAmount).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("does not create a duplicate after payment when another subscription is already held", async () => {
    const { service, orders, subscriptions } = build(
      order({ intent: "new" }),
      null,
    );
    orders.assertNoOtherSubscription.mockRejectedValueOnce(
      new ConflictException("already subscribed"),
    );
    await expect(
      service.fulfill("ord-1", { actorType: "customer", actorId: "u-1" }),
    ).rejects.toThrow();
    expect(subscriptions.createSubscription).not.toHaveBeenCalled();
  });

  it.each(["renew", "upgrade"] as const)(
    "does not fulfill %s after the source is suspended",
    async (intent) => {
      const { service, orders, subscriptions } = build(
        order({ intent, fromSubscriptionId: "sub-1" }),
        sub({ status: "suspended" }),
      );
      await expect(
        service.fulfill("ord-1", { actorType: "customer", actorId: "u-1" }),
      ).rejects.toThrow();
      expect(subscriptions.createSubscription).not.toHaveBeenCalled();
      expect(subscriptions.updateSubscription).not.toHaveBeenCalled();
      expect(orders.applySubscriptionTerms).not.toHaveBeenCalled();
    },
  );

  it("does not downgrade a newer subscription while fulfilling an old upgrade", async () => {
    const { service, orders, subscriptions } = build(
      order({
        intent: "upgrade",
        fromSubscriptionId: "sub-1",
        planVersionId: PV_FREE,
      }),
      sub({ planVersionId: PV_PRO }),
    );
    await expect(
      service.fulfill("ord-1", { actorType: "customer", actorId: "u-1" }),
    ).rejects.toThrow();
    expect(subscriptions.upgradeSubscription).not.toHaveBeenCalled();
    expect(orders.applySubscriptionTerms).not.toHaveBeenCalled();
  });
  it("refuses an order that has not been paid", async () => {
    const { service, subscriptions } = build(
      order({ status: "pending_verify" }),
      null,
    );
    await expect(
      service.fulfill("ord-1", { actorType: "operator", actorId: "op" }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(subscriptions.createSubscription).not.toHaveBeenCalled();
  });

  it("is idempotent: a fulfilled order returns its subscription without writes", async () => {
    const { service, orders, subscriptions } = build(
      order({ status: "fulfilled", subscriptionId: "sub-new" }),
      null,
    );
    const out = await service.fulfill("ord-1", {
      actorType: "system",
      actorId: null,
    });
    expect(out.subscription.id).toBe("sub-new");
    expect(orders.markFulfilled).not.toHaveBeenCalled();
    expect(subscriptions.createSubscription).not.toHaveBeenCalled();
  });

  it("new: creates an active subscription for the cycle, applies terms, flips fulfilled", async () => {
    const { service, orders, subscriptions } = build(order(), null);
    await service.fulfill("ord-1", { actorType: "operator", actorId: "op" });
    expect(subscriptions.createSubscription).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WS,
        planVersionId: PV_PRO,
        status: "active",
        subscriptionKind: "paid",
        activationMethod: "offline_purchase",
        payAmount: 100,
      }),
      expect.objectContaining({ query: expect.any(Function) }),
    );
    const input = subscriptions.createSubscription.mock
      .calls[0]![0] as unknown as {
      startAt: Date;
      endAt: Date;
    };
    expect(input.endAt.getTime()).toBeGreaterThan(input.startAt.getTime());
    expect(orders.applySubscriptionTerms).toHaveBeenCalledWith(
      "sub-new",
      expect.objectContaining({ mode: "new", orderId: "ord-1" }),
      expect.objectContaining({ query: expect.any(Function) }),
    );
    expect(orders.markFulfilled).toHaveBeenCalledWith(
      "ord-1",
      "sub-new",
      expect.objectContaining({ actorType: "operator" }),
      expect.objectContaining({ query: expect.any(Function) }),
    );
  });

  it("new: a ¥0 order creates a free-kind subscription", async () => {
    const { service, subscriptions } = build(
      order({ payableAmount: "0.00", listAmount: "0.00" }),
      null,
    );
    await service.fulfill("ord-1", { actorType: "customer", actorId: "u-1" });
    expect(subscriptions.createSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ subscriptionKind: "free", payAmount: 0 }),
      expect.objectContaining({ query: expect.any(Function) }),
    );
  });

  it("new: the order's auto-renew choice is written to the subscription (default off, opt-in on)", async () => {
    const off = build(order(), null);
    await off.service.fulfill("ord-1", {
      actorType: "customer",
      actorId: "u-1",
    });
    expect(off.subscriptions.createSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ autoRenew: false }),
      expect.objectContaining({ query: expect.any(Function) }),
    );
    const on = build(order({ autoRenew: true }), null);
    await on.service.fulfill("ord-1", {
      actorType: "customer",
      actorId: "u-1",
    });
    expect(on.subscriptions.createSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ autoRenew: true }),
      expect.objectContaining({ query: expect.any(Function) }),
    );
  });

  it("renew: a differing auto-renew choice is written back via setAutoRenew; an equal one is not", async () => {
    const changed = build(
      order({ intent: "renew", fromSubscriptionId: "sub-1", autoRenew: true }),
      sub({ planVersionId: PV_PRO, autoRenew: false }),
    );
    await changed.service.fulfill("ord-1", {
      actorType: "customer",
      actorId: "u-1",
    });
    expect(changed.subscriptions.setAutoRenew).toHaveBeenCalledWith(
      "sub-1",
      true,
      expect.objectContaining({ actorType: "customer", actorId: "u-1" }),
      expect.objectContaining({ query: expect.any(Function) }),
    );
    const same = build(
      order({ intent: "renew", fromSubscriptionId: "sub-1", autoRenew: false }),
      sub({ planVersionId: PV_PRO, autoRenew: false }),
    );
    await same.service.fulfill("ord-1", {
      actorType: "customer",
      actorId: "u-1",
    });
    expect(same.subscriptions.setAutoRenew).not.toHaveBeenCalled();
  });

  it("upgrade on a live source: switches the plan version and re-anchors terms on THAT subscription", async () => {
    const { service, orders, subscriptions } = build(
      order({ intent: "upgrade", fromSubscriptionId: "sub-1" }),
      sub({ planVersionId: PV_FREE, status: "active" }),
    );
    await service.fulfill("ord-1", { actorType: "operator", actorId: "op" });
    expect(subscriptions.upgradeSubscription).toHaveBeenCalledWith(
      "sub-1",
      PV_PRO,
      "op",
      expect.any(String),
      expect.objectContaining({ query: expect.any(Function) }),
    );
    expect(subscriptions.createSubscription).not.toHaveBeenCalled();
    expect(orders.applySubscriptionTerms).toHaveBeenCalledWith(
      "sub-1",
      expect.objectContaining({ mode: "upgrade", payAmount: "100.00" }),
      expect.objectContaining({ query: expect.any(Function) }),
    );
    expect(orders.markFulfilled).toHaveBeenCalledWith(
      "ord-1",
      "sub-1",
      expect.anything(),
      expect.objectContaining({ query: expect.any(Function) }),
    );
  });

  it("upgrade whose source died meanwhile degrades to a fresh subscription", async () => {
    const { service, subscriptions } = build(
      order({ intent: "upgrade", fromSubscriptionId: "sub-1" }),
      sub({ status: "cancelled" }),
    );
    await service.fulfill("ord-1", { actorType: "system", actorId: null });
    expect(subscriptions.upgradeSubscription).not.toHaveBeenCalled();
    expect(subscriptions.createSubscription).toHaveBeenCalledTimes(1);
  });

  it("renew on an active source extends from its current end, no status change", async () => {
    const end = new Date(Date.now() + 10 * 86_400_000);
    const { service, orders, subscriptions } = build(
      order({ intent: "renew", fromSubscriptionId: "sub-1" }),
      sub({ planVersionId: PV_PRO, status: "active", endAt: end }),
    );
    await service.fulfill("ord-1", { actorType: "operator", actorId: "op" });
    const [id, input] = subscriptions.updateSubscription.mock
      .calls[0]! as unknown as [string, { status?: string; endAt: Date }];
    expect(id).toBe("sub-1");
    expect(input.status).toBeUndefined();
    expect(input.endAt.getTime()).toBeGreaterThan(end.getTime());
    expect(orders.applySubscriptionTerms).toHaveBeenCalledWith(
      "sub-1",
      expect.objectContaining({ mode: "renew" }),
      expect.objectContaining({ query: expect.any(Function) }),
    );
  });

  it("renew on an expired source revives it (status active) from now", async () => {
    const past = new Date(Date.now() - 5 * 86_400_000);
    const { service, subscriptions } = build(
      order({ intent: "renew", fromSubscriptionId: "sub-1" }),
      sub({ planVersionId: PV_PRO, status: "expired", endAt: past }),
    );
    await service.fulfill("ord-1", { actorType: "system", actorId: null });
    const input = subscriptions.updateSubscription.mock
      .calls[0]![1] as unknown as {
      status?: string;
      endAt: Date;
    };
    expect(input.status).toBe("active");
    expect(input.endAt.getTime()).toBeGreaterThan(Date.now());
  });
});

describe("OrderService.runAutoRenewalPass (P2-c)", () => {
  const candidate = (over: Record<string, unknown> = {}) => ({
    subscriptionId: "sub-1",
    tenantId: "t-1",
    workspaceId: WS,
    productId: "prod-1",
    planVersionId: PV_PRO,
    cycleUnit: "month",
    cycleCount: 1,
    endAt: new Date(Date.now() + 2 * 86_400_000),
    status: "active",
    kind: "paid",
    createdById: "u-1",
    currency: "CNY",
    planName: "Pro",
    price: "100.00",
    ...over,
  });

  function buildRenewal(cands: Record<string, unknown>[]) {
    const base = build(
      order({ intent: "renew", fromSubscriptionId: "sub-1" }),
      sub({ planVersionId: PV_PRO, endAt: new Date() }),
    );
    const orders = base.orders as typeof base.orders & {
      findAutoRenewCandidates: ReturnType<typeof vi.fn>;
      withOrderTx: ReturnType<typeof vi.fn>;
      settleZeroOrderTx: ReturnType<typeof vi.fn>;
    };
    orders.findAutoRenewCandidates = vi.fn(async () => cands);
    orders.withOrderTx.mockImplementationOnce(async (_id: string, fn) =>
      fn({
        client: base.transaction,
        order: order({ status: "pending_payment" }),
        invoice: null,
      }),
    );
    orders.settleZeroOrderTx = vi.fn(async () => undefined);
    orders.getById.mockImplementation(async () =>
      order({ intent: "renew", fromSubscriptionId: "sub-1", status: "paid" }),
    );
    return { ...base, orders };
  }

  it("paid plan: creates a system renew order with a grace TTL and leaves it pending", async () => {
    const { service, orders, subscriptions } = buildRenewal([candidate()]);
    const out = await service.runAutoRenewalPass({ leadDays: 7, graceDays: 3 });
    expect(out).toEqual({ created: 1, fulfilled: 0, skipped: 0 });
    expect(orders.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        intent: "renew",
        fromSubscriptionId: "sub-1",
        createdBy: null,
        createdByType: "system",
        price: 100,
      }),
    );
    const input = (
      orders.createOrder as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls[0]![0] as { paymentTtlMinutes: number };
    // end in 2 days + 3 days grace ≈ 5 days, well above the 60-minute floor
    expect(input.paymentTtlMinutes).toBeGreaterThan(4 * 24 * 60);
    expect(orders.settleZeroOrderTx).not.toHaveBeenCalled();
    expect(subscriptions.updateSubscription).not.toHaveBeenCalled();
  });

  it("free plan: settles the ¥0 order in-tx and fulfils immediately (end date extended)", async () => {
    const { service, orders, subscriptions } = buildRenewal([
      candidate({ kind: "free", price: "0.00" }),
    ]);
    const out = await service.runAutoRenewalPass({ leadDays: 7, graceDays: 3 });
    expect(out).toEqual({ created: 1, fulfilled: 1, skipped: 0 });
    expect(orders.settleZeroOrderTx).toHaveBeenCalledTimes(1);
    expect(subscriptions.updateSubscription).toHaveBeenCalledWith(
      "sub-1",
      expect.objectContaining({ endAt: expect.any(Date) }),
      expect.objectContaining({ query: expect.any(Function) }),
    );
    expect(orders.applySubscriptionTerms).toHaveBeenCalledWith(
      "sub-1",
      expect.objectContaining({ mode: "renew" }),
      expect.objectContaining({ query: expect.any(Function) }),
    );
  });

  it("no price row for the cycle: skipped with a log, no order", async () => {
    const { service, orders } = buildRenewal([candidate({ price: null })]);
    const out = await service.runAutoRenewalPass({ leadDays: 7, graceDays: 3 });
    expect(out).toEqual({ created: 0, fulfilled: 0, skipped: 1 });
    expect(orders.createOrder).not.toHaveBeenCalled();
  });

  it("one failing candidate does not stop the pass", async () => {
    const { service, orders } = buildRenewal([
      candidate({ subscriptionId: "bad" }),
      candidate(),
    ]);
    orders.createOrder.mockRejectedValueOnce(new ConflictException("dup"));
    const out = await service.runAutoRenewalPass({ leadDays: 7, graceDays: 3 });
    expect(out.created).toBe(1);
  });
});

describe("OrderService sweeps", () => {
  it("sweepExpired closes each candidate as expired by the system actor", async () => {
    const { service, orders } = build(
      order({ status: "pending_payment" }),
      null,
    );
    orders.findExpiredIds.mockResolvedValueOnce(["a", "b"]);
    const n = await service.sweepExpired(30);
    expect(n).toBe(2);
    expect(orders.cancelOrder).toHaveBeenCalledWith(
      "a",
      expect.objectContaining({ actorType: "system", actorId: null }),
      "expired",
      undefined,
      expect.any(Function),
    );
  });

  it("records three failed attempts and skips a candidate whose handoff was committed", async () => {
    const { service, orders, subscriptions } = build(order(), null);
    orders.findHungPaidIds.mockResolvedValue(["ord-1"]);
    orders.getFulfillmentRetryAttemptsTx
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(2);
    subscriptions.createSubscription.mockRejectedValue(new Error("boom"));
    for (let i = 0; i < 4; i += 1) {
      expect(await service.reconcileHungPaid(2)).toBe(0);
    }
    expect(subscriptions.createSubscription).toHaveBeenCalledTimes(3);
    expect(orders.insertEventTx).toHaveBeenCalledTimes(3);
    expect(orders.insertEventTx).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        eventType: "fulfillment_manual_required",
        remark: "attempt_failed",
      }),
    );
  });
});

/**
 * 订单终态的通知（owner 2026-09-09：「订单取消…都有操作，如果没有，那就是发消息方
 * 有纰漏」）。取消与逾期关闭此前一句话都不发，客户只能自己去订单页发现它没了。
 *
 * 这一组钉的是**发没发、发的是哪个模板**，不是文案内容——文案在 templates.ts，
 * 那边另有自己的验收。两态走同一个方法（cancel 的 kind 参数），所以最容易错的
 * 恰恰是「两态发成同一个模板」，下面两条互为对照。
 */
describe("订单取消 / 逾期的通知", () => {
  function withNotifier(orderRow = order({ status: "pending_payment" })) {
    const built = build(orderRow, null);
    /* 入参类型显式给出:`vi.fn(async () => …)` 推出来的是零参签名,
       于是 `notify.mock.calls[0][0]` 在类型上是「长度 0 的元组取第 0 项」——
       测试跑得过、type-check 红。CI 抓到过。 */
    const notify = vi.fn(async (_input: CustomerNotifyInput) => undefined);
    built.service.setCustomerNotifier({ notify });
    return { ...built, notify };
  }

  it("取消 → 发 order.cancelled", async () => {
    const { service, notify } = withNotifier();
    await service.cancel("ord-1", { actorType: "customer", actorId: "u-1" });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0]).toMatchObject({
      templateCode: "order.cancelled",
      reference: { type: "order", id: "ord-1" },
    });
  });

  it("逾期关闭 → 发 order.expired（与取消是两个模板）", async () => {
    const { service, notify } = withNotifier();
    await service.cancel(
      "ord-1",
      { actorType: "system", actorId: null },
      "expired",
    );
    expect(notify.mock.calls[0]![0]).toMatchObject({
      templateCode: "order.expired",
    });
  });

  /* 业务写失败就不该发「已取消」——通知是对既成事实的陈述，不是对意图的。 */
  it("cancelOrder 抛异常 → 一条都不发", async () => {
    const { service, orders, notify } = withNotifier();
    orders.cancelOrder.mockRejectedValueOnce(new Error("boom"));
    await expect(
      service.cancel("ord-1", { actorType: "customer", actorId: "u-1" }),
    ).rejects.toThrow();
    expect(notify).not.toHaveBeenCalled();
  });

  /* 通知失败不该把业务动作也带倒（best-effort，与既有几处同一纪律）。 */
  it("通知抛异常 → 取消照样成功", async () => {
    const { service, notify } = withNotifier();
    notify.mockRejectedValueOnce(new Error("smtp down"));
    const result = await service.cancel("ord-1", {
      actorType: "customer",
      actorId: "u-1",
    });
    expect(result.status).toBe("cancelled");
  });
});

/**
 * 自动续费的两条运营信号（2026-09-28 第二批 C-1）。
 *
 * 这两支此前**只有一行日志**：客户开着自动续费，到期前系统开不出单（或缺同周期价目直接
 * 跳过），库里不留任何行，运营那边看不出任何异常——客户到期就停了，谁都不知道为什么。
 * 所以钉三件：两支各写一条、去重键一个到期日一条、以及**通告失败不许打断这一轮续费**。
 */
describe("OrderService.runAutoRenewalPass 的运营通告 (C-1)", () => {
  const END_AT = new Date("2026-10-05T00:00:00.000Z");

  const candidate = (over: Record<string, unknown> = {}) => ({
    subscriptionId: "sub-1",
    tenantId: "t-1",
    workspaceId: WS,
    productId: "prod-1",
    planVersionId: PV_PRO,
    cycleUnit: "month",
    cycleCount: 1,
    endAt: END_AT,
    status: "active",
    kind: "paid",
    createdById: "u-1",
    currency: "CNY",
    planName: "Pro",
    price: "100.00",
    ...over,
  });

  /** 端口的真实形状（从 setter 的参数取，避免在 spec 里另抄一份签名）。 */
  type NoticePort = NonNullable<
    Parameters<OrderService["setOpsNoticePort"]>[0]
  >;

  function buildWithPort(
    cands: Record<string, unknown>[],
    port: Partial<NoticePort> = {},
  ) {
    const base = build(
      order({ intent: "renew", fromSubscriptionId: "sub-1" }),
      sub({ planVersionId: PV_PRO, endAt: new Date() }),
    );
    const orders = base.orders as typeof base.orders & {
      findAutoRenewCandidates: ReturnType<typeof vi.fn>;
    };
    orders.findAutoRenewCandidates = vi.fn(async () => cands);
    const createSystemNotice = vi.fn(
      port.createSystemNotice ??
        (async () => ({ inserted: true, id: "notice-1" })),
    );
    const resolveTenantIdentity = vi.fn(
      port.resolveTenantIdentity ??
        (async () => ({ no: "2000000107", name: "示例科技" })),
    );
    base.service.setOpsNoticePort({
      createSystemNotice,
      resolveTenantIdentity,
    });
    return { ...base, orders, createSystemNotice, resolveTenantIdentity };
  }

  it("缺同周期价目：warning、投 admin + opera、去重键按订阅 × 到期日", async () => {
    const { service, createSystemNotice } = buildWithPort([
      candidate({ price: null }),
    ]);
    const out = await service.runAutoRenewalPass({ leadDays: 7, graceDays: 3 });
    expect(out.skipped).toBe(1);
    expect(createSystemNotice).toHaveBeenCalledTimes(1);
    const notice = createSystemNotice.mock.calls[0]![0];
    expect(notice.severity).toBe("warning");
    expect(notice.targetPlanes).toEqual(["admin", "opera"]);
    expect(notice.referenceType).toBe("ops_signal");
    expect(notice.referenceId).toBe("autorenew_no_price:sub-1:2026-10-05");
    // opera 里没有租户页，相对路径在两个平面各自解析 → 这一支不给链接。
    expect(notice.link).toBeNull();
    /* 租户码上屏带 T-（@shared 的 formatPrincipalNo）：裸的十位数字分不出主体类别。 */
    expect(notice.title).toContain("示例科技（T-2000000107）");
    expect(notice.body).toContain("1 month / CNY");
  });

  /*
   * 同一个套餐版本上有几条订阅同一天到期，是**常态**（缺同周期价目是那个版本的毛病，
   * 所以该版本下每一条自动续费的订阅都会走到这一支）。
   *
   * 去重键原来按 `planVersionId` × 到期日，而标题与正文点的是某一个租户的某一条订阅：
   * 于是第一条写进去，其余的被 operator_notices 上那条唯一索引判成 inserted: false
   * 静默吞掉——运营只看得见第一个客户，后面几个「自动续费失效了」谁都不知道。
   * 而这条通告存在的全部理由就是「客户到期就停了、没人知道是谁」。
   */
  it("同一套餐版本、同一到期日的两条订阅：两条通告都发得出去", async () => {
    const { service, createSystemNotice } = buildWithPort([
      candidate({ price: null, subscriptionId: "sub-1", tenantId: "t-1" }),
      candidate({ price: null, subscriptionId: "sub-2", tenantId: "t-2" }),
    ]);
    const out = await service.runAutoRenewalPass({ leadDays: 7, graceDays: 3 });
    expect(out.skipped).toBe(2);
    expect(createSystemNotice).toHaveBeenCalledTimes(2);
    const keys = createSystemNotice.mock.calls.map(
      (c) => (c[0] as { referenceId: string }).referenceId,
    );
    // 两个键不同才有两条；相同就是同一条挡住另一条（唯一索引吞掉后者）。
    expect(keys).toEqual([
      "autorenew_no_price:sub-1:2026-10-05",
      "autorenew_no_price:sub-2:2026-10-05",
    ]);
    expect(new Set(keys).size).toBe(2);
  });

  it("开单失败：warning、只投 admin、链接走 tenant_no、正文带失败原因", async () => {
    const { service, orders, createSystemNotice } = buildWithPort([
      candidate(),
    ]);
    orders.createOrder.mockRejectedValueOnce(
      new ConflictException("dup order"),
    );
    await service.runAutoRenewalPass({ leadDays: 7, graceDays: 3 });
    expect(createSystemNotice).toHaveBeenCalledTimes(1);
    const notice = createSystemNotice.mock.calls[0]![0];
    expect(notice.targetPlanes).toEqual(["admin"]);
    expect(notice.referenceId).toBe("autorenew_failed:sub-1:2026-10-05");
    expect(notice.link).toBe("/tenants/2000000107");
    expect(notice.body).toContain("dup order");
    expect(notice.expiresAt).toBeNull();
  });

  it("通告写炸了：这一轮的计数与后面的候选都不受影响", async () => {
    const createSystemNotice = async () => {
      throw new Error("42501 permission denied");
    };
    const { service } = buildWithPort(
      [candidate({ price: null }), candidate({ subscriptionId: "sub-2" })],
      { createSystemNotice },
    );
    const out = await service.runAutoRenewalPass({ leadDays: 7, graceDays: 3 });
    expect(out).toEqual({ created: 1, fulfilled: 0, skipped: 1 });
  });

  it("租户解析炸了也照发（少一个名字仍然是一条通告）", async () => {
    const resolveTenantIdentity = async () => {
      throw new Error("relation tenancy.tenants does not exist");
    };
    const { service, createSystemNotice } = buildWithPort(
      [candidate({ price: null })],
      { resolveTenantIdentity },
    );
    await service.runAutoRenewalPass({ leadDays: 7, graceDays: 3 });
    const notice = createSystemNotice.mock.calls[0]![0];
    expect(notice.title).toContain("（租户未知）");
  });

  it("套餐显示名查不到：回落到候选里的套餐名，不因此不发", async () => {
    const { service, orders, createSystemNotice } = buildWithPort([
      candidate({ price: null, planName: "候选里的 Pro" }),
    ]);
    orders.getPlanDisplay.mockRejectedValueOnce(new Error("no such plan"));
    await service.runAutoRenewalPass({ leadDays: 7, graceDays: 3 });
    expect(createSystemNotice.mock.calls[0]![0].title).toContain(
      "候选里的 Pro",
    );
  });

  it("没注入端口（本地 / 单测）：一条都不写，也不炸", async () => {
    const base = build(
      order({ intent: "renew", fromSubscriptionId: "sub-1" }),
      sub({ planVersionId: PV_PRO, endAt: new Date() }),
    );
    const orders = base.orders as typeof base.orders & {
      findAutoRenewCandidates: ReturnType<typeof vi.fn>;
    };
    orders.findAutoRenewCandidates = vi.fn(async () => [
      candidate({ price: null }),
    ]);
    const out = await base.service.runAutoRenewalPass({
      leadDays: 7,
      graceDays: 3,
    });
    expect(out.skipped).toBe(1);
  });

  it("composeAutoRenewNotice 不把 uuid 写进标题、正文或链接", () => {
    const notice = composeAutoRenewNotice({
      kind: "failed",
      subscriptionId: "11111111-1111-4111-8111-111111111111",
      productName: "Karda",
      planName: "专业版",
      cycleUnit: "month",
      cycleCount: 1,
      currency: "CNY",
      endAt: END_AT,
      tenant: { no: "2000000107", name: "示例科技" },
      error: "boom",
    });
    for (const text of [notice.title, notice.body, notice.link ?? ""]) {
      expect(text).not.toContain("11111111-1111-4111-8111-111111111111");
    }
    // uuid 只许待在去重键里。reference_id 是 varchar(128)，这两支恒 65 字以内。
    expect(notice.referenceId).toContain(
      "11111111-1111-4111-8111-111111111111",
    );
    expect(notice.referenceId.length).toBeLessThanOrEqual(128);
  });

  /*
   * 失败那一支要把**开单抛出来的原文**放进正文，而那正是最常带 uuid 的东西
   * （pg 的唯一键冲突会把整行键值打出来）。「我们自己不写 uuid」守不住这一半，
   * 必须在引入外部文本的那一刻过一遍。
   */
  it("失败原因里的 uuid 被抹掉，其余定位线索留着", () => {
    const notice = composeAutoRenewNotice({
      kind: "failed",
      subscriptionId: "11111111-1111-4111-8111-111111111111",
      productName: "Karda",
      planName: "专业版",
      cycleUnit: "month",
      cycleCount: 1,
      currency: "CNY",
      endAt: END_AT,
      tenant: { no: "2000000107", name: "示例科技" },
      error:
        'duplicate key value violates unique constraint "uidx_orders_live" ' +
        "Key (subscription_id)=(11111111-1111-4111-8111-111111111111)",
    });
    expect(notice.body).not.toMatch(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
    );
    expect(notice.body).toContain("已隐去内部 id");
    expect(notice.body).toContain("uidx_orders_live");
  });

  /*
   * 到期日按 Asia/Shanghai 判：北京 10/01 00:30 到期的订阅，UTC 看是 09/30 16:30。
   * 按 UTC 日算，键与文案上的日期都会写成 09-30——差一天的到期日是运营核对不出来的
   * 那种错，而键跨午夜还会把同一件事播两条。
   */
  it("到期日与去重键都取北京日历日，不取 UTC 日", () => {
    const notice = composeAutoRenewNotice({
      kind: "no_price",
      subscriptionId: "sub-9",
      productName: "Karda",
      planName: "专业版",
      cycleUnit: "month",
      cycleCount: 1,
      currency: "CNY",
      endAt: new Date("2026-09-30T16:30:00.000Z"),
      tenant: { no: "2000000107", name: "示例科技" },
      error: null,
    });
    expect(notice.referenceId).toBe("autorenew_no_price:sub-9:2026-10-01");
    expect(notice.title).toContain("2026-10-01 到期");
  });
});

// ============================================================================
// Wallet checkout orchestration and original-wallet refunds
// ============================================================================
describe("balance payment", () => {
  function checkout(over: Partial<OrderRecord> = {}, paid = false) {
    const record = order({ status: "pending_payment", ...over });
    const invoice = {
      id: "inv-1",
      billNo: "INV-1",
      billStatus: paid ? "paid" : "unpaid",
      paidAmount: "0.00",
      currency: "CNY",
    };
    const repo = {
      assertNoOtherSubscription: vi.fn(async (): Promise<void> => undefined),
      withOrderTx: vi.fn(
        async (
          _id: string,
          fn: (ctx: {
            client: unknown;
            order: OrderRecord;
            invoice: typeof invoice;
          }) => Promise<unknown>,
        ) => fn({ client: {}, order: record, invoice }),
      ),
      isPaymentExpiredTx: vi.fn(
        async () =>
          record.createdAt.getTime() +
            (record.paymentTtlMinutes ?? 30) * 60_000 <=
          Date.now(),
      ),
      markPaidTx: vi.fn(),
      insertEventTx: vi.fn(),
    };
    const subRepo = {
      findPendingVerifyLegTx: vi.fn(async () => null),
      softDeleteDiscountItemsTx: vi.fn(async () => 0),
      recomputeInvoiceTx: vi.fn(async () => ({ totalAmount: "100.00" })),
      settleBalanceTx: vi.fn(async () => "balance-leg"),
      settleInvoiceByVouchersTx: vi.fn(async () => ({ voucherLegId: null })),
      insertCashLegTx: vi.fn(),
    };
    const promotion = {
      reserveForOrder: vi.fn(async () => []),
      finalizeReserved: vi.fn(),
    };
    const service = new OrderService(
      repo as never,
      subRepo as never,
      { assertTierAvailable: vi.fn() } as never,
      promotion as never,
    );
    const fulfill = vi.spyOn(service, "fulfill").mockResolvedValue({} as never);
    const pay = () =>
      service.declarePayment({
        orderId: "ord-1",
        tenantId: "t-1",
        userId: "u-1",
        payChannel: "balance",
      });
    return { pay, repo, subRepo, promotion, fulfill };
  }
  it("settles immediately and activates without an offline payment leg", async () => {
    const f = checkout();
    expect(await f.pay()).toMatchObject({ outcome: "activated" });
    expect(f.subRepo.settleBalanceTx).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: "t-1",
        invoiceId: "inv-1",
        amountYuan: "100.00",
        currency: "CNY",
      }),
    );
    expect(f.subRepo.insertCashLegTx).not.toHaveBeenCalled();
    expect(f.repo.markPaidTx).toHaveBeenCalledTimes(1);
    expect(f.fulfill).toHaveBeenCalledTimes(1);
  });
  it("does not debit an already paid order", async () => {
    const f = checkout({}, true);
    expect(await f.pay()).toMatchObject({ outcome: "already_settled" });
    expect(f.subRepo.settleBalanceTx).not.toHaveBeenCalled();
  });
  it("rejects a duplicate subscription before debiting the wallet or reserving vouchers", async () => {
    const f = checkout();
    f.repo.assertNoOtherSubscription.mockRejectedValueOnce(
      new ConflictException({ code: "SUBSCRIPTION_ALREADY_EXISTS" }),
    );
    await expect(f.pay()).rejects.toMatchObject({
      response: { code: "SUBSCRIPTION_ALREADY_EXISTS" },
    });
    expect(f.subRepo.settleBalanceTx).not.toHaveBeenCalled();
    expect(f.promotion.reserveForOrder).not.toHaveBeenCalled();
    expect(f.repo.markPaidTx).not.toHaveBeenCalled();
    expect(f.fulfill).not.toHaveBeenCalled();
  });
  it("rejects cross-tenant payment before reserving vouchers", async () => {
    const f = checkout({ tenantId: "other" });
    await expect(f.pay()).rejects.toThrow("归属");
    expect(f.promotion.reserveForOrder).not.toHaveBeenCalled();
  });
  it("rejects expired orders without debiting", async () => {
    const f = checkout({ createdAt: new Date(Date.now() - 60 * 60_000) });
    await expect(f.pay()).rejects.toThrow("超时");
    expect(f.subRepo.settleBalanceTx).not.toHaveBeenCalled();
  });
  it("propagates insufficient funds without marking paid or activating", async () => {
    const f = checkout();
    f.subRepo.settleBalanceTx.mockRejectedValueOnce(
      new ConflictException("余额不足"),
    );
    await expect(f.pay()).rejects.toThrow("余额不足");
    expect(f.repo.markPaidTx).not.toHaveBeenCalled();
    expect(f.fulfill).not.toHaveBeenCalled();
  });
  it("keeps a successful debit settled if fulfillment needs retry", async () => {
    const f = checkout();
    f.fulfill.mockRejectedValueOnce(new Error("retry"));
    expect(await f.pay()).toMatchObject({ outcome: "activating" });
    expect(f.subRepo.settleBalanceTx).toHaveBeenCalledTimes(1);
  });
  it("bases a wallet refund only on actual wallet funds, excluding voucher value", async () => {
    const { service, orders } = build(
      order({ status: "fulfilled", fulfilledAt: new Date() }),
      null,
    );
    orders.getRefundBasis.mockResolvedValueOnce({
      balancePaidAmount: 60,
      earlierFulfilledCount: 0,
      usageRatio: 0,
      consumableShare: 0.5,
      payRecordId: "pay",
      payChannel: null,
      invoiceId: "inv",
      existingRefundId: null,
    });
    expect(await service.getRefundEligibility("ord-1")).toMatchObject({
      paidAmount: "60.00",
      amount: "60.00",
    });
  });
  it("automatically returns an approved refund to the original wallet", async () => {
    const { service, orders } = build(order({ status: "fulfilled" }), null);
    orders.isBalancePaidOrder.mockResolvedValue(true);
    orders.getRefundById
      .mockResolvedValueOnce(refundView())
      .mockResolvedValueOnce(refundView({ auditStatus: "approved" }));
    expect(
      await service.auditRefund("rfd-1", {
        decision: "approved",
        remark: "ok",
        operatorId: "op",
      }),
    ).toMatchObject({ refundStatus: "success" });
    expect(orders.executeRefund).toHaveBeenCalledTimes(1);
  });
  it("never starts an external refund transfer for a wallet-paid order", async () => {
    const { service, orders } = build(order({ status: "fulfilled" }), null);
    orders.isBalancePaidOrder.mockResolvedValue(true);
    orders.getRefundById.mockResolvedValueOnce(
      refundView({ auditStatus: "approved" }),
    );
    await expect(
      service.initiateRefundTransfer(
        "rfd-1",
        { channel: "alipay", reference: "ref" },
        { actorType: "operator", actorId: "op" },
      ),
    ).rejects.toThrow("原租户余额");
    expect(orders.markRefundTransferInitiated).not.toHaveBeenCalled();
  });
});

// ============================================================================
// Both repositories must share the application wallet port.
// ============================================================================
describe("wallet settlement wiring", () => {
  it("connects and disconnects both transaction paths", () => {
    const orders = { setWalletSettlement: vi.fn() };
    const subscriptions = { setWalletSettlement: vi.fn() };
    const service = new OrderService(
      orders as never,
      subscriptions as never,
      {} as never,
      {} as never,
    );
    const port = { postInTransaction: vi.fn() };
    service.setWalletSettlement(port);
    service.setWalletSettlement(null);
    for (const repo of [orders, subscriptions])
      expect(repo.setWalletSettlement.mock.calls).toEqual([[port], [null]]);
  });
});

describe("OrderService fulfillment transaction boundaries", () => {
  it("passes the same client to every fulfillment primitive before customer messaging", async () => {
    const h = build(
      order({
        intent: "upgrade",
        fromSubscriptionId: "sub-1",
        autoRenew: true,
        leftoverAmount: "0.25",
      }),
      sub({ planVersionId: PV_FREE }),
    );
    const notify = vi.fn(async () => {
      expect(h.boundaries.at(-1)).toBe("commit");
    });
    h.service.setCustomerNotifier({ notify });
    await h.service.fulfill("ord-1", { actorType: "customer", actorId: "u-1" });
    expect(h.orders.lockFulfillmentWorkspace).toHaveBeenCalledExactlyOnceWith(
      WS,
      h.transaction,
    );
    expect(h.subscriptions.getSubscription).toHaveBeenCalledWith(
      "sub-1",
      h.transaction,
      true,
    );
    expect(h.subscriptions.upgradeSubscription).toHaveBeenCalledWith(
      "sub-1",
      PV_PRO,
      "u-1",
      expect.any(String),
      h.transaction,
    );
    expect(h.orders.applySubscriptionTerms).toHaveBeenCalledWith(
      "sub-1",
      expect.objectContaining({ mode: "upgrade" }),
      h.transaction,
    );
    expect(h.subscriptions.setAutoRenew).toHaveBeenCalledWith(
      "sub-1",
      true,
      expect.anything(),
      h.transaction,
    );
    expect(h.orders.grantLeftoverToPrepaid).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      h.transaction,
    );
    expect(h.orders.markFulfilled).toHaveBeenCalledWith(
      "ord-1",
      "sub-1",
      expect.anything(),
      h.transaction,
    );
    expect(notify).toHaveBeenCalledOnce();
  });
  it("does not issue a customer message when a later order write aborts", async () => {
    const h = build(order(), null);
    h.orders.markFulfilled.mockRejectedValueOnce(
      new Error("event unavailable"),
    );
    const notify = vi.fn();
    h.service.setCustomerNotifier({ notify });
    await expect(
      h.service.fulfill("ord-1", { actorType: "system", actorId: null }),
    ).rejects.toThrow("event unavailable");
    expect(h.boundaries).toEqual(["begin", "rollback"]);
    expect(notify).not.toHaveBeenCalled();
  });
  it("does not accept a lost CAS merely because a reread claims another fulfillment", async () => {
    const h = build(order(), null);
    h.orders.markFulfilled.mockResolvedValueOnce(false);
    h.orders.getById.mockResolvedValueOnce(
      order({ status: "fulfilled", subscriptionId: "other-sub" }),
    );
    await expect(
      h.service.fulfill("ord-1", { actorType: "system", actorId: null }),
    ).rejects.toThrow(/履约未落地/);
    expect(h.boundaries).toEqual(["begin", "rollback"]);
  });
});
