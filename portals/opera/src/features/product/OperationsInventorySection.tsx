"use client";
/**
 * Current storage inventory is separate from period counters and monetary cost.
 * @package @vxture/opera
 * @layer Presentation
 * @category component
 * @author AI-Generated
 * @date 2026-11-30
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@vxture/design-system";
import { useVisiblePolling } from "@/lib/useVisiblePolling";
import {
  operationsCostApi,
  type CostEnvironment,
  type CostQuotaView,
  type InventoryView,
  type MeteringProfileView,
} from "./operations-cost.api";
import { OperationsMeteringDrawer } from "./OperationsMeteringDrawer";

// ============================================================================
// Failed reads clear snapshots; hidden pages stop polling and refresh on return.
// ============================================================================
/** @param props Scoped quota and governance permission. @returns Current capacity summary. */
export function OperationsInventorySection({
  productId,
  environment,
  canManage,
  subjectConfigured,
  quota,
  onConfigureQuota,
}: {
  productId: string;
  environment: CostEnvironment;
  canManage: boolean;
  subjectConfigured: boolean;
  quota: CostQuotaView | null;
  onConfigureQuota: (quota: CostQuotaView) => void;
}) {
  const t = useTranslations("operationsCost");
  const [data, setData] = useState<{
    inventory: InventoryView;
    profile: MeteringProfileView;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [editing, setEditing] = useState(false);
  const request = useRef(0);
  const invalidate = useCallback(() => {
    request.current++;
  }, []);
  const reload = useCallback(async () => {
    const generation = ++request.current;
    setLoading(true);
    try {
      const [inventory, profile] = await Promise.all([
        operationsCostApi.gauges(productId, environment),
        operationsCostApi.meteringProfile(productId, environment),
      ]);
      if (generation !== request.current) return;
      setData({ inventory, profile });
      setError(false);
    } catch {
      if (generation !== request.current) return;
      setData(null);
      setError(true);
    } finally {
      if (generation === request.current) setLoading(false);
    }
  }, [productId, environment]);
  useEffect(() => {
    void reload();
    return invalidate;
  }, [reload, invalidate]);
  useVisiblePolling(() => void reload(), 60_000, !editing && !loading);
  const item = data?.inventory.items.find(
    (entry) => entry.metric === "storage.bytes",
  );
  const display = (value: string | null | undefined) => value ?? t("unknown");

  // ==========================================================================
  // All amounts remain exact decimal strings, including zero and large bytes.
  // ==========================================================================
  return (
    <section
      className="flex min-w-0 flex-col gap-md"
      aria-label={t("storageTitle")}
    >
      <div className="flex flex-wrap items-center justify-between gap-sm">
        <h3>{t("storageTitle")}</h3>
        <div className="flex flex-wrap gap-sm">
          <Button
            type="button"
            variant="outline"
            disabled={loading}
            onClick={() => void reload()}
          >
            {t("reloadStorage")}
          </Button>
          {canManage && data ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => setEditing(true)}
            >
              {t("configureMetering")}
            </Button>
          ) : null}
          {canManage && quota ? (
            <Button
              type="button"
              variant="outline"
              disabled={!subjectConfigured}
              onClick={() => onConfigureQuota(quota)}
            >
              {t("configureCapacity")}
            </Button>
          ) : null}
        </div>
      </div>
      <p className="text-body-small text-muted-foreground">
        {t("capacityHint")}
      </p>
      {loading ? (
        <p role="status">{t("loading")}</p>
      ) : error ? (
        <p role="alert">{t("readFailed")}</p>
      ) : item && data ? (
        <>
          <dl className="grid min-w-0 gap-md sm:grid-cols-2">
            <div className="min-w-0">
              <dt>{t("storageValue")}</dt>
              <dd className="break-all">
                {display(item.value)}
                {item.value !== null ? " bytes" : ""}
              </dd>
            </div>
            <div>
              <dt>{t("freshnessLabel")}</dt>
              <dd>{t(`freshness.${item.freshness}`)}</dd>
            </div>
            <div className="min-w-0">
              <dt>{t("capacityLimit")}</dt>
              <dd className="break-all">
                {item.quota.configured
                  ? `${display(item.quota.limit)} bytes`
                  : t("notConfigured")}
              </dd>
            </div>
            <div>
              <dt>{t("meteringState")}</dt>
              <dd>{t(data.profile.enabled ? "enabled" : "disabled")}</dd>
            </div>
            <div className="min-w-0">
              <dt>{t("remainingCapacity")}</dt>
              <dd className="break-all">{display(item.quota.remaining)}</dd>
            </div>
            <div className="min-w-0">
              <dt>{t("overageCapacity")}</dt>
              <dd className="break-all">{display(item.quota.overage)}</dd>
            </div>
            <div className="min-w-0">
              <dt>{t("observedAt")}</dt>
              <dd className="break-all">{display(item.observed_at)}</dd>
            </div>
            <div className="min-w-0">
              <dt>{t("receivedAt")}</dt>
              <dd className="break-all">{display(item.received_at)}</dd>
            </div>
          </dl>
          <p>{t(`admission.${item.admission}`)}</p>
          {item.freshness === "stale" ? (
            <p className="text-body-small">{t("staleCapacityHint")}</p>
          ) : null}
          {quota?.pending ? (
            <p className="break-words text-body-small">
              {t("pendingQuota", {
                limit: `${quota.pending.limit} bytes`,
                period: t("capacityPeriod"),
                at: quota.pending.effective_from,
              })}
            </p>
          ) : null}
          <p className="break-words text-body-small text-muted-foreground">
            {t("snapshotAt", { at: data.inventory.as_of })}
          </p>
        </>
      ) : (
        <p>{t("inventoryUnavailable")}</p>
      )}
      {editing && data && canManage ? (
        <OperationsMeteringDrawer
          productId={productId}
          environment={environment}
          profile={data.profile}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            void reload();
          }}
        />
      ) : null}
    </section>
  );
}
