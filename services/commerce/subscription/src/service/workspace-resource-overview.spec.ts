/**
 * Resource totals preserve physical-pool, counter and gauge semantics.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { describe, expect, it } from "vitest";
import { buildWorkspaceResourceOverview } from "./workspace-resource-overview";
import type {
  QuotaOverviewRows,
  QuotaPoolRow,
} from "../types/metering-read.types";
const pool = (
  metricKey: string,
  quotaLimit: number,
  effectiveUsed: number,
): QuotaPoolRow => ({
  metricKey,
  quotaLimit,
  effectiveUsed,
  poolSource: "ws_base",
  productCode: null,
  productName: null,
  resetPeriod: "month",
  expiresAt: null,
  platformKind: null,
  grantReason: null,
  effectiveAt: null,
});
const rows = (): QuotaOverviewRows => ({
  pools: [
    pool("ai.credit", 100, 12),
    pool("ai.credit", 50, 3),
    pool("storage.bytes", 200, 999),
  ],
  gauges: [
    {
      metricKey: "storage.bytes",
      productCode: "karda",
      productName: "Karda",
      value: 250,
      observedAt: new Date(),
    },
  ],
  sharing: [
    { metricKey: "ai.credit", productCode: "karda", productName: "Karda" },
    { metricKey: "ai.credit", productCode: "arda", productName: "Arda" },
  ],
});
// ============================================================================
// Resource contract regression cases
// ============================================================================
describe("workspace resource projection", () => {
  it("counts physical shared pools once and storage gauge overuse without clamping", () => {
    expect(buildWorkspaceResourceOverview(rows())).toEqual({
      aiCredit: { limit: 150, used: 15 },
      storage: { limit: 200, used: 250 },
    });
  });
  it("represents an unconfigured workspace as zero, not unlimited", () => {
    expect(
      buildWorkspaceResourceOverview({ pools: [], gauges: [], sharing: [] }),
    ).toEqual({
      aiCredit: { limit: 0, used: 0 },
      storage: { limit: 0, used: 0 },
    });
  });
  it.each([
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ])(
    "rejects invalid individual values even if their sum could hide them: %s",
    (value) => {
      const data = rows();
      data.pools[0]!.quotaLimit = value;
      expect(() => buildWorkspaceResourceOverview(data)).toThrow("unavailable");
    },
  );
  it("rejects overflow after summing individually safe pools", () => {
    const data = rows();
    data.pools[0]!.quotaLimit = Number.MAX_SAFE_INTEGER;
    expect(() => buildWorkspaceResourceOverview(data)).toThrow("unavailable");
  });
  it("does not allow a negative gauge to hide behind another product", () => {
    const data = rows();
    data.gauges.push({ ...data.gauges[0]!, productCode: "arda", value: -1 });
    expect(() => buildWorkspaceResourceOverview(data)).toThrow("unavailable");
  });
});
