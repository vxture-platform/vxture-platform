/**
 * Verifies transactional customer notice scheduling for Admin subscription actions.
 * @package @vxture/bff-admin
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-17
 */
import { describe, it, expect, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import type { Request } from "express";
// ⚠️ 跨层引用: Exercise the operator use case through the real HTTP handler.
import { OperatorSubscriptionService } from "@vxture/service-subscription";
import { SubscriptionsRouter } from "./subscriptions.router";
import type { RequestContext } from "../types/console.types";

const OPERATOR_ID = "11111111-1111-4111-8111-111111111111";
const SUB_ID = "22222222-2222-4222-8222-222222222222";
const TENANT_ID = "33333333-3333-4333-8333-333333333333";
const PLAN_VERSION_ID = "44444444-4444-4444-8444-444444444444";

function makeReq(): Request & RequestContext {
  return {
    user: { id: OPERATOR_ID },
    capabilities: ["commerce:subscription.manage"],
    ip: "127.0.0.1",
    headers: {},
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as Request & RequestContext;
}

interface HarnessOptions {
  /** 锁行时读到的状态（续期的常态是 active —— 状态什么都没变）。 */
  status?: string;
  /** 周期单位；perpetual 那一档的「有没有新到期日」由服务层判，不在本层。 */
  cycleUnit?: string;
}

function harness(options: HarnessOptions = {}) {
  const status = options.status ?? "active";
  // Capture the transaction state at the time of enqueue.
  const txCalls: string[] = [];
  const query = vi.fn(async (sql: string) => {
    const text = String(sql).trim().toLowerCase();
    txCalls.push(text);
    if (/for update of s/.test(text)) {
      return {
        rows: [
          {
            id: SUB_ID,
            tenant_id: TENANT_ID,
            status,
            auto_renew: true,
            cycle_unit: options.cycleUnit ?? "month",
            cycle_count: 1,
            end_at: new Date(Date.now() + 30 * 86400_000),
            effective_end_at: new Date(Date.now() + 30 * 86400_000),
            subscription_kind: "paid",
            plan_version_id: PLAN_VERSION_ID,
          },
        ],
      };
    }
    if (text.startsWith("insert into metering.subscription_histories")) {
      return { rows: [{ id: "history-1" }] };
    }
    if (/update metering\.subscription_suspensions/.test(text)) {
      return { rows: [{ id: "episode-1", auto_renew_before: true }] };
    }
    return { rows: [] };
  });
  const client = { query, release: vi.fn() } as unknown as PoolClient;
  const rwPool = {
    connect: vi.fn(async () => client),
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
  } as unknown as Pool;

  const txCallsWhenEnqueued: string[][] = [];
  const enqueueOperatorStatusNotice = vi.fn(async () => {
    txCallsWhenEnqueued.push([...txCalls]);
  });
  const recordCancellationSettlement = vi.fn(async () => undefined);
  const complete = vi.fn(async () => {
    expect(txCalls).not.toContain("commit");
  });
  const subscriptions = {
    applyExternalStatusChange: complete,
    enqueueOperatorStatusNotice,
    settleSuspensionExtension: vi.fn(async () => 0),
    reanchorAfterPeriodRestart: vi.fn(async () => 0),
  };
  const orders = { recordCancellationSettlement };

  const router = new SubscriptionsRouter(
    // 只读池回空行 ⇒ 详情读回 404；本线只看事务与提交之后那几次调用。
    {
      query: vi.fn(async () => ({ rows: [] as unknown[] })),
    } as unknown as Pool,
    new OperatorSubscriptionService(rwPool, subscriptions, orders),
  );

  return {
    router,
    complete,
    notify: enqueueOperatorStatusNotice,
    recordCancellationSettlement,
    client,
    txCalls,
    txCallsWhenEnqueued,
  };
}

/** 详情读回会 404（只读池回空行）——到那一步该发的已经发完了。 */
async function run(
  h: ReturnType<typeof harness>,
  body: Record<string, unknown>,
): Promise<unknown> {
  return h.router
    .runSubscriptionAction(makeReq(), SUB_ID, body)
    .catch((e: unknown) => e);
}

describe("运营代客续期 → 客户通知", () => {
  it("续期发恰好一条，动作码是 renewed", async () => {
    const h = harness();

    await run(h, { action: "renew", reason: "合同已续签" });

    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify).toHaveBeenCalledWith(
      SUB_ID,
      "history-1",
      "renewed",
      expect.anything(),
    );
  });

  it("状态一点没变也要发 —— 判据是动作，不是状态转移", async () => {
    // active 上续期：fromStatus === toStatus === "active"。此前这一档就是因为挂在
    // `fromStatus !== toStatus` 上而永远发不出去，而真正变了的是服务期。
    const h = harness({ status: "active" });

    await run(h, { action: "renew" });

    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify).toHaveBeenCalledWith(
      SUB_ID,
      "history-1",
      "renewed",
      expect.anything(),
    );
  });

  it("冻结中续期发的是 renewed，不是 resumed（别把两件事混成一件）", async () => {
    const h = harness({ status: "suspended" });

    await run(h, { action: "renew", reason: "合同已续签" });

    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify).toHaveBeenCalledWith(
      SUB_ID,
      "history-1",
      "renewed",
      expect.anything(),
    );
  });

  it("enqueues the notice between history and commit on the same client", async () => {
    const h = harness();

    await run(h, { action: "renew" });

    expect(h.txCallsWhenEnqueued).toHaveLength(1);
    expect(h.txCallsWhenEnqueued[0]).not.toContain("commit");
    expect(
      h.txCallsWhenEnqueued[0]?.some((sql) =>
        sql.startsWith("insert into metering.subscription_histories"),
      ),
    ).toBe(true);
    expect(h.notify).toHaveBeenCalledWith(
      SUB_ID,
      "history-1",
      "renewed",
      h.client,
    );
    expect(h.txCalls.at(-1)).toBe("commit");
    expect(h.txCallsWhenEnqueued[0]).not.toContain("rollback");
  });

  it("事务回滚 → 一条不发（续期没发生，就没有可通知的事）", async () => {
    const h = harness({ status: "cancelled" }); // 终态续期 → 409，事务回滚

    const err = await run(h, { action: "renew" });

    expect(err).toBeInstanceOf(Error);
    expect(h.txCalls).toContain("rollback");
    expect(h.txCalls).not.toContain("commit");
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("suspend / resume 两档没变", async () => {
    const s = harness({ status: "active" });
    await run(s, {
      action: "suspend",
      reason: "平台迁移",
      suspendReason: "platform_ops",
    });
    expect(s.notify).toHaveBeenCalledTimes(1);
    expect(s.notify).toHaveBeenCalledWith(
      SUB_ID,
      "history-1",
      "suspended",
      expect.anything(),
    );

    const r = harness({ status: "suspended" });
    await run(r, { action: "resume", reason: "复核完成" });
    expect(r.notify).toHaveBeenCalledTimes(1);
    expect(r.notify).toHaveBeenCalledWith(
      SUB_ID,
      "history-1",
      "resumed",
      expect.anything(),
    );
  });

  it("退订仍然只走结算：这里一条不发，退订通知由恢复作业派发", async () => {
    // 同一件事两个写者就会发两条：退订的客户消息按**退款结果**分三条，那是
    // recordCancellationSettlement 的职责（它还要决定发给谁）。这一层再发一条就是重复。
    const h = harness({ status: "active" });

    await run(h, { action: "cancel", reason: "客户不再续约" });

    expect(h.notify).not.toHaveBeenCalled();
    expect(h.recordCancellationSettlement).toHaveBeenCalledTimes(1);
    expect(h.recordCancellationSettlement).toHaveBeenCalledWith(
      expect.anything(),
      SUB_ID,
      expect.objectContaining({ actorType: "operator" }),
    );
  });
  it("required product enqueue failure rolls back before customer notification", async () => {
    const h = harness();
    h.complete.mockRejectedValue(new Error("outbox unavailable"));
    const error = await run(h, { action: "renew" });
    expect(error).toBeInstanceOf(Error);
    expect(h.txCalls).toContain("rollback");
    expect(h.txCalls).not.toContain("commit");
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.recordCancellationSettlement).not.toHaveBeenCalled();
  });
});
