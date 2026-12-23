/**
 * order.service.ts — 订单编排（product_330 P1-b2）：下单 / 申报 / 履约 / 取消 / 恢复 / 超时 / 自愈
 * @package @vxture/service-subscription
 *
 * 订单是钱与意图的载体，订阅是权益实例。本服务只改 billing.orders（经 PgOrderRepository），
 * 对订阅的一切改动都经 SubscriptionService（建行 / 换版本 / 延期 / 复活，连同 provisioning
 * 钩子），再由 PgOrderRepository.applySubscriptionTerms 把订单条款（周期 / 实付 / current_order_id）
 * 落到订阅上。履约（fulfill）幂等：订单已 fulfilled 直接返回；失败停在 paid，reconcile 重试。
 */
import type { WalletSettlementPort } from "../types/wallet-settlement.types";
import type { PoolClient } from "pg";
import { allocateRefundSources } from "../money/refund-sources";
import { readRefundSources } from "../repository/refund-settlement";
import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import {
  PromotionService,
  computeSettlement,
  centsToYuan,
  yuanToCents,
  type DiscountEffect,
  type ReservedVoucher,
} from "@vxture/service-promotion";
import {
  addCyclePeriod,
  formatPrincipalNo,
  renewalRestartsPeriod,
} from "@vxture-platform/shared";
import {
  PgOrderRepository,
  type CancellationOutcome,
  type CancellationSettlement,
  type CancellationSettlementActor,
  type RefundBasis,
} from "../repository/pg-order.repository";
import { PgSubscriptionRepository } from "../repository/pg-subscription.repository";
import { SubscriptionService } from "./subscription.service";
import {
  customerRecipients,
  formatNotifyDate,
  formatNotifyMoney,
  type CustomerNotifier,
  type CustomerNotifyInput,
} from "./customer-notifier";
import type { OpsAlerter } from "./ops-alerter";
import type {
  CreateSystemNoticeInput,
  CreateSystemNoticeResult,
} from "@vxture/service-notice";
import {
  DEFAULT_CONSUMABLE_SHARE,
  computeProration,
  computeWindowRefund,
  cycleDays,
  daysLeftOf,
  type ProrationResult,
} from "../money/proration";
/* 档位高低序的唯一判据，与值域同处一份（见该文件头注）。 */
import { isTierUpgrade, tierRank } from "@vxture-platform/shared";
import type {
  CreateOrderInput,
  CreateOrderResult,
  OrderActor,
  OrderRecord,
  RefundEligibility,
  RefundIneligibleReason,
  RefundPolicy,
  RefundRecipient,
  RefundRecordView,
  RefundExpectation,
  RefundTransferInput,
} from "../types/order.types";
import type {
  DeclarePaymentInput,
  DeclarePaymentResult,
  SubscriptionRecord,
} from "../types/subscription.types";

/** 权益在用的订阅状态（ACTIVATED 口径，与 SubscriptionService 一致）。 */
const LIVE = new Set(["active", "trialing", "expiring", "overdue"]);
/** 续订可作用的状态：在用 + 到期族（复活）。 */
const RENEWABLE = new Set([
  "active",
  "trialing",
  "expiring",
  "overdue",
  "expired",
]);

export interface FulfillResult {
  order: OrderRecord;
  subscription: SubscriptionRecord;
}

type FulfillmentOutcome = FulfillResult & {
  mode: OrderRecord["intent"] | null;
};
type FulfillmentFailure = {
  error: unknown;
  reason: "order_conflict" | "attempt_failed";
};

/**
 * 周期推进：到期日 = 起算日 + count 个 unit。**导出仅为可测**——它决定订阅到期日,
 * 算错直接影响收费与权益关断,而它此前一行都没被测到(2026-09-08 覆盖率清点)。
 *
 * 全程走 UTC 的 setUTC*：本地时区会让跨夏令时的月份多出/少掉一天。
 * 未知 unit 原样返回不推进——宁可到期日不动被人发现,也不要悄悄按某个默认单位算。
 */
export function addCycle(base: Date, unit: string, count: number): Date {
  /*
   * 委托给 `@shared` 的 `addCyclePeriod`（2026-09-26）。
   *
   * 原实现是 `d.setUTCMonth(d.getUTCMonth() + count)` —— JS **溢出不夹取**：1/31 加一个月
   * 变成 3/03（「2 月 31 日」滚过去），2/29 加一年变成 3/01。而 Postgres 的
   * `+ interval '1 month'`（admin 续期、开票窗口用的）与配额锚点推进都**夹取**到当月最后
   * 一天。于是 1/31 订的月付客户服务期落 3/03、配额刷新日落 2/28，两根轴差三天，而且每
   * 续一次差得更多。
   *
   * 这个分叉一直存在，只是在配额改成锚定推进之前没有第二个口径能照出它来。
   */
  return addCyclePeriod(base, unit, count);
}

/* ── 自动续费的两条「库里没有行可观测」的信号（2026-09-28 第二批 C-1）────────── */

/**
 * 运营通告的写侧 + 跨 schema 的可视码解析。装配处注入（platform-api 的
 * operator-alerts.wiring），与 setCustomerNotifier / setOpsAlerter 同一手法：
 * SubscriptionModule 是自包含模块，跨模块 DI 令牌在这里看不见。未注入 = 不写（本地 / 单测）。
 *
 * 为什么连「租户叫什么」也走这个口子：本包的池只碰 billing / metering / product，
 * tenant_no 与显示名住 tenancy —— 那是装配处那一侧的授权面。而通告的标题、正文、链接里
 * 一律不许出现 UUID（全站铁律），所以「这是谁的订阅」只能由能读 tenancy 的那一侧回答。
 */
export interface OpsNoticePort {
  createSystemNotice(
    input: CreateSystemNoticeInput,
  ): Promise<CreateSystemNoticeResult>;
  resolveTenantIdentity(
    tenantId: string,
  ): Promise<{ no: string | null; name: string | null }>;
}

/**
 * 本批热路径信号的 reference_type。与 platform-api 的 ops-notice.ts 是同一个字面量：
 * 它只做去重命名空间、不上屏，两边真漂了也只是把键分到两个命名空间里（各自仍然一事一条），
 * 不会撞成一条。跨包共享一个常量的代价比这个后果大，所以留两处、互相注明。
 */
export const OPS_SIGNAL_REFERENCE_TYPE = "ops_signal";

/**
 * 自动续费信号的事实。`subscriptionId` 只进去重键，不进标题正文。
 *
 * 这里**没有** planVersionId：两支的宾语都是「这一条订阅」，套餐版本只用来查显示名
 * （那一步在 noteAutoRenew 里，用的是候选行）。留一个没人读的 uuid 字段等于把
 * 「按版本去重」那条已经修掉的缺陷摆回手边。
 */
export interface AutoRenewNoticeFacts {
  /** failed = 开单那一步抛了；no_price = 没有同周期价目，整条跳过。 */
  readonly kind: "failed" | "no_price";
  readonly subscriptionId: string;
  readonly productName: string;
  readonly planName: string;
  readonly cycleUnit: string;
  readonly cycleCount: number;
  readonly currency: string;
  readonly endAt: Date;
  readonly tenant: { no: string | null; name: string | null };
  /** 失败那一支的原因文本；跳过那一支没有。 */
  readonly error?: string | null;
}

/**
 * 通告里的租户称呼：显示名（T- 可视码）。两样都没有就说未知，不写 UUID。
 *
 * 前缀走 @shared 的 `formatPrincipalNo`（U- / T- / W- 的唯一实现），不在这里拼：
 * 三种主体码都是 10 位纯数字，裸号在屏幕上分不出是哪一类，复制去搜也搜不到——
 * 别处显示的是带前缀的。platform-api 的 opsNoticeTenantLabel 与 console-bff 的
 * composeSeatLimitNotice 是同一函数的另两份，三处都经这一个格式化器。
 */
function noticeTenantLabel(tenant: {
  no: string | null;
  name: string | null;
}): string {
  const name = tenant.name?.trim() ?? "";
  const no = formatPrincipalNo(tenant.no, "tenant");
  if (no && name) return `${name}（${no}）`;
  if (no) return `租户 ${no}`;
  if (name) return name;
  return "（租户未知）";
}

/**
 * 去重键与正文里的日期：**Asia/Shanghai 日历日**，不是 UTC 日。
 *
 * 取 UTC 日的话，北京时间 08:00 之前写的那一条落进前一天那格——同一件事在
 * 00:00–08:00 与 08:00 之后各播一条（跨午夜重复播），而看这块板的人在北京。
 *
 * 形状借 `formatNotifyDate`（客户通知的日期参数，严格 YYYY-MM-DD、Asia/Shanghai）：
 * 本包只该有**一份**「北京日历日」的实现，而那一份正是它——check-datetime-discipline
 * 对本包也只豁免了 customer-notifier 这一个文件用 Intl。
 */
function noticeDateKey(at: Date): string {
  return formatNotifyDate(at);
}

/** uuid 形状的子串（全局 + 忽略大小写：一段错误文本里可能带好几个）。 */
const UUID_IN_TEXT_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * 把要嵌进通告正文的**外来文本**里的 uuid 抹掉。与 platform-api 的
 * `notifications/ops-notice.ts` 里的 redactUuids 是同一个函数的另一份（跨包共享一个
 * 三行函数要立一条依赖，代价比这个后果大；两处互相注明，标记文字也一致）。
 *
 * 为什么需要：通告的标题、正文、链接里一律不出现 UUID（全站铁律），而自动续费失败
 * 那一支偏偏要把**开单抛出来的原文**放进正文，那正是最常带 uuid 的东西
 * （「订阅 xxx 不存在」、pg 唯一键冲突把整行键值打出来）。铁律不能只靠「我们自己不写」。
 *
 * 只抹 uuid 形状：可视码、订单号、SQLSTATE 都要留着，那是运营据以定位的东西。
 * 抹在**截断之前**：先截后抹会留下半截 uuid，半截仍然是一串没人看得懂也搜不到的字。
 */
function redactUuids(text: string): string {
  return text.replace(UUID_IN_TEXT_RE, "（已隐去内部 id）");
}

/**
 * 纯函数：事实 → 一条待写的系统通告。单测逐支断言的就是它。
 *
 * 两支都是 warning、都不过期：一个到期日只会来一次，通告留着直到有人处理它
 * （批一的口径：在等运营动手的那一档不设过期）。
 *
 * 链接：失败那支给 admin 的租户页（`/tenants/{tenant_no}`，两个平面里只有 admin 有这页，
 * 而这支只投 admin）。跳过那支同时投 opera（缺价目是目录侧的事），**相对路径在两个平面里
 * 各自解析**，opera 没有租户页，给了就是一个点开 404 的链接——所以那支不给链接，
 * 正文直说去哪补价目。
 */
export function composeAutoRenewNotice(
  facts: AutoRenewNoticeFacts,
): CreateSystemNoticeInput {
  const who = noticeTenantLabel(facts.tenant);
  const plan = `${facts.productName} ${facts.planName}`.trim();
  const cycle = `${facts.cycleCount} ${facts.cycleUnit}`;
  const endAt = noticeDateKey(facts.endAt);
  const failed = facts.kind === "failed";
  const title = failed
    ? `自动续费开单失败：${who} · ${plan}（${endAt} 到期）`
    : `自动续费缺同周期价目已跳过：${who} · ${plan}（${endAt} 到期）`;
  const body = failed
    ? [
        `${who} 的订阅 ${plan}（周期 ${cycle}，${endAt} 到期）在系统自动开续费单时失败。`,
        "客户不会收到这张续费单，到期即按到期处理；请在运营台为该订阅手工开一张续费单，" +
          "或先查 platform-api 日志定位失败原因。",
        facts.error
          ? `失败原因：${redactUuids(facts.error).slice(0, 500)}`
          : "（这一轮没有留下原因文本。）",
      ].join("\n")
    : [
        `${who} 的订阅 ${plan}（周期 ${cycle}，${endAt} 到期）没有 ${cycle} / ${facts.currency} 的价目行，` +
          "系统无法定价，本轮已跳过，且不会再重试。",
        "两条路：在该套餐版本里补一条同周期价目（补上后下一轮自动开单），" +
          "或由运营手工为这位客户续。",
      ].join("\n");
  return {
    targetPlanes: failed ? ["admin"] : ["admin", "opera"],
    severity: "warning",
    // 列宽 varchar(256)；租户名与套餐名来自库里，正常远不到，截断只是兜底。
    title: title.slice(0, 256),
    body,
    link:
      failed && facts.tenant.no
        ? `/tenants/${encodeURIComponent(facts.tenant.no)}`
        : null,
    referenceType: OPS_SIGNAL_REFERENCE_TYPE,
    /*
     * 去重键（reference_id 是 varchar(128)）：**两支都按订阅**。
     *   失败 → autorenew_failed:{订阅 uuid}:{到期日}   = 16 + 36 + 1 + 10 = 63
     *   跳过 → autorenew_no_price:{订阅 uuid}:{到期日} = 18 + 36 + 1 + 10 = 65
     * 两支都定长且远低于 128，所以这里不做长度收口（配额那条键含 metric_key 才需要）。
     * 一个到期日一条：同一轮扫多次、进程重启重扫都落成 inserted: false。
     *
     * 跳过那支原来按**套餐版本**去重（`planVersionId`），而它的标题和正文点的是
     * **某一个租户**的某一条订阅。缺同周期价目是套餐版本的毛病，所以同一版本上所有
     * 到期日相同的订阅会一起撞上它——第一条写进去，其余的被表上那条唯一索引判成
     * inserted: false 静默吞掉。于是「谁的自动续费失效了」只报得出第一个客户，后面
     * 几个连一行日志之外的痕迹都没有；而这条通告存在的理由正是「客户到期就停了、
     * 没人知道是谁」。键的粒度必须与文案的宾语一致：文案说的是一条订阅，键就按订阅。
     * 想按版本收敛一条「这个版本缺价目」的通告，那是另一条信号（宾语是版本，正文里
     * 不该出现租户名），不是把这条的键换粗。
     */
    referenceId: failed
      ? `autorenew_failed:${facts.subscriptionId}:${endAt}`
      : `autorenew_no_price:${facts.subscriptionId}:${endAt}`,
    expiresAt: null,
  };
}

@Injectable()
export class OrderService {
  private readonly logger = new Logger(OrderService.name);
  private static readonly RECONCILE_FAILURE_LIMIT = 3;
  /** 客户通知（P2-g）：装配处 setCustomerNotifier 注入；未注入 = 不发。 */
  private notifier: CustomerNotifier | null = null;
  /** 运营告警（#231）：装配处 setOpsAlerter 注入；未注入 = 不发。 */
  private opsAlerter: OpsAlerter | null = null;
  /** 运营通告（2026-09-28 第二批）：装配处 setOpsNoticePort 注入；未注入 = 不写。 */
  private opsNotices: OpsNoticePort | null = null;

  constructor(
    @Inject(PgOrderRepository) private readonly orders: PgOrderRepository,
    @Inject(PgSubscriptionRepository)
    private readonly subRepo: PgSubscriptionRepository,
    @Inject(SubscriptionService)
    private readonly subscriptions: SubscriptionService,
    @Inject(PromotionService) private readonly promotion: PromotionService,
  ) {}

  /** Connect both repositories to the same transaction-scoped wallet. */
  setWalletSettlement(port: WalletSettlementPort | null): void {
    this.orders.setWalletSettlement(port);
    this.subRepo.setWalletSettlement(port);
  }

  setCustomerNotifier(notifier: CustomerNotifier | null): void {
    this.notifier = notifier;
  }

  setOpsAlerter(alerter: OpsAlerter | null): void {
    this.opsAlerter = alerter;
  }

  setOpsNoticePort(port: OpsNoticePort | null): void {
    this.opsNotices = port;
  }

  /**
   * 通知一律 best-effort：业务写已提交，通知失败只记日志、不回滚不抛。
   * build 延迟求值——未注入 notifier 时连展示数据都不查。
   */
  private async emit(
    label: string,
    build: () => Promise<CustomerNotifyInput | null>,
  ): Promise<void> {
    if (!this.notifier) return;
    try {
      /* build 返回 null = 展示数据取不到(订单被并发删了之类),不发也不报错。
         与 subscription.service 的 emit 同形——两个服务的这条纪律不该有两种写法。 */
      const input = await build();
      if (!input) return;
      await this.notifier.notify(input);
    } catch (err) {
      this.logger.warn(`notify ${label} failed — ${String(err)}`);
    }
  }

  async getOrder(id: string): Promise<OrderRecord> {
    const order = await this.orders.getById(id);
    if (!order) throw new NotFoundException(`订单 ${id} 不存在`);
    return order;
  }

  async findOpenOrderForProduct(
    workspaceId: string,
    productCode: string,
    client?: PoolClient,
  ): Promise<OrderRecord | null> {
    return this.orders.findOpenOrderForProduct(
      workspaceId,
      productCode,
      client,
    );
  }

  /**
   * Validate purchase intent and create the order without provisioning a subscription.
   * @param input - Purchase terms and explicit renewal or upgrade consent.
   * @param transaction - Optional caller-owned transaction shared with promotion effects.
   * @returns The created order and invoice.
   * @throws {ConflictException} When the purchase conflicts with current subscription facts.
   */
  async createOrder(
    input: CreateOrderInput,
    transaction?: PoolClient,
  ): Promise<CreateOrderResult> {
    await this.assertPurchaseAllowed(input, false, transaction);
    if (input.intent === "upgrade" && input.fromSubscriptionId) {
      const source = await this.subscriptions.getSubscription(
        input.fromSubscriptionId,
        transaction,
      );
      // 折抵随单落库（P2-a）：确认页展示的报价与这里同一函数，同一时刻只差秒级。
      const quote = await this.quoteUpgrade(
        input.fromSubscriptionId,
        input.price,
        transaction,
      );
      return this.orders.createOrder(
        {
          ...input,
          proration: {
            credit: quote.credit,
            payable: quote.payable,
            leftover: quote.leftover,
            snapshot: {
              ...quote,
              fromPlanVersionId: source.planVersionId,
              fromPeriodEnd: source.endAt?.toISOString() ?? null,
              fromPaidAmount: source.payAmount,
              computedAt: new Date().toISOString(),
            },
          },
        },
        transaction,
      );
    }
    return this.orders.createOrder(input, transaction);
  }

  /**
   * Validate the purchase before creating an order or moving money.
   * @param input - Workspace, plan, and explicitly chosen order operation.
   * @param existingOrder - Version-change consent was checked when this order was placed.
   * @param client - Existing creation or payment transaction used to probe held subscriptions.
   * @returns Resolves when the purchase is valid against current subscription facts.
   * @throws {ConflictException} When ownership, plan, status, or purchase direction conflicts.
   */
  private async assertPurchaseAllowed(
    input: Pick<
      CreateOrderInput,
      | "intent"
      | "workspaceId"
      | "tenantId"
      | "planVersionId"
      | "acceptVersionChangeFrom"
    > & { fromSubscriptionId?: string | null },
    existingOrder = false,
    client?: PoolClient,
  ): Promise<void> {
    await this.orders.assertNoOtherSubscription(
      input.workspaceId,
      input.planVersionId,
      input.intent === "new"
        ? undefined
        : (input.fromSubscriptionId ?? undefined),
      client,
    );
    if (input.intent === "new") {
      if (client) {
        await this.subscriptions.assertTierAvailable(
          input.workspaceId,
          input.planVersionId,
          undefined,
          client,
        );
      } else {
        await this.subscriptions.assertTierAvailable(
          input.workspaceId,
          input.planVersionId,
        );
      }
    } else {
      if (!input.fromSubscriptionId) {
        throw new ConflictException(`${input.intent} 需要指定原订阅`);
      }
      const from = await this.subscriptions.getSubscription(
        input.fromSubscriptionId,
        client,
      );
      if (
        from.workspaceId !== input.workspaceId ||
        from.tenantId !== input.tenantId
      ) {
        throw new ConflictException("原订阅不属于本工作区");
      }
      /*
       * 判据是**套餐**，不是版本（owner 2026-09-22）。
       *
       * 原来两条都按 `planVersionId` 比。套餐一旦发布新版本，阶梯送的就是新版本
       * id，于是同一档的老客户想续期被判成升级——周期从现在重置、走折抵报价、订阅
       * 被重钉到新版，界面还写「升级」，全程不报错。续订问的是「还是不是这个套餐」，
       * 与它出到第几版无关。
       */
      const target = await this.orders.resolveRenewTarget(
        from.planVersionId,
        input.planVersionId,
        client,
      );
      if (!target) {
        throw new ConflictException("套餐版本不存在，请重新选择");
      }
      if (!target.sameProduct) {
        throw new ConflictException({
          code: "PLAN_PRODUCT_MISMATCH",
          message: "原订阅与目标套餐不属于同一产品",
        });
      }
      if (input.intent === "upgrade") {
        if (target.toPlanStatus !== "active" || !target.toIsCurrent) {
          throw new ConflictException("请选择当前在售套餐版本进行升级");
        }
        if (!LIVE.has(from.status)) {
          throw new ConflictException("原订阅不在服务中，请重新订阅");
        }
        if (target.samePlan) {
          throw new ConflictException(
            "已是该套餐，延长周期请使用续订（换档才是升级）",
          );
        }
        /*
         * **方向判定**（owner 2026-09-24：「降档完全不允许」）。
         *
         * 在此之前 upgrade 只判两件事：原订阅在用、目标套餐不同。**从不比较档位高低**，
         * 而客户端算 intent 的那一行是「在用且选了别的档 → upgrade」，同样不看方向。
         * 两处都不判，后果在生产上实撞（ORD-202609-63E0E32517）：一张 0 元 Free 单被当作
         * 升级，就地把付费 Starter 订阅改写成 Free、周期重置为下单日起算，`cashDue=0`
         * 即时结清，全程零报错。档位并存守卫（assertTierAvailable）也救不了——它只长在
         * `intent=new` 分支上，这条路根本走不到它。
         *
         * 判据是 shared 的 `TIERS` 序（低 → 高）。那个序早就在仓里，**直到这里才第一次
         * 有消费方**。
         *
         * **比不出高低就拒**：任一侧的 tier 为空或不在值域内（历史脏值、缺 primary 组件）
         * 都当拒绝。放行等于没有这道判定，而它管的是钱。两种情形给不同语义码，前端据此
         * 决定是「退回选择页让你重新挑」还是「这个套餐配置有问题」。
         */
        if (tierRank(target.fromTier) < 0 || tierRank(target.toTier) < 0) {
          throw new ConflictException({
            code: "TIER_NOT_COMPARABLE",
            message:
              "无法判断档位高低（套餐未登记档位），请联系我们处理后再变更",
          });
        }
        if (!isTierUpgrade(target.fromTier, target.toTier)) {
          throw new ConflictException({
            code: "NOT_AN_UPGRADE",
            message:
              `不支持降档：当前 ${target.fromTier}，所选 ${target.toTier}。` +
              `请重新选择更高的档位；如需降档，请让当前订阅到期后再改选。`,
          });
        }
      } else {
        if (!RENEWABLE.has(from.status)) {
          throw new ConflictException("原订阅已终止，请重新订阅");
        }
        if (!target.samePlan) {
          throw new ConflictException("续订须与当前套餐相同，换档请使用升级");
        }
        /* 退役 = 服务到本周期为止，不再续（owner 裁定）。阶梯里本就没有退役套餐，
           这里是服务端那一道——判据不能只长在客户端。 */
        if (target.toPlanStatus !== "active") {
          throw new ConflictException({
            code: "PLAN_RETIRED",
            message: `套餐 ${target.toPlanCode} 已下架，到期后需改选其他档`,
          });
        }
        if (!target.toIsCurrent) {
          throw new ConflictException("请选择该套餐当前在售的版本");
        }
        /*
         * 跨版本续订要客户**确认过差异**才放行（owner 2026-09-22：客户需要知情权与
         * 决策权，尤其价格增减、配额增加）。
         *
         * 确认钉住他看到的那个来源版本：期间若又发布了新版，`from` 已经变了，旧确认
         * 自然失效，必须重新看一遍。
         *
         * 这一条同时是**自动续订的护栏**：将来的自动续订作业送不出这个确认，于是
         * 天然跨不了版本——fail closed，而不是靠注释提醒后人。
         * （现状：auto_renew 只是个开关，`next_renewal_at` 全仓无写入方、无作业。）
         */
        if (
          !existingOrder &&
          from.planVersionId !== input.planVersionId &&
          input.acceptVersionChangeFrom !== from.planVersionId
        ) {
          throw new ConflictException({
            code: "VERSION_CHANGE_NOT_ACKNOWLEDGED",
            message: "该套餐已有新版本，请先确认新旧差异再续订",
          });
        }
      }
    }
  }

  /**
   * 升级报价（product_330 §4.1，owner 决策 2）：credit = P_old × ((1−α)·r + α·u)。
   * P_old = 原订阅本周期实付；r = 剩余天数比；u = 消耗性池剩余比；α = 主组件 consumable_share
   * （默认 0.5，无消耗性池为 0）。原订阅无到期日（perpetual）→ 视为周期已用尽（r=0）。
   */
  async quoteUpgrade(
    fromSubscriptionId: string,
    pNew: number,
    client?: PoolClient,
  ): Promise<ProrationResult> {
    const basis = await this.orders.getProrationBasis(
      fromSubscriptionId,
      client,
    );
    if (!basis)
      throw new NotFoundException(`订阅 ${fromSubscriptionId} 不存在`);
    const now = new Date();
    const daysTotal = basis.endAt ? cycleDays(basis.startAt, basis.endAt) : 1;
    const daysLeft = basis.endAt ? daysLeftOf(basis.endAt, now) : 0;
    return computeProration({
      pOld: basis.paidAmount,
      pNew,
      daysTotal,
      daysLeft,
      usageRemainingRatio: basis.usageRemainingRatio,
      consumableShare: basis.consumableShare ?? DEFAULT_CONSUMABLE_SHARE,
    });
  }

  /**
   * 客户申报付款（product_321 P8，订单实体版）：锁订单行 → 券预留 → 计价 → 现金腿
   * pending_verify（cashDue>0）或全券 / ¥0 即时结清（cashDue=0，随后履约）。
   */
  async declarePayment(
    input: DeclarePaymentInput,
  ): Promise<DeclarePaymentResult> {
    const settled = await this.orders.withOrderTx(
      input.orderId,
      async ({ client, order, invoice }) => {
        if (!invoice)
          throw new ConflictException("订单缺少账单，无法提交付款信息");
        if (order.tenantId !== input.tenantId)
          throw new ConflictException("订单归属不匹配");
        if (invoice.billStatus === "paid") {
          return {
            done: {
              outcome: "already_settled" as const,
              cashDue: "0.00",
              paymentId: null,
            },
          };
        }
        if (
          (order.status !== "pending_payment" &&
            order.status !== "pending_verify") ||
          !["unpaid", "partial"].includes(invoice.billStatus)
        ) {
          throw new ConflictException("订单不是待付款状态，无法提交付款信息");
        }
        if (
          input.payChannel === "balance" &&
          order.status === "pending_payment" &&
          Number(invoice.paidAmount) === 0 &&
          (await this.orders.isPaymentExpiredTx(client, order))
        ) {
          throw new ConflictException("订单已超时，请重新下单");
        }
        const existingLeg = await this.subRepo.findPendingVerifyLegTx(
          client,
          invoice.id,
        );
        if (existingLeg) {
          return {
            done: {
              outcome: "already_declared" as const,
              cashDue: existingLeg.totalAmount,
              paymentId: existingLeg.id,
            },
          };
        }
        if (
          order.intent === "upgrade" &&
          order.fromSubscriptionId &&
          order.proration?.fromPlanVersionId
        ) {
          const source = await this.subscriptions.getSubscription(
            order.fromSubscriptionId,
            client,
          );
          if (
            source.planVersionId !== order.proration.fromPlanVersionId ||
            ("fromPeriodEnd" in order.proration &&
              order.proration.fromPeriodEnd !==
                (source.endAt?.toISOString() ?? null)) ||
            ("fromPaidAmount" in order.proration &&
              order.proration.fromPaidAmount !== source.payAmount)
          ) {
            throw new ConflictException({
              code: "SUBSCRIPTION_CHANGED",
              message: "原订阅套餐已变化，请取消旧订单后重新确认升级报价。",
            });
          }
        }
        await this.assertPurchaseAllowed(order, true, client);
        const cleaned = await this.subRepo.softDeleteDiscountItemsTx(
          client,
          invoice.id,
        );
        if (cleaned > 0) {
          this.logger.warn(
            `declare ${input.orderId}: cleaned ${cleaned} residual discount row(s) before settling`,
          );
        }
        const base = await this.subRepo.recomputeInvoiceTx(client, invoice.id);

        const scope = {
          tenantId: order.tenantId,
          workspaceId: order.workspaceId,
          userId: input.userId,
        };
        if (
          (input.discountVoucherId || input.creditVoucherId) &&
          invoice.currency !== "CNY"
        ) {
          throw new ConflictException("当前卡券仅支持人民币订单。");
        }
        const reserved = await this.promotion.reserveForOrder(client, {
          scope,
          discountVoucherId: input.discountVoucherId ?? null,
          creditVoucherId: input.creditVoucherId ?? null,
        });
        const discount = reserved.find((v) => v.kind === "discount") ?? null;
        const credit =
          reserved.find((v) => v.kind === "credit_voucher") ?? null;
        let discountItemId: string | null = null;

        const quote = computeSettlement({
          listPriceCents: yuanToCents(base.totalAmount),
          paidCents: yuanToCents(invoice.paidAmount),
          discountEffect: discount ? (discount.effect as DiscountEffect) : null,
          creditVoucherCents: credit
            ? (credit.effect as { amountCents: number }).amountCents
            : null,
        });
        if (discount && !quote.discountApplicable) {
          throw new ConflictException(
            "折扣券不可用于该订单（折后应付低于已收款）",
          );
        }
        if (
          (discount && quote.discountOffCents === 0) ||
          (credit && quote.voucherOffCents === 0)
        ) {
          throw new ConflictException(
            "所选卡券未提供额外抵扣，请取消选择后重试。",
          );
        }
        if (discount && quote.discountOffCents > 0) {
          discountItemId = await this.subRepo.insertDiscountItemTx(client, {
            invoiceId: invoice.id,
            tenantId: order.tenantId,
            workspaceId: order.workspaceId,
            subscriptionId: order.fromSubscriptionId,
            itemName: `折扣券抵扣 (${discount.voucherId})`,
            amountYuan: `-${centsToYuan(quote.discountOffCents)}`,
          });
          await this.subRepo.recomputeInvoiceTx(client, invoice.id);
        }

        const credential = {
          settlement: {
            discountVoucherId: discount?.voucherId ?? null,
            creditVoucherId: credit?.voucherId ?? null,
            discountReservationId: discount?.reservationId ?? null,
            creditReservationId: credit?.reservationId ?? null,
            voucherOff: centsToYuan(quote.voucherOffCents),
            cashDue: centsToYuan(quote.cashDueCents),
            reservedAt: new Date().toISOString(),
            released: false,
            discountItemId,
            discountEffectSnapshot: discount?.effectSnapshot ?? null,
            creditEffectSnapshot: credit?.effectSnapshot ?? null,
            declaredBy: input.userId,
          },
        };

        if (input.payChannel === "balance" && quote.cashDueCents > 0) {
          await this.subRepo.settleBalanceTx(client, {
            tenantId: order.tenantId,
            invoiceId: invoice.id,
            amountYuan: centsToYuan(quote.cashDueCents),
            currency: invoice.currency,
            actorId: input.userId,
          });
        }
        if (quote.cashDueCents === 0 || input.payChannel === "balance") {
          const { voucherLegId } = await this.subRepo.settleInvoiceByVouchersTx(
            client,
            {
              tenantId: order.tenantId,
              invoiceId: invoice.id,
              voucherLegYuan: centsToYuan(quote.voucherOffCents),
              currency: invoice.currency,
              actorId: input.userId,
            },
          );
          if (reserved.length > 0)
            await this.promotion.recordReservations(
              client,
              { orderId: order.id, invoiceId: invoice.id },
              scope,
              reserved,
              quote,
            );
          await this.promotion.finalizeReserved(
            client,
            reserved.map((v: ReservedVoucher) => ({
              voucherId: v.voucherId,
              reservationId: v.reservationId,
              orderId: order.id,
              invoiceId: invoice.id,
              kind: v.kind,
              scope,
              effectSnapshot: v.effectSnapshot,
              invoiceItemId: v.kind === "discount" ? discountItemId : null,
              paymentId: v.kind === "credit_voucher" ? voucherLegId : null,
            })),
          );
          await this.orders.markPaidTx(client, order.id);
          await this.orders.insertEventTx(client, {
            orderId: order.id,
            eventType: "payment_confirmed",
            fromStatus: order.status,
            toStatus: "paid",
            actorType: "customer",
            actorId: input.userId,
            remark: JSON.stringify({ ...credential.settlement, instant: true }),
            clientIp: input.clientIp ?? null,
          });
          return { settle: true };
        }

        const paymentId = await this.subRepo.insertCashLegTx(client, {
          tenantId: order.tenantId,
          invoiceId: invoice.id,
          payChannel: input.payChannel === "alipay" ? "alipay" : "bank",
          offlinePayType:
            input.payChannel === "bank_transfer" ? "bank_transfer" : null,
          payerName: input.payerName ?? null,
          transactionNo: input.transactionNo ?? null,
          remark: input.remark ?? null,
          amountYuan: centsToYuan(quote.cashDueCents),
          currency: invoice.currency,
          credential,
          actorId: input.userId,
        });
        if (reserved.length > 0)
          await this.promotion.recordReservations(
            client,
            {
              orderId: order.id,
              invoiceId: invoice.id,
              declarationPaymentId: paymentId,
            },
            scope,
            reserved,
            quote,
          );
        await this.orders.markDeclaredTx(client, order.id);
        await this.orders.insertEventTx(client, {
          orderId: order.id,
          eventType: "payment_declared",
          fromStatus: order.status,
          toStatus: "pending_verify",
          actorType: "customer",
          actorId: input.userId,
          remark: JSON.stringify(credential.settlement),
          clientIp: input.clientIp ?? null,
        });
        return {
          done: {
            outcome: "declared" as const,
            cashDue: centsToYuan(quote.cashDueCents),
            paymentId,
          },
        };
      },
    );

    if ("done" in settled && settled.done) {
      /* 只有「已申报、等人工核对」这一档发通知(owner 2026-09-09:「付费…都有操作」)。
         另外两档不发:already_settled 是重复提交(什么也没发生),而 activated /
         activating 那条路继续往下走,由 fulfill 发 order.fulfilled——
         在这里再发一条等于同一件事说两遍。

         发在事务**之后**:事务里发,回滚了消息还留着。 */
      if (settled.done.outcome === "declared") {
        const cashDue = settled.done.cashDue;
        await this.emit(`payment_declared ${input.orderId}`, async () => {
          const order = await this.orders.getById(input.orderId);
          if (!order) return null;
          const display = await this.orders.getPlanDisplay(order.planVersionId);
          return {
            tenantId: order.tenantId,
            templateCode: "order.payment_declared",
            reference: { type: "order", id: order.id },
            params: {
              orderNo: order.orderNo,
              productName: display.productName,
              planName: display.planName,
              amount: formatNotifyMoney(cashDue, order.currency),
            },
            recipients: customerRecipients(
              order.createdByType,
              order.createdById,
            ),
            link: `/subscribe/pay/${order.id}`,
          };
        });
      }
      return settled.done;
    }

    // cashDue=0：资金已提交，履约作为独立事务（崩溃窗口由 reconcile 兜底）。
    try {
      await this.fulfill(input.orderId, {
        actorType: "customer",
        actorId: input.userId,
        remark: `instant ${input.payChannel === "balance" ? "balance" : "voucher"} settlement (declare)`,
      });
      return { outcome: "activated", cashDue: "0.00", paymentId: null };
    } catch (err) {
      this.logger.error(
        `declare ${input.orderId}: fulfil failed after settle — reconcile will retry: ${String(err)}`,
      );
      return { outcome: "activating", cashDue: "0.00", paymentId: null };
    }
  }

  /**
   * 履约（product_330 §4）——订单→订阅的唯一入口，幂等：
   *  new     → 建订阅（active，start=now，end=now+周期，kind 按金额）
   *  upgrade → 原订阅换版本 + 搬条款（周期 / 到期 / 实付）；原订阅不在用 → 退化为 new
   *  renew   → 原订阅 end = max(end, now) + 周期（到期族复活为 active）；已取消 → 退化为 new
   */
  async fulfill(
    orderId: string,
    actor: OrderActor & { manualRetry?: boolean },
  ): Promise<FulfillResult> {
    const attempt = await this.orders.withOrderTx(
      orderId,
      async ({ client, order }) =>
        actor.actorType === "operator" &&
        actor.manualRetry &&
        order.status === "paid"
          ? this.attemptFulfillmentTx(client, order, actor, null)
          : { effect: await this.fulfillTx(client, order, actor) },
    );
    if ("error" in attempt) throw attempt.error;
    return this.notifyFulfillment(attempt.effect);
  }

  private async fulfillTx(
    client: PoolClient,
    order: OrderRecord,
    actor: OrderActor,
  ): Promise<FulfillmentOutcome> {
    if (order.status === "fulfilled" && order.subscriptionId) {
      const subscription = await this.subscriptions.getSubscription(
        order.subscriptionId,
        client,
      );
      return { order, subscription, mode: null };
    }
    if (order.status !== "paid") {
      throw new ConflictException("订单未收款，不能履约");
    }

    await this.orders.lockFulfillmentWorkspace(order.workspaceId, client);
    let subscription: SubscriptionRecord;
    let mode = order.intent;
    const from = order.fromSubscriptionId
      ? await this.subscriptions.getSubscription(
          order.fromSubscriptionId,
          client,
          true,
        )
      : null;

    // Payment and fulfillment may be separated by operator review or retries.
    // Recheck direction without invalidating an already-applied version switch.
    if (from) {
      if (
        from.tenantId !== order.tenantId ||
        from.workspaceId !== order.workspaceId ||
        from.status === "suspended"
      ) {
        throw new ConflictException(
          "原订阅归属或状态已变化，不能继续开通此订单",
        );
      }
      if (
        from.planVersionId !== order.planVersionId &&
        (mode === "renew" || mode === "upgrade")
      ) {
        const target = await this.orders.resolveRenewTarget(
          from.planVersionId,
          order.planVersionId,
          client,
        );
        if (
          !target?.sameProduct ||
          (mode === "renew" && !target.samePlan) ||
          (mode === "upgrade" &&
            LIVE.has(from.status) &&
            !isTierUpgrade(target.fromTier, target.toTier))
        ) {
          throw new ConflictException(
            "原订阅套餐已变化，请核对订单后处理，不能重复开通或降档",
          );
        }
      }
    }

    if (mode === "upgrade" && from && LIVE.has(from.status)) {
      if (from.planVersionId !== order.planVersionId) {
        await this.subscriptions.upgradeSubscription(
          from.id,
          order.planVersionId,
          actor.actorId ?? undefined,
          actor.remark ?? `order ${order.orderNo}`,
          client,
        );
      }
      await this.orders.applySubscriptionTerms(
        from.id,
        {
          mode: "upgrade",
          cycleUnit: order.cycleUnit,
          cycleCount: order.cycleCount,
          payAmount: order.payableAmount,
          orderId: order.id,
        },
        client,
      );
      await this.applyOrderAutoRenew(from, order, actor, client);
      // 折抵溢出进预付款（幂等，按 order_no 去重）——放在订阅改完之后，钱的动作最后做。
      if (Number(order.leftoverAmount) > 0) {
        await this.orders.grantLeftoverToPrepaid(order, actor, client);
      }
      subscription = await this.subscriptions.getSubscription(from.id, client);
      if (from.planVersionId === order.planVersionId) {
        await this.subscriptions.notifyOrderTermsChanged(subscription, client);
      }
    } else if (mode === "renew" && from && RENEWABLE.has(from.status)) {
      const now = new Date();
      const base = from.endAt && from.endAt > now ? from.endAt : now;
      const endAt = addCycle(base, order.cycleUnit, order.cycleCount);
      await this.subscriptions.updateSubscription(
        from.id,
        {
          ...(from.status === "active" ? {} : { status: "active" }),
          expectedStatus: from.status,
          endAt,
          /* 续订 = 重新签一次，签的是现在在售的那一版（owner 2026-09-22）。不重钉的话
       「小改开新版本」永远触达不到存量客户——那正是 owner 最初想改已发布套餐的
       原因。跨版本那一步已在下单时要过客户确认。 */
          ...(order.planVersionId !== from.planVersionId
            ? { toPlanVersionId: order.planVersionId }
            : {}),
          operatorType: actor.actorType,
          ...(actor.actorId ? { operatorId: actor.actorId } : {}),
          operatorRemark: actor.remark ?? `renew order ${order.orderNo}`,
        },
        client,
      );
      await this.orders.applySubscriptionTerms(
        from.id,
        {
          mode: "renew",
          cycleUnit: order.cycleUnit,
          cycleCount: order.cycleCount,
          payAmount: order.payableAmount,
          orderId: order.id,
          /* 服务期重起才重锚配额周期。与上面算 `base` 是同一条判据，走 @shared 那一份，
       因为 admin 的「续期确认」也要问同一个问题（owner 2026-09-26 决策）。 */
          restartsPeriod: renewalRestartsPeriod(from.endAt ?? null, now),
        },
        client,
      );
      await this.applyOrderAutoRenew(from, order, actor, client);
      subscription = await this.subscriptions.getSubscription(from.id, client);
    } else {
      mode = "new";
      const now = new Date();
      const endAt = addCycle(now, order.cycleUnit, order.cycleCount);
      const price = Number(order.payableAmount);
      // Adopt only the historical unclaimed live row, locked under the workspace
      // acquisition lock. Newly interrupted attempts now roll back as one unit.
      const orphan = await this.subscriptions.findUnclaimedLiveForProduct(
        order.workspaceId,
        order.planVersionId,
        client,
      );
      if (orphan) {
        if (
          orphan.tenantId !== order.tenantId ||
          orphan.workspaceId !== order.workspaceId
        ) {
          throw new ConflictException("待认领订阅归属不匹配");
        }
        this.logger.warn(
          `fulfill ${order.orderNo}: adopting subscription ${orphan.id} left behind by an interrupted attempt`,
        );
        subscription = orphan;
      } else {
        await this.orders.assertNoOtherSubscription(
          order.workspaceId,
          order.planVersionId,
          undefined,
          client,
        );
        // 订阅↔订单的关联是 current_order_id（下面 applySubscriptionTerms 落）；
        // subscriptions.order_no 已停写（product_330 P2）。
        subscription = await this.subscriptions.createSubscription(
          {
            tenantId: order.tenantId,
            workspaceId: order.workspaceId,
            planVersionId: order.planVersionId,
            cycleType: order.cycleUnit,
            cycleCount: order.cycleCount,
            startAt: now,
            endAt,
            // owner 2026-09-03：自动续费默认关，客户在订单确认页显式开启——按订单值写。
            autoRenew: order.autoRenew,
            payAmount: price,
            currency: order.currency,
            createdBy: order.createdById ?? actor.actorId ?? order.tenantId,
            status: "active",
            subscriptionKind: price > 0 ? "paid" : "free",
            activationMethod: "offline_purchase",
            createdByType: order.createdByType,
          },
          client,
        );
      }
      await this.orders.applySubscriptionTerms(
        subscription.id,
        {
          mode: "new",
          cycleUnit: order.cycleUnit,
          cycleCount: order.cycleCount,
          payAmount: order.payableAmount,
          orderId: order.id,
        },
        client,
      );
      subscription = await this.subscriptions.getSubscription(
        subscription.id,
        client,
      );
    }

    // A failed CAS must abort every effect of this fulfillment attempt.
    const flipped = await this.orders.markFulfilled(
      order.id,
      subscription.id,
      {
        ...actor,
        remark: actor.remark ?? `${mode} → subscription ${subscription.id}`,
      },
      client,
    );
    const fresh = await this.orders.getById(order.id, client);
    if (!fresh) throw new ConflictException("履约订单不存在");
    if (!flipped) {
      throw new ConflictException(
        `订单 ${order.orderNo} 履约未落地：订单仍停在 ${fresh.status}，本次订阅变更将回滚`,
      );
    }
    return { order: fresh, subscription, mode };
  }

  private async notifyFulfillment(
    outcome: FulfillmentOutcome,
  ): Promise<FulfillResult> {
    if (outcome.mode === null)
      return { order: outcome.order, subscription: outcome.subscription };
    // Customer messaging is best-effort and may only observe committed fulfillment.
    const { order, subscription, mode } = outcome;
    const fulfilledSub = subscription;
    await this.emit(`fulfill ${order.orderNo}`, async () => {
      const display = await this.orders.getPlanDisplay(order.planVersionId);
      const settledAmount = await this.orders.getSettledPaymentAmount(order.id);
      return {
        tenantId: order.tenantId,
        templateCode:
          mode === "renew" ? "subscription.renewed" : "order.fulfilled",
        reference: { type: "order", id: order.id },
        params: {
          productName: display.productName,
          planName: display.planName,
          orderNo: order.orderNo,
          endAt: formatNotifyDate(fulfilledSub.endAt),
          amount: formatNotifyMoney(settledAmount, order.currency),
        },
        recipients: customerRecipients(order.createdByType, order.createdById),
        link: `/subscribe/pay/${order.id}`,
      };
    });
    return { order, subscription };
  }

  /**
   * 续费 / 升级履约时把订单上的自动续费选择写回订阅（owner 2026-09-03：默认关、客户显式开启；
   * 确认页预填当前值，所以多数情况相等——不相等才写，并留 auto_renew_on/off 历史）。
   */
  private async applyOrderAutoRenew(
    from: SubscriptionRecord,
    order: OrderRecord,
    actor: OrderActor,
    transaction: PoolClient,
  ): Promise<void> {
    if (from.autoRenew === order.autoRenew) return;
    await this.subscriptions.setAutoRenew(
      from.id,
      order.autoRenew,
      {
        actorId: actor.actorId,
        actorType: actor.actorType,
        remark: `order ${order.orderNo}`,
      },
      transaction,
    );
  }

  /**
   * 自动续费引擎（product_330 P2-c，线下收款世界）：到期前 leadDays 内、auto_renew 开的订阅
   *  - ¥0（free）：开 renew 单 → 同事务结清 → 立即履约（end_at 顺延一个周期，池重发）
   *  - 付费：开 renew 单（system 下单，TTL = 到期 + graceDays），客户在「我的订单」付款；
   *    到期未付 → 到期扫描翻 expired，付款履约再复活；TTL 到 → 单关闭
   *  - 无同周期价目（自定义/企业档）：跳过并记日志（运营手工续）
   * 每单独立事务、失败只记日志；重复保护在候选查询里（在途单 / lead 窗口内已开过）。
   */
  async runAutoRenewalPass(options: {
    leadDays: number;
    graceDays: number;
    limit?: number;
  }): Promise<{ created: number; fulfilled: number; skipped: number }> {
    const candidates = await this.orders.findAutoRenewCandidates(
      options.leadDays,
      options.limit ?? 100,
    );
    let created = 0;
    let fulfilled = 0;
    let skipped = 0;
    for (const c of candidates) {
      if (c.price === null) {
        skipped += 1;
        this.logger.warn(
          `auto-renew: subscription ${c.subscriptionId} has no ${c.cycleCount} ${c.cycleUnit} price row — skipped (manual renewal)`,
        );
        // 运营侧信号（2026-09-28）：这条跳过此前只有一行日志，库里不留任何行——
        // 没人在看日志，客户的自动续费就这么静默失效了。通告永不抛，见 noteAutoRenew。
        await this.noteAutoRenew("no_price", c, null);
        continue;
      }
      try {
        const ttlMinutes = Math.max(
          60,
          Math.ceil(
            (c.endAt.getTime() + options.graceDays * 86_400_000 - Date.now()) /
              60_000,
          ),
        );
        const { order, invoiceId } = await this.orders.createOrder({
          tenantId: c.tenantId,
          workspaceId: c.workspaceId,
          planVersionId: c.planVersionId,
          cycleUnit: c.cycleUnit,
          price: Number(c.price),
          currency: c.currency,
          createdBy: null,
          createdByType: "system",
          intent: "renew",
          fromSubscriptionId: c.subscriptionId,
          itemName: c.planName,
          paymentTtlMinutes: ttlMinutes,
          // 系统续费单：正因为订阅开着自动续费才产生，履约后保持开。
          autoRenew: true,
        });
        created += 1;
        if (Number(c.price) > 0) {
          // 付费续费单：告诉客户去付（站内 + 邮件），逾期关闭、到期权益停止。
          await this.emit(`renewal_created ${order.orderNo}`, async () => {
            const display = await this.orders.getPlanDisplay(c.planVersionId);
            return {
              tenantId: c.tenantId,
              templateCode: "order.renewal_created",
              reference: { type: "order", id: order.id },
              params: {
                productName: display.productName,
                planName: display.planName,
                orderNo: order.orderNo,
                amount: formatNotifyMoney(order.payableAmount, order.currency),
                payBy: formatNotifyDate(
                  new Date(c.endAt.getTime() + options.graceDays * 86_400_000),
                ),
              },
              link: `/subscribe/pay/${order.id}`,
            };
          });
          continue;
        }

        const actor: OrderActor = {
          actorType: "system",
          actorId: null,
          remark: "auto-renew (¥0)",
        };
        await this.orders.withOrderTx(
          order.id,
          async ({ client, order: locked }) => {
            if (locked.status !== "pending_payment") return;
            await this.orders.settleZeroOrderTx(
              client,
              locked,
              invoiceId,
              actor,
            );
          },
        );
        await this.fulfill(order.id, actor);
        fulfilled += 1;
      } catch (err) {
        this.logger.error(
          `auto-renew: subscription ${c.subscriptionId} failed — ${String(err)}`,
        );
        // 同上：开单失败也不留行。一条 candidate 失败不影响后面的（本轮 catch 之内），
        // 通告本身失败也不影响这一条——两层都不抛。
        await this.noteAutoRenew("failed", c, String(err));
      }
    }
    return { created, fulfilled, skipped };
  }

  /**
   * 自动续费的两条信号 → 一条运营通告。**永不抛**：通告写不进去是运营侧的缺口，
   * 把续费这一轮打断是另一回事，两者不可交换（与 reportGaveUp 同一条纪律）。
   *
   * 三步各自降级：套餐显示名查不到用候选里的套餐名兜底，租户号解析不到就写「租户未知」，
   * 落库失败只记日志。少一个名字的通告仍然是一条通告；不发才是缺口。
   */
  private async noteAutoRenew(
    kind: "failed" | "no_price",
    candidate: {
      subscriptionId: string;
      planVersionId: string;
      tenantId: string;
      planName: string;
      cycleUnit: string;
      cycleCount: number;
      currency: string;
      endAt: Date;
    },
    error: string | null,
  ): Promise<void> {
    const port = this.opsNotices;
    if (!port) return;
    try {
      const [display, tenant] = await Promise.all([
        this.orders
          .getPlanDisplay(candidate.planVersionId)
          .catch(() => ({ productName: "—", planName: candidate.planName })),
        port
          .resolveTenantIdentity(candidate.tenantId)
          .catch(() => ({ no: null, name: null })),
      ]);
      await port.createSystemNotice(
        composeAutoRenewNotice({
          kind,
          subscriptionId: candidate.subscriptionId,
          productName: display.productName,
          planName: display.planName,
          cycleUnit: candidate.cycleUnit,
          cycleCount: candidate.cycleCount,
          currency: candidate.currency,
          endAt: candidate.endAt,
          tenant,
          error,
        }),
      );
    } catch (err) {
      this.logger.warn(
        `auto-renew: subscription ${candidate.subscriptionId} 的运营通告写入失败（${kind}）— ${String(err)}`,
      );
    }
  }

  // ── 退款（product_330 §5，owner 决策 3）──────────────────────────────────────

  /**
   * 24h 退款资格：已履约 new 单（折抵后的升级单不算首次）、该工作区×产品首笔、履约起
   * windowHours 内、消耗性配额使用率 < maxUsageRatio、实付 > 0、无在途退款单。
   */
  async getRefundEligibility(orderId: string): Promise<RefundEligibility> {
    const [order, policy, basis] = await Promise.all([
      this.getOrder(orderId),
      this.orders.getRefundPolicy(),
      this.orders.getRefundBasis(orderId),
    ]);
    return this.evaluateRefundEligibility(order, policy, basis, Date.now());
  }

  private evaluateRefundEligibility(
    order: OrderRecord,
    policy: RefundPolicy,
    basis: RefundBasis | null,
    evaluatedAtMs: number,
  ): RefundEligibility {
    const reasons: RefundIneligibleReason[] = [];
    const windowEndsAt = order.fulfilledAt
      ? new Date(order.fulfilledAt.getTime() + policy.windowHours * 3_600_000)
      : null;
    if (order.status !== "fulfilled" || !order.fulfilledAt) {
      reasons.push("not_fulfilled");
    }
    if (order.intent !== "new" || (basis && basis.earlierFulfilledCount > 0)) {
      reasons.push("not_first_purchase");
    }
    if (windowEndsAt && windowEndsAt.getTime() <= evaluatedAtMs) {
      reasons.push("window_elapsed");
    }
    const usageRatio = basis?.usageRatio ?? 0;
    /*
     * 2026-09-25：`maxUsageRatio` 不再当门（owner：「考虑配额消耗，后续再补充再 24H 内，
     * 也需要折算，我们有成本」）。用多了的答案是**退得少**，不是不退——此前用掉 10% 配额
     * 就一分退不到，而我们实际只花了那 10% 的成本。
     * 那个策略项与 `usage_over_threshold` 这个码都留着：将来要重新立「用超多少不得退」
     * 的规则，两样都是现成的开关。
     */
    const actualRefundable = basis?.sources
      ? basis.sources
          .filter((s) => s.source !== "voucher")
          .reduce((n, s) => n + s.cents, 0) / 100
      : (basis?.balancePaidAmount ?? Number(order.payableAmount));
    const targets = basis?.sources
      ? allocateRefundSources(
          basis.sources,
          basis.consumableShare ?? DEFAULT_CONSUMABLE_SHARE,
          usageRatio,
        )
      : null;
    const refund = computeWindowRefund({
      paid: actualRefundable,
      alpha: basis?.consumableShare ?? DEFAULT_CONSUMABLE_SHARE,
      usedRatio: usageRatio,
    });
    if (targets)
      refund.amount =
        targets
          .filter((s) => s.source !== "voucher")
          .reduce((n, s) => n + s.targetCents, 0) / 100;
    refund.kept = Number((refund.paid - refund.amount).toFixed(2));
    if (!(actualRefundable > 0)) reasons.push("zero_amount");
    // 实付大于 0 却折算成 0：配额用尽（α=1 的产品）。开一张 ¥0 的退款单能跑，但那对
    // 客户是个「已退款 ¥0」的假象，所以这里当作不可退，并给出自己的原因码。
    else if (refund.amount <= 0) reasons.push("fully_consumed");
    if (basis?.existingRefundId) reasons.push("refund_exists");
    return {
      eligible: reasons.length === 0,
      reasons,
      amount: refund.amount.toFixed(2),
      currency: order.currency,
      paidAmount: refund.paid.toFixed(2),
      keptAmount: refund.kept.toFixed(2),
      consumableShare: refund.alpha,
      windowEndsAt,
      usageRatio,
      policy,
    };
  }

  async getRefundForOrder(orderId: string): Promise<RefundRecordView | null> {
    return this.orders.getRefundByOrder(orderId);
  }

  /**
   * Persist the financial obligation before the cancellation changes entitlements.
   * @param transaction - Cancellation connection with the subscription locked.
   * @param subscriptionId - Subscription being explicitly cancelled.
   * @param actor - Customer or operator who made the decision.
   * @returns Resolves once the snapshot is written on the caller's connection.
   * @throws {ConflictException} When a concurrent order writer must finish first.
   */
  async recordCancellationSettlement(
    transaction: PoolClient,
    subscriptionId: string,
    actor: CancellationSettlementActor,
  ): Promise<void> {
    try {
      await this.orders.recordCancellationSettlement(
        transaction,
        subscriptionId,
        actor,
        DEFAULT_CONSUMABLE_SHARE,
      );
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "55P03"
      ) {
        throw new ConflictException("订单正在处理，请稍后重试退订");
      }
      throw error;
    }
  }

  /**
   * Process explicit cancellation intents, including notices left after a commit.
   * @param limit - Maximum records examined in one sweep.
   * @returns Number of newly settled records.
   * @throws {Error} When a retryable failure occurred during the sweep.
   */
  async reconcileCancellationSettlements(limit = 100): Promise<number> {
    let settled = 0;
    let failed = 0;
    for (const id of await this.orders.listCancellationSettlements(limit)) {
      let intent: { row: CancellationSettlement; newlySettled: boolean } | null;
      try {
        intent = await this.orders.withCancellationSettlement(
          id,
          async (row, client) => {
            if (row.outcome !== "pending") return { row, newlySettled: false };
            const result = await this.applyCancellationSettlement(row, client);
            await this.orders.finishCancellationSettlement(
              client,
              id,
              result.outcome,
              result.refund_id,
              result.reason,
            );
            return { row: result, newlySettled: true };
          },
        );
      } catch (error) {
        failed++;
        this.logger.error(
          `Cancellation settlement ${id} will retry: ${String(error)}`,
        );
        await this.orders
          .deferCancellationSettlement(id)
          .catch((backoffError: unknown) => {
            this.logger.error(
              `Cancellation settlement ${id} backoff failed: ${String(backoffError)}`,
            );
          });
        continue;
      }
      if (!intent) continue;
      if (intent.newlySettled) settled++;
      if (intent.row.outcome === "manual_review") {
        this.logger.warn(
          `Cancellation settlement ${id} requires review (order ${intent.row.order_id})`,
        );
      }
      try {
        await this.notifyCancellationSettlement(intent.row);
      } catch (error) {
        failed++;
        this.logger.warn(
          `Cancellation notice ${id} will retry: ${String(error)}`,
        );
        await this.orders
          .deferCancellationSettlement(id, true)
          .catch((backoffError: unknown) => {
            this.logger.error(
              `Cancellation notice ${id} backoff failed: ${String(backoffError)}`,
            );
          });
      }
    }
    if (failed)
      throw new Error(
        `${failed} cancellation settlement or notice attempt(s) failed`,
      );
    return settled;
  }

  private async applyCancellationSettlement(
    intent: CancellationSettlement,
    transaction: PoolClient,
  ): Promise<
    CancellationSettlement & {
      outcome: CancellationOutcome;
      reason: string | null;
    }
  > {
    const result = (
      outcome: CancellationOutcome,
      reason: string | null = null,
      refundId: string | null = null,
    ) => ({ ...intent, outcome, reason, refund_id: refundId });

    // A domain conflict can follow a partial write. Roll back the effect before
    // recording manual review while retaining the worker's intent lock.
    await transaction.query("savepoint cancellation_effect");
    try {
      return await this.orders.withOrderTx(
        intent.order_id,
        async ({ client, order }) => {
          const binding = (
            await client.query<{ valid: boolean }>(
              `select true as valid from metering.subscriptions
            where id=$1 and current_order_id=$2 and tenant_id=$3 and workspace_id=$4
              and status='cancelled' and deleted_at is null
            for update`,
              [
                intent.subscription_id,
                order.id,
                order.tenantId,
                order.workspaceId,
              ],
            )
          ).rows[0];
          if (!binding || order.subscriptionId !== intent.subscription_id) {
            return result("manual_review", "order_binding_changed");
          }
          // A separate customer or operator application may already own the refund.
          if (intent.had_refund || order.status === "refunded") {
            return result("existing_refund");
          }

          if (
            order.status !== "fulfilled" ||
            !order.fulfilledAt ||
            order.fulfilledAt.getTime() > intent.cancelled_at.getTime()
          ) {
            return result("manual_review", "fulfillment_evidence_invalid");
          }

          const basis = await this.orders.getRefundBasis(order.id, client);
          if (!basis) return result("manual_review", "refund_basis_missing");
          if (basis.existingRefundId) return result("existing_refund");
          const eligibility = this.evaluateRefundEligibility(
            order,
            { windowHours: intent.window_hours, maxUsageRatio: 0.1 },
            {
              ...basis,
              earlierFulfilledCount: intent.first_purchase ? 0 : 1,
              usageRatio: intent.usage_ratio,
              consumableShare: intent.consumable_share,
            },
            intent.cancelled_at.getTime(),
          );
          if (eligibility.eligible) {
            const refund = await this.createEligibleRefund(
              order,
              basis,
              eligibility,
              {
                userId: intent.actor_id,
                actorType: intent.actor_type,
                clientIp: intent.client_ip,
                reason:
                  eligibility.amount === eligibility.paidAmount
                    ? "客户退订，退款窗口内全额退款"
                    : `客户退订，按已消耗配额折算退款（实付 ${eligibility.paidAmount}，退 ${eligibility.amount}）`,
              },
              client,
            );
            return result("refund_requested", null, refund.id);
          }
          if (
            eligibility.reasons.length === 1 &&
            eligibility.reasons[0] === "zero_amount"
          ) {
            if (basis.sources?.some((source) => source.source === "voucher")) {
              await this.reverseNonCashOrder(
                order,
                intent.actor_type,
                intent.actor_id,
                eligibility,
                client,
              );
              return result("voucher_reversed");
            }
            return Number(order.payableAmount) === 0
              ? result("no_charge")
              : result("manual_review", "payment_evidence_missing");
          }
          if (
            eligibility.reasons.length === 1 &&
            eligibility.reasons[0] === "window_elapsed"
          ) {
            return result("window_elapsed");
          }
          return result("not_eligible", eligibility.reasons[0]);
        },
        transaction,
      );
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      await transaction.query("rollback to savepoint cancellation_effect");
      return result("manual_review", "refund_source_or_capacity_conflict");
    }
  }

  private async notifyCancellationSettlement(
    intent: CancellationSettlement,
  ): Promise<void> {
    if (!this.notifier) return;
    const recipients =
      intent.actor_type === "customer" ? [intent.actor_id] : undefined;
    const templateCode =
      intent.outcome === "refund_requested"
        ? "subscription.cancelled_refunded"
        : intent.outcome === "voucher_reversed" ||
            intent.outcome === "no_charge"
          ? "subscription.cancelled_no_charge"
          : intent.outcome === "window_elapsed" && intent.window_hours === 24
            ? "subscription.cancelled_no_refund"
            : null;
    if (templateCode) {
      const order = await this.getOrder(intent.order_id);
      const display = await this.orders.getPlanDisplay(order.planVersionId);
      let amount =
        intent.outcome === "window_elapsed" ? order.payableAmount : "0.00";
      if (intent.refund_id) {
        const refund = await this.orders.getRefundById(intent.refund_id);
        if (!refund) throw new Error("Cancellation refund evidence is missing");
        amount = refund.amount;
        await this.notifier.notify(
          this.refundNotice(
            "refund.requested",
            refund,
            order,
            "requested",
            recipients ? { recipients } : {},
          ),
        );
      }
      await this.notifier.notify({
        tenantId: order.tenantId,
        templateCode,
        reference: { type: "subscription", id: intent.subscription_id },
        params: {
          productName: display.productName,
          planName: display.planName,
          orderNo: order.orderNo,
          amount: formatNotifyMoney(amount, order.currency),
        },
        recipients,
        link: `/subscribe/pay/${order.id}`,
      });
    }
    if (templateCode || intent.outcome === "window_elapsed") {
      await this.orders.recordCancellationNoticeAttempt(intent.subscription_id);
    }
  }

  /** 客户申请退款：资格不满足 → 409（reasons 随消息带出）。 */
  async requestRefund(
    orderId: string,
    input: {
      userId: string;
      reason: string | null;
      clientIp?: string | null;
      /** 发起人身份；缺省 customer（客户自助）。运营代客户退订时必须显式给 operator。 */
      actorType?: "customer" | "operator";
      /**
       * 客户填的收款账户（2026-12-01）。「银行付的单必填」在 console-bff 的 refund-request
       * 端点判（它知道这次是客户在表单上申请，而不是退订顺带发起的）；退订结算那条路不带它，
       * 运营发起转账前再补。
       */
      recipient?: RefundRecipient | null;
    },
  ): Promise<RefundRecordView> {
    const eligibility = await this.getRefundEligibility(orderId);
    if (!eligibility.eligible) {
      throw new ConflictException({
        code: "REFUND_NOT_ELIGIBLE",
        reasons: eligibility.reasons,
        message: "该订单不符合退款条件",
      });
    }
    const [order, basis] = await Promise.all([
      this.getOrder(orderId),
      this.orders.getRefundBasis(orderId),
    ]);
    const created = await this.createEligibleRefund(
      order,
      basis,
      eligibility,
      input,
    );
    await this.emit(`refund_requested ${created.refundNo}`, async () =>
      this.refundNotice("refund.requested", created, order, "requested", {
        /*
         * 收件人：客户自助时就是他本人；**运营代办时不能发给运营**——那个 id 是
         * operator，既不在 account.users 里，客户也就永远收不到这条消息。那时回落到
         * 订单创建人（customerRecipients 的默认口径）。
         */
        ...(input.actorType === "operator"
          ? {}
          : { recipients: [input.userId] }),
      }),
    );
    return created;
  }

  private async createEligibleRefund(
    order: OrderRecord,
    basis: RefundBasis | null,
    eligibility: RefundEligibility,
    input: {
      userId: string;
      reason: string | null;
      actorType?: "customer" | "operator";
      clientIp?: string | null;
      recipient?: RefundRecipient | null;
    },
    transaction?: PoolClient,
  ): Promise<RefundRecordView> {
    if (!basis?.payRecordId || !basis.invoiceId) {
      throw new ConflictException("订单没有可退的支付记录");
    }
    /*
     * 金额取**资格判定算出来的那一个**，不在这里重算。重算一遍就会有两份公式，而两次读库
     * 之间配额还可能又被消耗一点——客户看到的金额与最终落库的金额不一致，是最难解释的一
     * 种不一致。类型按金额判（少于实付即 partial），不反过来用类型推金额。
     */
    return this.orders.createRefundRequest(
      {
        order,
        invoiceId: basis.invoiceId,
        payRecordId: basis.payRecordId,
        amount: eligibility.amount,
        refundType:
          eligibility.amount === eligibility.paidAmount ? "normal" : "partial",
        reason: input.reason,
        userId: input.userId,
        createdByType: input.actorType ?? "customer",
        clientIp: input.clientIp ?? null,
        recipient: input.recipient ?? null,
        ...(!transaction ? { rejectCancellationIntent: true } : {}),
        costPolicy: {
          alpha: eligibility.consumableShare,
          usage: eligibility.usageRatio,
        },
      },
      ...(transaction ? [transaction] : []),
    );
  }

  /**
   * 退款各阶段通知的共同形状：引用 = 退款单 × 阶段（去重键），金额 = 退款额，
   * 收件人缺省 = 租户 owner + 订单下单人。
   *
   * `attempt`（2026-12-01）：transfer_initiated 与 failed 两个阶段一张单会发生**多次**
   * （失败 → 再次发起 → 又失败），引用 id 再带上第几次；否则第二次的通知撞收件箱唯一键
   * `uq_inbox_messages_dedupe` 被 `do nothing` 静默吞掉，运营镜像跟着没有。
   * requested / approved / rejected / completed 一张单只发生一次，照旧不带。
   */
  private refundNotice(
    templateCode: CustomerNotifyInput["templateCode"],
    refund: Pick<RefundRecordView, "id" | "amount" | "currency">,
    order: OrderRecord,
    stage: string,
    extra: {
      params?: Record<string, string | number>;
      recipients?: string[];
      attempt?: number;
    } = {},
  ): CustomerNotifyInput {
    return {
      tenantId: order.tenantId,
      templateCode,
      reference: {
        type: "refund",
        id:
          extra.attempt === undefined
            ? `${refund.id}:${stage}`
            : `${refund.id}:${stage}:${extra.attempt}`,
      },
      params: {
        orderNo: order.orderNo,
        amount: formatNotifyMoney(refund.amount, refund.currency),
        ...(extra.params ?? {}),
      },
      recipients:
        extra.recipients ??
        customerRecipients(order.createdByType, order.createdById),
      link: `/subscribe/pay/${order.id}`,
    };
  }

  async auditRefund(
    refundId: string,
    input: {
      decision: "approved" | "rejected";
      remark: string;
      operatorId: string;
      clientIp?: string | null;
    },
  ): Promise<RefundRecordView> {
    const refund = await this.orders.getRefundById(refundId);
    if (!refund) throw new NotFoundException(`退款单 ${refundId} 不存在`);
    if (refund.auditStatus !== "pending") {
      throw new ConflictException("退款申请已审核");
    }
    const order = await this.getOrder(refund.orderId);
    const audited = await this.orders.auditRefund({ refund, order, ...input });
    await this.emit(`refund_${input.decision} ${refund.refundNo}`, async () =>
      this.refundNotice(
        input.decision === "rejected"
          ? "refund.rejected"
          : /* 通过时渠道还没定（发起转账那一步才选）：客户提供了收款账户就说「退回到
               你提供的收款账户」，没提供（支付宝付的单可不填）就说「按原付款渠道退回」。
               两种处境各一句完整的话，不在一条模板里写「或者…或者」。 */
            refund.recipient
            ? "refund.approved"
            : "refund.approved_original_channel",
        refund,
        order,
        input.decision,
        { params: { reason: input.remark } },
      ),
    );
    if (
      input.decision === "approved" &&
      (await this.orders.isBalancePaidOrder(order.id))
    ) {
      return (
        await this.executeRefund(refundId, {
          actorType: "operator",
          actorId: input.operatorId,
          ...(input.clientIp ? { clientIp: input.clientIp } : {}),
        })
      ).refund;
    }
    return audited;
  }

  /**
   * Complete an approved refund: external transfers require processing, while wallet
   * refunds settle directly from pending. Ledger, wallet and order changes are atomic;
   * subscription cancellation follows after commit and retains the existing retry policy.
   */
  async executeRefund(
    refundId: string,
    actor: OrderActor,
    confirmation?: {
      expected: RefundExpectation;
      transfer?: RefundTransferInput;
    },
  ): Promise<{ refund: RefundRecordView; order: OrderRecord }> {
    const refund = await this.orders.getRefundById(refundId);
    if (!refund) throw new NotFoundException(`退款单 ${refundId} 不存在`);
    if (refund.auditStatus !== "approved") {
      throw new ConflictException("退款申请未审核通过，不能执行");
    }
    if (!confirmation && refund.refundStatus === "success") {
      const order = await this.getOrder(refund.orderId);
      await this.recoverRefundEffect(order, actor);
      return { refund, order };
    }
    if (
      !confirmation &&
      refund.refundStatus !== "processing" &&
      !(
        refund.refundStatus === "pending" &&
        (await this.orders.isBalancePaidOrder(refund.orderId))
      )
    ) {
      throw new ConflictException(
        "转账尚未发起，先登记「已发起转账」再确认到账",
      );
    }
    const order = await this.getOrder(refund.orderId);
    const done = await this.orders.executeRefund({
      refund,
      order,
      actor,
      ...confirmation,
      afterSettlement: async (
        client,
        calculation,
        refundedCashCents,
        refundedWalletCents,
      ) => {
        await this.promotion.queueRefundCompensations(
          client,
          order.id,
          refund.id,
          {
            ...calculation,
            refundedCashCents,
            refundedWalletCents,
          },
        );
      },
    });
    await this.recoverRefundEffect(done.order, actor);
    if (done.alreadySettled) return done;
    await this.emit(`refund_completed ${refund.refundNo}`, async () =>
      this.refundNotice(
        done.refund.transferChannel === "bank_transfer"
          ? "refund.completed"
          : "refund.completed_original_channel",
        done.refund,
        order,
        "completed",
      ),
    );
    return done;
  }

  /**
   * Reverse a voucher-only order after cancellation, without creating a refund row.
   * @param original - Current order found by the cancellation flow.
   * @param actorType - Actual cancellation realm.
   * @param actorId - Actual cancellation account.
   * @param eligibility - Frozen usage policy from the cancellation quote.
   * @returns Resolves after the noncash completion and intentions commit together.
   * @throws {ConflictException} When cash exists or effect ownership is uncertain.
   */
  private async reverseNonCashOrder(
    order: OrderRecord,
    actorType: "customer" | "operator",
    actorId: string,
    eligibility: RefundEligibility,
    client: PoolClient,
  ): Promise<void> {
    if (order.status !== "fulfilled") {
      throw new ConflictException("非现金订单尚未完整撤销");
    }
    const sources = await readRefundSources(client, order.id, true);
    if (
      !sources.length ||
      sources.some(
        (s) => s.source !== "voucher" || s.currency !== order.currency,
      )
    )
      throw new ConflictException("券退款来源与订单不一致");
    const targets = allocateRefundSources(
      sources,
      eligibility.consumableShare,
      eligibility.usageRatio,
    );
    await this.promotion.queueRefundCompensations(client, order.id, null, {
      targets,
      cashTargetCents: 0,
      refundedCashCents: 0,
    });
    await this.orders.markNonCashReversedTx(client, order.id, {
      actorType,
      actorId,
    });
  }

  /**
   * Recover reversed effects and pending vouchers without repeating cash refunds.
   * @param limit - Maximum orders and compensation intentions per pass.
   * @returns Completed compensation count.
   * @throws {Error} When any persisted compensation could not be processed.
   */
  async reconcileRefundSettlements(limit = 100): Promise<number> {
    for (const id of await this.orders.findRefundRecoveryOrders(limit))
      await this.recoverRefundEffect(await this.getOrder(id), {
        actorType: "system",
        actorId: null,
      });
    const result = await this.promotion.recoverRefundCompensations(limit);
    if (result.failed)
      throw new Error(
        `${result.failed} refund compensation(s) failed; pending intentions retained`,
      );
    return result.completed;
  }

  /**
   * Retry effect rollback only when this order still owns the subscription.
   * @param order - Financially reversed order.
   * @param actor - Actual executor of this recovery attempt.
   * @returns Resolves without undoing an already committed refund on failure.
   */
  private async recoverRefundEffect(
    order: OrderRecord,
    actor: OrderActor,
  ): Promise<void> {
    if (order.subscriptionId) {
      try {
        const sub = await this.subscriptions.getSubscription(
          order.subscriptionId,
        );
        if (!(await this.orders.isCurrentSubscriptionOrder(order.id, sub.id))) {
          this.logger.error(
            `refund ${order.orderNo}: subsequent subscription order requires manual review`,
          );
          return;
        }
        if (sub.status !== "cancelled" && sub.status !== "expired") {
          await this.subscriptions.cancelSubscription(
            sub.id,
            actor.actorId ?? undefined,
            `refund reversal (order ${order.orderNo})`,
            actor.actorType === "customer" ? "customer" : actor.actorType,
            order.id,
          );
        }
      } catch (err) {
        this.logger.error(
          `refund ${order.orderNo}: subscription rollback failed — ${String(err)}`,
        );
      }
    }
  }

  /**
   * 「已发起转账」（2026-12-01，设计 A）：pending | failed → processing，带转账凭证。
   *
   * 此前退款只有「审 → 钱已经打出去了」两段：中间那段（钱打出去了、还没到账）在值域里有
   * （processing）却零写入方——没有时钟、没有凭证、没有流水号；failed 之后的「重新打款」是
   * 死承诺（两条 SQL 的 WHERE 都不认 failed）。这个动作把那一段接通：
   *   · 审核通过是前提（与 failRefund 同句式）；processing / success 都 409——processing 要去
   *     确认到账或标失败，success 已经完了。
   *   · channel=bank_transfer 必须有收款人三项（退款单上已有的，或本次给的；给了就覆盖）；
   *     alipay 不要求（owner 决策 1：原渠道优先、银行始终可选）。
   *   · 仓储一个事务改单 + 写事件，WHERE 就是并发 CAS，0 行 = 409；两个部分唯一索引撞上时
   *     仓储按约束名分流成带对方单号的 409。
   *   · 事务后发客户通知 `refund.transfer_initiated`，引用 id 带第几次。
   */
  async initiateRefundTransfer(
    refundId: string,
    input: RefundTransferInput,
    actor: OrderActor,
    expected?: RefundExpectation,
  ): Promise<RefundRecordView> {
    const refund = await this.orders.getRefundById(refundId);
    if (!refund) throw new NotFoundException(`退款单 ${refundId} 不存在`);
    if (refund.auditStatus !== "approved") {
      throw new ConflictException("退款申请未审核通过，不能发起转账");
    }
    if (refund.refundStatus === "processing") {
      throw new ConflictException(
        "转账已发起，先确认到账或标记打款失败，再发起下一次",
      );
    }
    if (refund.refundStatus === "success") {
      throw new ConflictException("退款已完成，不能再发起转账");
    }
    if (await this.orders.isBalancePaidOrder(refund.orderId)) {
      throw new ConflictException(
        "余额支付订单仅可退回原租户余额，不能发起外部转账",
      );
    }
    const recipient = input.recipient ?? refund.recipient;
    if (input.channel === "bank_transfer" && !recipient) {
      throw new ConflictException(
        "银行转账需要收款人户名、开户行与账号，先补齐收款账户",
      );
    }
    const order = await this.getOrder(refund.orderId);
    const initiated = await this.orders.markRefundTransferInitiated({
      refund,
      order,
      channel: input.channel,
      reference: input.reference,
      transferDate: input.transferDate ?? null,
      payoutAccountLabel: input.payoutAccountLabel ?? null,
      recipient: input.recipient ?? null,
      remark: input.remark ?? null,
      actor,
      ...(expected ? { expected } : {}),
    });
    await this.emit(
      `refund_transfer_initiated ${refund.refundNo} #${initiated.transferAttempt}`,
      async () =>
        this.refundNotice(
          "refund.transfer_initiated",
          refund,
          order,
          "transfer_initiated",
          {
            params: { date: initiated.transferDate ?? "" },
            attempt: initiated.transferAttempt,
          },
        ),
    );
    return initiated;
  }

  /**
   * 运营发起退款（2026-09-25 批 6）——**自动资格判定的逃生口**。
   *
   * 今天运营**没有任何办法**给客户发起一笔退款：admin 只有审核 / 执行 / 标失败，三个都
   * 作用在已存在的退款单上；创建那一步只有客户自助那条路，而它被六条资格判定卡着。于是
   * 24 小时窗口一过，无论什么理由（我们算错了价、服务出过事故、上一次审核是误驳回、客服
   * 已经答应了客户）都退不了钱。
   *
   * 本仓的规矩是「判据自动算的就必需逃生口」（不然门就成了墙）。这里给的就是那个口子。
   *
   * **什么放开、什么不放开**——分界是「政策」还是「事实」：
   *   放开：时间窗、是否首购、用量比例。这三条是我们自己定的政策，运营有权按个案推翻。
   *   不放开：订单必须已履约、实付必须大于 0、不能已有在途退款单。这三条不是政策，是
   *           事实与账目完整性——没履约的单没有可退的钱，0 元单退什么，两张在途退款单
   *           会把同一笔钱退两次。
   *
   * 金额缺省取折算值（与客户自助同一个公式），运营可显式覆盖（例如事故补偿按全额退，
   * 或善意部分退），但不得超过实付。理由必填，落 `refund_reason` 与 `order_events`。
   *
   * 创建之后仍走审核 → 执行两段，不自动通过：库级门（chk_refunds_execute_needs_approval）
   * 要求审核通过才能动执行状态，那道门对这条路一视同仁。
   */
  async createOperatorRefund(input: {
    orderId: string;
    reason: string;
    operatorId: string;
    /** 元字符串；缺省取折算值。必须 > 0 且 ≤ 实付。 */
    amount?: string;
    clientIp?: string | null;
  }): Promise<RefundRecordView> {
    const [order, basis, eligibility] = await Promise.all([
      this.getOrder(input.orderId),
      this.orders.getRefundBasis(input.orderId),
      this.getRefundEligibility(input.orderId),
    ]);

    /* 三条不放开的：不是政策，是事实与账目完整性。 */
    if (order.status !== "fulfilled") {
      throw new ConflictException("订单未履约，没有可退的款项");
    }
    if (!(Number(order.payableAmount) > 0)) {
      throw new ConflictException("0 元订单无需退款");
    }
    if (basis?.existingRefundId) {
      throw new ConflictException("该订单已有在途退款单");
    }
    if (!basis?.payRecordId || !basis.invoiceId) {
      throw new ConflictException("订单没有可退的支付记录");
    }

    const paid = Number(eligibility.paidAmount);
    const amount = input.amount ?? eligibility.amount;
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) {
      throw new ConflictException("退款金额必须大于 0");
    }
    if (value > paid) {
      throw new ConflictException(`退款金额不能超过实付 ${paid.toFixed(2)}`);
    }

    const created = await this.orders.createRefundRequest({
      order,
      invoiceId: basis.invoiceId,
      payRecordId: basis.payRecordId,
      amount: value.toFixed(2),
      refundType: value >= paid ? "normal" : "partial",
      /* 理由前缀点名这是逃生口走的：运营在后台看到的那一行要能一眼看出它绕过了哪几条。 */
      reason: `运营发起（绕过自动资格判定）：${input.reason}`,
      userId: input.operatorId,
      createdByType: "operator",
      clientIp: input.clientIp ?? null,
      costPolicy: {
        alpha: eligibility.consumableShare,
        usage: eligibility.usageRatio,
      },
    });
    await this.emit(`refund_requested ${created.refundNo}`, async () =>
      /* 收件人走默认口径（订单创建人）——发起人是运营，不能把消息发给运营自己。 */
      this.refundNotice("refund.requested", created, order, "requested"),
    );
    return created;
  }

  /**
   * 退款执行失败（2026-09-25）：钱没打出去。
   *
   * 与 `executeRefund` 成对。此前这条路不存在——`refund_status` 的 `failed` 全仓零写入
   * 方，于是打款失败之后：库里看不出，客户以为钱在路上，运营也没有重试的抓手。
   *
   * 订单与订阅都不动（钱没退出去，服务该怎样还怎样）。资格判定里 `refund_exists` 明确
   * 排除 `failed`，所以客户还能再申请一次——但 24 小时窗口仍在走，拖过窗口就真的退不了，
   * 这一点写在通知文案里让客户尽快联系客服。
   *
   * 2026-12-01 起 failed 不再是死胡同：运营可「再次发起」（initiateRefundTransfer 的 WHERE
   * 含 failed），客户再申请与运营再发起两条路由库级索引 uq_refunds_one_live_per_order 互斥、
   * 先到先得。通知引用 id 带第几次（见 refundNotice）——同一张单第二次失败的通知不能被吞。
   */
  async failRefund(
    refundId: string,
    reason: string,
    actor: OrderActor,
    expected?: RefundExpectation,
  ): Promise<RefundRecordView> {
    const refund = await this.orders.getRefundById(refundId);
    if (!refund) throw new NotFoundException(`退款单 ${refundId} 不存在`);
    if (refund.auditStatus !== "approved") {
      throw new ConflictException("退款申请未审核通过，无从执行失败");
    }
    if (refund.refundStatus === "success") {
      throw new ConflictException("退款已完成，不能再标记失败");
    }
    if (refund.refundStatus === "failed") {
      // markRefundFailed 的 WHERE 只认 pending/processing；不先拦 failed，这里会落到 0 行
      // 并报「不是已审核待执行状态」——与实情（已经是失败）不符。要再走一遍先「再次发起」。
      throw new ConflictException("退款已是失败状态，如需重试请先再次发起转账");
    }
    const order = await this.getOrder(refund.orderId);
    const failed = await this.orders.markRefundFailed({
      refund,
      order,
      reason,
      actor,
      ...(expected ? { expected } : {}),
    });
    await this.emit(`refund_failed ${refund.refundNo}`, async () =>
      this.refundNotice("refund.failed", refund, order, "failed", {
        attempt: failed.transferAttempt,
      }),
    );
    return failed;
  }

  async listRefunds(status?: "pending" | "approved" | "rejected") {
    return this.orders.listRefunds(status);
  }

  /**
   * 取消 / 逾期关闭。两态**同一条路**,只是 kind 不同,所以通知也在这一处发。
   *
   * owner 2026-09-09:「订单取消…都有操作」——此前这两条终态一句话都不发,
   * 客户只能自己去订单页发现它没了。
   *
   * 通知在业务写**之后**:cancelOrder 抛异常就不该发「已取消」。
   */
  async cancel(
    orderId: string,
    actor: OrderActor,
    kind: "cancelled" | "expired" = "cancelled",
    lifecycleId?: string,
  ): Promise<OrderRecord> {
    const cancelled = await this.orders.cancelOrder(
      orderId,
      actor,
      kind,
      lifecycleId,
      async (client, invoice) =>
        this.promotion.releaseOrderReservations(
          client,
          {
            orderId,
            invoiceId: invoice.id,
            actor: { realm: actor.actorType, id: actor.actorId },
          },
          kind === "expired" ? "order_expired" : "cancelled",
        ),
    );
    await this.emit(`${kind} ${cancelled.orderNo}`, async () => {
      const display = await this.orders.getPlanDisplay(cancelled.planVersionId);
      return {
        tenantId: cancelled.tenantId,
        templateCode: kind === "expired" ? "order.expired" : "order.cancelled",
        reference: { type: "order", id: cancelled.id },
        params: {
          orderNo: cancelled.orderNo,
          productName: display.productName,
          planName: display.planName,
        },
        recipients: customerRecipients(
          cancelled.createdByType,
          cancelled.createdById,
        ),
        link: "/subscription",
      };
    });
    return cancelled;
  }

  /**
   * 申报被驳回的通知（2026-09-25）。
   *
   * 驳回本身在 admin-bff 的那条裸 SQL 事务里（券释放 + 计价回滚 + TTL 重锚要在同一个事务
   * 里，搬不动），这里只补「告诉客户」那一半：此前唯一的出口是付款页顶部的横幅，客户不
   * 回那一页就永远不知道要重新申报，而倒计时已经重新开始走了。
   *
   * 事务提交后调用；发不出去只记日志，不回滚人家的事务（emit 本身不抛）。
   */
  async notifyPaymentRejected(orderId: string, reason: string): Promise<void> {
    await this.emit(`payment_rejected ${orderId}`, async () => {
      const order = await this.orders.getById(orderId);
      if (!order) return null;
      const display = await this.orders.getPlanDisplay(order.planVersionId);
      return {
        tenantId: order.tenantId,
        templateCode: "order.payment_rejected",
        reference: { type: "order", id: order.id },
        params: {
          orderNo: order.orderNo,
          productName: display.productName,
          planName: display.planName,
          reason,
        },
        recipients: customerRecipients(order.createdByType, order.createdById),
        link: `/subscribe/pay/${order.id}`,
      };
    });
  }

  async restore(orderId: string, actor: OrderActor): Promise<OrderRecord> {
    const original = await this.getOrder(orderId);
    await this.assertPurchaseAllowed(original, true);
    const restored = await this.orders.restoreOrder(orderId, actor);
    // 运营把已取消 / 已超时关闭的单救回来——客户那边不知道这张单又能付了，倒计时也重新
    // 开始走。此前这一步一句话都不发（cancel 那一侧一直有通知，恢复这一侧没有）。
    await this.emit(`restored ${restored.orderNo}`, async () => {
      const display = await this.orders.getPlanDisplay(restored.planVersionId);
      return {
        tenantId: restored.tenantId,
        templateCode: "order.restored",
        reference: { type: "order", id: restored.id },
        params: {
          orderNo: restored.orderNo,
          productName: display.productName,
          planName: display.planName,
          amount: formatNotifyMoney(restored.payableAmount, restored.currency),
        },
        recipients: customerRecipients(
          restored.createdByType,
          restored.createdById,
        ),
        link: `/subscribe/pay/${restored.id}`,
      };
    });
    return restored;
  }

  /** 超时关闭（§4.3 duty 1）：逐单失败只记日志。 */
  async sweepExpired(fallbackTtlMinutes: number, limit = 100): Promise<number> {
    const ids = await this.orders.findExpiredIds(fallbackTtlMinutes, limit);
    let closed = 0;
    for (const id of ids) {
      try {
        await this.cancel(
          id,
          {
            actorType: "system",
            actorId: null,
            remark: "payment window elapsed (P4 TTL)",
          },
          "expired",
        );
        closed += 1;
      } catch (err) {
        this.logger.error(
          `payment expiry sweep: order ${id} failed to close — ${String(err)}`,
        );
      }
    }
    return closed;
  }

  /** Retry paid orders whose persisted backoff or operator handoff permits it. */
  async reconcileHungPaid(minAgeMinutes = 2, limit = 20): Promise<number> {
    const ids = await this.orders.findHungPaidIds(minAgeMinutes, limit);
    const actor: OrderActor = {
      actorType: "system",
      actorId: null,
      remark: "hung paid order self-heal",
    };
    let healed = 0;
    for (const id of ids) {
      try {
        const result = await this.orders.withOrderTx(
          id,
          async ({ client, order }) => {
            if (order.status !== "paid") return null;
            const attempts = await this.orders.getFulfillmentRetryAttemptsTx(
              client,
              id,
              minAgeMinutes,
            );
            if (attempts === null) return null;
            const attempt = await this.attemptFulfillmentTx(
              client,
              order,
              actor,
              attempts + 1,
            );
            return { order, attempt, attempts: attempts + 1 };
          },
        );
        if (!result) continue;
        if ("error" in result.attempt) {
          this.logger.error(
            `reconcile: order ${id} failed on attempt ${result.attempts} — ${String(result.attempt.error)}`,
          );
          if (result.attempts >= OrderService.RECONCILE_FAILURE_LIMIT)
            await this.reportGaveUp(
              result.order,
              result.attempts,
              result.attempt.reason,
            );
        } else {
          await this.notifyFulfillment(result.attempt.effect);
          healed += 1;
        }
      } catch (error) {
        this.logger.error(
          `reconcile: order ${id} recovery transaction failed — ${String(error)}`,
        );
      }
    }
    return healed;
  }

  /** Retain the order lock while rolling back effects and recording the failure. */
  private async attemptFulfillmentTx(
    client: PoolClient,
    order: OrderRecord,
    actor: OrderActor,
    attempts: number | null,
  ): Promise<{ effect: FulfillmentOutcome } | FulfillmentFailure> {
    await client.query("savepoint fulfillment_effect");
    try {
      return { effect: await this.fulfillTx(client, order, actor) };
    } catch (error) {
      await client.query("rollback to savepoint fulfillment_effect");
      const reason =
        error instanceof ConflictException
          ? "order_conflict"
          : "attempt_failed";
      const eventType =
        attempts === null
          ? "fulfillment_manual_failed"
          : attempts >= OrderService.RECONCILE_FAILURE_LIMIT
            ? "fulfillment_manual_required"
            : "fulfillment_retry_failed";
      await this.orders.insertEventTx(client, {
        orderId: order.id,
        eventType,
        fromStatus: "paid",
        toStatus: "paid",
        actorType: actor.actorType,
        actorId: actor.actorId,
        clientIp: actor.clientIp ?? null,
        remark: reason,
        occurredAtStatementTime: true,
      });
      return { error, reason };
    }
  }

  /** Alert on handoff after the durable order event has committed. */
  private async reportGaveUp(
    order: OrderRecord,
    attempts: number,
    reason: string,
  ): Promise<void> {
    if (!this.opsAlerter) return;
    try {
      await this.opsAlerter.orderSelfHealGaveUp({
        orderId: order.id,
        orderNo: order.orderNo,
        attempts,
        lastError: reason,
      });
    } catch (err) {
      this.logger.warn(
        `reconcile: order ${order.id} handoff alert failed — ${String(err)}`,
      );
    }
  }
}
