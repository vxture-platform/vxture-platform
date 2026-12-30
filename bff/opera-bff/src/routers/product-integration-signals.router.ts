/**
 * product-integration-signals.router.ts — 接入信号：平台自己看得见的接入事实。
 * @package @vxture/bff-opera
 * @layer Application
 * @category router
 * @description
 *   上线检查此前把 C2 权益接入、C3 计量上报写成「平台从外面观测不到」，靠操作员按对方
 *   回报勾。这不成立：对方接通之后，两件事都会在平台自己的存储里留下痕迹——
 *
 *   - **C2**：产品调 `GET /platform/entitlements`（platform-api），每次成功读取会在
 *     Redis 写一个按产品码的「最近一次」键（`integration-signal.service.ts`）。
 *   - **C3**：产品调 `POST /usage/consume`，落 `metering.usage_events`。
 *
 *   本端点把两条痕迹原样读出来，判断留给门户（`launch-checks.ts`）。两条都是
 *   **最近一次**，不是台账：C2 键 30 天过期、只存最后一笔；C3 只取最近一行。
 *   「有没有接通」这个问题这样就够答；「调了多少次」不归这里。
 *
 *   C2 键由 platform-api 写、这里读，两边各自拼同一个字符串
 *   （`<REDIS_KEY_PREFIX>integration:c2:<productCode>`）——两个 BFF 之间不许互相
 *   引用，所以形状靠注释与两边的单测互相钉住。
 *   The direct and Atlas keys add source evidence alongside the legacy summary.
 *
 *   ── 2026-09-17 增：开通与投递（`acceptance` 那条链的另外两段）──
 *
 *   `acceptance`（端到端验收）的判据是 `login → provision → gate → consume →
 *   invalidate` 全链路。其中 gate / consume 就是上面的 C2 / C3，另外两段也各有台账：
 *
 *   - **provision**：`provisioning.provisionings` 里 `status='provisioned'` 的最近一行。
 *     取 status 而不是「有行」——行在 `pending` 时就已存在，那只说明有人点了开通。
 *   - **invalidate**：`provisioning.webhook_deliveries` 里 `status='delivered'` 的最近一行。
 *     判据是 **status**，不是 `delivered_at`。（2026-09-17 起 `markDelivered` 已同时写
 *     `delivered_at`，此前那一列建了却没人写。但判据仍然不换：status 是状态机的
 *     权威，时间戳是派生记录；存量行的 `delivered_at` 也仍是 NULL。）
 *
 *   两者都带 `workspace_id`，加上 C2 信号里的 `workspaceId`，门户可以判「这几段是否落在
 *   **同一个**工作区」——那才是「一条链走通了」，而不是四件不相干的事各发生过。
 *
 *   **这两张表都不是分区表**（`54_provisioning.sql` 无 PARTITION BY），所以两条查询
 *   有意**不带 `created_at` 下界**；C3 那条带，是因为 `metering.usage_events` 按月分区。
 *   照着 C3 抄一个时间窗到这里，只会把「半年前开通、至今在用」的产品判成没开通过。
 *
 *   ── 2026-09-17 再增：登录段与开通回执 ──
 *
 *   **`login` 段此前被写成「没有台账」，那句话错了一半**：auth-bff 的登录确实不写审计，
 *   但每一次成功的 OIDC 登录都会往 `session.refresh_tokens` 落一行、带 `client_id`——
 *   台账一直在写，只是没人读。（空的是 `oidc_consents`，它从来不是这一段的台账。）
 *   五段因此都有了台账。
 *
 *   **但 `acceptance` 仍是人工项**，理由换了一条、没有变弱：开通那一段的
 *   `status='provisioned'` 回答的是**平台已下令**，不是产品已就绪（`enqueue` 的 upsert
 *   当场就写它）。所以新增 `provisionAck`——产品经 `POST /provisioning/ack` 报回来的
 *   回执，落在 `provisionings.metadata` 的 `ack` 子对象里。
 *
 *   回执**不进**任何自动判定:现在一个产品都还没实现它，进了判定就是用一次平台升级把
 *   在产的产品全判成不合规。它只是把「平台已下令」与「产品已回执」两件事在界面上分开，
 *   让那一格不再拿前者冒充后者。
 *
 *   ── 2026-10-04 增：谁还在走旧凭据（E6）──
 *
 *   内部面口令拆分之后，产品面继续收共享口令 `AUTH_INTERNAL_TOKEN`，直到每个产品换成
 *   S2S 票（E3a）。那天 owner 要的是一张「谁还在走」的表，C2 的「最近一次」键答不了
 *   （只存最后一笔）。platform-api 现在按 **UTC 月**写一个 hash
 *   `<REDIS_KEY_PREFIX>integration:legacy-auth:<YYYY-MM>`，field `<route>|<product>`，
 *   HINCRBY、90 天过期（`legacy-auth-usage.service.ts`）。
 *   HGETALL supplies the month's recorded counters. Opera reports whether the
 *   aggregate is present alongside this product's counters.
 *
 * @author AI-Generated
 * @date 2026-08-31
 */

import { Controller, Get, Inject, Param, Req } from "@nestjs/common";
import type { Request } from "express";
import type { Pool } from "pg";
import { internalError, notFound } from "../errors/api-error";
import { RP_REDIS, RP_RUNTIME, type RpRuntime } from "../oidc/oidc-rp.tokens";
import { OPERA_BFF_RO_POOL } from "../tokens";
import type { RequestContext } from "../types/request-context";
import { assertCanRead } from "./product-authz";
import { requireUuid, toIso } from "./router.shared";

// ============================================================================
// Types
// ============================================================================

/** C2：对方最近一次拉权益。`via` 是它用的凭据（`s2s` / `internal-auth`）。 */
export interface EntitlementSignal {
  requestId?: string;
  lastSeenAt: string;
  via: string;
  /** 拉的是哪个工作区。共享内部令牌路径上取请求声明的那个；只给机器看，门户不上屏。 */
  workspaceId: string | null;
  /**
   * 代上报（2026-10-04 决策 3 PR C）：这次读是 L1 上报者（如 `atlas`）持代上报票替这个产品读的，
   * 不是产品自己来的。缺省 null = 产品自己（或共享口令，分不出）。门户按它把「经 S2S 令牌」补成
   * 「由 atlas 代报」——否则 E3a 会把代报读成「产品已换票」。
   */
  reporter: string | null;
}

/** C3：对方最近一次上报用量。 */
export interface ConsumeSignal {
  lastEventAt: string;
  metricKey: string;
}

/**
 * 开通：这个产品最近一次真的被开通到某个工作区。
 *
 * `acceptance`（端到端验收）那条链的第二段。判据取 `status='provisioned'` 而不是
 * 「有行」——行在 `pending` 状态下就已经存在了，那只说明有人点了开通。
 */
/**
 * 开通回执：产品自己报回来的「这个工作区的空间我建好了」。
 *
 * 与 `provision` 的区别是这一节的要害:`provision` 是**平台下令**的时间，这一个才是
 * **产品确认**的时间。两者都在同一行上（回执写进 `provisionings.metadata.ack`，
 * 不改 `status` / `version` / `provisioned_at`），所以取的是「最近一次开通」那一行的回执。
 *
 * `null` = 没回执过。**这不算失败**:回执是本期新加的次要约定，在产产品都还没实现。
 */
export interface ProvisionAckSignal {
  version: string | null;
  currentVersion: string;
  binding: string | null;
  releaseChannel: string | null;
  ackedAt: string;
  /** `ready` = 空间就绪;`failed` = 产品侧建不起来（回执也能说坏消息）。 */
  status: string;
  /** 与 `provision.workspaceId` 同一个——回执落在同一行上。 */
  workspaceId: string;
}
export interface ProvisionSignal {
  lastProvisionedAt: string;
  /**
   * 开到哪个工作区。带 workspace 的那几段要落在**同一个** workspace 上才算走通了一条链
   * （登录段不在其内：`refresh_tokens` 没有 workspace_id，登录发生在选定工作区之前）。
   */
  workspaceId: string;
}

/**
 * 回调投递：平台最近一次把事件成功送到对方端点。
 *
 * `acceptance` 那条链的末段（invalidate）。判据是 `status='delivered'`，**不是
 * `delivered_at`**。理由在 2026-09-17 变过一次：原先是「那一列没人写」，现在
 * `markDelivered` 已经写它了；但判据仍不换——status 是状态机的权威，时间戳只是
 * 派生记录，而且补写之前落库的存量行永远是 NULL，换判据会把它们全判成未投递。
 */
export interface DeliverySignal {
  eventType: string;
  workspaceId: string;
  responseCode: number | null;
  lastAttemptAt: string | null;
}

/** 环节③：最近一个已发布、且组件含本产品的套餐版本。 */
export interface PlanPublishedSignal {
  planCode: string;
  versionNo: number;
  publishedAt: string;
}

/**
 * 环节④：最近一条覆盖本产品的有效订阅（active / trialing）。
 *
 * 判据走 `plan_components.product_id`，不走 `subscriptions` 上的任何冗余产品列——
 * 本机 dev 库里就有一条 product_id = karda 而版本组件是 umbra 的订阅，拿冗余列当
 * 判据会把「订了别的产品」判成「订了本产品」。
 */
export interface SubscriptionSignal {
  workspaceId: string;
  status: string;
  startAt: string;
}

/** C1 出站：对方最近一次换票去调别的产品。`target` 是它调的谁。 */
export interface S2sSignal {
  lastSeenAt: string;
  /** 被调方产品码（审计 `after.target_product`）。 */
  target: string;
  /** `obo`（有用户在场）/ `service`（后台通道）。 */
  mode: string;
}

/**
 * 登录：这个产品的客户端最近一次有人经平台登进去。
 *
 * `acceptance` 那条链的**首段**。台账一直在写，只是从来没人读：每一次成功的
 * OIDC 登录都会往 `session.refresh_tokens` 落一行（`oidc.service.ts` 的授权码兑换里
 * **无条件**签发，不按 scope 门控），行上带 `client_id`。
 *
 * **不是 `session.auth_sessions`**：那张表的 DDL 明写「会话 Redis-primary，OIDC 登录不写
 * durable auth_sessions」，拿它当判据会得到一条永远为空的检查。
 *
 * 运营者登录不会混进来：`TokenService.storeFor(realm)` 把 workforce 分流到
 * `admin.operator_refresh_token`，只有 customer realm 进这张表。
 */
export interface LoginSignal {
  lastLoginAt: string;
  /** Client that produced the observed customer sign-in. */
  clientId: string;
}

/**
 * E6：本月（UTC）仍走旧共享凭据的调用次数，按路由分。
 *
 * platform-api 按月写 hash（field `<route>|<product>`，HINCRBY，90 天过期）；这里只取
 * 本产品的 field。
 * `route` 是 platform-api 的字面量（`entitlements` / `usage.consume` / `usage.gauge` /
 * `sharing.visible-set` / `provisioning.ack`），原样回显，不做词表映射。
 */
export interface LegacyAuthSignal {
  /** `YYYY-MM`（UTC）——读的是哪个月的 hash。 */
  month: string;
  /** Whether Redis returned any aggregate fields for the UTC month. */
  monthlyDataAvailable: boolean;
  /** route → 次数。 */
  byRoute: Record<string, number>;
}

export interface IntegrationSignalsRecord {
  issuer?: string;
  login: LoginSignal | null;
  /** Per-client login evidence; never implies authorization or logout acceptance. */
  clientLogins: {
    clientId: string;
    realm: string;
    releaseChannel: string;
    lastLoginAt: string | null;
  }[];
  entitlement: EntitlementSignal | null;
  entitlementEvidence: {
    direct: EntitlementSignal | null;
    atlas: EntitlementSignal | null;
  };
  consume: ConsumeSignal | null;
  s2s: S2sSignal | null;
  provision: ProvisionSignal | null;
  provisionAck: ProvisionAckSignal | null;
  delivery: DeliverySignal | null;
  /** 环节③：套餐已发布（自动判定 `plan_published`）。 */
  plan: PlanPublishedSignal | null;
  /** 环节④：测试租户已订阅（自动判定 `tenant_subscribed`）。 */
  subscription: SubscriptionSignal | null;
  /** E6：本月仍走旧共享凭据的次数（不进判定，只上屏）。 */
  legacyAuth: LegacyAuthSignal;
}

/** Redis read commands used by the integration checklist. */
export interface SignalRedisReader {
  mget(...keys: string[]): Promise<(string | null)[]>;
  hgetall(key: string): Promise<Record<string, string>>;
}

interface UsageEventRow {
  metric_key: string;
  created_at: Date | string;
}

interface ProvisionRow {
  workspace_id: string;
  provisioned_at: Date | string;
  /* 回执:同一行 metadata 里取，不另开一条查询。两列都可能为 NULL（没回执过）。 */
  ack_at: string | null;
  ack_status: string | null;
  ack_version: string | null;
  current_version: string;
  ack_binding: string | null;
  ack_channel: string | null;
}

interface DeliveryRow {
  event_type: string;
  workspace_id: string;
  response_code: number | null;
  last_attempt_at: Date | string | null;
}
interface PlanRow {
  plan_code: string;
  version_no: number;
  published_at: Date;
}
interface SubscriptionRow {
  workspace_id: string;
  status: string;
  start_at: Date;
}

interface LoginRow {
  client_id: string;
  created_at: Date | string | null;
  realm?: string;
  release_channel?: string;
}

interface S2sAuditRow {
  target_product: string | null;
  mode: string | null;
  created_at: Date | string;
}

// ============================================================================
// Constants
// ============================================================================

/** 与 platform-api `C2_SIGNAL_KEY_INFIX` 同一个字面量。 */
export const C2_SIGNAL_KEY_INFIX = "integration:c2:";

/** 与 platform-api `LEGACY_AUTH_KEY_INFIX` 同一个字面量；后面接 `YYYY-MM`（UTC）。 */
export const LEGACY_AUTH_KEY_INFIX = "integration:legacy-auth:";

/**
 * C3 的回看窗口。`metering.usage_events` 按 `created_at` 月分区，谓词里带上这个下界
 * 才会做分区裁剪——否则「最近一行」要把历史分区全扫一遍。90 天对「接通了没有」
 * 足够：超过 90 天没有事件，即使曾经接通过，这一项也该重新变红让人看一眼。
 */
export const CONSUME_LOOKBACK = "90 days";

/**
 * C1 出站的回看窗口。同 C3 取 90 天，理由也同：`support.audit_logs` 按 `created_at`
 * 月分区，谓词带下界才裁剪；且超过 90 天没换过票，即使曾经接通过也该重新变红。
 */
export const S2S_LOOKBACK = "90 days";

/** 换票审计的 action 字面量，由 auth-bff 的 `TokenExchangeService.recordAudit` 写入。 */
export const S2S_AUDIT_ACTION = "oidc.token_exchange.issued";

// ============================================================================
// Helpers
// ============================================================================

/**
 * 解析 platform-api 写下的 C2 值。
 *
 * 键不存在 = 从没拉过，回 null。键在但形状不对是**本方的故障**（两边契约写错了），
 * 不能悄悄当成「没拉过」——那会让一个真接通了的产品一直红着，而日志里一个字没有。
 *
 * @throws {ApiError} 500 `INTEGRATION_SIGNAL_MALFORMED`
 */
export function parseEntitlementSignal(
  raw: string | null,
  key: string,
): EntitlementSignal | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw internalError(
      "INTEGRATION_SIGNAL_MALFORMED",
      `C2 signal at ${key} is not JSON`,
    );
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as { lastSeenAt?: unknown }).lastSeenAt !== "string" ||
    typeof (parsed as { via?: unknown }).via !== "string"
  ) {
    throw internalError(
      "INTEGRATION_SIGNAL_MALFORMED",
      `C2 signal at ${key} lacks lastSeenAt/via`,
    );
  }
  const value = parsed as {
    requestId?: unknown;
    lastSeenAt: string;
    via: string;
    workspaceId?: unknown;
    reporter?: unknown;
  };
  return {
    lastSeenAt: value.lastSeenAt,
    ...(typeof value.requestId === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/.test(value.requestId)
      ? { requestId: value.requestId }
      : {}),
    via: value.via,
    workspaceId:
      typeof value.workspaceId === "string" ? value.workspaceId : null,
    reporter: typeof value.reporter === "string" ? value.reporter : null,
  };
}

/** Prefer the newer observation for this source while older writers are still running. */
function latestSourceEvidence(
  raw: string | null,
  key: string,
  summary: EntitlementSignal | null,
  reporter: "atlas" | null,
): EntitlementSignal | null {
  let stored: EntitlementSignal | null = null;
  try {
    stored = parseEntitlementSignal(raw, key);
  } catch {
    // Optional evidence must not invalidate the existing checklist summary.
  }
  const matches = (
    signal: EntitlementSignal | null,
  ): signal is EntitlementSignal =>
    signal?.via === "s2s" &&
    signal.reporter === reporter &&
    Number.isFinite(Date.parse(signal.lastSeenAt));

  if (!matches(stored)) return matches(summary) ? summary : null;
  if (
    matches(summary) &&
    Date.parse(summary.lastSeenAt) > Date.parse(stored.lastSeenAt)
  )
    return summary;
  return stored;
}

/**
 * UTC 月份，与 platform-api 的 `legacyAuthMonth` 同一算法（`toISOString().slice(0, 7)`）。
 *
 * @param now - 读取时刻
 * @returns `YYYY-MM`
 */
export function legacyAuthMonth(now: Date): string {
  return now.toISOString().slice(0, 7);
}

/**
 * 从本月的 legacy-auth hash 里取出**本产品**的 field。
 *
 * 别的产品的 field 跳过（同一把 hash 装着所有产品）；值不是非负整数是**本方的故障**
 * （platform-api 只用 HINCRBY 写它），与 C2 一样抛 500 而不是悄悄当成 0——悄悄当成 0
 * 会让 E3a 那天把「还有人在走」读成「没人走了」。
 *
 * @throws {ApiError} 500 `INTEGRATION_SIGNAL_MALFORMED`
 */
export function parseLegacyAuthSignal(
  hash: Record<string, string>,
  productCode: string,
  month: string,
  key: string,
): LegacyAuthSignal {
  const entries = Object.entries(hash);
  const byRoute: Record<string, number> = {};
  for (const [field, raw] of entries) {
    const at = field.indexOf("|");
    if (at < 0) {
      throw internalError(
        "INTEGRATION_SIGNAL_MALFORMED",
        `legacy-auth field at ${key} is not route|product: ${field}`,
      );
    }
    if (field.slice(at + 1) !== productCode) continue;
    /* 严格的十进制非负整数：`Number("")` 是 0、`Number(" 1")` 是 1，都不是 HINCRBY 会写出的值。 */
    if (!/^(0|[1-9]\d*)$/.test(raw)) {
      throw internalError(
        "INTEGRATION_SIGNAL_MALFORMED",
        `legacy-auth counter at ${key} field ${field} is not a count`,
      );
    }
    byRoute[field.slice(0, at)] = Number(raw);
  }
  return { month, monthlyDataAvailable: entries.length > 0, byRoute };
}

/**
 * 读一次接入信号。**判据只此一份**——运行健康与接入检查的对方三项都读它，各抄
 * 一遍的话，两边「什么算接通了」迟早不一致，而不一致的那天谁也不报错。
 *
 * 读的是该产品的**任意**流量。曾有按沙箱工作区 / 租户收口的参数（2026-10-30，给沙箱
 * 「接入认证」用）——认证 2026-09-27 退役后没有调用方，一并摘掉：测试用途的真实租户
 * 订阅一次就是认证，任何真实使用点亮三项都算数，不需要「只认那一次」。
 */
export async function readIntegrationSignals(
  deps: {
    pool: Pool;
    redis: SignalRedisReader;
    keyPrefix: string;
    /** 读取时刻（决定读哪个月的 legacy-auth hash）；单测钉死，默认现在。 */
    now?: () => Date;
  },
  productId: string,
): Promise<IntegrationSignalsRecord> {
  const product = await deps.pool.query<{ product_code: string }>(
    `SELECT product_code FROM product.products
        WHERE id = $1 AND deleted_at IS NULL`,
    [productId],
  );
  const productCode = product.rows[0]?.product_code;
  if (!productCode) {
    throw notFound("CATALOG_PRODUCT_NOT_FOUND", "Product not found");
  }

  const key = `${deps.keyPrefix}${C2_SIGNAL_KEY_INFIX}${productCode}`;
  const directKey = `${deps.keyPrefix}${C2_SIGNAL_KEY_INFIX}direct:${productCode}`;
  const atlasKey = `${deps.keyPrefix}${C2_SIGNAL_KEY_INFIX}atlas:${productCode}`;
  const month = legacyAuthMonth((deps.now ?? (() => new Date()))());
  const legacyKey = `${deps.keyPrefix}${LEGACY_AUTH_KEY_INFIX}${month}`;
  const [
    [raw = null, rawDirect = null, rawAtlas = null],
    login,
    usage,
    s2s,
    provision,
    delivery,
    plan,
    subscription,
    legacyHash,
  ] = await Promise.all([
    deps.redis.mget(key, directKey, atlasKey),
    // Keep evidence scoped to the registered client and its identity realm.
    // These token stores are not partitioned; no arbitrary time cutoff is needed.
    deps.pool.query<LoginRow>(
      `SELECT c.client_id, c.realm, c.release_channel, evidence.created_at
         FROM appoidc.oidc_clients c
         LEFT JOIN LATERAL (
           SELECT rt.created_at FROM session.refresh_tokens rt
            WHERE c.realm = 'customer' AND rt.client_id = c.client_id
           UNION ALL
           SELECT rt.created_at FROM admin.operator_refresh_token rt
            WHERE c.realm = 'workforce' AND rt.client_id = c.client_id
           ORDER BY created_at DESC LIMIT 1
         ) evidence ON true
        WHERE c.product_id = $1 AND c.client_kind = 'product'
        ORDER BY evidence.created_at DESC NULLS LAST`,
      [productId],
    ),
    /* 分区裁剪靠 created_at 的下界（见 CONSUME_LOOKBACK）。product_id 上没有
         单独索引（idx_usage_events_route 以 workspace_id 打头），裁剪后最多扫
         三四个月分区——对一个上线检查的点击来说够用；真到不够用那天加索引，
         不在这里改判据。 */
    deps.pool.query<UsageEventRow>(
      `SELECT metric_key, created_at
           FROM metering.usage_events
          WHERE product_id = $1
            AND created_at >= now() - interval '${CONSUME_LOOKBACK}'
          ORDER BY created_at DESC
          LIMIT 1`,
      [productId],
    ),
    /*
     * C1 出站：**不新开一条写路径**。auth-bff 每次成功换票已经往
     * `support.audit_logs` 写一条（product_210 §6 的 append-only 审计），
     * 带 `after.caller_product`——那条痕迹一直在写，只是从来没人读。
     *
     * 这里按 `caller_product` 反查：调用方是本产品，说明它真的换过票去调别人。
     *
     * 查询形状：`idx_audit_logs_action` 先把行收敛到换票这一种，再靠
     * `created_at` 下界做分区裁剪，最后按 jsonb 过滤。`after->>'caller_product'`
     * **没有索引**——最坏情况是「这个产品从没换过票」，要把窗口内全部换票行扫完
     * 才能确定没有，而那恰好是本检查项最常被问的状态。
     *
     * 今天可以这么查：换票凭证 TTL 300 秒、在跑的智能体个位数，窗口内是几千行量级。
     * **到了不够用那天，加这条索引**，不要改判据：
     *   create index idx_audit_logs_s2s_caller
     *       on support.audit_logs ((after->>'caller_product'), created_at desc)
     *    where action = 'oidc.token_exchange.issued';
     */
    deps.pool.query<S2sAuditRow>(
      `SELECT after->>'target_product' AS target_product,
                after->>'mode'           AS mode,
                created_at
           FROM support.audit_logs
          WHERE action = $1
            AND result = 'success'
            AND after->>'caller_product' = $2
            AND created_at >= now() - interval '${S2S_LOOKBACK}'
          ORDER BY created_at DESC
          LIMIT 1`,
      [S2S_AUDIT_ACTION, productCode],
    ),
    /*
     * 开通与投递：`acceptance` 那条链的第二段与末段。
     *
     * **这两张表都不是分区表**（`54_provisioning.sql` 里没有 PARTITION BY），
     * 所以这里**有意不带 `created_at` 下界**——C3 那条带，是因为
     * `metering.usage_events` 按月分区、谓词里不给下界就要全分区扫。照着 C3 抄一个
     * 时间窗在这里只会白白把「半年前开通过、至今在用」的产品判成没开通过。
     *
     * 两条都靠 `idx_provisionings_product_id` / `idx_webhook_deliveries_product`
     * 收敛，再取最近一行。
     */
    deps.pool.query<ProvisionRow>(
      `SELECT workspace_id, provisioned_at,
                coalesce(metadata->'ack', metadata->'ackLegacy')->>'at' AS ack_at,
                coalesce(metadata->'ack', metadata->'ackLegacy')->>'status' AS ack_status,
                metadata->'ack'->>'seq' AS ack_version,
                version::text AS current_version,
                metadata->'ack'->>'binding' AS ack_binding,
                metadata->'ack'->>'releaseChannel' AS ack_channel
           FROM provisioning.provisionings
          WHERE product_id = $1
            AND status = 'provisioned'
            AND provisioned_at IS NOT NULL
          ORDER BY provisioned_at DESC
          LIMIT 1`,
      [productId],
    ),
    deps.pool.query<DeliveryRow>(
      `SELECT event_type, workspace_id, response_code, last_attempt_at
           FROM provisioning.webhook_deliveries
          WHERE product_id = $1
            AND status = 'delivered'
          ORDER BY last_attempt_at DESC NULLS LAST
          LIMIT 1`,
      [productId],
    ),
    /* 环节③：已发布的套餐版本，按组件反查本产品。plans.current_version_id 不用——
       它答的是「当前卖哪一版」，这里问的是「发布过没有」。 */
    deps.pool.query<PlanRow>(
      `SELECT p.plan_code, pv.version_no, pv.published_at
           FROM product.plan_versions pv
           JOIN product.plans p ON p.id = pv.plan_id
          WHERE pv.status = 'published'
            AND pv.published_at IS NOT NULL
            AND EXISTS (
                  SELECT 1 FROM product.plan_components pc
                   WHERE pc.plan_version_id = pv.id AND pc.product_id = $1
                )
          ORDER BY pv.published_at DESC
          LIMIT 1`,
      [productId],
    ),
    /* 环节④：覆盖本产品的有效订阅。判据同席位触发器（metering.resolve_seat_max）：
       订阅 → plan_components → product_id，不看 subscriptions 上的冗余产品列。 */
    deps.pool.query<SubscriptionRow>(
      `SELECT s.workspace_id, s.status, s.start_at
           FROM metering.subscriptions s
          WHERE s.status IN ('active', 'trialing')
            AND EXISTS (
                  SELECT 1 FROM product.plan_components pc
                   WHERE pc.plan_version_id = s.plan_version_id AND pc.product_id = $1
                )
          ORDER BY s.start_at DESC
          LIMIT 1`,
      [productId],
    ),
    // Redis returns an empty object when the monthly hash is absent.
    deps.redis.hgetall(legacyKey),
  ]);

  // Keep the legacy product summary customer-only for commercial acceptance.
  const loggedIn = login.rows.find(
    (row) => (row.realm ?? "customer") === "customer" && row.created_at,
  );
  const latest = usage.rows[0];
  const exchange = s2s.rows[0];
  const provisioned = provision.rows[0];
  const delivered = delivery.rows[0];
  const published = plan.rows[0];
  const subscribed = subscription.rows[0];
  const entitlement = parseEntitlementSignal(raw, key);
  return {
    clientLogins: login.rows.map((row) => ({
      clientId: row.client_id,
      realm: row.realm ?? "customer",
      releaseChannel: row.release_channel ?? "stable",
      lastLoginAt: row.created_at ? toIso(row.created_at) : null,
    })),
    login: loggedIn
      ? {
          lastLoginAt: toIso(loggedIn.created_at),
          clientId: loggedIn.client_id,
        }
      : null,
    entitlement,
    entitlementEvidence: {
      direct: latestSourceEvidence(rawDirect, directKey, entitlement, null),
      atlas: latestSourceEvidence(rawAtlas, atlasKey, entitlement, "atlas"),
    },
    consume: latest
      ? {
          lastEventAt: toIso(latest.created_at),
          metricKey: latest.metric_key,
        }
      : null,
    s2s: exchange
      ? {
          lastSeenAt: toIso(exchange.created_at),
          /* 审计里这两个是 jsonb 取出来的，理论上可能缺；缺了不算故障
               （旧行可能没有这两个键），用占位词而不是让整条信号消失。 */
          target: exchange.target_product ?? "（未记录）",
          mode: exchange.mode ?? "（未记录）",
        }
      : null,
    provision: provisioned
      ? {
          lastProvisionedAt: toIso(provisioned.provisioned_at),
          workspaceId: provisioned.workspace_id,
        }
      : null,
    /* 回执的时间戳是平台自己写进 metadata 的 ISO 串（`recordAck`），不是列上的
         timestamptz——所以这里原样带出，不过 `toIso`。`status` 缺失时用占位词而不是
         让整条信号消失，与 s2s 那两个 jsonb 字段同一处理。 */
    provisionAck:
      provisioned && provisioned.ack_at
        ? {
            version: provisioned.ack_version ?? null,
            currentVersion: provisioned.current_version,
            binding: provisioned.ack_binding ?? null,
            releaseChannel: provisioned.ack_channel ?? null,
            ackedAt: provisioned.ack_at,
            status: provisioned.ack_status ?? "（未记录）",
            workspaceId: provisioned.workspace_id,
          }
        : null,
    delivery: delivered
      ? {
          eventType: delivered.event_type,
          workspaceId: delivered.workspace_id,
          responseCode: delivered.response_code,
          lastAttemptAt: delivered.last_attempt_at
            ? toIso(delivered.last_attempt_at)
            : null,
        }
      : null,
    plan: published
      ? {
          planCode: published.plan_code,
          versionNo: published.version_no,
          publishedAt: toIso(published.published_at),
        }
      : null,
    subscription: subscribed
      ? {
          workspaceId: subscribed.workspace_id,
          status: subscribed.status,
          startAt: toIso(subscribed.start_at),
        }
      : null,
    legacyAuth: parseLegacyAuthSignal(
      legacyHash ?? {},
      productCode,
      month,
      legacyKey,
    ),
  };
}

// ============================================================================
// Router
// ============================================================================

@Controller("api/products")
export class ProductIntegrationSignalsRouter {
  constructor(
    @Inject(OPERA_BFF_RO_POOL) private readonly pool: Pool,
    @Inject(RP_REDIS) private readonly redis: SignalRedisReader,
    @Inject(RP_RUNTIME) private readonly rpRuntime: RpRuntime,
  ) {}

  /**
   * GET /api/products/:id/integration-signals
   *
   * @throws {ApiError} 400 `VALIDATION_INVALID_UUID` · 404 `CATALOG_PRODUCT_NOT_FOUND`
   */
  @Get(":id/integration-signals")
  async get(
    @Req() req: Request & RequestContext,
    @Param("id") id: string,
  ): Promise<IntegrationSignalsRecord> {
    assertCanRead(req);
    const productId = requireUuid(id, "id");
    const signals = await readIntegrationSignals(
      {
        pool: this.pool,
        redis: this.redis,
        keyPrefix: this.rpRuntime.keyPrefix,
      },
      productId,
    );
    return {
      ...signals,
      ...(this.rpRuntime.config?.issuer
        ? { issuer: this.rpRuntime.config.issuer }
        : {}),
    };
  }
}
