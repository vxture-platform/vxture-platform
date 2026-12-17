"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import Link from "next/link";
import {
  Button,
  DetailList,
  DetailPageTemplate,
  DetailRow,
  EditableRow,
  EmptyState,
  Icon,
  Input,
  MetricGrid,
  PanelItem,
  PanelList,
  SHELL_PANEL_HAIRLINE,
  StatusBadge,
  TableTitleCell,
  toneSurfaceClasses,
} from "@vxture/design-system";
import { orUnset, seatLimitLabel } from "@/modules/shared/display";
import type { IconName, StatusBadgeTone } from "@vxture/design-system";
import {
  fetchSubscriptionOperation,
  submitSubscriptionOperation,
  updateSuspensionEstimate,
} from "@/api/admin-bff";
import type {
  ProductSolutionCapabilityType,
  SubscriptionOperationAction,
  SubscriptionOperationDetailRecord,
} from "@/entities/console";
import type { SuspensionReason } from "@vxture-platform/shared";
import {
  QUOTA_RISK_TONE,
  SUBSCRIPTION_OPERATION_TONE,
} from "@/modules/shared/status-tone";
import { DetailSummaryHeader } from "@/modules/shared/DetailSummaryHeader";
import { PageHeader } from "@/modules/shared/PageHeader";
import { DetailSectionHeading } from "@/modules/shared/DetailSectionHeading";
import {
  useCapabilityTypeLabels,
  useQuotaRiskLabels,
  useSubscriptionCycleLabels,
  useSubscriptionStatusLabels,
  useSuspensionReasonLabels,
} from "@/modules/shared/enum-labels";
import {
  canRunSubscriptionAction,
  SubscriptionOperationDialog,
  subscriptionActionDisabledReason,
  subscriptionActionIcon,
  subscriptionActionLabel,
  subscriptionToggleAction,
} from "@/modules/subscriptions/SubscriptionOperationDialog";
import {
  formatDate,
  formatDateTime,
  formatMoney,
  formatNumber,
  typeLabel,
} from "@/modules/tenants/tenant-utils";

/** 时间线圆点的语气。原来是 `--subscription-timeline-bg/-color` 两个变量，
 * 由三个 `--success/--warning/--danger` 修饰类喂进去。 */
const TIMELINE_TONE: Record<string, StatusBadgeTone> = {
  success: "success",
  warning: "warning",
  danger: "danger",
};

function associationSourceLabel(
  source: SubscriptionOperationDetailRecord["solutionAssociation"]["source"],
) {
  if (source === "solution") return "方案关联";
  return source === "industry_rule" ? "运营规则关联" : "历史套餐兼容";
}

function capabilityTypeIcon(type: ProductSolutionCapabilityType): IconName {
  if (type === "platform") return "database";
  if (type === "agent") return "agent";
  if (type === "model") return "cloud";
  if (type === "data") return "table";
  return "server";
}

function SubscriptionSummary({
  subscription,
}: {
  subscription: SubscriptionOperationDetailRecord;
}) {
  const subscriptionStatusLabels = useSubscriptionStatusLabels();
  const cycleLabels = useSubscriptionCycleLabels();
  const quotaRiskLabels = useQuotaRiskLabels();
  return (
    <DetailSummaryHeader
      icon="star"
      title={
        <>
          {subscription.tenantName} / {subscription.tierName}
        </>
      }
      subtitle={subscription.subscriptionCode}
      badges={
        <>
          <StatusBadge tone={SUBSCRIPTION_OPERATION_TONE[subscription.status]}>
            {subscriptionStatusLabels[subscription.status]}
          </StatusBadge>
          <StatusBadge tone={QUOTA_RISK_TONE[subscription.quota.risk]}>
            {quotaRiskLabels[subscription.quota.risk]}
          </StatusBadge>
        </>
      }
      aside={
        <MetricGrid
          items={[
            {
              id: "solution",
              help: "本订阅关联的业务方案。",
              label: "业务方案",
              value: subscription.solutionAssociation.solutionName,
              tags: [
                associationSourceLabel(subscription.solutionAssociation.source),
              ],
            },
            {
              id: "revenue",
              help: "本周期实付金额（年付即整年金额，不折成月）。",
              label: "订阅收入",
              value: formatMoney(subscription.payAmount),
              tags: [cycleLabels[subscription.cycleType]],
            },
            {
              id: "quota",
              help: "本周期已用配额占额度的百分比。",
              label: "配额消耗",
              value: `${formatNumber(subscription.quota.usageRate)}%`,
              tags: [
                `席位 ${subscription.quota.seatUsed} / ${seatLimitLabel(subscription.quota.maxUsers)}`,
              ],
            },
            {
              id: "operation",
              help: "按订阅状态与自动续订设置给出的建议处理动作。",
              label: "运营动作",
              value: subscription.operationHint,
              tags: [subscription.autoRenew ? "自动续期" : "人工跟进"],
            },
          ]}
        />
      }
    />
  );
}

function SubscriptionDetails({
  subscription,
  onSaveResumeEstimate,
}: {
  subscription: SubscriptionOperationDetailRecord;
  /** 保存「预计恢复时间」。抛错由本组件接住并显示在行内——它是这一行自己的事，
      不该走页面级的那条操作反馈（那条是给状态动作用的）。 */
  onSaveResumeEstimate: (expectedResumeAt: string | null) => Promise<void>;
}) {
  const locale = useLocale();
  /* datetime-local 收的是**本地时区的无时区串**，所以进出都要转：读回来按本地拆成
     `YYYY-MM-DDTHH:mm`，送出去转 ISO。少一头，运营看到的时刻会和他填的差好几个小时。 */
  const [editingResume, setEditingResume] = useState(false);
  const [resumeDraft, setResumeDraft] = useState("");
  const [savingResume, setSavingResume] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const tShared = useTranslations();
  const subscriptionStatusLabels = useSubscriptionStatusLabels();
  const cycleLabels = useSubscriptionCycleLabels();
  const quotaRiskLabels = useQuotaRiskLabels();
  const tSuspension = useTranslations("subscriptionSuspension");
  const suspensionReasonLabels = useSuspensionReasonLabels();
  const capabilityTypeLabels = useCapabilityTypeLabels();
  async function saveResumeEstimate() {
    setSavingResume(true);
    setResumeError(null);
    try {
      await onSaveResumeEstimate(
        resumeDraft ? new Date(resumeDraft).toISOString() : null,
      );
      setEditingResume(false);
    } catch (error) {
      setResumeError(
        error instanceof Error ? error.message : tSuspension("updateFailed"),
      );
    } finally {
      setSavingResume(false);
    }
  }

  const servicePlanHref = subscription.solutionAssociation.solutionCode
    ? `/service-plans/${encodeURIComponent(subscription.solutionAssociation.solutionCode)}/${encodeURIComponent(subscription.solutionAssociation.tierCode)}`
    : null;

  return (
    <section
      className="grid min-w-0 gap-xl"
      aria-label={`${subscription.tenantName} 订阅详情`}
    >
      <section className={`${SHELL_PANEL_HAIRLINE} grid min-w-0 gap-md pt-lg`}>
        <DetailSectionHeading icon="database" title="基础资料" />
        <DetailList columns={3}>
          <DetailRow label="订阅编码">
            {orUnset(subscription.subscriptionCode)}
          </DetailRow>
          <DetailRow label="订单编号">
            {orUnset(subscription.orderNo)}
          </DetailRow>
          <DetailRow label="租户">{orUnset(subscription.tenantName)}</DetailRow>
          <DetailRow label={tShared("columns.tenantType")}>
            {orUnset(typeLabel(subscription.tenantType))}
          </DetailRow>
          <DetailRow label="订阅状态">
            {orUnset(subscriptionStatusLabels[subscription.status])}
          </DetailRow>
          {/* 只在暂停中出现：对一条在用的订阅，这一行没有宾语。存量冻结行没有
              episode（原因轴 2026-09-25 才加），那时显示「—」——按设计没有，不是丢了。 */}
          {subscription.status === "suspended" ? (
            <DetailRow label={tSuspension("label")}>
              {orUnset(
                subscription.suspension
                  ? /* 原因与「这一次算不算顺延」挤在一行是有意的：运营看「为什么停着」
                       时真正要判断的就是客户的有效期有没有被吃掉，分两行反而要对照读。 */
                    `${
                      suspensionReasonLabels[
                        subscription.suspension.reason as SuspensionReason
                      ] ?? subscription.suspension.reason
                    }（${
                      subscription.suspension.extendsTerm
                        ? tSuspension("extendsShort")
                        : tSuspension("noExtendsShort")
                    }）`
                  : "",
              )}
            </DetailRow>
          ) : null}
          {/* 运营填的预计恢复时间（2026-09-26 走查补）。此前它只写进库、回传给客户界面，
              运营自己看不到——填完就再也不知道填了什么。没填显示「—」。 */}
          {subscription.status === "suspended" ? (
            /*
             * 可改字段就用 EditableRow（本仓通则：禁用输入框不当展示）。这一列是按可改
             * 设计的——维护拖长了、审查提前结束了，运营改一下就是；改不了的估计比没有
             * 更糟，客户会盯着一个早就过期的倒计时。
             *
             * 到时刻不只到日：只到日的话「今天下午三点恢复」会显示成「今天」。
             */
            <EditableRow
              label={tSuspension("expectedResume")}
              value={formatDateTime(
                subscription.suspension?.expectedResumeAt ?? null,
                locale,
              )}
              editing={editingResume}
              onEdit={() => {
                setResumeDraft(
                  toLocalInputValue(
                    subscription.suspension?.expectedResumeAt ?? null,
                  ),
                );
                setEditingResume(true);
              }}
              onCancel={() => setEditingResume(false)}
              labels={{
                edit: tSuspension("editLabel"),
                cancel: tSuspension("cancelLabel"),
              }}
              hint={resumeError ?? tSuspension("expectedResumeHint")}
              disabled={savingResume}
            >
              <div className="flex items-center gap-sm">
                <Input
                  type="datetime-local"
                  value={resumeDraft}
                  onChange={(event) => setResumeDraft(event.target.value)}
                />
                <Button
                  size="sm"
                  disabled={savingResume}
                  onClick={() => void saveResumeEstimate()}
                >
                  {tSuspension("saveLabel")}
                </Button>
              </div>
            </EditableRow>
          ) : null}
          <DetailRow label="计费周期">
            {orUnset(cycleLabels[subscription.cycleType])}
          </DetailRow>
          <DetailRow label="自动续期">
            {subscription.autoRenew ? "是" : "否"}
          </DetailRow>
          <DetailRow label="运营创建人">
            {orUnset(subscription.operatorName)}
          </DetailRow>
          <DetailRow label="开通时间">
            {orUnset(formatDate(subscription.startAt, locale))}
          </DetailRow>
          <DetailRow label="到期时间">
            {orUnset(formatDate(subscription.endAt, locale))}
          </DetailRow>
          <DetailRow label="试用结束">
            {orUnset(formatDate(subscription.trialEndAt, locale))}
          </DetailRow>
          <DetailRow label={tShared("columns.updatedAt")}>
            {orUnset(formatDate(subscription.updatedAt, locale))}
          </DetailRow>
        </DetailList>
      </section>

      <section className={`${SHELL_PANEL_HAIRLINE} grid min-w-0 gap-md pt-lg`}>
        <DetailSectionHeading icon="workflow" title="业务方案关联" />
        <DetailList columns={3}>
          <DetailRow label="业务方案">
            {orUnset(subscription.solutionAssociation.solutionName)}
          </DetailRow>
          <DetailRow label="方案编码">
            {subscription.solutionAssociation.solutionCode || "未显式绑定"}
          </DetailRow>
          <DetailRow label="套餐层级">
            {orUnset(subscription.solutionAssociation.tierName)}
          </DetailRow>
          <DetailRow label="关联来源">
            {orUnset(
              associationSourceLabel(subscription.solutionAssociation.source),
            )}
          </DetailRow>
        </DetailList>
        <div className="grid min-w-0 gap-xs">
          <p className="m-0 text-body-small leading-loose text-muted-foreground">
            {subscription.solutionAssociation.note}
          </p>
        </div>
        <div className="inline-flex flex-wrap items-center justify-end gap-sm justify-start ">
          {subscription.solutionAssociation.solutionCode ? (
            <Button asChild variant="outline">
              <Link
                href={`/product-solutions/${encodeURIComponent(subscription.solutionAssociation.solutionCode)}`}
              >
                <Icon name="workflow" size="xs" fallback="placeholder" />
                业务方案
              </Link>
            </Button>
          ) : null}
          {servicePlanHref ? (
            <Button asChild variant="outline">
              <Link href={servicePlanHref}>
                <Icon name="star" size="xs" fallback="placeholder" />
                服务套餐
              </Link>
            </Button>
          ) : null}
        </div>
      </section>

      <section className={`${SHELL_PANEL_HAIRLINE} grid min-w-0 gap-md pt-lg`}>
        <DetailSectionHeading icon="cube" title="权益快照" />
        <PanelList>
          {subscription.entitlementSnapshot.map((item) => (
            <PanelItem
              key={item.productCode}
              lead={
                <Icon
                  name={capabilityTypeIcon(item.productType)}
                  size="sm"
                  fallback="placeholder"
                />
              }
              main={
                <TableTitleCell
                  title={<>{item.productName}</>}
                  description={
                    <>
                      {capabilityTypeLabels[item.productType]} |{" "}
                      {item.source === "self" ? "自建" : "三方"}
                    </>
                  }
                />
              }
              trail={
                /* `PanelItem` 的 trail 槽是写死的 `shrink-0 text-right`，不肯收缩：
                    配额摘要是不定长的（实测这条 1826px、父容器只有 1440），不封顶就会
                    把 main 槽挤成 0 宽并顶出横向滚动条。main 上这里是四列 grid，每格
                    `overflow:hidden;text-overflow:ellipsis`——封顶加截断是同一行为。 */
                <span className="grid max-w-panel-sm gap-2xs text-right">
                  <span
                    title={item.quotaSummary}
                    className="truncate text-body font-semibold text-foreground"
                  >
                    {item.included ? "包含" : "不包含"} | {item.quotaSummary}
                  </span>
                  <span className="truncate text-body-small text-muted-foreground">
                    {item.note}
                  </span>
                </span>
              }
            />
          ))}
        </PanelList>
      </section>

      <section className={`${SHELL_PANEL_HAIRLINE} grid min-w-0 gap-md pt-lg`}>
        <DetailSectionHeading icon="chart-bar" title="配额快照" />
        <DetailList columns={3}>
          <DetailRow label="席位上限">
            {seatLimitLabel(subscription.quota.maxUsers)}
          </DetailRow>
          <DetailRow label="席位已占">
            {`${subscription.quota.seatUsed} 人`}
          </DetailRow>
          <DetailRow label="Token 配额">
            {orUnset(formatNumber(subscription.quota.periodTokens))}
          </DetailRow>
          <DetailRow label="已消耗 Token">
            {orUnset(formatNumber(subscription.quota.usedTokens))}
          </DetailRow>
          <DetailRow label="消耗比例">
            {orUnset(`${formatNumber(subscription.quota.usageRate)}%`)}
          </DetailRow>
          <DetailRow label="配额周期">
            {orUnset(cycleLabels[subscription.quota.quotaCycle])}
          </DetailRow>
          <DetailRow label="允许模型">
            {orUnset(
              `${formatNumber(subscription.quota.allowedModelCount)} 个`,
            )}
          </DetailRow>
          <DetailRow label="自定义模型">
            {subscription.quota.allowCustomModel ? "允许" : "不允许"}
          </DetailRow>
          <DetailRow label="配额风险">
            {orUnset(quotaRiskLabels[subscription.quota.risk])}
          </DetailRow>
        </DetailList>
      </section>

      <section className={`${SHELL_PANEL_HAIRLINE} grid min-w-0 gap-md pt-lg`}>
        <DetailSectionHeading icon="clock" title="运营记录" />
        <PanelList>
          {subscription.operationTimeline.map((event) => (
            <PanelItem
              key={event.id}
              lead={
                <span
                  aria-hidden="true"
                  className={`inline-grid size-icon-md place-items-center rounded-full border ${toneSurfaceClasses[TIMELINE_TONE[event.tone] ?? "neutral"]}`}
                >
                  <Icon
                    name={
                      event.tone === "danger"
                        ? "warning"
                        : event.tone === "success"
                          ? "check"
                          : "info"
                    }
                    size="xs"
                    fallback="placeholder"
                  />
                </span>
              }
              main={
                <span className="grid min-w-0 gap-2xs">
                  <strong className="block text-body font-semibold text-foreground">
                    {event.title}
                  </strong>
                  <p className="m-0 text-body-small leading-relaxed text-muted-foreground">
                    {event.description}
                  </p>
                  <small className="block text-body-small text-muted-foreground">
                    {event.actor} · {formatDate(event.at, locale)}
                  </small>
                </span>
              }
            />
          ))}
        </PanelList>
      </section>
    </section>
  );
}

/**
 * ISO → `datetime-local` 要的本地无时区串。直接 `slice(0,16)` 是错的：那截的是 UTC，
 * 东八区会少 8 小时，运营点「修改」看到的时刻和他上次填的对不上。
 */
function toLocalInputValue(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function SubscriptionDetailPage({
  subscriptionId,
}: {
  subscriptionId: string;
}) {
  const tShared = useTranslations();
  const tSuspensionPage = useTranslations("subscriptionSuspension");
  const [subscription, setSubscription] =
    useState<SubscriptionOperationDetailRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [pendingAction, setPendingAction] =
    useState<SubscriptionOperationAction | null>(null);
  const [submittingAction, setSubmittingAction] = useState(false);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [operationFeedback, setOperationFeedback] = useState<string | null>(
    null,
  );

  useEffect(() => {
    let active = true;
    setLoading(true);

    fetchSubscriptionOperation(subscriptionId)
      .then((record) => {
        if (active) setSubscription(record);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [subscriptionId]);

  function requestSubscriptionAction(action: SubscriptionOperationAction) {
    setOperationError(null);
    setOperationFeedback(null);
    setPendingAction(action);
  }

  async function handleSubmitSubscriptionAction(
    reason: string,
    suspendReason: string | null,
    expectedResumeAt: string | null,
    renewalRequestId: string | undefined,
  ) {
    if (!subscription || !pendingAction) return;

    setSubmittingAction(true);
    setOperationError(null);

    try {
      const updatedSubscription = await submitSubscriptionOperation(
        subscription.id,
        {
          action: pendingAction,
          reason,
          suspendReason,
          expectedResumeAt,
          renewalRequestId,
        },
      );

      setSubscription(updatedSubscription);
      setOperationFeedback(`${subscriptionActionLabel(pendingAction)}已完成。`);
      setPendingAction(null);
    } catch (error) {
      setOperationError(
        error instanceof Error ? error.message : "订阅操作失败，请稍后重试。",
      );
    } finally {
      setSubmittingAction(false);
    }
  }

  if (!loading && !subscription) {
    return (
      <DetailPageTemplate
        className="min-w-0"
        header={
          <PageHeader
            icon="star"
            title="订阅详情"
            description="未找到对应的订阅实例。"
            action={
              <Button asChild variant="outline">
                <Link href="/subscriptions">
                  <Icon name="arrow-left" size="xs" fallback="placeholder" />
                  {tShared("actions.backToList")}
                </Link>
              </Button>
            }
          />
        }
      >
        <EmptyState
          title="订阅实例不存在"
          description="该订阅可能已归档，或当前账号无权访问。"
        />
      </DetailPageTemplate>
    );
  }

  return (
    <DetailPageTemplate
      className="min-w-0 vx-subscription-detail-page"
      header={
        <PageHeader
          icon="star"
          title={
            subscription
              ? `${subscription.tenantName} / ${subscription.tierName}`
              : "订阅详情"
          }
          description={
            subscription?.solutionAssociation.note ??
            "正在读取租户订阅权益实例。"
          }
          action={
            <div className="inline-flex flex-wrap items-center justify-end gap-sm">
              <Button asChild variant="outline">
                <Link href="/subscriptions">
                  <Icon name="arrow-left" size="xs" fallback="placeholder" />
                  {tShared("actions.backToList")}
                </Link>
              </Button>
              {subscription ? (
                <Button asChild variant="outline">
                  <Link
                    href={`/tenants/${encodeURIComponent(subscription.tenantCode)}`}
                  >
                    <Icon name="buildings" size="xs" fallback="placeholder" />
                    租户详情
                  </Link>
                </Button>
              ) : null}
              {subscription ? (
                <>
                  <Button
                    variant="outline"
                    onClick={() => requestSubscriptionAction("renew")}
                    disabled={!canRunSubscriptionAction("renew", subscription)}
                    title={
                      subscriptionActionDisabledReason("renew", subscription) ??
                      undefined
                    }
                  >
                    <Icon
                      name={subscriptionActionIcon("renew")}
                      size="xs"
                      fallback="placeholder"
                    />
                    {subscriptionActionLabel("renew")}
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() =>
                      requestSubscriptionAction(
                        subscriptionToggleAction(subscription.status),
                      )
                    }
                    disabled={
                      !canRunSubscriptionAction(
                        subscriptionToggleAction(subscription.status),
                        subscription,
                      )
                    }
                    title={
                      subscriptionActionDisabledReason(
                        subscriptionToggleAction(subscription.status),
                        subscription,
                      ) ?? undefined
                    }
                  >
                    <Icon
                      name={subscriptionActionIcon(
                        subscriptionToggleAction(subscription.status),
                      )}
                      size="xs"
                      fallback="placeholder"
                    />
                    {subscriptionActionLabel(
                      subscriptionToggleAction(subscription.status),
                    )}
                  </Button>
                  <Button
                    variant="outline"
                    className="vx-subscription-action-button--danger"
                    onClick={() => requestSubscriptionAction("cancel")}
                    disabled={!canRunSubscriptionAction("cancel", subscription)}
                    title={
                      subscriptionActionDisabledReason(
                        "cancel",
                        subscription,
                      ) ?? undefined
                    }
                  >
                    <Icon
                      name={subscriptionActionIcon("cancel")}
                      size="xs"
                      fallback="placeholder"
                    />
                    {subscriptionActionLabel("cancel")}
                  </Button>
                </>
              ) : null}
            </div>
          }
        />
      }
    >
      {operationFeedback ? (
        <div className="inline-flex w-fit items-center rounded-lg bg-success-muted px-sm py-xs text-body-small text-success-text">
          {operationFeedback}
        </div>
      ) : null}

      {subscription ? (
        <>
          <SubscriptionSummary subscription={subscription} />
          <SubscriptionDetails
            subscription={subscription}
            onSaveResumeEstimate={async (expectedResumeAt) => {
              const updated = await updateSuspensionEstimate(
                subscription.id,
                expectedResumeAt,
              );
              setSubscription(updated);
              setOperationFeedback(tSuspensionPage("updated"));
            }}
          />
        </>
      ) : (
        <section className="flex min-h-0 items-center justify-end gap-sm text-body-small font-normal text-muted-foreground">
          <span>{tShared("common.loading")}</span>
        </section>
      )}

      {subscription && pendingAction ? (
        <SubscriptionOperationDialog
          key={`${subscription.id}:${pendingAction}`}
          action={pendingAction}
          subscriptionName={`${subscription.tenantName} / ${subscription.tierName}`}
          busy={submittingAction}
          error={operationError}
          onCancel={() => {
            if (!submittingAction) setPendingAction(null);
          }}
          onSubmit={handleSubmitSubscriptionAction}
        />
      ) : null}
    </DetailPageTemplate>
  );
}
