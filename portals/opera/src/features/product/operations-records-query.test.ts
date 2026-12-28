/**
 * Query and error contracts for the operations records form.
 * @package @vxture/opera
 * @layer Presentation
 * @category test
 * @author AI-Generated
 * @date 2026-12-28
 */
import { describe, expect, it } from "vitest";
import { OperaApiError } from "@/lib/api";
import {
  buildOperationsRecordsQuery,
  getOperationsRecordGroup,
  getOperationsRecordGroups,
  operationsRecordsError,
} from "./operations-records-query";

const FILTERS = {
  from: "2026-12-01",
  to: "2026-12-08",
  group: "day",
  accountId: "9b01da33-e034-4e19-a318-16c1036bd9f5",
  taskId: "task-example",
  provider: "atlas",
  metric: "tokens",
};

// ============================================================================
// Query parameters
// ============================================================================

describe("operations records filters", () => {
  it("switches from measured usage to account costs with a valid default", () => {
    expect(getOperationsRecordGroups("accountCosts")).toEqual([
      "product",
      "environment",
    ]);
    expect(getOperationsRecordGroup("accountCosts", "day")).toBe("product");
    expect(buildOperationsRecordsQuery("accountCosts", FILTERS)).toEqual({
      query: {
        from: "2026-12-01T00:00:00Z",
        to: "2026-12-08T00:00:00Z",
        limit: "50",
        group_by: "product",
      },
    });
  });

  it("honors a valid account grouping and restores a valid usage group on return", () => {
    const filters = { ...FILTERS, group: "environment" };
    expect(buildOperationsRecordsQuery("accountCosts", filters)).toMatchObject({
      query: { group_by: "environment" },
    });
    expect(getOperationsRecordGroup("usage", filters.group)).toBe("day");
    expect(buildOperationsRecordsQuery("usage", filters)).toMatchObject({
      query: { group_by: "day" },
    });
  });

  it("passes the account filter on supplier costs only", () => {
    expect(getOperationsRecordGroups("costs")).toEqual([
      "day",
      "month",
      "provider",
      "metric",
    ]);
    expect(buildOperationsRecordsQuery("costs", FILTERS)).toMatchObject({
      query: { account_id: FILTERS.accountId },
    });
    expect(buildOperationsRecordsQuery("usage", FILTERS)).not.toHaveProperty(
      "query.account_id",
    );
    expect(
      buildOperationsRecordsQuery("costs", { ...FILTERS, accountId: "" }),
    ).not.toHaveProperty("query.account_id");
  });

  it("adds call filters without sending grouping or account parameters", () => {
    expect(getOperationsRecordGroups("details")).toEqual([]);
    expect(buildOperationsRecordsQuery("details", FILTERS)).toEqual({
      query: {
        from: "2026-12-01T00:00:00Z",
        to: "2026-12-08T00:00:00Z",
        limit: "50",
        task_id: "task-example",
        provider: "atlas",
        metric: "tokens",
      },
    });
  });

  it("requires an account only on the cross-product account report", () => {
    expect(
      buildOperationsRecordsQuery("accountCosts", {
        ...FILTERS,
        accountId: "",
      }),
    ).toEqual({
      error: { key: "selectAccount", field: "account_id" },
    });
  });

  it.each([
    ["usage", "2027-01-01", "2027-01-02", 31],
    ["details", "2027-01-01", "2027-01-02", 31],
    ["costs", "2027-12-02", "2027-12-03", 366],
    ["accountCosts", "2027-12-02", "2027-12-03", 366],
  ] as const)(
    "enforces the exclusive UTC date range for %s",
    (kind, maxDay, nextDay, days) => {
      expect(
        buildOperationsRecordsQuery(kind, { ...FILTERS, to: maxDay }),
      ).toMatchObject({
        query: { from: "2026-12-01T00:00:00Z", to: `${maxDay}T00:00:00Z` },
      });
      for (const to of [nextDay, FILTERS.from, "2026-11-30"]) {
        expect(buildOperationsRecordsQuery(kind, { ...FILTERS, to })).toEqual({
          error: { key: "invalidRange", field: "to", days },
        });
      }
    },
  );

  it.each([
    ["from", "2026-02-30"],
    ["to", "2026-12-08T00:00:00+08:00"],
    ["to", ""],
  ] as const)("rejects an invalid date in %s", (field, value) => {
    expect(
      buildOperationsRecordsQuery("usage", { ...FILTERS, [field]: value }),
    ).toEqual({
      error: { key: "invalidFilter", field },
    });
  });
});

// ============================================================================
// Request failures
// ============================================================================

describe("operations records failures", () => {
  it.each([
    [
      400,
      "OPS_REQUEST_INVALID",
      "group_by",
      "usage",
      { key: "invalidFilter", field: "group_by" },
    ],
    [
      400,
      "OPS_REQUEST_INVALID",
      "id",
      "accountCosts",
      { key: "invalidFilter", field: "account_id" },
    ],
    [
      400,
      "OPS_REQUEST_INVALID",
      "task_id",
      "details",
      { key: "invalidFilter", field: "task_id" },
    ],
    [
      400,
      "OPS_REPORT_TOO_LARGE",
      "from",
      "costs",
      { key: "reportTooLarge", field: "from" },
    ],
    [409, "OPS_CURSOR_CHANGED", "cursor", "usage", { key: "stalePage" }],
    [410, "OPS_CURSOR_EXPIRED", "cursor", "accountCosts", { key: "stalePage" }],
    [401, "AUTH_REQUIRED", "", "usage", { key: "sessionExpired" }],
    [403, "NOT_ENTITLED", "", "usage", { key: "accessDenied" }],
    [500, "INTERNAL_ERROR", "", "usage", { key: "failed" }],
  ] as const)(
    "maps %s %s (%s) in %s",
    (status, code, field, kind, feedback) => {
      expect(
        operationsRecordsError(
          new OperaApiError("Upstream message", status, { code, field }),
          kind,
        ),
      ).toEqual(feedback);
    },
  );

  it("keeps retryable failures separate from validation failures", () => {
    expect(
      operationsRecordsError(new OperaApiError("Network error", 0), "usage"),
    ).toEqual({
      key: "temporaryFailure",
    });
    expect(
      operationsRecordsError(
        new OperaApiError("Unavailable", 503, { retryable: true }),
        "usage",
      ),
    ).toEqual({
      key: "temporaryFailure",
    });
  });
});
