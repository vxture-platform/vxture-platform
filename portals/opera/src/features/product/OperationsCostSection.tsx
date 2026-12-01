"use client";
/**
 * Read-only operations cost summary on the independent product management page.
 * @package @vxture/opera
 * @layer Presentation
 * @category component
 * @author AI-Generated
 * @date 2026-11-29
 */
import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Button, NativeSelect, Section } from "@vxture/design-system";
import {
  operationsCostApi,
  type CostAccountView,
  type CostEnvironment,
  type CostQuotaView,
  type CostSubjectView,
  type ExecutionProfileView,
  type ResourceAvailabilityView,
} from "./operations-cost.api";
import { OperationsCostDrawer } from "./OperationsCostDrawer";
import { OperationsRecords } from "./OperationsRecords";
import { OperationsExecutionDrawer } from "./OperationsExecutionDrawer";
import { OperationsTaskGrants } from "./OperationsTaskGrants";
import { OperationsInventorySection } from "./OperationsInventorySection";
import { OperationsQuotaBatchDrawer } from "./OperationsQuotaBatchDrawer";
import { SectionBody } from "./DetailForm";

// ============================================================================
// Summary and configuration have separate surfaces; environment changes remount.
// ============================================================================
/** @param props Product identity and governance permission. @returns Cost overview. */
export function OperationsCostSection({
  productId,
  productName,
  canManage,
}: {
  productId: string;
  productName: string;
  canManage: boolean;
}) {
  const t = useTranslations("operationsCost");
  const [environment, setEnvironment] = useState<CostEnvironment>("stable");
  return (
    <Section title={t("title")} level={2}>
      <SectionBody>
        <div className="flex min-w-0 flex-col gap-md">
          <label className="flex flex-wrap items-center gap-sm">
            {t("environment")}
            <NativeSelect
              value={environment}
              onChange={(e) =>
                setEnvironment(e.target.value as CostEnvironment)
              }
              aria-label={t("environment")}
            >
              <option value="stable">stable</option>
              <option value="beta">beta</option>
            </NativeSelect>
          </label>
          <CostEnvironmentSummary
            key={`${productId}/${environment}`}
            {...{ productId, productName, canManage, environment }}
          />
        </div>
      </SectionBody>
    </Section>
  );
}

function CostEnvironmentSummary({
  productId,
  productName,
  environment,
  canManage,
}: {
  productId: string;
  productName: string;
  environment: CostEnvironment;
  canManage: boolean;
}) {
  const t = useTranslations("operationsCost");
  const [data, setData] = useState<{
    subject: CostSubjectView;
    quotas: CostQuotaView[];
    accounts: CostAccountView[];
    profile: ExecutionProfileView;
    resources: ResourceAvailabilityView[];
  } | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [drawer, setDrawer] = useState<
    "subject" | "account" | "execution" | "batch" | CostQuotaView | null
  >(null);
  const reload = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const [subject, quotas, accounts, profile, resources] = await Promise.all(
        [
          operationsCostApi.subject(productId, environment),
          operationsCostApi.quotas(productId, environment),
          operationsCostApi.accounts(),
          operationsCostApi.profile(productId, environment),
          operationsCostApi.resources(productId, environment),
        ],
      );
      setData({ subject, quotas, accounts, profile, resources });
    } catch {
      setError(true);
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [productId, environment]);
  useEffect(() => {
    void reload();
  }, [reload]);
  const accountName = (id: string) =>
    data?.accounts.find((a) => a.id === id)?.display_name ??
    t("accountUnavailable");
  return (
    <div className="flex min-w-0 flex-col gap-md">
      <p className="text-body-small text-muted-foreground">
        {t("description")}
      </p>
      {data ? (
        <p role="status">
          {t(
            data.subject.execution_available
              ? "executionAvailable"
              : "executionUnavailable",
          )}
        </p>
      ) : null}
      {error ? <p role="alert">{t("readFailed")}</p> : null}
      <div className="flex flex-wrap gap-sm">
        {canManage && data ? (
          <Button
            type="button"
            variant="outline"
            disabled={!data.subject.configured}
            onClick={() => setDrawer("batch")}
          >
            {t("batchTitle")}
          </Button>
        ) : null}
        {canManage && data ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => setDrawer("execution")}
          >
            {t("configureExecution")}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="outline"
          disabled={loading}
          onClick={() => void reload()}
        >
          {t("reload")}
        </Button>
        {canManage && data ? (
          <Button type="button" onClick={() => setDrawer("subject")}>
            {t("configureSubject")}
          </Button>
        ) : null}
        {canManage && data ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => setDrawer("account")}
          >
            {t("createAccount")}
          </Button>
        ) : null}
      </div>
      {loading ? (
        <p role="status">{t("loading")}</p>
      ) : data ? (
        <>
          <dl className="grid min-w-0 gap-sm sm:grid-cols-2">
            <div>
              <dt>{t("subjectState")}</dt>
              <dd>
                {!data.subject.configured
                  ? t("notConfigured")
                  : data.subject.enabled
                    ? t("enabled")
                    : t("disabled")}
              </dd>
            </div>
            <div>
              <dt>{t("readiness")}</dt>
              <dd>{data.subject.ready ? t("ready") : t("notReady")}</dd>
            </div>
            <div className="min-w-0">
              <dt>{t("account")}</dt>
              <dd className="break-words">
                {data.subject.account_binding
                  ? accountName(data.subject.account_binding.account_id)
                  : t("notConfigured")}
              </dd>
            </div>
            {data.subject.pending_account_binding ? (
              <div className="min-w-0">
                <dt>{t("pendingAccount")}</dt>
                <dd className="break-words">
                  {accountName(data.subject.pending_account_binding.account_id)}{" "}
                  · {data.subject.pending_account_binding.effective_from}
                </dd>
              </div>
            ) : null}
          </dl>
          {data.subject.readiness_errors.length ? (
            <ul className="text-body-small text-muted-foreground">
              {data.subject.readiness_errors.map((code) => (
                <li key={code}>{t(`readinessErrors.${code}`)}</li>
              ))}
            </ul>
          ) : null}
          <h3>{t("counterTitle")}</h3>
          <p className="text-body-small text-muted-foreground">
            {t("computeReserved")}
          </p>
          <p className="text-body-small text-muted-foreground">
            {t("quotaHint")}
          </p>
          <ul className="flex min-w-0 flex-col gap-md">
            {data.quotas
              .filter((quota) => quota.kind !== "gauge")
              .map((quota) => (
                <li
                  key={quota.metric}
                  className="flex min-w-0 flex-wrap items-start justify-between gap-sm"
                >
                  <div className="min-w-0">
                    <p className="break-words">
                      {quota.metric} {quota.unit ? `(${quota.unit})` : ""}
                    </p>
                    <p>
                      {quota.quota_policy === "observe"
                        ? t("observeOnly")
                        : quota.current
                          ? `${quota.current.limit} · ${t(`periods.${quota.current.period}`)}`
                          : t("notConfigured")}
                    </p>
                    {data.resources
                      .find((r) => r.metric === quota.metric)
                      ?.reasons.map((code) => (
                        <p
                          key={code}
                          className="text-body-small text-muted-foreground"
                        >
                          {t.has(`resourceReasons.${code}`)
                            ? t(`resourceReasons.${code}`)
                            : t("resourceUnknown")}
                        </p>
                      ))}
                    {quota.pending ? (
                      <p className="break-words text-body-small">
                        {t("pendingQuota", {
                          limit: quota.pending.limit,
                          period: t(`periods.${quota.pending.period}`),
                          at: quota.pending.effective_from,
                        })}
                      </p>
                    ) : null}
                    {quota.quota_policy === "observe" ? (
                      <p>{t("observedUsage", { used: quota.used ?? "0" })}</p>
                    ) : quota.metering_available && quota.used !== undefined ? (
                      <p className="break-words text-body-small">
                        {t("measuredQuota", {
                          used: quota.used,
                          reserved: quota.reserved ?? t("unknown"),
                          remaining: quota.remaining ?? t("unknown"),
                          overage: quota.overage ?? t("unknown"),
                        })}
                      </p>
                    ) : null}
                  </div>
                  {canManage && quota.quota_policy !== "observe" ? (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={!data.subject.configured}
                      onClick={() => setDrawer(quota)}
                    >
                      {t("configureQuota")}
                    </Button>
                  ) : null}
                </li>
              ))}
          </ul>
          {!data.quotas.length ? <p>{t("noMetrics")}</p> : null}
          <OperationsInventorySection
            {...{ productId, environment, canManage }}
            subjectConfigured={data.subject.configured}
            quota={
              data.quotas.find((quota) => quota.metric === "storage.bytes") ??
              null
            }
            onConfigureQuota={setDrawer}
          />
          <OperationsRecords
            productId={productId}
            environment={environment}
            accounts={data.accounts}
            canManage={canManage}
          />
          <OperationsTaskGrants {...{ productId, environment, canManage }} />
        </>
      ) : null}
      {canManage && drawer === "batch" && data ? (
        <OperationsQuotaBatchDrawer
          productId={productId}
          environment={environment}
          quotas={data.quotas}
          onClose={() => setDrawer(null)}
          onSaved={() => {
            setDrawer(null);
            void reload();
          }}
        />
      ) : canManage && drawer === "execution" && data ? (
        <OperationsExecutionDrawer
          productId={productId}
          environment={environment}
          profile={data.profile}
          onClose={() => setDrawer(null)}
          onSaved={() => {
            setDrawer(null);
            void reload();
          }}
        />
      ) : canManage &&
        drawer &&
        drawer !== "execution" &&
        drawer !== "batch" &&
        data ? (
        <OperationsCostDrawer
          productId={productId}
          productName={productName}
          environment={environment}
          subject={data.subject}
          accounts={data.accounts}
          mode={drawer}
          onClose={() => setDrawer(null)}
          onSaved={() => {
            setDrawer(null);
            void reload();
          }}
        />
      ) : null}
    </div>
  );
}
