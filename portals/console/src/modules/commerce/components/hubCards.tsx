"use client";

/**
 * hubCards.tsx — 产品订阅总览页的两类产品卡（product_330 定稿）。
 * @package @vxture/console
 * @layer Application
 * @category Module
 *
 * 严格 DS 组合件拼装，无自造样式层（owner 2026-08-20 评审）：
 * 卡体 = Card（veil 底纹由 surface 档自带）；卡底行 = CardFooter
 * （自带虚线 hairline + mt-auto 下对齐）；进度 = Progress；徽章 = Badge /
 * StatusBadge。概览统计不在本文件——页面直接用 DS MetricGrid（同 /billing）。
 *
 * 1) SubscriptionProductCard：「我的订阅」卡。★ = 收藏（排序优先）；操作区
 *    规则（owner 2026-09-03 P0）：「管理」撤掉（它只是跳回本页）；free/starter
 *    追加「升级」——外链官网 /pricing 先看档位与价格再下单，不再直落 console
 *    结账页；剩余 ≤5 天或已过期追加续订（主按钮）；自动续费状态正向显示
 *    （开 / 到期不续），free 档与普通订阅一样可开可关；「最新版 vX.Y.Z」纯文本——平台只有一套最新实例，版本恒为
 *    当前发布号（products.release_version），随产品更新自动跟进，展示它是
 *    为了传达「持续创新」，不随订阅冻结。
 *    订阅动作由详情页承接。
 */

import Image from "next/image";
import { useState } from "react";
import { productEntryUrl } from "@/lib/product-entry";
import { useConsoleSession } from "@/features/session/ConsoleSessionProvider";
import { useLocale, useTranslations } from "next-intl";
import {
  ActionMenu,
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  Icon,
  Progress,
  StatusBadge,
  cn,
  buttonVariants,
} from "@vxture/design-system";
import type { ActionMenuItem, IconName } from "@vxture/design-system";
import { Link, useRouter } from "@/lib/i18n/navigation";
import { buildTicketComposeHref } from "@/lib/ticket-compose";
import {
  buildWebsitePricingUrl,
  buildWebsiteProductUrl,
} from "@/lib/website-entry";
import type { SubscribedProduct } from "@/api/console-bff";
import { buildProductIconUrl } from "@/api/console-bff";
import { hubCardEntries } from "./hubCards.logic";
import { useConfirmLabels } from "@/lib/destructive";
import {
  SUB_STATUS_TONES,
  TIER_AUDIENCE,
  cyclePercent,
  daysLeft,
  productInitials,
  type PlanAudience,
} from "./hubModel";
import { useDateFormat } from "@/lib/use-date-format";
import { useSuspensionLabels } from "@/modules/shared/enum-labels";

const AUDIENCE_ICON: Record<PlanAudience, IconName> = {
  person: "user",
  team: "users",
  private: "buildings",
};

/** 到期临界：剩余 ≤5 天出续订主按钮（owner 定稿）。 */
const RENEW_THRESHOLD_DAYS = 5;

// ============================================================================
// 收藏 ★
// ============================================================================

function FavoriteStar({
  active,
  busy,
  onToggle,
  labelOn,
  labelOff,
}: {
  active: boolean;
  busy: boolean;
  onToggle: () => void;
  labelOn: string;
  labelOff: string;
}) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      disabled={busy}
      aria-pressed={active}
      aria-label={active ? labelOn : labelOff}
      onClick={onToggle}
      className={cn(
        "shrink-0",
        active ? "text-primary-text" : "text-muted-foreground",
      )}
    >
      <Icon name="star" size="sm" weight={active ? "fill" : "regular"} />
    </Button>
  );
}

/** Prefer the catalog icon; retain readable initials for missing or failed assets. */
function ProductGlyph({
  name,
  code,
  url,
  fallbackUrl,
}: {
  name: string | null;
  code: string | null;
  url?: string | null;
  fallbackUrl?: string | null;
}) {
  const [failed, setFailed] = useState<readonly string[]>([]);
  const source = [url, fallbackUrl]
    .map((value) => value?.trim())
    .find(
      (value) =>
        value &&
        /^(https?:\/\/|\/(?!\/))/.test(value) &&
        !failed.includes(value),
    );
  const showImage = Boolean(source);
  return (
    <span
      aria-hidden="true"
      className="flex size-control-md shrink-0 items-center justify-center rounded-lg bg-primary-muted-hover text-label-small font-semibold text-primary-hover"
    >
      {showImage && source ? (
        <Image
          src={source}
          width={32}
          height={32}
          unoptimized
          alt=""
          className="size-full rounded-lg object-contain"
          onError={() => setFailed((previous) => [...previous, source])}
        />
      ) : (
        productInitials(name, code)
      )}
    </span>
  );
}

// ============================================================================
// 「我的订阅」产品卡
// ============================================================================

export function SubscriptionProductCard({
  item,
  favoriteBusy,
  onToggleFavorite,
  onSetAutoRenew,
  onUnsubscribe,
  canManage = true,
  reviewed = false,
  onReview,
  onManageMembers,
}: {
  onManageMembers?: ((item: SubscribedProduct) => void) | undefined;
  item: SubscribedProduct;
  favoriteBusy: boolean;
  onToggleFavorite: (productCode: string, next: boolean) => void;
  /** 到期不续 / 恢复续费(P0 自助;仅永久订阅(无 end_at)不适用,free 同普通订阅) */
  onSetAutoRenew: (item: SubscribedProduct, enabled: boolean) => void;
  /** 立即退订(危操作,父页出确认弹窗) */
  /**
   * 退订的落锤。**返回 Promise**：确认由本件的菜单项承担（DS 的 `confirm`），
   * 而"成功才关框、失败不关"要靠这个 Promise 的结局来判。
   *
   * 契约是 2026-08-25 从 `(item) => void` 改过来的：此前确认框在父组件里，
   * 于是"退订会怎样"这句话和触发它的菜单项分居两处。责任归位之后，父组件只
   * 负责"做这件事"，不再负责"问一句"。
   */
  onUnsubscribe: (item: SubscribedProduct) => Promise<void>;
  /** tenant.billing.manage:无码时不出续费开关与退订菜单(与 BFF 守卫同码)。 */
  canManage?: boolean;
  /**
   * 这条订阅评价过没有(父页一次问完整页,见 fetchReviewedSubscriptionIds)。
   *
   * 已评过就把菜单项置灰而不是抽走:抽走会让客户以为入口在别处找;置灰并改成
   * 「已评价」,一眼就知道这一程已经说过了。
   */
  reviewed?: boolean;
  /** 打开评价面板。父页持有面板状态——面板要跨卡片复用一份。 */
  onReview?: (item: SubscribedProduct) => void;
}) {
  const { fmtDate } = useDateFormat();
  const suspension = useSuspensionLabels();

  const router = useRouter();
  const t = useTranslations("subscriptionHub");
  /* 求助入口的词在 `tickets.jump.*`(订单 / 账单 / 订阅三处同一族)。 */
  const tJump = useTranslations("tickets.jump");
  const withLabels = useConfirmLabels();
  const locale = useLocale();

  const audience = item.tier ? TIER_AUDIENCE[item.tier] : undefined;
  const left = daysLeft(item.endAt);
  const expired = item.status === "expired";
  /*
   * 冻结中（2026-09-26 走查补）。卡片上的三个入口都要关掉：
   *   · 升级 / 续费 —— 会走到下单，而下单端有守卫、库里有唯一索引，客户只是多走一步再
   *     吃闭门羹（控件不该把人带到死路）。
   *   · 自动续费开关 —— 更隐蔽：客户在暂停期间打开它，恢复时平台会用 `auto_renew_before`
   *     把它**悄悄改回**暂停前的值。让他按一个注定被覆盖的开关，比不给还糟。
   * 退订不关：客户随时有权离开，而退订不会造出第二条订阅。
   */
  const suspended = item.status === "suspended";
  /* 冻结中的副句：「预计 {time} 恢复 · 暂停期间不计入有效期」，两半各自有条件；都没有就不画行。 */
  const suspensionHint = suspended ? suspension.hint(item.suspension) : null;
  const percent = cyclePercent(item.startAt, item.endAt);
  const nearExpiry = !expired && left != null && left <= RENEW_THRESHOLD_DAYS;
  const { showUpgrade, showRenew, renewToggleable } = hubCardEntries({
    status: item.status,
    tier: item.tier ?? null,
    endAt: item.endAt,
    nearExpiry,
  });
  const productCode = item.productCode ?? "";
  // 三个入口的判据抽进 hubCards.logic.ts（可测）：free 档与普通订阅一样按周期到期、
  // 可开可关（owner 2026-09-03 决策 5）；此前按 kind==='paid' 判，而 free 订单入库
  // kind 写死 'paid'，两个判据打架，free 卡永远显示「到期不续」却又不给开关。
  const optedOut = !item.autoRenew && item.endAt !== null && !expired;
  const autoRenewOn = item.autoRenew && item.endAt !== null && !expired;
  // Only registered HTTP(S) entries may leave the console.
  const { session } = useConsoleSession();
  const entryUrl = productEntryUrl(item.homeUrl, productCode, session.tenant);

  const menuItems: ActionMenuItem[] = [
    ...(onManageMembers
      ? [
          {
            id: "manage-users",
            label: t("card.manageUsers"),
            icon: "users" as const,
            disabled: !["active", "trialing", "expiring", "overdue"].includes(
              item.status,
            ),
            onSelect: () => onManageMembers(item),
          },
        ]
      : []),
    {
      id: "enter-product",
      label: t("card.enterProduct"),
      icon: "arrow-right",
      disabled:
        !entryUrl ||
        !["active", "trialing", "expiring"].includes(item.status) ||
        item.maintenance !== null,
      hint: !entryUrl ? t("card.entryUnavailable") : undefined,
      onSelect: () => {
        if (entryUrl) window.open(entryUrl, "_blank", "noopener,noreferrer");
      },
    },
    optedOut
      ? {
          id: "renew-on",
          icon: "refresh",
          label: t("card.autoRenewOn"),
          disabled: !renewToggleable,
          /* 此前只有「关」那一支带 hint，「开」这一支灰着不说为什么——而冻结中恰恰是
             客户最想把它打开的时候。 */
          ...(renewToggleable
            ? {}
            : {
                hint: suspended
                  ? t("card.autoRenewSuspended")
                  : t("card.autoRenewNa"),
              }),
          onSelect: () => onSetAutoRenew(item, true),
        }
      : {
          id: "renew-off",
          icon: "pause",
          label: t("card.autoRenewOff"),
          disabled: !renewToggleable,
          ...(renewToggleable
            ? {}
            : {
                hint: suspended
                  ? t("card.autoRenewSuspended")
                  : t("card.autoRenewNa"),
              }),
          onSelect: () => onSetAutoRenew(item, false),
        },
    // 评价放在退订之前:退订是危操作,永远压轴。
    ...(onReview
      ? [
          {
            id: "review",
            icon: "star",
            label: reviewed ? t("card.reviewed") : t("card.review"),
            // 已评过、或订阅还没开始(无 startAt)时不给评——没用过的东西评什么。
            disabled: reviewed || item.startAt === null,
            onSelect: () => onReview(item),
          } satisfies ActionMenuItem,
        ]
      : []),
    /* 「就这个订阅求助」(owner 2026-09-29 第 5 条裁决):**只跳转,不在卡上长出
       第二个提单表单**。带的是**产品可视码**而不是订阅 id——订阅在客户这一侧
       没有可视码(投影里只有 uuid 的 subscriptionId),而 uuid 不过河;产品码正好
       回答了「关于哪个东西」。产品码缺失时不带对象,只跳(见 ticket-compose)。 */
    {
      id: "help",
      icon: "chat-circle",
      label: tJump("subscription"),
      onSelect: () =>
        router.push(
          buildTicketComposeHref(
            productCode ? { type: "subscription", code: productCode } : null,
          ),
        ),
    },
    {
      id: "unsubscribe",
      icon: "prohibit",
      label: t("card.unsubscribe"),
      danger: true,
      disabled: expired,
      confirm: withLabels({
        verb: t("card.unsubscribeVerb"),
        target: item.productName ?? "",
        consequence: t("card.unsubscribeConsequence"),
        cancelLabel: t("card.unsubscribeKeep"),
        onConfirm: () => onUnsubscribe(item),
      }),
    },
  ];

  return (
    <Card surface="base" className="gap-md py-lg">
      <CardContent className="flex flex-1 flex-col gap-md">
        {/* Keep identity indivisible when the tier/status group wraps. */}
        <div className="flex items-start gap-md">
          <ProductGlyph
            name={item.productName}
            code={item.productCode}
            url={
              item.productCode && item.iconVersion
                ? buildProductIconUrl(item.productCode, item.iconVersion)
                : (item.iconUrl ?? null)
            }
            fallbackUrl={item.iconUrl ?? null}
          />
          <div className="flex min-w-0 flex-1 flex-wrap items-start gap-sm">
            <div className="flex min-w-32 flex-1 flex-col gap-2xs">
              <span className="break-words text-label text-foreground">
                {item.productName ?? item.planName}
              </span>
              <span className="truncate text-body-small text-muted-foreground">
                {item.productNick ?? item.planName}
              </span>
            </div>
            <span className="ml-auto inline-flex shrink-0 items-center gap-xs">
              {item.tier ? (
                <Badge variant="secondary" className="shrink-0">
                  {t(`tier.${item.tier}`)}
                </Badge>
              ) : null}
              <StatusBadge
                tone={
                  suspended
                    ? suspension.tone(item.suspension)
                    : (SUB_STATUS_TONES[item.status] ?? "neutral")
                }
              >
                {/* 冻结中按原因分词（升级维护中 / 审核中 / 服务受限 / 已暂停），词表在 enum-labels。 */}
                {suspended
                  ? suspension.state(item.suspension)
                  : t(`subStatus.${item.status}`)}
              </StatusBadge>
            </span>
          </div>
          <FavoriteStar
            active={item.favorite}
            busy={favoriteBusy || !productCode}
            onToggle={() => onToggleFavorite(productCode, !item.favorite)}
            labelOn={t("favorite.remove")}
            labelOff={t("favorite.add")}
          />
        </div>

        {/* Audience, product seats and billing cycle remain together. */}
        <div className="flex flex-wrap items-center gap-xs">
          {audience ? (
            <Badge variant="outline" className="gap-2xs">
              <Icon name={AUDIENCE_ICON[audience]} size="xs" aria-hidden />
              {item.seats != null
                ? item.assignedSeats != null
                  ? t(`audienceAssignedSeats.${audience}`, {
                      assigned: item.assignedSeats,
                      seats: item.seats,
                    })
                  : t(`audienceSeats.${audience}`, { seats: item.seats })
                : t(`audience.${audience}`)}
            </Badge>
          ) : null}
          {/* 周期就是周期:¥0 档同样是按月/按年的订阅,把这一格换成「免费」是错两次
              ——既不是周期,又把一个短期验证价说成了产品形态(owner 2026-09-07)。 */}
          <Badge variant="outline">
            {item.cycleUnit === "year" ? t("cycle.year") : t("cycle.month")}
          </Badge>
        </div>

        {suspensionHint ? (
          <span className="text-body-small text-muted-foreground">
            {suspensionHint}
          </span>
        ) : null}

        {/* ── 权益区:这份订阅给到什么时候 ──────────────────────────────
            进度条走 DS 的 Progress,填充是 `bg-primary`(品牌色,当前就是蓝)——
            不需要为「蓝色进度线」再造一个档,也不在注释里记具体色值。 */}
        <div className="flex flex-col gap-2xs">
          <div className="flex items-baseline justify-between gap-sm text-body-small">
            <span className="text-muted-foreground tabular-nums">
              {item.endAt
                ? `${fmtDate(item.startAt)} ~ ${fmtDate(item.endAt)}`
                : t("term.perpetual")}
            </span>
            <span
              className={cn(
                "tabular-nums",
                nearExpiry || expired
                  ? "font-medium text-warning-text"
                  : "text-muted-foreground",
              )}
            >
              {expired
                ? t("term.expired")
                : left != null
                  ? t("term.daysLeft", { days: left })
                  : ""}
            </span>
          </div>
          {percent != null && !expired ? <Progress value={percent} /> : null}
        </div>
      </CardContent>

      {/* 卡底行：DS CardFooter 自带虚线分隔 + 下对齐 */}
      <CardFooter className="flex-wrap justify-between gap-md text-body-small">
        <span className="flex min-w-0 items-center gap-md">
          {productCode ? (
            <a
              href={buildWebsiteProductUrl(locale, productCode)}
              target="_blank"
              rel="noreferrer"
              className="shrink-0 text-primary-text hover:underline"
            >
              {t("card.productDetail")}
            </a>
          ) : null}
          <span className="min-w-0 truncate text-muted-foreground tabular-nums">
            {item.releaseVersion
              ? t("card.version", { version: item.releaseVersion })
              : ""}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-xs">
          {/* 自动续费正向显示：开 = 中性徽章；到期不续 = 警示徽章 */}
          {autoRenewOn ? (
            <StatusBadge tone="neutral">
              {t("card.autoRenewOnBadge")}
            </StatusBadge>
          ) : optedOut ? (
            <StatusBadge tone="warning">{t("card.optedOut")}</StatusBadge>
          ) : null}
          {/* 「升级」外链官网定价页：先看档位与价格，再进 console 下单（与官网卡片同一裁定） */}
          {showUpgrade && productCode ? (
            <a
              href={buildWebsitePricingUrl(locale, productCode)}
              target="_blank"
              rel="noreferrer"
              className={buttonVariants({ variant: "outline", size: "sm" })}
            >
              {t("card.upgrade")}
            </a>
          ) : null}
          {showRenew ? (
            <Link
              href={`/subscribe?product=${productCode}&intent=renew`}
              className={buttonVariants({ size: "sm" })}
            >
              {t("card.renew")}
            </Link>
          ) : null}
          <ActionMenu
            label={t("card.moreActions")}
            items={menuItems.filter(
              (entry) =>
                canManage ||
                ["manage-users", "enter-product", "review", "help"].includes(
                  entry.id,
                ),
            )}
          />
        </span>
      </CardFooter>
    </Card>
  );
}

// ============================================================================
// 「新品推荐」卡
// ============================================================================
