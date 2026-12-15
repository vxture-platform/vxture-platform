/**
 * Verify minimal facts preserve the shared C2 coverage and status semantics.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-11-23
 */
import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import {
  readProductCommercialEntitlements,
  readWorkspaceEntitlementSummary,
  WorkspaceEntitlementReader,
} from "./workspace-entitlement.read";

describe("readWorkspaceEntitlementSummary", () => {
  it("preserves primary coverage, bundled-only access and historical paid lapse", async () => {
    const codes = ["agent", "bundle", "lapsed-paid", "lapsed-trial"];
    const live = (productCode: string, role: string, tier: string | null) => ({
      product_code: productCode,
      component_role: role,
      tier_code: tier,
      features: ["unreturned-feature"],
      quota: { ceiling: 99 },
    });
    const fact = (productCode: string, status: string, end: string) => ({
      product_code: productCode,
      status,
      trial_end_at: null,
      end_at: new Date(end),
      auto_renew: false,
    });
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        rows: codes.map((product_code) => ({ product_code })),
      })
      .mockResolvedValueOnce({
        rows: [
          live("agent", "primary", "starter"),
          live("agent", "primary", "pro"),
          live("agent", "bundled", null),
          live("bundle", "bundled", null),
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          fact("agent", "trialing", "2027-04-01"),
          fact("agent", "active", "2027-01-01"),
          fact("lapsed-paid", "expired", "2026-01-01"),
        ],
      });

    expect(
      await readWorkspaceEntitlementSummary({ query }, "workspace"),
    ).toEqual([
      { productCode: "agent", tier: "pro", bundled: true, status: "active" },
      { productCode: "bundle", tier: null, bundled: true, status: null },
      {
        productCode: "lapsed-paid",
        tier: null,
        bundled: false,
        status: "expired",
      },
      { productCode: "lapsed-trial", tier: null, bundled: false, status: null },
    ]);
    expect(query.mock.calls.map((args) => args[1])).toEqual([
      ["workspace"],
      ["workspace", codes],
      ["workspace", codes],
    ]);
  });

  it("does not reinterpret an unavailable source as known empty coverage", async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [] });
    expect(
      await readWorkspaceEntitlementSummary({ query }, "workspace"),
    ).toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
    const outage = new Error("read unavailable");
    query.mockRejectedValueOnce(outage);
    await expect(
      readWorkspaceEntitlementSummary({ query }, "workspace"),
    ).rejects.toBe(outage);
  });
});

// ============================================================================
// SQL boundary and representative coverage fixtures
// ============================================================================

const workspace = "workspace-a";
const tenant = "tenant-a";

function setup(products: string[]) {
  const query = vi.fn(async (sql: string, _params: unknown[] = []) => {
    if (sql.includes("select distinct prod.product_code")) {
      return {
        rows: products.map((code) => ({
          product_code: code,
          product_name: code,
        })),
      };
    }
    if (sql.includes("COALESCE(o.override_tier_code")) {
      return {
        rows: [
          {
            product_code: "arda",
            tier_code: "free",
            component_role: "primary",
            quota: { "dataset.max": 2, "storage.bytes": 20, "feature.list": 9 },
          },
          {
            product_code: "arda",
            tier_code: null,
            component_role: "bundled",
            quota: { "dataset.max": 500 },
          },
          {
            product_code: "only-bundled",
            tier_code: null,
            component_role: "bundled",
            quota: { "member.max": -1 },
          },
        ],
      };
    }
    if (sql.includes("SELECT DISTINCT ON")) {
      return {
        rows: [
          {
            product_code: "arda",
            status: "expired",
            end_at: new Date("2026-01-01T00:00:00Z"),
          },
          { product_code: "arda", status: "active", end_at: null },
          {
            product_code: "lapsed",
            status: "expired",
            end_at: new Date("2026-01-01T00:00:00Z"),
          },
        ],
      };
    }
    if (sql.includes("product.product_metrics")) {
      return {
        rows: [
          {
            product_code: "arda",
            metric_key: "feature.list",
            merge_strategy: "union",
          },
        ],
      };
    }
    if (sql.includes("product.platform_metrics")) {
      return { rows: [{ metric_key: "storage.bytes" }] };
    }
    throw new Error(`Unexpected query ${sql}`);
  });

  const pool = { query } as unknown as Pick<Pool, "query">;
  return { query, pool, reader: new WorkspaceEntitlementReader(pool) };
}

// ============================================================================
// Limits, empty coverage and failure contracts
// ============================================================================

describe("workspace entitlement reads", () => {
  it("keeps direct and bundled facts together and excludes pool and feature keys", async () => {
    const { reader, query, pool } = setup(["arda", "only-bundled", "lapsed"]);

    await expect(reader.read(workspace, tenant)).resolves.toEqual([
      {
        productCode: "arda",
        productName: "arda",
        status: "active",
        tier: "free",
        bundled: true,
        limits: { "dataset.max": 500 },
      },
      {
        productCode: "only-bundled",
        productName: "only-bundled",
        status: null,
        tier: null,
        bundled: true,
        limits: { "member.max": -1 },
      },
      {
        productCode: "lapsed",
        productName: "lapsed",
        status: "expired",
        tier: null,
        bundled: false,
        limits: {},
      },
    ]);

    expect(query.mock.calls[0]).toEqual([
      expect.stringContaining("ts.tenant_id"),
      [workspace, tenant],
    ]);
    const scoped = query.mock.calls
      .slice(1)
      .filter(([sql]) => sql.includes("ts.tenant_id"));
    expect(scoped).toHaveLength(2);
    for (const [, params] of scoped) {
      expect(params).toEqual([
        workspace,
        ["arda", "only-bundled", "lapsed"],
        tenant,
      ]);
    }

    const facts = await readProductCommercialEntitlements(pool, workspace, [
      "arda",
      "never",
    ]);
    expect(facts.get("arda")).toMatchObject({
      tier: "free",
      bundled: true,
      limits: { "dataset.max": 500 },
    });
    expect(facts.get("never")).toMatchObject({
      status: null,
      tier: null,
      bundled: false,
      limits: {},
    });
  });

  it("reads every historically covered product without the HTTP batch limit", async () => {
    const products = Array.from(
      { length: 22 },
      (_, index) => `product-${index}`,
    );
    const { reader, query } = setup(products);

    const rows = await reader.read(workspace, tenant);

    expect(rows.map((row) => row.productCode)).toEqual(products);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("ts.tenant_id"),
      [workspace, products, tenant],
    );
  });

  it("returns known empty coverage and propagates unavailable source reads", async () => {
    const { reader, query } = setup([]);
    await expect(reader.read(workspace, tenant)).resolves.toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);

    query.mockRejectedValueOnce(new Error("source unavailable"));
    await expect(reader.read(workspace, tenant)).rejects.toThrow(
      "source unavailable",
    );
  });
});
