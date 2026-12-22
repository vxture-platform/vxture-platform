import { describe, it, expect, vi } from "vitest";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import type { Request } from "express";
// ⚠️ 跨层引用: Verify the actual operator use case and its transaction.
import { OperatorSubscriptionService } from "@vxture/service-subscription";
import { SubscriptionsRouter } from "./subscriptions.router";
// ⚠️ 跨层引用: Exercise the Billing transaction with the route contract.
import { BillingService, PgBillingRepository } from "@vxture/service-billing";
import { PaymentsRouter } from "./payments.router";
import { TenantsRouter } from "./tenants.router";
import { BillingRouter } from "./billing.router";
import { notifierSpy } from "../testing/pool-mocks";
import type { RequestContext } from "../types/console.types";
import { UUID_RE } from "./governance.shared";

// C16 — admin-bff transactional write-path coverage. These specs assert the two
// invariants every operator write must uphold and that tsc/lint cannot see:
//   1. Authorization is checked BEFORE any DB connection is taken (a missing
//      capability must never reach the pool — mirrors the C4/C6/TD-027 authz work).
//   2. The transaction is sound: on any thrown invariant the tx is ROLLED BACK and
//      the client is ALWAYS released; only the success path COMMITs.
// Route-declaration-order regression (the C1 defect) is covered separately by
// route-order.spec.ts — not duplicated here.

const OPERATOR_ID = "11111111-1111-4111-8111-111111111111";
const UUID_A = "22222222-2222-4222-8222-222222222222";

function makeReq(capabilities: string[]): Request & RequestContext {
  return {
    user: { id: OPERATOR_ID },
    capabilities,
    ip: "127.0.0.1",
    headers: {},
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as Request & RequestContext;
}

/** A pool whose connect/query throw if touched — proves no DB work happened. */
function noDbPool(): { pool: Pool; connect: ReturnType<typeof vi.fn> } {
  const connect = vi.fn(() => {
    throw new Error("DB must not be touched");
  });
  const query = vi.fn(() => {
    throw new Error("DB must not be touched");
  });
  return { pool: { connect, query } as unknown as Pool, connect };
}

type Responder = (sqlLower: string) => unknown[] | undefined;

/**
 * A programmable transactional client. `query` records every statement and returns
 * `{ rows }` from the responder (default []). `begin`/`commit`/`rollback` and
 * `release` are observable so a test can assert the transaction outcome.
 */
function makeTxClient(responder?: Responder) {
  const calls: string[] = [];
  const release = vi.fn();
  const query = vi.fn(async (sql: string) => {
    const text = String(sql);
    calls.push(text);
    const lower = text.toLowerCase();
    const rows =
      responder?.(lower) ??
      (lower.trim().startsWith("insert into metering.subscription_histories")
        ? [{ id: "history-1" }]
        : []);
    return { rows: rows ?? [] };
  });
  const client = { query, release } as unknown as PoolClient;
  const connect = vi.fn(async () => client);
  const pool = { connect, query: vi.fn() } as unknown as Pool;
  const outcome = () => {
    const norm = calls.map((c) => c.trim().toLowerCase());
    return {
      committed: norm.includes("commit"),
      rolledBack: norm.includes("rollback"),
      released: release.mock.calls.length > 0,
    };
  };
  return { pool, client, calls, release, connect, outcome };
}

/** Test doubles for the lifecycle and settlement work inside the transaction. */
function stubSubscriptions() {
  return {
    enqueueOperatorStatusNotice: vi.fn(async () => undefined),
    applyExternalStatusChange: vi.fn(async () => undefined),
  };
}

function stubOrders() {
  return {
    recordCancellationSettlement: vi.fn(async () => undefined),
  };
}

/** RO pool that must not be reached (all read-back methods are stubbed in tests). */
function dummyRoPool(): Pool {
  return {
    query: vi.fn(() => {
      throw new Error("RO pool must not be touched");
    }),
  } as unknown as Pool;
}

// ───────────────────────── subscriptions: 4 actions ─────────────────────────
describe("subscriptions runSubscriptionAction", () => {
  const MANAGE = ["commerce:subscription.manage"];

  it("rejects a caller without subscription.manage before any DB access", async () => {
    const rw = noDbPool();
    const router = new SubscriptionsRouter(
      noDbPool().pool,
      new OperatorSubscriptionService(
        rw.pool,
        stubSubscriptions(),
        stubOrders(),
      ),
    );
    await expect(
      router.runSubscriptionAction(
        makeReq(["commerce:subscription.read"]),
        UUID_A,
        {
          action: "suspend",
          suspendReason: "platform_ops",
        },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(rw.connect).not.toHaveBeenCalled();
  });

  it("rejects an unknown action before any DB access", async () => {
    const rw = noDbPool();
    const router = new SubscriptionsRouter(
      noDbPool().pool,
      new OperatorSubscriptionService(
        rw.pool,
        stubSubscriptions(),
        stubOrders(),
      ),
    );
    await expect(
      router.runSubscriptionAction(makeReq(MANAGE), UUID_A, {
        action: "explode" as never,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(rw.connect).not.toHaveBeenCalled();
  });

  it("404 + rollback + release when the subscription is missing", async () => {
    const tx = makeTxClient(() => []); // lock returns no row
    const router = new SubscriptionsRouter(
      dummyRoPool(),
      new OperatorSubscriptionService(
        tx.pool,
        stubSubscriptions(),
        stubOrders(),
      ),
    );
    await expect(
      router.runSubscriptionAction(makeReq(MANAGE), UUID_A, {
        action: "suspend",
        suspendReason: "platform_ops",
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    const o = tx.outcome();
    expect(o.committed).toBe(false);
    expect(o.rolledBack).toBe(true);
    expect(o.released).toBe(true);
  });

  it.each([
    ["renew", "cancelled"],
    ["suspend", "suspended"],
    ["suspend", "cancelled"],
    ["resume", "active"],
    ["cancel", "cancelled"],
  ])(
    "409 + rollback + release on invalid transition %s from %s",
    async (action, status) => {
      const tx = makeTxClient((s) =>
        s.includes("for update")
          ? [{ status, tenant_id: UUID_A, end_at: null }]
          : undefined,
      );
      const router = new SubscriptionsRouter(
        dummyRoPool(),
        new OperatorSubscriptionService(
          tx.pool,
          stubSubscriptions(),
          stubOrders(),
        ),
      );
      await expect(
        router.runSubscriptionAction(makeReq(MANAGE), UUID_A, {
          action: action as never,
          /* suspend 现在必带原因（原因轴，2026-09-25）。这一组验的是**状态不变量**，
             所以每条都带上合法原因——否则 suspend 那两行会先吃 400，换个理由变红，
             而 409 那条判据从此再也没被跑到。 */
          suspendReason: "platform_ops",
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      const o = tx.outcome();
      expect(o.committed).toBe(false);
      expect(o.rolledBack).toBe(true);
      expect(o.released).toBe(true);
    },
  );

  it("commits + releases on a valid suspend (active → suspended)", async () => {
    const tx = makeTxClient((s) =>
      s.includes("for update")
        ? [{ status: "active", tenant_id: UUID_A, end_at: null }]
        : undefined,
    );
    const subs = stubSubscriptions();
    const router = new SubscriptionsRouter(
      dummyRoPool(),
      new OperatorSubscriptionService(tx.pool, subs, stubOrders()),
    );
    (
      router as unknown as { loadSubscriptionDetail: unknown }
    ).loadSubscriptionDetail = vi.fn().mockResolvedValue({ id: UUID_A });

    await router.runSubscriptionAction(makeReq(MANAGE), UUID_A, {
      action: "suspend",
      suspendReason: "platform_ops",
    });
    const o = tx.outcome();
    expect(o.committed).toBe(true);
    expect(o.rolledBack).toBe(false);
    expect(o.released).toBe(true);
    // 2026-09-25：冻结要告诉客户（此前服务被停了，客户不知道为什么、不知道找谁）。
    expect(subs.enqueueOperatorStatusNotice).toHaveBeenCalledWith(
      UUID_A,
      "history-1",
      "suspended",
      tx.client,
    );
  });

  it("续订发的是代客续期通知，不是冻结 / 恢复那两条", async () => {
    const tx = makeTxClient((s) =>
      s.includes("for update")
        ? [{ status: "active", tenant_id: UUID_A, end_at: null }]
        : undefined,
    );
    const subs = stubSubscriptions();
    const router = new SubscriptionsRouter(
      dummyRoPool(),
      new OperatorSubscriptionService(tx.pool, subs, stubOrders()),
    );
    (
      router as unknown as { loadSubscriptionDetail: unknown }
    ).loadSubscriptionDetail = vi.fn().mockResolvedValue({ id: UUID_A });

    await router.runSubscriptionAction(makeReq(MANAGE), UUID_A, {
      action: "renew",
    });
    /* renew 把状态置回 active：本来就是 active，状态什么都没变——但**服务期变了**
       （UPDATE 里那段 make_interval），所以 2026-09-28 收尾起这一档要发一条代客续期
       通知。判据因此是**动作**而不是状态转移；按状态判的话这一档永远发不出去。
       这一条仍然钉住「别把 renew 误判成 resume」：动作码必须是 renewed，且只有一条。 */
    expect(subs.enqueueOperatorStatusNotice).toHaveBeenCalledTimes(1);
    expect(subs.enqueueOperatorStatusNotice).toHaveBeenCalledWith(
      UUID_A,
      "history-1",
      "renewed",
      tx.client,
    );
  });

  /*
   * 批 5：本路由用裸 SQL 改状态，此前整条路**不触发任何 provisioning**——退订不发
   * deprovision、暂停/恢复不失效 C2 权益缓存，于是产品侧照旧按旧状态服务。四个动作
   * 现在都要把「从哪到哪」交给 SubscriptionService 的同一套写完成尾。
   */
  it.each([
    ["suspend", "active"],
    ["resume", "suspended"],
    ["cancel", "active"],
    ["renew", "expired"],
  ])("%s（原态 %s）提交前完成必要产品入队", async (action, status) => {
    const tx = makeTxClient((s) =>
      s.includes("for update")
        ? [
            {
              status,
              tenant_id: UUID_A,
              end_at: null,
              plan_version_id: "pv-1",
              cycle_unit: "month",
              cycle_count: 1,
              subscription_kind: "paid",
            },
          ]
        : undefined,
    );
    const subs = stubSubscriptions();
    const router = new SubscriptionsRouter(
      dummyRoPool(),
      new OperatorSubscriptionService(tx.pool, subs, stubOrders()),
    );
    (
      router as unknown as { loadSubscriptionDetail: unknown }
    ).loadSubscriptionDetail = vi.fn().mockResolvedValue({ id: UUID_A });

    await router.runSubscriptionAction(makeReq(MANAGE), UUID_A, {
      action: action as never,
      /* 只有 suspend 会读它；其余动作忽略（原因轴，2026-09-25）。 */
      suspendReason: "platform_ops",
    });
    // before 必须是锁行时读到的状态与版本——hooks 全靠它判「从哪到哪」。
    expect(subs.applyExternalStatusChange).toHaveBeenCalledWith(
      UUID_A,
      { status, planVersionId: "pv-1", endAt: null },
      tx.client,
      { reanchorPools: action === "renew" },
    );
    expect(
      subs.applyExternalStatusChange.mock.invocationCallOrder[0],
    ).toBeLessThan(
      subs.enqueueOperatorStatusNotice.mock.invocationCallOrder[0] ?? Infinity,
    );
  });

  it.each(["renew", "suspend", "resume", "cancel"])(
    "%s rolls back and sends no customer message or refund when required enqueue fails",
    async (action) => {
      const tx = makeTxClient((sql) =>
        sql.includes("for update")
          ? [
              {
                status: action === "resume" ? "suspended" : "active",
                tenant_id: UUID_A,
                plan_version_id: "pv-1",
                end_at: null,
              },
            ]
          : undefined,
      );
      const subs = stubSubscriptions();
      const orders = stubOrders();
      subs.applyExternalStatusChange.mockRejectedValue(
        new Error("required enqueue failed"),
      );
      const router = new SubscriptionsRouter(
        dummyRoPool(),
        new OperatorSubscriptionService(tx.pool, subs, orders),
      );
      await expect(
        router.runSubscriptionAction(makeReq(MANAGE), UUID_A, {
          action,
          suspendReason: "platform_ops",
        }),
      ).rejects.toThrow("required enqueue failed");
      expect(tx.outcome()).toEqual({
        committed: false,
        rolledBack: true,
        released: true,
      });
      expect(subs.enqueueOperatorStatusNotice).not.toHaveBeenCalled();
      expect(orders.recordCancellationSettlement).toHaveBeenCalledTimes(
        action === "cancel" ? 1 : 0,
      );
    },
  );

  it("前置校验就 409 时不补跑写完成尾（什么都没改，别打扰产品侧）", async () => {
    const tx = makeTxClient((s) =>
      s.includes("for update")
        ? [{ status: "suspended", tenant_id: UUID_A, end_at: null }]
        : undefined,
    );
    const subs = stubSubscriptions();
    const router = new SubscriptionsRouter(
      dummyRoPool(),
      new OperatorSubscriptionService(tx.pool, subs, stubOrders()),
    );
    await expect(
      router.runSubscriptionAction(makeReq(MANAGE), UUID_A, {
        action: "suspend",
        suspendReason: "platform_ops",
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(subs.applyExternalStatusChange).not.toHaveBeenCalled();
  });

  it("退订要结算退款，并且以 operator 身份（此前运营代客户退订钱不退、客户不知道）", async () => {
    const tx = makeTxClient((s) =>
      s.includes("for update")
        ? [{ status: "active", tenant_id: UUID_A, end_at: null }]
        : undefined,
    );
    const subs = stubSubscriptions();
    const orders = stubOrders();
    const router = new SubscriptionsRouter(
      dummyRoPool(),
      new OperatorSubscriptionService(tx.pool, subs, orders),
    );
    (
      router as unknown as { loadSubscriptionDetail: unknown }
    ).loadSubscriptionDetail = vi.fn().mockResolvedValue({ id: UUID_A });

    await router.runSubscriptionAction(makeReq(MANAGE), UUID_A, {
      action: "cancel",
    });
    expect(orders.recordCancellationSettlement).toHaveBeenCalledWith(
      expect.anything(),
      UUID_A,
      expect.objectContaining({ actorType: "operator" }),
    );
  });

  it("暂停不结算退款——只有退订才是「钱的事」", async () => {
    const tx = makeTxClient((s) =>
      s.includes("for update")
        ? [{ status: "active", tenant_id: UUID_A, end_at: null }]
        : undefined,
    );
    const orders = stubOrders();
    const router = new SubscriptionsRouter(
      dummyRoPool(),
      new OperatorSubscriptionService(tx.pool, stubSubscriptions(), orders),
    );
    (
      router as unknown as { loadSubscriptionDetail: unknown }
    ).loadSubscriptionDetail = vi.fn().mockResolvedValue({ id: UUID_A });

    await router.runSubscriptionAction(makeReq(MANAGE), UUID_A, {
      action: "suspend",
      suspendReason: "platform_ops",
    });
    expect(orders.recordCancellationSettlement).not.toHaveBeenCalled();
  });

  it("恢复要告诉客户（suspended → active 走 resumed 那条）", async () => {
    const tx = makeTxClient((s) =>
      s.includes("for update")
        ? [{ status: "suspended", tenant_id: UUID_A, end_at: null }]
        : undefined,
    );
    const subs = stubSubscriptions();
    const router = new SubscriptionsRouter(
      dummyRoPool(),
      new OperatorSubscriptionService(tx.pool, subs, stubOrders()),
    );
    (
      router as unknown as { loadSubscriptionDetail: unknown }
    ).loadSubscriptionDetail = vi.fn().mockResolvedValue({ id: UUID_A });

    await router.runSubscriptionAction(makeReq(MANAGE), UUID_A, {
      action: "resume",
    });
    expect(subs.enqueueOperatorStatusNotice).toHaveBeenCalledWith(
      UUID_A,
      "history-1",
      "resumed",
      tx.client,
    );
  });
});

// ───────────────────────── payments: settle + reject ─────────────────────────
describe("payments verifyPayment (settle) / rejectPayment", () => {
  const payRow = (payStatus: string) => ({
    id: UUID_A,
    tenant_id: UUID_A,
    bill_id: UUID_A,
    pay_status: payStatus,
    pay_source: "offline",
    pay_channel: "bank",
    total_amount: 100,
    paid_amount: 0,
    currency: "CNY",
    pay_order_no: "PO-1",
  });

  it("verify rejects a caller without payment.settle before any DB access", async () => {
    const rw = noDbPool();
    const router = new PaymentsRouter(
      noDbPool().pool,
      new BillingService(new PgBillingRepository(rw.pool)),
    );
    await expect(
      router.verifyPayment(makeReq(["commerce:payment.manage"]), UUID_A, {}),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(rw.connect).not.toHaveBeenCalled();
  });

  it("verify rejects an invalid payment id before any DB access", async () => {
    // payments' requireUuid throws Unauthorized (not BadRequest) for a malformed
    // id — an existing contract quirk; the point here is: no DB is touched.
    const rw = noDbPool();
    const router = new PaymentsRouter(
      noDbPool().pool,
      new BillingService(new PgBillingRepository(rw.pool)),
    );
    await expect(
      router.verifyPayment(
        makeReq(["commerce:payment.settle"]),
        "not-a-uuid",
        {},
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(rw.connect).not.toHaveBeenCalled();
  });

  it("404 + rollback + release when the payment is missing", async () => {
    const tx = makeTxClient(() => []);
    const router = new PaymentsRouter(
      dummyRoPool(),
      new BillingService(new PgBillingRepository(tx.pool)),
    );
    await expect(
      router.verifyPayment(makeReq(["commerce:payment.settle"]), UUID_A, {}),
    ).rejects.toBeInstanceOf(NotFoundException);
    const o = tx.outcome();
    expect(o.committed).toBe(false);
    expect(o.rolledBack).toBe(true);
    expect(o.released).toBe(true);
  });

  it("400 + rollback + release when the payment is not in a verifiable status", async () => {
    const tx = makeTxClient((s) =>
      s.includes("from billing.payments") && s.includes("for update")
        ? [payRow("paid")]
        : undefined,
    );
    const router = new PaymentsRouter(
      dummyRoPool(),
      new BillingService(new PgBillingRepository(tx.pool)),
    );
    await expect(
      router.verifyPayment(makeReq(["commerce:payment.settle"]), UUID_A, {}),
    ).rejects.toBeInstanceOf(BadRequestException);
    const o = tx.outcome();
    expect(o.committed).toBe(false);
    expect(o.rolledBack).toBe(true);
    expect(o.released).toBe(true);
  });

  it("commits + releases on a valid settle (pending payment + invoice)", async () => {
    const tx = makeTxClient((s) => {
      if (s.includes("from billing.payments") && s.includes("for update"))
        return [payRow("pending")];
      if (s.includes("from billing.invoices") && s.includes("for update"))
        return [
          {
            id: UUID_A,
            payable_amount: 100,
            paid_amount: 0,
            bill_status: "unpaid",
          },
        ];
      if (s.includes("returning id")) return [{ id: "txn-1" }];
      return undefined;
    });
    const router = new PaymentsRouter(
      dummyRoPool(),
      new BillingService(new PgBillingRepository(tx.pool)),
    );
    (router as unknown as { loadPaymentRecord: unknown }).loadPaymentRecord = vi
      .fn()
      .mockResolvedValue({ id: UUID_A });

    await router.verifyPayment(
      makeReq(["commerce:payment.settle"]),
      UUID_A,
      {},
    );
    const o = tx.outcome();
    expect(o.committed).toBe(true);
    expect(o.rolledBack).toBe(false);
    expect(o.released).toBe(true);
  });

  it("reject rejects a caller without payment.manage before any DB access", async () => {
    const rw = noDbPool();
    const router = new PaymentsRouter(
      noDbPool().pool,
      new BillingService(new PgBillingRepository(rw.pool)),
    );
    await expect(
      router.rejectPayment(makeReq(["commerce:payment.read"]), UUID_A, {}),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(rw.connect).not.toHaveBeenCalled();
  });
});

// ─────────────────────── tenant verifications: approve/reject ───────────────────────
describe("tenant verification approve/reject", () => {
  // 2026-10-03 拆门：approve/reject 判 tenant:verification.review。
  const MANAGE = ["tenant:verification.review"];

  it("approve rejects a caller without the review code before any DB access", async () => {
    const rw = noDbPool();
    const router = new TenantsRouter(
      noDbPool().pool,
      rw.pool,
      notifierSpy().notifier,
    );
    await expect(
      router.approveTenantVerification(
        makeReq(["platform.tenant.read"]),
        UUID_A,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(rw.connect).not.toHaveBeenCalled();
  });

  /* 拆门的反例：这两条就是「门真的分开了」的判据。能改租户资料 ≠ 能下合规裁定；
     拿着整个租户域的读 + 写两码仍然批不了实名审核。
     2026-10-03 之前这两条是**绿**的 —— 那正是被拆掉的那道粗门。 */
  /* 2026-10-03 写这几条时还注入了旧桥合成的粗码 platform.tenant.manage——不带它旧门同样
     403，证明不了「门分开了」。桥 2026-10-04 整个删了（auth.service.spec.ts 钉着），注入集回到
     目录里的真实持码：administrator / operator 今天就是 profile.read + profile.manage。 */
  it("能改租户资料的人（含旧桥合成的粗码）批不了实名审核", async () => {
    const rw = noDbPool();
    const router = new TenantsRouter(
      noDbPool().pool,
      rw.pool,
      notifierSpy().notifier,
    );
    await expect(
      router.approveTenantVerification(
        makeReq(["tenant:profile.read", "tenant:profile.manage"]),
        UUID_A,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(rw.connect).not.toHaveBeenCalled();
  });

  /* 侧门：PUT /:id 的 status 字段写的是 tenancy.tenants.status —— 与
     POST /:id/suspend 同一列同一组值。两条路必须要同一个码，否则「拆门」对
     生命周期这件事只是换了个说法。2026-10-03 之前这两条是**绿**的。 */
  it("profile.manage 不能借 PUT 的 status 字段停用租户", async () => {
    const rw = noDbPool();
    const router = new TenantsRouter(
      noDbPool().pool,
      rw.pool,
      notifierSpy().notifier,
    );
    await expect(
      router.updateTenant(makeReq(["tenant:profile.manage"]), UUID_A, {
        status: "suspended",
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(rw.connect).not.toHaveBeenCalled();
  });

  it("profile.manage 不能借 status='cancelled' 软删租户", async () => {
    const rw = noDbPool();
    const router = new TenantsRouter(
      noDbPool().pool,
      rw.pool,
      notifierSpy().notifier,
    );
    await expect(
      router.updateTenant(makeReq(["tenant:profile.manage"]), UUID_A, {
        status: "cancelled",
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(rw.connect).not.toHaveBeenCalled();
  });

  it("不带 status 的资料 PUT 不需要 lifecycle 码（别把门变成墙）", async () => {
    const rw = noDbPool();
    const router = new TenantsRouter(
      noDbPool().pool,
      rw.pool,
      notifierSpy().notifier,
    );
    // 没有 lifecycle 码也要能走到解析 tenantId 那一步 —— 403 不该在这里出现。
    await expect(
      router.updateTenant(makeReq(["tenant:profile.manage"]), UUID_A, {
        displayName: "新简称",
      }),
    ).rejects.not.toBeInstanceOf(ForbiddenException);
  });

  it("只有租户读码的人改不了租户资料", async () => {
    const rw = noDbPool();
    const router = new TenantsRouter(
      noDbPool().pool,
      rw.pool,
      notifierSpy().notifier,
    );
    await expect(
      router.updateTenant(makeReq(["tenant:profile.read"]), UUID_A, {
        name: "x",
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(rw.connect).not.toHaveBeenCalled();
  });

  it("reject requires a reason before any DB access", async () => {
    const rw = noDbPool();
    const router = new TenantsRouter(
      noDbPool().pool,
      rw.pool,
      notifierSpy().notifier,
    );
    await expect(
      router.rejectTenantVerification(makeReq(MANAGE), UUID_A, {
        reason: "  ",
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(rw.connect).not.toHaveBeenCalled();
  });

  it("404 + rollback + release when the verification is missing", async () => {
    const tx = makeTxClient(() => []);
    const router = new TenantsRouter(
      dummyRoPool(),
      tx.pool,
      notifierSpy().notifier,
    );
    await expect(
      router.approveTenantVerification(makeReq(MANAGE), UUID_A),
    ).rejects.toBeInstanceOf(NotFoundException);
    const o = tx.outcome();
    expect(o.committed).toBe(false);
    expect(o.rolledBack).toBe(true);
    expect(o.released).toBe(true);
  });

  it("commits + releases on a valid approve", async () => {
    const tx = makeTxClient((s) =>
      s.includes("for update")
        ? [{ id: UUID_A, tenant_id: UUID_A }]
        : undefined,
    );
    const router = new TenantsRouter(
      dummyRoPool(),
      tx.pool,
      notifierSpy().notifier,
    );
    (router as unknown as { loadVerification: unknown }).loadVerification = vi
      .fn()
      .mockResolvedValue({ id: UUID_A });

    await router.approveTenantVerification(makeReq(MANAGE), UUID_A);
    const o = tx.outcome();
    expect(o.committed).toBe(true);
    expect(o.rolledBack).toBe(false);
    expect(o.released).toBe(true);
  });
});

// ───────────────────────── billing: routine writes (三写) ─────────────────────────
// The 危-action step-up bypass guards live in billing-action-guard.spec.ts; here we
// cover the routine multi-action endpoint's transaction integrity.
describe("billing runBillAction", () => {
  const MANAGE = ["commerce:billing.manage"];

  it("rejects a caller without billing.manage before any DB access", async () => {
    const rw = noDbPool();
    const router = new BillingRouter(noDbPool().pool, rw.pool);
    await expect(
      router.runBillAction(makeReq(["commerce:billing.read"]), UUID_A, {
        action: "cancel",
        reason: "x",
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(rw.connect).not.toHaveBeenCalled();
  });

  it("409 + rollback + release when cancelling an already-cancelled bill", async () => {
    const tx = makeTxClient((s) =>
      s.includes("for update")
        ? [
            {
              id: UUID_A,
              bill_status: "cancelled",
              paid_amount: 0,
              invoiced_amount: 0,
            },
          ]
        : undefined,
    );
    const router = new BillingRouter(dummyRoPool(), tx.pool);
    await expect(
      router.runBillAction(makeReq(MANAGE), UUID_A, {
        action: "cancel",
        reason: "dup",
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    const o = tx.outcome();
    expect(o.committed).toBe(false);
    expect(o.rolledBack).toBe(true);
    expect(o.released).toBe(true);
  });
});

describe("UUID_RE 只校验格式良好，不校验 RFC 4122 的 version/variant", () => {
  // 回归钉子：原正则要求 version∈[1-5] 且 variant∈[89ab]，把活库里 27 张表的
  // 种子行全判为非法（admin.operator_account 102 行中 100 行不合格，导致
  // requireOperatorId 直接 401）。Postgres 的 uuid 列接受任意 128 位值，
  // 校验器不该比存储层更严。
  it("接受 variant 不在 [89ab] 的合法 uuid（种子 / 导入数据）", () => {
    expect(UUID_RE.test("00000000-0000-4000-c000-000000220089")).toBe(true);
    expect(UUID_RE.test("00000000-0000-4000-d000-000000000001")).toBe(true);
  });

  it("接受 version 位不在 [1-5] 的合法 uuid", () => {
    expect(UUID_RE.test("00000000-0000-0000-0000-000000000000")).toBe(true);
    expect(UUID_RE.test("ffffffff-ffff-ffff-ffff-ffffffffffff")).toBe(true);
  });

  it("仍然拒绝格式不合法的输入", () => {
    for (const bad of [
      "not-a-uuid",
      "00000000-0000-4000-c000-00000022008", // 少一位
      "00000000-0000-4000-c000-0000002200890", // 多一位
      "00000000-0000-4000-c000_000000220089", // 分隔符错
      "0000000g-0000-4000-c000-000000220089", // 非十六进制
      "",
    ]) {
      expect(UUID_RE.test(bad)).toBe(false);
    }
  });
});
