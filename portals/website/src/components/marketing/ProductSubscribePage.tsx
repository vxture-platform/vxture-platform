"use client";

/**
 * ProductSubscribePage — /pricing 通用订阅页。
 * @package @vxture/website
 * @layer Presentation
 * @category Marketing / Pricing
 *
 * Product pricing uses the existing website container and responsive breakpoints.
 * Up to four tiers remain visible; five-tier products can filter personal plans.
 * Desktop keeps three baseline slots; narrower containers wrap without empty slots.
 *
 * 2026-08-30 数据切到 website-bff `GET /api/products/:code/plans`（DB 真源）：
 * 价格/周期/席位/功能键/配额全部来自已发布的套餐版本，i18n 只剩标签与文案；
 * 产品名与类型仍取 products.catalog.items（营销文案，与 /products 同一份）。
 * 三态：加载中 = 骨架卡；请求失败 = danger Banner + 重试；产品不可见或没有
 * 已发布套餐 = 「暂未开放订阅」空态——不再拿 i18n 假价兜底。
 *
 * 2026-09-27 承诺等级接进来：preview 走同一个「暂未开放订阅」空态（BFF 判 none）；sunset
 * 阶梯照画、每张卡的 CTA 换成状态字「停售中」；冻结中的租户（suspensionState）高档不再
 * 给「升级到 X」深链——目录卡早就不给，这一页此前只读 subscribed 没读冻结态。
 *
 * 2026-09-28 邀请档进阶梯（owner：「闸门卡的太死了，完全看不到订阅档位的按钮」）：邀请
 * 订阅是套餐级的，BFF 阶梯里每档带 access，卡片按档换 CTA（「订阅」/「邀请订阅」弹窗）。
 * 此前这一页的「只有邀请档」空态（EmptyState + 我已有邀请 / 申请邀请）随之退役——空态只
 * 剩「一档都没有」那一种（维护 / 停售 / 暂未开放三种说法）。
 *
 * 2026-09-03 owner：标题后的产品下拉去掉（产品从目录卡进来，页内不再切产品）；
 * 金额小数位全页统一（priceFractionDigits：有一个带小数就全两位，否则全整数）。
 */

import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import {
  Banner,
  Button,
  EmptyState,
  Icon,
  Skeleton,
  StatusBadge,
} from "@vxture/design-system";
import { Link } from "@/lib/i18n/navigation";
import { maintenanceUntilText } from "@/api/product-catalog.api";
import {
  fetchProductPlans,
  type ProductPlansResponse,
} from "@/api/product-plans.api";
import { fetchProductSubscriptions } from "@/api/subscription.api";
import { useAuthStore } from "@/stores/auth.store";
import {
  availableCycles,
  buildPricingModel,
  priceFractionDigits,
  type BillingCycle,
} from "./pricing/pricing-model";
import {
  PricingPlanCard,
  type PendingOrderRef,
} from "./pricing/PricingPlanCard";
import { TiersSideCard } from "./pricing/TeamTiersGhostCard";
import { PlanCompareTable } from "./pricing/PlanCompareTable";
import { PricingFaq } from "./pricing/PricingFaq";

type AudienceView = "person" | "all";

/** products.catalog.items 里本页用到的字段（与 ProductsOverviewPage 同一份文案） */
type CatalogItem = {
  code: string;
  name: string;
  type: string;
  status: "available" | "coming";
};

type LoadState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; data: ProductPlansResponse };

const DEFAULT_PRODUCT = "arda";

/**
 * 默认选中档。只是进入页面时的预选（让选中态有处可落），不是「推荐/最受欢迎」
 * 的说法——那个标记没有数据支撑，2026-08-30 已随 i18n 假价一起删掉。
 * 不在当前可见档里时回落到首档。
 */
const DEFAULT_SELECTED_TIER = "pro";

/** Desktop baseline; empty slots disappear when cards wrap. */
const BASE_SLOTS = 3;

/** 对比区锚点：底部滚动指示的落点。 */
const COMPARE_SECTION_ID = "plan-compare";

/** Preserve the website page-width ladder and responsive gutters. */
const CONTAINER =
  "mx-auto max-w-page-xl px-4 sm:px-6 lg:px-8 xl:max-w-screen-2xl";

const TOGGLE_GROUP =
  "inline-flex items-center gap-1 rounded-full border border-vx-gray-200 bg-vx-white p-1 shadow-sm dark:border-vx-gray-700 dark:bg-vx-gray-900";

/** Reserve desktop alignment without suggesting an unavailable plan. */
function PlanPlaceholderCard() {
  return <div aria-hidden="true" className="vx-pricing-placeholder" />;
}

export default function ProductSubscribePage() {
  const t = useTranslations("products.subscription");
  const tProducts = useTranslations("products");
  const locale = useLocale();
  const searchParams = useSearchParams();
  const productCode = searchParams.get("product") ?? DEFAULT_PRODUCT;

  // 产品名取营销目录（与 /products 卡片同一份）；?product= 指到目录外的 code 也照常
  // 取阶梯（有没有可售套餐由 BFF 说了算）。
  const catalogItems = tProducts.raw("catalog.items") as CatalogItem[];
  const catalogItem = catalogItems.find((item) => item.code === productCode);

  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoad({ status: "loading" });
    void fetchProductPlans(productCode)
      .then((data) => {
        if (!cancelled) setLoad({ status: "ready", data });
      })
      .catch(() => {
        if (!cancelled) setLoad({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [productCode, reloadKey]);

  const model = useMemo(
    () =>
      load.status === "ready"
        ? buildPricingModel(load.data, catalogItem?.name ?? null, locale)
        : null,
    [load, catalogItem?.name, locale],
  );
  // 全页统一小数位：按阶梯里所有会展示的金额算一次，切周期/切受众都不变。
  const fractionDigits = useMemo(
    () => (model ? priceFractionDigits(model.plans) : 0),
    [model],
  );

  // 登录租户在本产品上的当前档：定价页据此标出「当前套餐」、禁用低档、高档走升级。
  // 产品卡片的「升级」就落到这里——先看清档位与价格，再进 console 下单。
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const user = useAuthStore((state) => state.user);
  const hasSession = isAuthenticated && Boolean(user);
  const [currentTier, setCurrentTier] = useState<string | null>(null);
  const [subscriptionReadState, setSubscriptionReadState] = useState<{
    product: string;
    phase: "loading" | "ready" | "error";
  }>({ product: productCode, phase: "loading" });
  const [subscriptionStatus, setSubscriptionStatus] = useState<string | null>(
    null,
  );
  /* 冻结中的展示态（maintenance / review / restricted / paused）；未冻结为 null。
     HELD_STATUSES 含 suspended，所以 currentTier 照常有值（当前档仍要标出来），
     但换档的 CTA 要靠这一项收掉。 */
  const [suspensionState, setSuspensionState] = useState<string | null>(null);
  /* 同产品进行中的订单（owner 2026-09-27）：该档 CTA 变「查看订单状态」，同产品其他档
     灰成「已有订单进行中」；其他产品不受影响。未登录 / 读失败 → 与没有在途单同样处理。 */
  const [pendingOrder, setPendingOrder] = useState<PendingOrderRef | null>(
    null,
  );
  useEffect(() => {
    if (!hasSession) {
      setCurrentTier(null);
      setSubscriptionStatus(null);
      setSuspensionState(null);
      setPendingOrder(null);
      return;
    }
    let cancelled = false;
    setCurrentTier(null);
    setSubscriptionStatus(null);
    setSuspensionState(null);
    setPendingOrder(null);
    setSubscriptionReadState({ product: productCode, phase: "loading" });
    void fetchProductSubscriptions()
      .then((list) => {
        if (cancelled) return;
        setSubscriptionReadState({ product: productCode, phase: "ready" });
        const mine = list.find((s) => s.productCode === productCode);
        setSubscriptionStatus(mine?.status ?? null);
        setCurrentTier(
          mine &&
            (mine.subscribed ||
              mine.status === "expiring" ||
              mine.status === "expired")
            ? mine.tier
            : null,
        );
        setSuspensionState(
          mine?.subscribed ? (mine.suspensionState ?? null) : null,
        );
        setPendingOrder(
          mine?.pendingOrder
            ? {
                orderId: mine.pendingOrder.orderId,
                tier: mine.pendingOrder.tier,
              }
            : null,
        );
      })
      .catch(() => {
        if (cancelled) return;
        setSubscriptionReadState({ product: productCode, phase: "error" });
        setCurrentTier(null);
        setSubscriptionStatus(null);
        setSuspensionState(null);
        setPendingOrder(null);
      });
    return () => {
      cancelled = true;
    };
  }, [hasSession, productCode, reloadKey]);

  const [cycle, setCycle] = useState<BillingCycle>("yearly");
  const [audience, setAudience] = useState<AudienceView>("person");
  const [selectedTier, setSelectedTier] = useState<string | null>(null);

  // 切换产品回到默认选中
  useEffect(() => {
    setSelectedTier(null);
    setAudience("person");
  }, [productCode]);

  // 月付/年付两个按钮常驻；阶梯里没挂价的周期禁用。当前周期没价时落到有价的那种。
  const cycles = model ? availableCycles(model.plans) : [];
  const effectiveCycle: BillingCycle = cycles.includes(cycle)
    ? cycle
    : (cycles[0] ?? "monthly");

  const personPlans = model?.plans.filter((p) => p.audience === "person") ?? [];
  const teamPlans = model?.plans.filter((p) => p.audience !== "person") ?? [];
  // Filtering is useful only when a full five-tier ladder mixes audiences.
  const canCollapse =
    (model?.plans.length ?? 0) === 5 &&
    personPlans.length > 0 &&
    teamPlans.length > 0;
  const effectiveAudience: AudienceView = canCollapse ? audience : "all";
  const visiblePlans =
    effectiveAudience === "person" ? personPlans : (model?.plans ?? []);
  // 选中档：用户点选优先；不在可见档里（切产品/切受众后）回落到默认档，再回落首档。
  const activeTier = visiblePlans.some((p) => p.tier === selectedTier)
    ? selectedTier
    : (visiblePlans.find((p) => p.tier === DEFAULT_SELECTED_TIER)?.tier ??
      visiblePlans[0]?.tier ??
      null);

  // Slot placement depends on visible cards; collapsing depends on total tiers.
  const shownPlans = visiblePlans;
  const placeholderCount = Math.max(0, BASE_SLOTS - shownPlans.length);
  const leadingPlaceholders = shownPlans.length === 1 ? 1 : 0;
  const trailingPlaceholders = placeholderCount - leadingPlaceholders;
  // 右侧团队档窄卡：「个人」视角下有团队档时出现；有占位槽时放进最后一个占位槽，不另占列。
  const teamHint = canCollapse && effectiveAudience === "person";
  const teamHintInPlaceholder = teamHint && trailingPlaceholders > 0;
  const showSideCard = teamHint && !teamHintInPlaceholder;

  /* 停售且没有阶梯：空态也要说「停售中」，不能说「暂未开放」——那是「还没开卖」的话，
     对一个卖过的产品是错的。 */
  const sunsetNoLadder =
    load.status === "ready" && load.data.product?.releaseStage === "sunset";
  /*
   * 升级维护中（产品级维护窗口，owner 2026-09-27）。plan bar 上一枚 warning 徽标 + 「预计 …
   * 恢复」，每张卡的 CTA 由 PricingPlanCard 换成状态字；空态（一档都没有 / 停售无阶梯）
   * 也先说维护。优先级：维护 > 停售 > 其他。
   */
  const maintenance = load.status === "ready" ? load.data.maintenance : null;
  const maintenanceUntil = maintenanceUntilText(maintenance, locale);
  const maintenanceUntilLine = maintenanceUntil
    ? t("maintenanceUntil", { time: maintenanceUntil })
    : null;

  const contactHref = (subject: string) =>
    `mailto:sales@vxture.com?subject=${encodeURIComponent(subject)}`;

  const scrollToCompare = () => {
    document
      .getElementById(COMPARE_SECTION_ID)
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <div className="vx-page-surface">
      {/* ── 板块一：订阅区（撑满一屏：plan bar + 档位卡 + 底部滚动指示） ── */}
      <section className="vx-section-odd relative flex min-h-screen flex-col">
        <div
          className={`${CONTAINER} flex w-full flex-1 flex-col justify-center pb-16 pt-18`}
        >
          {load.status === "loading" ? (
            /* 首屏占位：一行 plan bar + 三张卡的骨架，撑住版式等真数据 */
            <div aria-busy="true">
              <Skeleton variant="line" width="18rem" height="2rem" />
              <div className="vx-pricing-layout mt-8">
                <div className="vx-pricing-grid" data-count={BASE_SLOTS}>
                  {[0, 1, 2].map((i) => (
                    <Skeleton
                      key={i}
                      variant="rect"
                      height="26rem"
                      className="rounded-2xl"
                    />
                  ))}
                </div>
              </div>
            </div>
          ) : load.status === "error" ? (
            <Banner
              tone="danger"
              title={t("loadError")}
              action={
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setReloadKey((k) => k + 1)}
                >
                  {t("retry")}
                </Button>
              }
            />
          ) : hasSession &&
            subscriptionReadState.product === productCode &&
            subscriptionReadState.phase === "error" ? (
            <Banner
              tone="danger"
              title={t("subscriptionReadError")}
              action={
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setReloadKey((key) => key + 1)}
                >
                  {t("retry")}
                </Button>
              }
            />
          ) : !model ? (
            /*
             * 一档都没有（含 preview 还没开卖）。如实说还没开放，不拿静态价兜底；维护 /
             * 停售各有各的说法。「只有邀请档」不再落到这里——邀请档从 2026-09-28 起就在
             * 阶梯里，由档位卡自己讲怎么拿到邀请。
             */
            <EmptyState
              icon={maintenance ? "clock" : "package"}
              title={
                maintenance
                  ? t("maintenance")
                  : sunsetNoLadder
                    ? t("sunset")
                    : t("unavailableTitle")
              }
              description={
                maintenance
                  ? (maintenanceUntilLine ??
                    tProducts("catalog.suspension.hint"))
                  : sunsetNoLadder
                    ? t("sunsetHint")
                    : t("unavailable")
              }
              className="mx-auto max-w-website-xl"
              action={
                <div className="flex flex-wrap justify-center gap-3">
                  <Button asChild variant="outline">
                    <a
                      href={contactHref(
                        t("contactSubject", {
                          product: catalogItem?.name ?? productCode,
                        }),
                      )}
                    >
                      {t("contact")}
                    </a>
                  </Button>
                  <Button asChild>
                    <Link href="/products">{t("back")}</Link>
                  </Button>
                </div>
              }
            />
          ) : (
            <>
              {/* Keep title and controls free to wrap within the available width. */}
              <div className="flex flex-wrap items-center justify-between gap-6">
                <div className="flex min-w-0 flex-wrap items-center gap-3">
                  <h1 className="font-brand text-2xl font-semibold leading-tight text-vx-gray-900 dark:text-vx-white md:text-3xl">
                    {model.name}
                  </h1>
                  <span className="hidden rounded-full bg-vx-brand-50 px-3 py-1 text-xs font-semibold text-vx-brand-700 sm:inline-block dark:bg-vx-brand-950/50 dark:text-vx-brand-200">
                    {t("tierCount", { count: model.plans.length })}
                  </span>
                  {/* 升级维护中：徽标 + 预计恢复，挂在产品名旁边，进页第一眼就看见。 */}
                  {model.maintenance ? (
                    <>
                      <StatusBadge tone="warning">
                        {tProducts("catalog.suspension.maintenance")}
                      </StatusBadge>
                      {maintenanceUntilLine ? (
                        <span className="text-xs text-vx-gray-500 dark:text-vx-gray-400">
                          {maintenanceUntilLine}
                        </span>
                      ) : null}
                    </>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  {/* Audience filtering is reserved for five-tier products. */}
                  {canCollapse ? (
                    <div
                      role="group"
                      aria-label={t("audienceGroupLabel")}
                      className={TOGGLE_GROUP}
                    >
                      {(["person", "all"] as AudienceView[]).map((view) => (
                        <Button
                          key={view}
                          variant={
                            effectiveAudience === view ? "default" : "ghost"
                          }
                          size="md"
                          aria-pressed={effectiveAudience === view}
                          disabled={
                            view === "person" && personPlans.length === 0
                          }
                          onClick={() => setAudience(view)}
                          className="rounded-full px-5"
                        >
                          {t(`audienceToggle.${view}`)}
                        </Button>
                      ))}
                    </div>
                  ) : null}
                  {/* 月付 / 年付 */}
                  <div
                    role="group"
                    aria-label={t("cycleGroupLabel")}
                    className={TOGGLE_GROUP}
                  >
                    {(["monthly", "yearly"] as BillingCycle[]).map((c) => (
                      <Button
                        key={c}
                        variant={effectiveCycle === c ? "default" : "ghost"}
                        size="md"
                        aria-pressed={effectiveCycle === c}
                        disabled={!cycles.includes(c)}
                        onClick={() => setCycle(c)}
                        className="rounded-full px-5"
                      >
                        {t(`cycle.${c}`)}
                      </Button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Container queries preserve desktop slots without a forced scroll row. */}
              <div className="vx-pricing-layout -mx-3 mt-5 px-3 pb-3 pt-3">
                <div
                  role="radiogroup"
                  aria-label={t("planGroupLabel")}
                  className="vx-pricing-grid"
                  data-count={Math.max(BASE_SLOTS, shownPlans.length)}
                  data-plans={shownPlans.length}
                  data-side={showSideCard || undefined}
                >
                  {Array.from({ length: leadingPlaceholders }, (_, i) => (
                    <PlanPlaceholderCard key={`lead-${i}`} />
                  ))}
                  {shownPlans.map((plan) => (
                    <PricingPlanCard
                      key={plan.tier}
                      plan={plan}
                      cycle={effectiveCycle}
                      productCode={productCode}
                      productName={model.name}
                      contactSubject={t("contactSubject", {
                        product: model.name,
                      })}
                      selected={plan.tier === activeTier}
                      onSelect={() => setSelectedTier(plan.tier)}
                      currentTier={currentTier}
                      subscriptionStatus={subscriptionStatus}
                      subscriptionPending={
                        hasSession &&
                        (subscriptionReadState.product !== productCode ||
                          subscriptionReadState.phase !== "ready")
                      }
                      suspensionState={suspensionState}
                      pendingOrder={pendingOrder}
                      sunset={model.sunset}
                      maintenance={model.maintenance}
                      fractionDigits={fractionDigits}
                    />
                  ))}
                  {Array.from({ length: trailingPlaceholders }, (_, i) =>
                    teamHintInPlaceholder && i === trailingPlaceholders - 1 ? (
                      <TiersSideCard
                        key={`trail-${i}`}
                        icon="users"
                        title={t("ghost.title")}
                        subtitle={teamPlans.map((p) => p.name).join(" · ")}
                        action={t("ghost.viewAll")}
                        onClick={() => setAudience("all")}
                      />
                    ) : (
                      <PlanPlaceholderCard key={`trail-${i}`} />
                    ),
                  )}
                  {showSideCard ? (
                    <TiersSideCard
                      icon="users"
                      title={t("ghost.title")}
                      subtitle={teamPlans.map((p) => p.name).join(" · ")}
                      action={t("ghost.viewAll")}
                      onClick={() => setAudience("all")}
                    />
                  ) : null}
                </div>
              </div>
            </>
          )}
        </div>

        {/* 底部滚动指示：与首页 hero 同一写法（小块 animate-bounce，幅度按块高 25%，
            之前套在 Button 上块更高、跳得像要飞起来——owner 2026-09-03）。「更多详情」→ 对比区。 */}
        {model ? (
          <div className="absolute inset-x-0 bottom-8 z-10 flex justify-center">
            <a
              href={`#${COMPARE_SECTION_ID}`}
              onClick={(event) => {
                event.preventDefault();
                scrollToCompare();
              }}
              className="flex animate-bounce flex-col items-center px-4 py-2 text-vx-gray-500 transition-colors hover:text-vx-brand-600 dark:text-vx-gray-300 dark:hover:text-vx-brand-200"
            >
              <Icon name="arrow-down" className="h-6 w-6" aria-hidden />
              <span className="text-sm">{t("scrollHint")}</span>
            </a>
          </div>
        ) : null}
      </section>

      {model ? (
        <>
          {/* ── 板块二：对比区（跟随同一容器全宽；滚动指示落点，留出常驻 header） ── */}
          <section
            id={COMPARE_SECTION_ID}
            className="vx-section-even scroll-mt-16"
          >
            <div className={CONTAINER}>
              <div className="mx-auto max-w-website-2xl text-center">
                <h2 className="font-display text-2xl font-bold text-vx-gray-900 dark:text-vx-white md:text-3xl">
                  {t("compare.title")}
                </h2>
                <p className="mt-3 text-sm leading-6 text-vx-gray-600 dark:text-vx-gray-300">
                  {t("compare.description")}
                </p>
              </div>
              <PlanCompareTable model={model} selectedTier={activeTier} />
            </div>
          </section>

          {/* ── 板块三：答疑区 ───────────────────────────────────────────── */}
          <section className="vx-section-odd">
            <PricingFaq />
          </section>
        </>
      ) : null}
    </div>
  );
}
