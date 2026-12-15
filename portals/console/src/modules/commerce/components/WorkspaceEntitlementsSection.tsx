/**
 * Show the current workspace's effective product entitlements.
 * @package @vxture/console
 * @layer Presentation
 * @category component
 * @author AI-Generated
 * @date 2026-12-15
 */
"use client";

import { useEffect, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import {
  DataTable,
  EmptyState,
  StatusBadge,
  type DataTableColumn,
} from "@vxture/design-system"; // ⚠️ 跨层引用: Use the Console's table and status components.
import { SUBSCRIPTION_STATUSES, TIERS } from "@vxture-platform/shared"; // ⚠️ 跨层引用: Use the canonical display value domains.
import {
  fetchEntitlements,
  type WorkspaceEntitlement,
} from "@/api/console-bff";
import { LoadFailedBanner } from "@/components/load/LoadFailed";
import { PageSection } from "@/layout/shell";
import { useMetricLabel } from "@/lib/metric-label";
import { useTableLabels } from "@/lib/table";

// ============================================================================
// Independent load state keeps subscription and order actions available.
// ============================================================================

type EntitlementLoad =
  | { status: "loading" | "failed" }
  | { status: "ready"; rows: WorkspaceEntitlement[] };

/** Read and display server-computed entitlement facts for the active workspace. */
export function WorkspaceEntitlementsSection() {
  const t = useTranslations("subscriptionHub");
  const format = useFormatter();
  const metricLabel = useMetricLabel();
  const tableLabels = useTableLabels();
  const [load, setLoad] = useState<EntitlementLoad>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void fetchEntitlements(controller.signal).then(
      (rows) => {
        if (!controller.signal.aborted) setLoad({ status: "ready", rows });
      },
      () => {
        if (!controller.signal.aborted) setLoad({ status: "failed" });
      },
    );
    return () => controller.abort();
  }, [attempt]);

  const columns: DataTableColumn<WorkspaceEntitlement>[] = [
    {
      id: "product",
      header: t("entitlements.product"),
      cell: (row) => row.productName || row.productCode,
    },
    {
      id: "tier",
      header: t("entitlements.tier"),
      cell: ({ tier }) => {
        const known = TIERS.find((value) => value === tier);
        return known ? t(`tier.${known}`) : (tier ?? "—");
      },
    },
    {
      id: "status",
      header: t("entitlements.status"),
      cell: ({ status }) => {
        const known = SUBSCRIPTION_STATUSES.find((value) => value === status);
        return known
          ? t(`subStatus.${known}`)
          : (status ?? t("entitlements.noDirectSubscription"));
      },
    },
    {
      id: "bundle",
      header: t("entitlements.bundle"),
      cell: ({ bundled }) =>
        bundled ? (
          <StatusBadge tone="info">{t("entitlements.included")}</StatusBadge>
        ) : (
          "—"
        ),
    },
    {
      id: "limits",
      header: t("entitlements.limits"),
      cell: ({ limits }) => {
        const entries = Object.entries(limits).sort(([a], [b]) =>
          a.localeCompare(b),
        );
        return entries.length ? (
          <ul>
            {entries.map(([metric, limit]) => (
              <li key={metric}>
                {metricLabel(metric)}{" "}
                {limit === -1
                  ? t("entitlements.unlimited")
                  : format.number(limit)}
              </li>
            ))}
          </ul>
        ) : (
          "—"
        );
      },
    },
  ];

  return (
    <PageSection
      icon="receipt"
      level={2}
      title={t("entitlements.title")}
      description={t("entitlements.description")}
    >
      {load.status === "failed" ? (
        <LoadFailedBanner
          onRetry={() => {
            setLoad({ status: "loading" });
            setAttempt((value) => value + 1);
          }}
        />
      ) : load.status === "ready" && load.rows.length === 0 ? (
        <EmptyState icon="package" title={t("entitlements.empty")} />
      ) : (
        <DataTable<WorkspaceEntitlement>
          labels={tableLabels}
          columns={columns}
          rows={load.status === "ready" ? load.rows : []}
          rowKey={(row) => row.productCode}
          loading={load.status === "loading"}
        />
      )}
    </PageSection>
  );
}
