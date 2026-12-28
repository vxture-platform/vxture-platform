"use client";

import { useState } from "react";
import Image from "next/image";

/**
 * ProductCatalogCard.tsx - 产品目录卡（/products 产品矩阵 与 /appcenter 智能体广场共用）
 *
 * 2026-09-02 之前两页各画一份几乎相同的卡，动作区已经漂移：已订阅态的「升级」直跳
 * console 结账页（系统替客户挑"下一档"，客户没看过价格与功能；顶档也照样显示），
 * 「进入工作台」跳的是 console 首页而不是产品本身。owner 要求两页的布局 / 逻辑 /
 * 按钮 / 跳转目标 / 卡片信息完全一致——所以收成一个组件，两页只负责喂数据与文案。
 *
 * 动作区裁定（按「是否已上线」× 订阅态）：
 *   还没上线                → 「敬请期待」禁用（生命周期 developing 或承诺等级 preview）；
 *   未登录 / 未订阅        → 「订阅」（官网 /pricing?product=，先看价再登录）；「联系我们」已从卡上去掉，
 *                           hero 统一给「预约演示 / 业务咨询」（owner 2026-09-03）；
 *                           邀请订阅是套餐级的（owner 2026-09-28）：有邀请档就给「邀请订阅」
 *                           （outline），有公开档就给「订阅」，两者并存两颗都画（邀请在前），
 *                           都落到同一张定价页；一档都没有 → 禁用的「暂未开卖」；
 *                           右上角按 marketing.recommend 画 1–3 枚推荐奖章（最靠外的位置，其余徽标前移让位）；
 *   已订阅                → 「升级」（同一个 /pricing：登录后该页会标出当前档、只放行更高档；
 *                           只在 canUpgrade 时出现）+ 「进入」。
 *   停售中（sunset）      → 未订阅给一段状态字「停售中 / 现有订阅不受影响」，不给订阅；
 *                           已订阅只留「进入」，不给「升级」（换档是新进一档）。
 *   升级维护中（maintenance，owner 2026-09-27 / 09-28）
 *                         → 产品级的临时运行态，**优先于停售与其它**：徽标「升级维护中」；
 *                           动作区一颗「升级维护中」按钮，开详情弹窗（说明 + 预计恢复时间 +
 *                           走秒的大字倒计时，见 MaintenanceDetailDialog）；已订阅的旁边仍留
 *                           「进入」（产品打不开是产品自己的事，入口不藏），不给「升级」。
 *                           它不改变正常流程里的判定，窗口一关就回原样。
 *
 * 「进入」的目标是**产品本身**（product_webhooks.home_url，如 vxtpl.vxture.com），
 * 不是 console：console 是订阅管理台，从一个产品的卡片点进去落到管理台是错的落点
 * （owner 2026-09-02：「我从产品进入，为什么是工作台，不是产品本身」）。产品没登记
 * 入口就如实禁用「入口即将开放」，不偷偷改跳别处。
 * 徽标：还没上线的给一枚灰「预览版」；否则 承诺等级（正式版 / 公测版 / 停售中）
 * + 已订阅时「已开通」+ 档位。
 *
 * 所有指向产品站的链接 target=_blank + rel=noopener noreferrer（营销页不走掉）。
 *
 * @package @vxture/website
 * @layer Presentation
 * @category Components - Marketing
 */

import { useWebsiteDateFormat } from "@/lib/date-format";
import { Button, Icon, buttonVariants } from "@vxture/design-system";
import { SuspensionDetailDialog } from "./SuspensionDetailDialog";
import { MaintenanceDetailDialog } from "./MaintenanceDetailDialog";
import type { IconName } from "@vxture/design-system";
import { Link } from "@/lib/i18n/navigation";
import type { ProductSubscriptionState } from "@/api/subscription.api";
import type { ProductMaintenance } from "@/api/product-catalog.api";

/** 卡片数据（两页各自从目录 + marketing jsonb 算好后传入）。 */
export interface ProductCatalogCardModel {
  code: string;
  name: string;
  /**
   * 第一行那句话：两页统一先取 marketing.tagline（Ln 定位就写在它开头），没录才回落到
   * 类型词条（/products 用 catalog.types，/appcenter 用 agents.kinds）。
   * 2026-09-24 之前 /products 只用静态词条，运营设的 Ln 在那一页不显示。
   */
  typeLabel: string;
  icon: IconName;
  /** Product-owned image, with the type icon as a fallback. */
  iconUrl?: string | null;
  description: string;
  /** 业务价值（marketing.value）；无则不画。 */
  value: string | null;
  /** 能力亮点（marketing.highlights）。 */
  highlights: string[];
  /** 承诺等级轴：stable / beta / preview / sunset。只管徽标，不管能不能订。 */
  releaseStage: string;
  /**
   * 生命周期轴：`active` 已上线 / `developing` 开发中（信息已登记、东西还没建好）。
   * 「能不能订」认这一根——理由见下面 `notLive` 处的注释。
   */
  status: "active" | "developing";
  version: string | null;
  /** 对外发布时间（ISO）；底部「v x.y.z at 日期」用，无则只显示版本。 */
  releasedAt: string | null;
  /** 预期发布日期（marketing.expectedReleaseAt，运营手填）；开发中的卡底部「预期发布：日期」。 */
  expectedReleaseAt: string | null;
  /** 推荐度 0–3（marketing.recommend）：未订阅时右上角按数量画奖章。 */
  recommend: number;
  /**
   * 有没有自助可买的档 / 有没有凭邀请的档（owner 2026-09-28）。
   *
   * 这颗按钮原先只按成熟度 × 订阅态决定，**不知道有没有公开可买的档**——把一个产品
   * 的档全改成邀请订阅之后，卡上照样写「订阅」，点进去落到「暂未开放订阅」（owner
   * 2026-09-22）。后来改成三态 public / invite / none，混卖时只说 public，邀请档在卡上
   * 又看不见了。邀请订阅是套餐级的，所以是两根布尔：有哪种档就画哪颗按钮。
   */
  hasPublicTier: boolean;
  hasInviteTier: boolean;
  /** 产品级升级维护窗口；null = 不在维护中。见 product-catalog.api 的 ProductMaintenance。 */
  maintenance: ProductMaintenance | null;
}

/** 卡片文案——两页各自的命名空间里键名相同，形状在这里定死。 */
export interface ProductCatalogCardLabels {
  valueLabel: string;
  badges: {
    stable: string;
    beta: string;
    active: string;
    preview: string;
    sunset: string;
  };
  /** 推荐度奖章的无障碍名（{count} 枚）。 */
  recommended: string;
  /** 底部版本行「v {version} at {date}」。 */
  versionAt: string;
  /** 开发中的底部行「预期发布：{date}」。 */
  expectedRelease: string;
  actions: {
    subscribe: string;
    /** 有邀请档时那颗 outline 按钮的字样（落地页的档位卡会讲清怎么拿到邀请）。 */
    inviteSubscribe: string;
    /** 一档都没有时的禁用按钮字样 + 悬停原因。 */
    notForSale: string;
    upgrade: string;
    /** 「进入」——目标是产品自己的站点（home_url）。 */
    enter: string;
    /** 产品未登记入口时的禁用态文案。 */
    noEntry: string;
    detail: string;
    coming: string;
  };
  /**
   * 冻结中的展示文案（2026-09-26）。键与 BFF 的 `suspensionState` 一一对应；
   * `hintExtend` / `hint` 按这一次暂停算不算顺延选。
   */
  suspension: {
    maintenance: string;
    review: string;
    restricted: string;
    paused: string;
    hintExtend: string;
    hint: string;
    since: string;
    expected: string;
    countdown: string;
    contact: string;
    close: string;
  };
  /**
   * 「升级维护中」详情弹窗的文案（owner 2026-09-28）。标题 / 「预计 {time} 恢复」 / 读屏整句 /
   * 页脚两键与 `suspension` 里的同名条共用——同一个词在两扇窗里该是同一条。
   */
  maintenanceDialog: {
    visitor: string;
    subscriber: string;
    countdown: string;
    /** 「{d} 天」——**原串**（t.raw），天数渲染时才知道，由弹窗自己填。 */
    days: string;
    elapsed: string;
  };
}

export function ProductCatalogCard({
  product,
  subscription,
  labels,
}: {
  product: ProductCatalogCardModel;
  /** 登录租户在该产品上的代表订阅态；未登录 / 未订阅为 undefined。 */
  subscription: ProductSubscriptionState | undefined;
  labels: ProductCatalogCardLabels;
}) {
  const [failedIconUrl, setFailedIconUrl] = useState<string | null>(null);
  const iconUrl = product.iconUrl?.trim();
  const showProductIcon =
    iconUrl &&
    /^(https?:\/\/|\/(?!\/))/.test(iconUrl) &&
    iconUrl !== failedIconUrl;
  /*
   * 「还没上线」——卡片上所有「不可订」的呈现都由它决定（灰徽标、不给奖章、底部改写
   * 「预期发布」、动作区给禁用的「敬请期待」）。
   *
   * 两根轴都算，而**生命周期那一根是真判据**：
   *
   *   · `status === "developing"` 东西还没建好。定价/套餐端点（website-bff 的
   *     product-plans）按 `status = 'active'` 过滤产品，所以这种产品的定价页是空的
   *     ——卡上若给「订阅」，客户点进去落到一张空阶梯。**入口承诺一件做不到的事**，
   *     与 owner 2026-09-22 定 `subscribeAccess` 时说的是同一个毛病。
   *   · `releaseStage === "preview"` 承诺等级最低那一档。2026-10-29 由旧名改来；在
   *     生命周期轴接进官网之前（2026-09-24），它一直**替**那根轴干这件事。保留它是
   *     因为存量数据里「还没上线」就记在这儿。
   *
   * 为什么不只留 `preview` 一条：那要靠两根轴永远一致，而没有任何机械约束保证它们
   * 一致。它们一分叉，症状就是上面那颗假按钮。
   *
   * 反过来，灰徽标的字面（`badges.preview`「预览版」）仍借用承诺等级那个词。这是有
   * 意的：一个还没上线的产品，其承诺等级本就该登记为 `preview`（admin 侧 2026-09-24
   * 起允许把它降回去，正是为了让这条订正做得到）。与按钮的区别在后果——两轴分叉时
   * 按钮会把人带进死路，徽标只是措辞偏了一格。
   */
  const notLive =
    product.status === "developing" || product.releaseStage === "preview";
  const subscribed = !notLive && subscription?.subscribed === true;
  /*
   * 停售中（承诺等级 sunset，2026-09-27）。此前这一档只换了徽标，动作区照旧给「订阅」
   * ——点进去 /pricing 阶梯还在，再往下 console 下单撞 409 PRODUCT_NOT_RELEASED。
   * 入口承诺一件做不到的事，与 subscribeAccess 那次是同一个毛病。
   *
   * 停售只拦「新进」：未订阅的不给「订阅 / 邀请订阅」，已订阅的不给「升级」（换档是
   * 新进一档）；「进入」照旧——老客户的服务不受影响，这正是 sunset 与停用的区别。
   * 「还没上线」优先：两轴分叉时那一档的呈现（灰徽标 + 敬请期待）已经把入口收掉了。
   */
  const sunset = !notLive && product.releaseStage === "sunset";
  /*
   * 升级维护中（产品级维护窗口，owner 2026-09-27）。真源是目录端点的 `maintenance`
   * （product.products 两列，opera 在窗口 start / complete 时写）。它是临时的运行态，
   * **优先于停售与「还没上线」**：徽标先说它，动作区换成一颗开详情弹窗的「升级维护中」
   * 按钮，已订阅的旁边仍留「进入」、不给「升级」。窗口一关，这些呈现自动消失，别的判定
   * 一个都没动过。
   *
   * 预计恢复时间**只在弹窗里说**（owner 2026-09-28）：此前徽标旁还有一行灰字「预计 … 恢复」，
   * 与按钮位置的两行说明加起来把卡片挤得「变态」。弹窗里有整个日期时间加走秒倒计时，
   * 卡面只留徽标与一颗按钮。
   */
  const maintenance = product.maintenance;
  const [maintenanceOpen, setMaintenanceOpen] = useState(false);
  /*
   * 冻结中（2026-09-26）。此前这一档落到「未订阅」分支显示「订阅」——客户点下去会把同一
   * 个产品再买一份，而运营随后点「恢复订阅」会撞唯一索引，那条订阅从此恢复不了。
   *
   * 现在它走**自己的分支**：既不给「订阅」（会造重复），也不给「进入」（产品正停着服务，
   * 点进去是个死控件），也不给「升级」（换档会改动那条被平台冻结的订阅）。只说明白发生
   * 了什么。
   */
  const [suspensionOpen, setSuspensionOpen] = useState(false);
  const suspendedState = subscribed
    ? (subscription?.suspensionState ?? null)
    : null;
  const suspendedLabel = suspendedState
    ? (labels.suspension[suspendedState as keyof typeof labels.suspension] ??
      labels.suspension.paused)
    : null;
  const tierLabel =
    subscribed && subscription?.tier
      ? subscription.tier.charAt(0).toUpperCase() + subscription.tier.slice(1)
      : null;
  /* 按值取徽标。此前是 beta / 其它 二选一，加了 sunset 之后那种写法会把「停售中」
     显示成「正式版」——错得静默，而停售恰恰是最该让人看见的一档。 */
  const stageBadge =
    product.releaseStage === "beta"
      ? labels.badges.beta
      : product.releaseStage === "sunset"
        ? labels.badges.sunset
        : labels.badges.stable;
  const productHomeUrl = subscription?.homeUrl ?? null;
  const pricingHref = `/pricing?product=${product.code}`;
  // 推荐度奖章只给「可订、未订阅」的产品——已开通的不用再推，开发中的还不能订，
  // 停售的不该再推，维护中的这会儿订不了（同一排里一边说「推荐」一边说「暂不可订阅」
  // 是自相矛盾）。
  const medals =
    !notLive && !subscribed && !sunset && !maintenance ? product.recommend : 0;
  /* 「升级维护中」徽标：warning 语气，与冻结态那枚同一种描边写法（同一排只有奖章带填色）。 */
  const maintenanceBadge = maintenance ? (
    <span className="rounded-full border border-vx-warning-200/60 px-2.5 py-1 text-xs font-normal text-vx-warning-600 dark:border-vx-warning-300/30 dark:text-vx-warning-300">
      {labels.suspension.maintenance}
    </span>
  ) : null;
  /* 动作区那颗「升级维护中」：不是死的——开详情弹窗。与冻结态那颗同一种写法（outline、h-10）。
     订阅与否都给：未订阅的想知道什么时候能订，已订阅的想知道什么时候能用。 */
  const maintenanceButton = maintenance ? (
    <Button
      variant="outline"
      size="md"
      className="h-10"
      onClick={() => setMaintenanceOpen(true)}
    >
      {labels.suspension.maintenance}
    </Button>
  ) : null;
  // 底部左侧一行（owner 2026-09-03）：
  //   上线（ga/beta）→ 「v 1.2.3 at 2026/9/12」，版本与发布时间取目录真列，自动；
  //   开发中           → 「预期发布：2026/9/30」，日期由运营在营销内容里手填（marketing.expectedReleaseAt）。
  // 日期按 locale 数字格式（zh 不补零：2026/9/12）。
  /* 形态收在 lib/date-format:输出与此前逐字相同(按 locale 数字格式、不补零),
     只是不再各组件各搓一个 Intl——豁免按组件增长会让 §1 那条判据一路失效。 */
  const { numericDate: formatDate } = useWebsiteDateFormat();
  const versionLine = notLive
    ? product.expectedReleaseAt
      ? labels.expectedRelease.replace(
          "{date}",
          formatDate(product.expectedReleaseAt),
        )
      : null
    : product.version
      ? product.releasedAt
        ? labels.versionAt
            .replace("{version}", product.version)
            .replace("{date}", formatDate(product.releasedAt))
        : `v ${product.version}`
      : null;

  return (
    <article className="vx-agent-marketplace-card flex flex-col rounded-lg border border-vx-gray-200 bg-vx-white p-5 shadow-sm transition hover:border-vx-brand-200 hover:shadow-md dark:border-vx-gray-800 dark:bg-vx-gray-900 dark:hover:border-vx-brand-500/30">
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-start gap-4">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md bg-vx-brand-50 text-vx-brand-600 dark:bg-vx-brand-950/50 dark:text-vx-brand-200">
            {showProductIcon ? (
              <Image
                src={iconUrl}
                alt=""
                width={44}
                height={44}
                unoptimized
                className="h-11 w-11 rounded-md object-contain"
                onError={() => setFailedIconUrl(iconUrl)}
              />
            ) : (
              <Icon name={product.icon} className="h-5 w-5" />
            )}
          </div>
          <div>
            <p className="text-xs font-semibold text-vx-brand-600 dark:text-vx-brand-300">
              {product.typeLabel}
            </p>
            <h3 className="mt-1 text-lg font-semibold text-vx-gray-900 dark:text-vx-white">
              {product.name}
            </h3>
          </div>
        </div>
        {notLive ? (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
            {/* 还没上线也可能被挂进维护窗口（运营从目录里选产品）：维护是临时运行态，先说它。 */}
            {maintenanceBadge}
            <span className="rounded-full border border-vx-gray-200 px-2.5 py-1 text-xs font-normal text-vx-gray-500 dark:border-vx-gray-700 dark:text-vx-gray-400">
              {labels.badges.preview}
            </span>
          </div>
        ) : (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
            <span className="rounded-full border border-vx-info-200/60 px-2.5 py-1 text-xs font-normal text-vx-info-600 dark:border-vx-info-400/25 dark:text-vx-info-200">
              {stageBadge}
            </span>
            {maintenanceBadge ? (
              /* 维护 > 冻结 > 已订阅：这一格只说一件事，说当下最要紧的那件。产品级维护
                 对所有人成立，个例的冻结态还在动作区那颗按钮（开详情弹窗）上说。 */
              maintenanceBadge
            ) : suspendedLabel ? (
              /* 冻结中压过绿色「已订阅」：这时候告诉客户「已订阅」是对的但没用，
                 他要知道的是**为什么用不了**。 */
              <span className="rounded-full border border-vx-warning-200/60 px-2.5 py-1 text-xs font-normal text-vx-warning-600 dark:border-vx-warning-300/30 dark:text-vx-warning-300">
                {suspendedLabel}
              </span>
            ) : subscribed ? (
              <span className="rounded-full border border-vx-success-200/60 px-2.5 py-1 text-xs font-normal text-vx-success-600 dark:border-vx-success-300/30 dark:text-vx-success-300">
                {labels.badges.active}
              </span>
            ) : null}
            {tierLabel ? (
              <span className="rounded-full border border-vx-brand-200/60 px-2.5 py-1 text-xs font-normal text-vx-brand-600 dark:border-vx-brand-400/30 dark:text-vx-brand-200">
                {tierLabel}
              </span>
            ) : null}
            {/*
             * 推荐度奖章：右上角最靠外（最优位），其余徽标整体前移让位。
             *
             * owner 2026-09-24：「现在是偏黄色的，应该使用品牌色」「tag 样式要淡化」。
             * 原来是 vx-warning-*（黄），而同一排还有三颗填色的 tag 在和它抢注意力。
             * 现在一条规则管两件事：**奖章是这一排里唯一带填色的**，其余 tag 只留淡
             * 描边、字重降到 normal。各 tag 的色相都保住了（承诺等级 info / 已开通
             * success / 档位 brand）——淡化的是分量，不是语义，不然「已开通」与
             * 「公测版」就只能靠读字区分。
             */}
            {medals > 0 ? (
              <span
                role="img"
                aria-label={labels.recommended.replace(
                  "{count}",
                  String(medals),
                )}
                title={labels.recommended.replace("{count}", String(medals))}
                className="inline-flex items-center gap-0.5 rounded-full border border-vx-brand-200 bg-vx-brand-50 px-2 py-1 text-vx-brand-600 dark:border-vx-brand-400/30 dark:bg-vx-brand-950/40 dark:text-vx-brand-200"
              >
                {Array.from({ length: medals }, (_, i) => (
                  <Icon
                    key={i}
                    name="medal"
                    className="h-3.5 w-3.5"
                    aria-hidden
                  />
                ))}
              </span>
            ) : null}
          </div>
        )}
      </div>

      {product.description ? (
        <p className="mt-5 text-sm leading-6 text-vx-gray-600 dark:text-vx-gray-300">
          {product.description}
        </p>
      ) : null}
      {/* 业务价值来自 DB marketing；没录入就不画空框 */}
      {product.value ? (
        <div className="mt-5 rounded-md border border-vx-brand-100 bg-vx-brand-50/50 p-4 dark:border-vx-brand-400/15 dark:bg-vx-brand-950/20">
          <p className="text-xs font-semibold text-vx-brand-600 dark:text-vx-brand-300">
            {labels.valueLabel}
          </p>
          <p className="mt-2 text-sm leading-6 text-vx-gray-700 dark:text-vx-gray-200">
            {product.value}
          </p>
        </div>
      ) : null}
      {/* 能力亮点（marketing.highlights）——有就以标签排布 */}
      {product.highlights.length > 0 ? (
        <div className="mt-4 flex flex-wrap gap-1.5">
          {product.highlights.map((h) => (
            <span
              key={h}
              className="rounded-full border border-vx-gray-200 px-2.5 py-0.5 text-xs font-normal text-vx-gray-500 dark:border-vx-gray-700 dark:text-vx-gray-400"
            >
              {h}
            </span>
          ))}
        </div>
      ) : null}

      {/* 底部一行（owner 2026-09-03）：左 = 「v 1.2.3 at 2026/9/12」；
          右 = 产品介绍 · {订阅 | 升级} · 进入，按订阅态显示。 */}
      <div className="mt-auto flex flex-wrap items-center justify-between gap-3 pt-5">
        <span className="text-xs font-normal tabular-nums text-vx-gray-400 dark:text-vx-gray-500">
          {versionLine}
        </span>
        <div className="flex items-center gap-2">
          <Link
            href={`/products/${product.code}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-10 items-center px-1 text-xs font-normal text-vx-gray-400 underline-offset-4 transition hover:text-vx-gray-600 hover:underline dark:text-vx-gray-500 dark:hover:text-vx-gray-300"
          >
            {labels.actions.detail}
          </Link>
          {suspendedLabel ? (
            /* 三个购买/进入入口都不给：订阅会造重复行、进入是死控件（产品正停着服务）、
               升级会动那条被平台冻结的订阅。留下的这一个**不是死的**——它开详情弹窗，
               说清楚停了多久、什么时候回来、这些天算不算有效期。
               （冻结态只在已订阅时有值，所以它天然在「还没上线」之后——顺序调整不改变行为。） */
            <Button
              variant="outline"
              size="md"
              className="h-10"
              onClick={() => setSuspensionOpen(true)}
            >
              {suspendedLabel}
            </Button>
          ) : subscribed ? (
            <>
              {/* 升级维护中：「升级维护中」按钮（开弹窗）+「进入」，不给「升级」——换档是
                  新进一档，维护期间不接。 */}
              {maintenanceButton ??
                (subscription?.canUpgrade && !sunset ? (
                  <Link
                    href={pricingHref}
                    target="_blank"
                    className={buttonVariants({ variant: "outline" })}
                  >
                    {labels.actions.upgrade}
                  </Link>
                ) : null)}
              {productHomeUrl ? (
                <a
                  href={productHomeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={buttonVariants()}
                >
                  {labels.actions.enter}
                </a>
              ) : (
                <Button disabled title={labels.actions.noEntry}>
                  {labels.actions.noEntry}
                </Button>
              )}
            </>
          ) : maintenanceButton /* 升级维护中（未登录 / 未订阅）：按钮位置只放按钮（owner 2026-09-28：
               别把两行说明塞进按钮位）——这颗开弹窗，说明与倒计时都在窗里。 */ ? (
            maintenanceButton
          ) : notLive ? (
            <Button variant="outline" size="md" disabled className="h-10">
              {labels.actions.coming}
            </Button>
          ) : (
            <>
              {/* 未订阅：先去官网定价页看价格 + 功能，登录后置。
                  「联系我们」不再放卡上——hero 已统一给「预约演示 / 业务咨询」（owner 2026-09-03）。

                  按档给按钮（owner 2026-09-28）：有邀请档给 outline 的「邀请订阅」，有公开档
                  给「订阅」，并存时两颗都画（邀请在前、订阅在后）——都落到同一张定价页，
                  那页的档位卡按档讲清怎么买 / 怎么拿到邀请，所以都不是假动作；一档都没有的
                  给禁用按钮 + 悬停写明原因，而不是把人送进一个空页面。 */}
              {sunset /* 停售：徽标已写「停售中」，按钮位置不再放说明——没有可做的动作就留空。 */ ? null : !product.hasPublicTier &&
                !product.hasInviteTier ? (
                <Button disabled title={labels.actions.notForSale}>
                  {labels.actions.notForSale}
                </Button>
              ) : (
                <>
                  {product.hasInviteTier ? (
                    <Link
                      href={pricingHref}
                      target="_blank"
                      className={buttonVariants({ variant: "outline" })}
                    >
                      {labels.actions.inviteSubscribe}
                    </Link>
                  ) : null}
                  {product.hasPublicTier ? (
                    <Link
                      href={pricingHref}
                      target="_blank"
                      className={buttonVariants()}
                    >
                      {labels.actions.subscribe}
                    </Link>
                  ) : null}
                </>
              )}
            </>
          )}
        </div>
      </div>
      {/* 详情弹窗挂在卡片内：状态字那个按钮开它。只在冻结态渲染。 */}
      {suspendedLabel ? (
        <SuspensionDetailDialog
          open={suspensionOpen}
          onOpenChange={setSuspensionOpen}
          labels={{
            title: suspendedLabel,
            hint: subscription?.suspensionExtendsTerm
              ? labels.suspension.hintExtend
              : labels.suspension.hint,
            since: labels.suspension.since,
            expected: labels.suspension.expected,
            countdown: labels.suspension.countdown,
            contact: labels.suspension.contact,
            close: labels.suspension.close,
          }}
          suspendedSince={subscription?.suspendedSince ?? null}
          expectedResumeAt={subscription?.expectedResumeAt ?? null}
        />
      ) : null}
      {/* 「升级维护中」详情弹窗：动作区那颗按钮开它。只在维护中渲染。 */}
      {maintenance ? (
        <MaintenanceDetailDialog
          open={maintenanceOpen}
          onOpenChange={setMaintenanceOpen}
          labels={{
            title: labels.suspension.maintenance,
            visitor: labels.maintenanceDialog.visitor,
            subscriber: labels.maintenanceDialog.subscriber,
            expected: labels.suspension.expected,
            countdown: labels.maintenanceDialog.countdown,
            countdownReadable: labels.suspension.countdown,
            days: labels.maintenanceDialog.days,
            elapsed: labels.maintenanceDialog.elapsed,
            contact: labels.suspension.contact,
            close: labels.suspension.close,
          }}
          until={maintenance.until}
          subscribed={subscribed}
        />
      ) : null}
    </article>
  );
}
