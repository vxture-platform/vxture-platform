/**
 * product-integration-signals.spec.ts —— 接入信号端点（2026-08-31）。
 *
 * 钉四件事，都是「错了不报错」的那类：
 *   1. 键的形状：`<prefix>integration:c2:<productCode>`——platform-api 写的就是这个串，
 *      拼错一个字符等于永远读不到，界面上表现为 C2 永远红。
 *   2. C3 那条 SQL 必须带 `created_at` 下界（分区裁剪）且按 `product_id` 过滤。
 *   3. 键在但形状不对 → 500 `INTEGRATION_SIGNAL_MALFORMED`，不当成「没拉过」。
 *   4. 门与 404 走 `api/products/*` 既有的口径（`product-authz.ts` / `CATALOG_PRODUCT_NOT_FOUND`）。
 *
 * pool 与 redis 都是假的：这个 router 只读，两处读法都在断言里。
 */
import { HttpException } from "@nestjs/common";
import type { Request } from "express";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RpRuntime } from "../oidc/oidc-rp.tokens";
import type { RequestContext } from "../types/request-context";
import {
  CONSUME_LOOKBACK,
  LEGACY_AUTH_KEY_INFIX,
  ProductIntegrationSignalsRouter,
  S2S_LOOKBACK,
  legacyAuthMonth,
  parseEntitlementSignal,
  parseLegacyAuthSignal,
} from "./product-integration-signals.router";

const PRODUCT_ID = "3d9f0c1e-0000-4000-8000-000000000001";

/* E6 的 legacy-auth hash 按 UTC 月取键；把时钟钉死，月份才是确定的。只替换 Date，
   不碰 setTimeout——这个 router 不用计时器，而 vitest 的 Promise 断言不受影响。 */
const NOW = new Date("2026-10-04T12:00:00.000Z");
const MONTH = "2026-10";
const LEGACY_KEY = `vx:${LEGACY_AUTH_KEY_INFIX}${MONTH}`;
const NO_LEGACY = { month: MONTH, monthlyDataAvailable: false, byRoute: {} };

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});

afterAll(() => {
  vi.useRealTimers();
});

function makeReq(
  opts: { capabilities?: string[]; anonymous?: boolean } = {},
): Request & RequestContext {
  return {
    operator: opts.anonymous ? undefined : { id: "op-1", displayName: null },
    capabilities: opts.capabilities ?? ["integration:product.read"],
  } as unknown as Request & RequestContext;
}

interface Fixture {
  issuer?: string;
  clientLogins?: {
    client_id: string;
    realm: string;
    release_channel: string;
    created_at: Date | null;
  }[];
  productCode: string | null;
  usageRow?: { metric_key: string; created_at: Date };
  redisValue?: string | null;
  directEvidence?: string;
  atlasEvidence?: string;
  s2sRow?: {
    target_product: string | null;
    mode: string | null;
    created_at: Date;
  };
  /** 登录：`session.refresh_tokens` 的最近一行（按 product_id 聚合的客户端集合）。 */
  loginRow?: { client_id: string; created_at: Date };
  /** 开通：`status='provisioned'` 的最近一行。 */
  provisionRow?: {
    workspace_id: string;
    provisioned_at: Date;
    /* 回执:同一行 metadata 里取出的两个 jsonb 值;没回执过时两列都是 NULL。 */
    ack_at?: string | null;
    ack_status?: string | null;
    ack_version?: string | null;
    current_version?: string;
    ack_binding?: string | null;
    ack_channel?: string | null;
  };
  /** 环节③：已发布、组件含本产品的套餐版本（最近一个）。 */
  planRow?: { plan_code: string; version_no: number; published_at: Date };
  /** 环节④：覆盖本产品的有效订阅（最近一条）。 */
  subscriptionRow?: { workspace_id: string; status: string; start_at: Date };
  /** 回调投递：`status='delivered'` 的最近一行。 */
  deliveryRow?: {
    event_type: string;
    workspace_id: string;
    response_code: number | null;
    last_attempt_at: Date | null;
  };
  /** E6：本月 legacy-auth hash 的原样内容（HGETALL；键不存在时是空对象）。 */
  legacyAuthHash?: Record<string, string>;
}

function makeRouter(fx: Fixture) {
  const sqls: string[] = [];
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    sqls.push(sql);
    if (/FROM product\.products/.test(sql)) {
      expect(params).toEqual([PRODUCT_ID]);
      return {
        rows: fx.productCode ? [{ product_code: fx.productCode }] : [],
      };
    }
    if (/FROM metering\.usage_events/.test(sql)) {
      expect(params).toEqual([PRODUCT_ID]);
      return { rows: fx.usageRow ? [fx.usageRow] : [] };
    }
    if (/FROM session\.refresh_tokens/.test(sql)) {
      /* 按**产品 id** 聚合：子查询先拿 product_id 取客户端集合，
         而不是拿单个 client_id——一个产品可能有三个渠道客户端。 */
      expect(params).toEqual([PRODUCT_ID]);
      return { rows: fx.clientLogins ?? (fx.loginRow ? [fx.loginRow] : []) };
    }
    if (/FROM provisioning\.provisionings/.test(sql)) {
      expect(params).toEqual([PRODUCT_ID]);
      return { rows: fx.provisionRow ? [fx.provisionRow] : [] };
    }
    if (/FROM provisioning\.webhook_deliveries/.test(sql)) {
      expect(params).toEqual([PRODUCT_ID]);
      return { rows: fx.deliveryRow ? [fx.deliveryRow] : [] };
    }
    if (/FROM product\.plan_versions/.test(sql)) {
      expect(params).toEqual([PRODUCT_ID]);
      return { rows: fx.planRow ? [fx.planRow] : [] };
    }
    if (/FROM metering\.subscriptions/.test(sql)) {
      expect(params).toEqual([PRODUCT_ID]);
      return { rows: fx.subscriptionRow ? [fx.subscriptionRow] : [] };
    }
    if (/FROM support\.audit_logs/.test(sql)) {
      /* 按**产品码**反查，不是产品 id——审计里记的是 caller_product。 */
      expect(params).toEqual(["oidc.token_exchange.issued", fx.productCode]);
      return { rows: fx.s2sRow ? [fx.s2sRow] : [] };
    }
    throw new Error(`unexpected sql: ${sql}`);
  });
  const mget = vi.fn(async () => [
    fx.redisValue ?? null,
    fx.directEvidence ?? null,
    fx.atlasEvidence ?? null,
  ]);
  const hgetall = vi.fn(async () => fx.legacyAuthHash ?? {});
  const router = new ProductIntegrationSignalsRouter(
    { query } as unknown as Pool,
    { mget, hgetall },
    {
      keyPrefix: "vx:",
      ...(fx.issuer ? { config: { issuer: fx.issuer } } : {}),
    } as RpRuntime,
  );
  return { router, sqls, mget, hgetall };
}

async function failure(
  promise: Promise<unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(HttpException);
  const http = error as HttpException;
  return {
    status: http.getStatus(),
    body: http.getResponse() as Record<string, unknown>,
  };
}

describe("GET /api/products/:id/integration-signals", () => {
  it("两条痕迹都在：C2 从 Redis 键解出来，C3 取最近一行", async () => {
    const at = new Date("2026-08-30T08:00:00.000Z");
    const { router, sqls, mget } = makeRouter({
      productCode: "arda",
      usageRow: { metric_key: "tokens", created_at: at },
      redisValue: JSON.stringify({
        lastSeenAt: "2026-08-31T01:02:03.000Z",
        via: "s2s",
        workspaceId: "ws-1",
      }),
    });

    const out = await router.get(makeReq(), PRODUCT_ID);

    expect(out).toEqual({
      clientLogins: [],
      /* 这份 fixture 没给 loginRow——首段缺席是 null，不是报错。 */
      login: null,
      entitlement: {
        lastSeenAt: "2026-08-31T01:02:03.000Z",
        via: "s2s",
        workspaceId: "ws-1",
        reporter: null,
      },
      entitlementEvidence: {
        direct: {
          lastSeenAt: "2026-08-31T01:02:03.000Z",
          via: "s2s",
          workspaceId: "ws-1",
          reporter: null,
        },
        atlas: null,
      },
      consume: { lastEventAt: "2026-08-30T08:00:00.000Z", metricKey: "tokens" },
      s2s: null,
      provision: null,
      provisionAck: null,
      delivery: null,
      plan: null,
      subscription: null,
      legacyAuth: NO_LEGACY,
    });
    expect(mget).toHaveBeenCalledWith(
      "vx:integration:c2:arda",
      "vx:integration:c2:direct:arda",
      "vx:integration:c2:atlas:arda",
    );

    const usageSql = sqls.find((s) => /metering\.usage_events/.test(s))!;
    expect(usageSql).toMatch(/product_id = \$1/);
    expect(usageSql).toContain(`interval '${CONSUME_LOOKBACK}'`);
    expect(usageSql).toMatch(/ORDER BY created_at DESC/);
    expect(usageSql).toMatch(/LIMIT 1/);
  });

  it("returns no monthly legacy data when the Redis hash is missing", async () => {
    const { router, hgetall } = makeRouter({ productCode: "karda" });
    await expect(router.get(makeReq(), PRODUCT_ID)).resolves.toEqual({
      clientLogins: [],
      login: null,
      entitlement: null,
      entitlementEvidence: { direct: null, atlas: null },
      consume: null,
      s2s: null,
      provision: null,
      provisionAck: null,
      delivery: null,
      plan: null,
      subscription: null,
      legacyAuth: NO_LEGACY,
    });
    /* 键的形状与 platform-api 写的同一个串：prefix + infix + UTC 月。 */
    expect(hgetall).toHaveBeenCalledWith(LEGACY_KEY);
  });

  it("E6：本月 legacy-auth hash 只取本产品的 field，按路由给数；别的产品的 field 不混进来", async () => {
    const { router } = makeRouter({
      productCode: "arda",
      legacyAuthHash: {
        "entitlements|arda": "12",
        "usage.consume|arda": "3",
        "usage.consume|karda": "99",
        "provisioning.ack|vxtpl": "1",
      },
    });
    const out = await router.get(makeReq(), PRODUCT_ID);
    expect(out.legacyAuth).toEqual({
      month: MONTH,
      monthlyDataAvailable: true,
      byRoute: { entitlements: 12, "usage.consume": 3 },
    });
  });

  it("reports a present summary without returning other products' counts", async () => {
    const { router } = makeRouter({
      productCode: "arda",
      legacyAuthHash: {
        "entitlements|karda": "5",
        "usage.consume|__other__": "2",
      },
    });
    const result = await router.get(makeReq(), PRODUCT_ID);
    expect(result.legacyAuth).toEqual({
      month: MONTH,
      monthlyDataAvailable: true,
      byRoute: {},
    });
  });

  it("E6：计数不是非负整数 → 500 INTEGRATION_SIGNAL_MALFORMED，不悄悄当成 0", async () => {
    const { router } = makeRouter({
      productCode: "arda",
      legacyAuthHash: { "entitlements|arda": "lots" },
    });
    const { status, body } = await failure(router.get(makeReq(), PRODUCT_ID));
    expect(status).toBe(500);
    expect(body["code"]).toBe("INTEGRATION_SIGNAL_MALFORMED");
  });

  it("开通回执：与开通取同一行，回执缺席时是 null 而不是报错", async () => {
    /* 回执写在 `provisionings.metadata.ack` 里，不改 status/version/provisioned_at——
       所以它和「开通」取的是同一行，两个时间戳答的是两件事:`provision` 是**平台下令**，
       `provisionAck` 是**产品确认**。此前只有前者，而接入检查把它当「开通成功」在读。 */
    const { router } = makeRouter({
      productCode: "arda",
      provisionRow: {
        workspace_id: "ws-1",
        provisioned_at: new Date("2026-08-29T10:00:00.000Z"),
        ack_at: "2026-08-29T10:00:31.000Z",
        ack_status: "ready",
      },
    });
    const out = await router.get(makeReq(), PRODUCT_ID);
    expect(out.provisionAck).toEqual({
      version: null,
      currentVersion: undefined,
      binding: null,
      releaseChannel: null,
      /* 原样带出，不过 toIso——这一列存的是平台自己写进 metadata 的 ISO 串，
         不是列上的 timestamptz。 */
      ackedAt: "2026-08-29T10:00:31.000Z",
      status: "ready",
      workspaceId: "ws-1",
    });
  });

  it("开通回执：产品报 failed 也照实带出，不当成没回执", async () => {
    /* 回执要能说坏消息。把 failed 读成 null，等于把「对方明说建不起来」
       和「对方没理我」画成同一格。 */
    const { router } = makeRouter({
      productCode: "arda",
      provisionRow: {
        workspace_id: "ws-1",
        provisioned_at: new Date("2026-08-29T10:00:00.000Z"),
        ack_at: "2026-08-29T10:00:31.000Z",
        ack_status: "failed",
      },
    });
    const out = await router.get(makeReq(), PRODUCT_ID);
    expect(out.provisionAck?.status).toBe("failed");
  });

  it("开通行在、但从没回执过：provisionAck 是 null，provision 照常有值", async () => {
    const { router } = makeRouter({
      productCode: "arda",
      provisionRow: {
        workspace_id: "ws-1",
        provisioned_at: new Date("2026-08-29T10:00:00.000Z"),
      },
    });
    const out = await router.get(makeReq(), PRODUCT_ID);
    expect(out.provision).not.toBeNull();
    expect(out.provisionAck).toBeNull();
  });
  it("isolates workforce and environment evidence from the customer summary", async () => {
    const { router, sqls } = makeRouter({
      productCode: "arda",
      clientLogins: [
        {
          client_id: "arda-ops",
          realm: "workforce",
          release_channel: "stable",
          created_at: new Date("2026-11-29T01:00:00Z"),
        },
        {
          client_id: "arda-beta",
          realm: "customer",
          release_channel: "beta",
          created_at: new Date("2026-11-28T01:00:00Z"),
        },
        {
          client_id: "arda",
          realm: "customer",
          release_channel: "stable",
          created_at: null,
        },
      ],
    });
    const out = await router.get(makeReq(), PRODUCT_ID);
    expect(out.login?.clientId).toBe("arda-beta");
    expect(out.clientLogins).toEqual([
      {
        clientId: "arda-ops",
        realm: "workforce",
        releaseChannel: "stable",
        lastLoginAt: "2026-11-29T01:00:00.000Z",
      },
      {
        clientId: "arda-beta",
        realm: "customer",
        releaseChannel: "beta",
        lastLoginAt: "2026-11-28T01:00:00.000Z",
      },
      {
        clientId: "arda",
        realm: "customer",
        releaseChannel: "stable",
        lastLoginAt: null,
      },
    ]);
    const sql = sqls.find((value) => value.includes("LATERAL"))!;
    expect(sql).toContain("FROM admin.operator_refresh_token");
    expect(sql).toContain("c.realm = 'workforce'");
    expect(sql).toContain("rt.client_id = c.client_id");
  });

  it("delivers the configured issuer without guessing an environment URL", async () => {
    const { router } = makeRouter({
      productCode: "karda",
      issuer: "https://accounts.example.test",
    });
    expect((await router.get(makeReq(), PRODUCT_ID)).issuer).toBe(
      "https://accounts.example.test",
    );
  });

  it("登录：按 product_id 聚合客户端，不按单个 client_id", async () => {
    const { router, sqls } = makeRouter({
      productCode: "arda",
      loginRow: {
        client_id: "arda-beta",
        created_at: new Date("2026-09-17T02:00:00Z"),
      },
    });
    const out = await router.get(makeReq(), PRODUCT_ID);
    expect(out.login).toEqual({
      lastLoginAt: "2026-09-17T02:00:00.000Z",
      clientId: "arda-beta",
    });
    const sql = sqls.find((x) => /session\.refresh_tokens/.test(x))!;
    /* 子查询走 oidc_clients，条件是 product_id + client_kind——这才能覆盖
       stable / beta / canary 三个渠道。 */
    expect(sql).toMatch(/FROM appoidc\.oidc_clients/);
    expect(sql).toMatch(/c\.product_id = \$1/);
    expect(sql).toMatch(/c\.client_kind = 'product'/);
  });

  it("登录：**不带** created_at 下界（refresh_tokens 不是分区表）", async () => {
    /* 照搬 C3 的时间窗会把「半年前登过、至今在用」的产品判成没人登过。 */
    const { router, sqls } = makeRouter({ productCode: "arda" });
    await router.get(makeReq(), PRODUCT_ID);
    const sql = sqls.find((x) => /session\.refresh_tokens/.test(x))!;
    expect(sql).not.toMatch(/created_at >= now\(\)/);
  });

  it("开通与投递：判 status，且**不带**时间下界（这两张表不是分区表）", async () => {
    const { router, sqls } = makeRouter({
      productCode: "arda",
      provisionRow: {
        workspace_id: "ws-1",
        provisioned_at: new Date("2026-08-29T10:00:00.000Z"),
      },
      deliveryRow: {
        event_type: "grant.invalidated",
        workspace_id: "ws-1",
        response_code: 200,
        last_attempt_at: new Date("2026-08-30T11:00:00.000Z"),
      },
    });

    const out = await router.get(makeReq(), PRODUCT_ID);
    expect(out.provision).toEqual({
      lastProvisionedAt: "2026-08-29T10:00:00.000Z",
      workspaceId: "ws-1",
    });
    expect(out.delivery).toEqual({
      eventType: "grant.invalidated",
      workspaceId: "ws-1",
      responseCode: 200,
      lastAttemptAt: "2026-08-30T11:00:00.000Z",
    });

    const provSql = sqls.find((x) => /provisioning\.provisionings/.test(x))!;
    /* 判 `status='provisioned'` 而不是「有行」：行在 pending 时就已经存在，
       那只说明有人点了开通，不说明开通成功。 */
    expect(provSql).toMatch(/status = 'provisioned'/);
    expect(provSql).toMatch(/product_id = \$1/);

    const delSql = sqls.find((x) => /webhook_deliveries/.test(x))!;
    /* 判 `status='delivered'` 而**不是** `delivered_at`。2026-09-17 起 markDelivered
       已经写 `delivered_at` 了，但这条断言不跟着改：status 是状态机的权威，
       时间戳是派生记录；而且补写之前落库的存量行 `delivered_at` 永远是 NULL，
       换判据会把那些已经投成的行全判成未投递。 */
    expect(delSql).toMatch(/status = 'delivered'/);
    expect(delSql).not.toMatch(/delivered_at\s*IS NOT NULL/);

    /* **两条都不带 `created_at` 下界**：这两张表没有 PARTITION BY，不需要裁剪。
       C3 那条带下界是因为 usage_events 按月分区——照着它抄一个时间窗到这里，
       会把「半年前开通、至今在用」的产品判成没开通过。这一条就是拦那个的。 */
    expect(provSql).not.toContain("interval");
    expect(delSql).not.toContain("interval");
  });

  it("环节③④：套餐已发布按组件反查、订阅只认 active/trialing 且走 plan_components", async () => {
    const { router, sqls } = makeRouter({
      productCode: "arda",
      planRow: {
        plan_code: "arda-pro",
        version_no: 2,
        published_at: new Date("2026-09-20T00:00:00.000Z"),
      },
      subscriptionRow: {
        workspace_id: "ws-9",
        status: "trialing",
        start_at: new Date("2026-09-21T00:00:00.000Z"),
      },
    });
    const out = await router.get(makeReq(), PRODUCT_ID);
    expect(out.plan).toEqual({
      planCode: "arda-pro",
      versionNo: 2,
      publishedAt: "2026-09-20T00:00:00.000Z",
    });
    expect(out.subscription).toEqual({
      workspaceId: "ws-9",
      status: "trialing",
      startAt: "2026-09-21T00:00:00.000Z",
    });
    /* 判据落在 SQL 上：套餐按 status='published' + 组件含本产品；订阅按状态白名单 +
       plan_components 反查，不碰 subscriptions 上任何冗余产品列。 */
    const planSql = sqls.find((q) => /FROM product\.plan_versions/.test(q))!;
    expect(planSql).toMatch(/pv\.status = 'published'/);
    expect(planSql).toMatch(/plan_components pc/);
    expect(planSql).toMatch(/pc\.product_id = \$1/);
    const subSql = sqls.find((q) => /FROM metering\.subscriptions/.test(q))!;
    expect(subSql).toMatch(/s\.status IN \('active', 'trialing'\)/);
    expect(subSql).toMatch(/plan_components pc/);
    expect(subSql).not.toMatch(/s\.product_id/);
  });

  it("C1 出站：从换票审计读出来，且按产品码而不是产品 id 反查", async () => {
    const { router, sqls } = makeRouter({
      productCode: "arda",
      s2sRow: {
        target_product: "atlas",
        mode: "obo",
        created_at: new Date("2026-08-30T09:00:00.000Z"),
      },
    });

    const out = await router.get(makeReq(), PRODUCT_ID);
    expect(out.s2s).toEqual({
      lastSeenAt: "2026-08-30T09:00:00.000Z",
      target: "atlas",
      mode: "obo",
    });

    const sql = sqls.find((x) => /support\.audit_logs/.test(x))!;
    /* 三条判据缺一不可：只按 action 查会把别的产品的换票算到本产品头上；
       不带 result 会把失败的尝试算成接通；不带时间下界，分区表不裁剪。 */
    expect(sql).toMatch(/after->>'caller_product' = \$2/);
    expect(sql).toMatch(/result = 'success'/);
    expect(sql).toContain(`interval '${S2S_LOOKBACK}'`);
    expect(sql).toMatch(/ORDER BY created_at DESC/);
    expect(sql).toMatch(/LIMIT 1/);
  });

  it("C1 出站：审计行缺 target/mode 不让整条信号消失", async () => {
    /* 旧审计行可能没有这两个 jsonb 键。那不是故障——「换过票」这个结论仍然成立，
       不该因为缺一个展示字段就退回「没换过」。 */
    const { router } = makeRouter({
      productCode: "arda",
      s2sRow: {
        target_product: null,
        mode: null,
        created_at: new Date("2026-08-30T09:00:00.000Z"),
      },
    });
    const out = await router.get(makeReq(), PRODUCT_ID);
    expect(out.s2s?.lastSeenAt).toBe("2026-08-30T09:00:00.000Z");
    expect(out.s2s?.target).toBeTruthy();
  });

  it("产品不存在 → 404 CATALOG_PRODUCT_NOT_FOUND，不碰 Redis", async () => {
    const { router, mget, hgetall } = makeRouter({ productCode: null });
    const { status, body } = await failure(router.get(makeReq(), PRODUCT_ID));
    expect(status).toBe(404);
    expect(body["code"]).toBe("CATALOG_PRODUCT_NOT_FOUND");
    expect(mget).not.toHaveBeenCalled();
    expect(hgetall).not.toHaveBeenCalled();
  });

  it("id 不是 uuid → 400 VALIDATION_INVALID_UUID，带 field", async () => {
    const { router } = makeRouter({ productCode: "arda" });
    const { status, body } = await failure(router.get(makeReq(), "nope"));
    expect(status).toBe(400);
    expect(body["code"]).toBe("VALIDATION_INVALID_UUID");
    expect(body["field"]).toBe("id");
  });

  it("没有 product.read / manage 能力 → 403 NOT_ENTITLED；没会话 → 401", async () => {
    const { router } = makeRouter({ productCode: "arda" });
    const denied = await failure(
      router.get(
        makeReq({ capabilities: ["capability:runos.read"] }),
        PRODUCT_ID,
      ),
    );
    expect(denied.status).toBe(403);
    expect(denied.body["code"]).toBe("NOT_ENTITLED");

    const anon = await failure(
      router.get(makeReq({ anonymous: true }), PRODUCT_ID),
    );
    expect(anon.status).toBe(401);
    expect(anon.body["code"]).toBe("AUTH_NO_SESSION");
  });

  it("键在但不是契约形状 → 500 INTEGRATION_SIGNAL_MALFORMED，不当成没拉过", async () => {
    const { router } = makeRouter({
      productCode: "arda",
      redisValue: JSON.stringify({ seen: true }),
    });
    const { status, body } = await failure(router.get(makeReq(), PRODUCT_ID));
    expect(status).toBe(500);
    expect(body["code"]).toBe("INTEGRATION_SIGNAL_MALFORMED");
    expect(body["retryable"]).toBe(false);
  });
});

describe("C2 attribution evidence", () => {
  const newer = "2026-12-29T11:00:00.000Z";
  const older = "2026-12-29T10:00:00.000Z";

  it("preserves direct and Atlas evidence when the compatibility summary shows a legacy read", async () => {
    const { router } = makeRouter({
      productCode: "arda",
      redisValue: JSON.stringify({ lastSeenAt: newer, via: "internal-auth" }),
      directEvidence: JSON.stringify({
        lastSeenAt: older,
        via: "s2s",
        requestId: "direct",
      }),
      atlasEvidence: JSON.stringify({
        lastSeenAt: older,
        via: "s2s",
        reporter: "atlas",
        requestId: "atlas",
      }),
    });
    await expect(router.get(makeReq(), PRODUCT_ID)).resolves.toMatchObject({
      entitlement: { via: "internal-auth" },
      entitlementEvidence: {
        direct: { reporter: null, requestId: "direct" },
        atlas: { reporter: "atlas", requestId: "atlas" },
      },
    });
  });

  it("uses newer compatible Atlas evidence without misattributing a legacy write", async () => {
    const { router } = makeRouter({
      productCode: "arda",
      redisValue: JSON.stringify({
        lastSeenAt: newer,
        via: "s2s",
        reporter: "atlas",
      }),
      directEvidence: JSON.stringify({
        lastSeenAt: newer,
        via: "internal-auth",
      }),
      atlasEvidence: JSON.stringify({
        lastSeenAt: older,
        via: "s2s",
        reporter: "atlas",
      }),
    });
    await expect(router.get(makeReq(), PRODUCT_ID)).resolves.toMatchObject({
      entitlementEvidence: {
        direct: null,
        atlas: { lastSeenAt: newer, reporter: "atlas" },
      },
    });
  });

  it("keeps the existing checklist evidence when an optional source record is malformed", async () => {
    const { router } = makeRouter({
      productCode: "arda",
      redisValue: JSON.stringify({ lastSeenAt: newer, via: "s2s" }),
      atlasEvidence: "malformed-json",
    });
    await expect(router.get(makeReq(), PRODUCT_ID)).resolves.toMatchObject({
      entitlement: { lastSeenAt: newer, via: "s2s" },
      entitlementEvidence: { direct: { lastSeenAt: newer }, atlas: null },
    });
  });
});

describe("parseEntitlementSignal", () => {
  it("null 键 = 没拉过", () => {
    expect(parseEntitlementSignal(null, "k")).toBeNull();
  });

  it("workspaceId / reporter 缺省或非字符串落 null，其余两字段原样", () => {
    expect(
      parseEntitlementSignal(
        JSON.stringify({ lastSeenAt: "t", via: "internal-auth" }),
        "k",
      ),
    ).toEqual({
      lastSeenAt: "t",
      via: "internal-auth",
      workspaceId: null,
      reporter: null,
    });
    expect(
      parseEntitlementSignal(
        JSON.stringify({ lastSeenAt: "t", via: "s2s", reporter: 7 }),
        "k",
      ),
    ).toMatchObject({ reporter: null });
  });

  it("代上报（决策 3 PR C）：platform-api 写的 reporter 原样带出", () => {
    expect(
      parseEntitlementSignal(
        JSON.stringify({
          lastSeenAt: "t",
          via: "s2s",
          workspaceId: "ws-1",
          reporter: "atlas",
        }),
        "k",
      ),
    ).toEqual({
      lastSeenAt: "t",
      via: "s2s",
      workspaceId: "ws-1",
      reporter: "atlas",
    });
  });

  it("非 JSON 抛 500", () => {
    expect(() => parseEntitlementSignal("{not json", "k")).toThrow(
      HttpException,
    );
  });
});

describe("E6 · legacyAuthMonth / parseLegacyAuthSignal", () => {
  it("月份按 UTC，不按本地时区", () => {
    expect(legacyAuthMonth(new Date("2026-10-31T23:59:59.000Z"))).toBe(
      "2026-10",
    );
    expect(legacyAuthMonth(new Date("2026-11-01T00:00:00.000Z"))).toBe(
      "2026-11",
    );
  });

  it("uses the requested UTC month even when there are no aggregate fields", () => {
    expect(parseLegacyAuthSignal({}, "arda", "2026-10", "k")).toEqual({
      month: "2026-10",
      monthlyDataAvailable: false,
      byRoute: {},
    });
  });

  it("只留本产品的 field；产品码里带 | 也按第一个 | 切（route 不含 |）", () => {
    expect(
      parseLegacyAuthSignal(
        { "entitlements|arda": "2", "entitlements|karda": "5" },
        "arda",
        "2026-10",
        "k",
      ).byRoute,
    ).toEqual({ entitlements: 2 });
  });

  it("没有 | 的 field 是本方故障 → 500", () => {
    expect(() =>
      parseLegacyAuthSignal({ garbage: "1" }, "arda", "2026-10", "k"),
    ).toThrow(HttpException);
  });

  it("负数 / 小数 / 非数字都是本方故障 → 500", () => {
    for (const bad of ["-1", "1.5", "NaN", ""]) {
      expect(() =>
        parseLegacyAuthSignal(
          { "entitlements|arda": bad },
          "arda",
          "2026-10",
          "k",
        ),
      ).toThrow(HttpException);
    }
  });
});

describe("C2 request correlation evidence", () => {
  it("retains a safe request ID alongside the actual credential", () => {
    expect(
      parseEntitlementSignal(
        JSON.stringify({
          lastSeenAt: "2026-12-01T00:00:00Z",
          via: "s2s",
          requestId: "req_p2-123",
        }),
        "test",
      ),
    ).toMatchObject({ via: "s2s", requestId: "req_p2-123" });
  });
  it("does not expose token-shaped correlation input", () => {
    expect(
      parseEntitlementSignal(
        JSON.stringify({
          lastSeenAt: "2026-12-01T00:00:00Z",
          via: "s2s",
          requestId: "Bearer unsafe.value",
        }),
        "test",
      ),
    ).not.toHaveProperty("requestId");
  });
});

// ============================================================================
// Lifecycle generation evidence
// ============================================================================
describe("ACK generation signal projection", () => {
  it.each(["2", "3"])(
    "exposes current and accepted versions separately: %s",
    async (current_version) => {
      const { router } = makeRouter({
        productCode: "arda",
        provisionRow: {
          workspace_id: "ws-1",
          provisioned_at: new Date("2026-12-01T00:00:00Z"),
          ack_at: "2026-12-01T00:00:01Z",
          ack_status: "ready",
          ack_version: "2",
          current_version,
          ack_binding: "bound",
          ack_channel: "stable",
        },
      });
      const out = await router.get(makeReq(), PRODUCT_ID);
      expect(out.provisionAck).toMatchObject({
        version: "2",
        currentVersion: current_version,
        binding: "bound",
        releaseChannel: "stable",
      });
    },
  );
});
