/**
 * Workspace resource totals from physical pools and absolute gauge slices.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category service
 * @author AI-Generated
 * @date 2026-12-01
 */
import { ServiceUnavailableException } from "@nestjs/common";
import type { QuotaOverviewRows } from "../types/metering-read.types";

export interface WorkspaceResourceTotal {
  limit: number;
  used: number;
}
export interface WorkspaceResourceOverview {
  storage: WorkspaceResourceTotal;
  aiCredit: WorkspaceResourceTotal;
}

/**
 * Sum each physical pool once; storage uses gauge slices, never counter usage.
 * @param rows - Domain snapshot, not per-product C2 projections.
 * @returns Finite workspace totals, preserving zero and overuse.
 * @throws ServiceUnavailableException If a stored value or total is unsafe.
 */
export function buildWorkspaceResourceOverview(
  rows: QuotaOverviewRows,
): WorkspaceResourceOverview {
  const valid = (value: number): number => {
    // Max-axis -1 is not an unlimited metering pool and must not become free quota.
    if (!Number.isSafeInteger(value) || value < 0)
      throw new ServiceUnavailableException("Resource overview is unavailable");
    return value;
  };
  const sum = (values: number[]): number =>
    values.reduce((total, value) => valid(total + valid(value)), 0);
  const metric = (key: string, gauge: boolean): WorkspaceResourceTotal => {
    const pools = rows.pools.filter((row) => row.metricKey === key);
    return {
      limit: sum(pools.map((row) => row.quotaLimit)),
      used: sum(
        gauge
          ? rows.gauges
              .filter((row) => row.metricKey === key)
              .map((row) => row.value)
          : pools.map((row) => row.effectiveUsed),
      ),
    };
  };
  return {
    storage: metric("storage.bytes", true),
    aiCredit: metric("ai.credit", false),
  };
}
