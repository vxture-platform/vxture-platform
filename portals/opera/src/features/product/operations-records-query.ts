/**
 * Query filters and validation for the Opera operations records form.
 * @package @vxture/opera
 * @layer Presentation
 * @category query
 * @author AI-Generated
 * @date 2026-12-28
 */
import { OperaApiError } from "@/lib/api";

// ============================================================================
// Filters
// ============================================================================

export type OperationsRecordsKind =
  | "usage"
  | "costs"
  | "details"
  | "accountCosts";

const DAILY_GROUPS = ["day", "month", "provider", "metric"] as const;
const GROUPS = {
  usage: DAILY_GROUPS,
  costs: DAILY_GROUPS,
  details: [],
  accountCosts: ["product", "environment"],
} as const;

const MAX_DAYS: Record<OperationsRecordsKind, number> = {
  usage: 31,
  costs: 366,
  details: 31,
  accountCosts: 366,
};

const MILLIS_PER_DAY = 86400000;

export const recordFieldLabels = {
  from: "from",
  to: "to",
  group_by: "group",
  account_id: "account",
  task_id: "task",
  provider: "provider",
  metric: "metric",
} as const;

type RecordField = keyof typeof recordFieldLabels;

export type OperationsRecordsError =
  | { readonly key: "invalidFilter"; readonly field: RecordField }
  | {
      readonly key: "invalidRange";
      readonly field: "to";
      readonly days: number;
    }
  | { readonly key: "selectAccount"; readonly field: "account_id" }
  | { readonly key: "reportTooLarge"; readonly field: "from" }
  | {
      readonly key:
        | "stalePage"
        | "accessDenied"
        | "sessionExpired"
        | "temporaryFailure"
        | "failed";
      readonly field?: never;
    };

type RecordFilters = {
  readonly from: string;
  readonly to: string;
  readonly group: string;
  readonly accountId: string;
  readonly taskId: string;
  readonly provider: string;
  readonly metric: string;
};

/** @param kind Report selected in the form. @returns The grouping choices supported by its endpoint. */
export function getOperationsRecordGroups(
  kind: OperationsRecordsKind,
): readonly string[] {
  return GROUPS[kind];
}

/** @param kind Report selected in the form. @param selected Last selected group. @returns The effective group, if the report supports grouping. */
export function getOperationsRecordGroup(
  kind: OperationsRecordsKind,
  selected: string,
): string | undefined {
  const options = getOperationsRecordGroups(kind);
  return options.includes(selected) ? selected : options[0];
}

function midnightUtc(day: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const value = `${day}T00:00:00Z`;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) &&
    time.toISOString().slice(0, 10) === day
    ? value
    : null;
}

/** @param kind Report selected in the form. @param filters Current control values. @returns Query parameters or a field error for the form. */
export function buildOperationsRecordsQuery(
  kind: OperationsRecordsKind,
  filters: RecordFilters,
): { query: Record<string, string> } | { error: OperationsRecordsError } {
  const from = midnightUtc(filters.from);
  if (!from) return { error: { key: "invalidFilter", field: "from" } };
  const to = midnightUtc(filters.to);
  if (!to) return { error: { key: "invalidFilter", field: "to" } };
  const days = (Date.parse(to) - Date.parse(from)) / MILLIS_PER_DAY;
  if (days <= 0 || days > MAX_DAYS[kind]) {
    return {
      error: { key: "invalidRange", field: "to", days: MAX_DAYS[kind] },
    };
  }
  if (kind === "accountCosts" && !filters.accountId) {
    return { error: { key: "selectAccount", field: "account_id" } };
  }

  const query: Record<string, string> = { from, to, limit: "50" };
  const group = getOperationsRecordGroup(kind, filters.group);
  if (group !== undefined) query.group_by = group;
  if (kind === "costs" && filters.accountId)
    query.account_id = filters.accountId;
  if (kind === "details") {
    if (filters.taskId) query.task_id = filters.taskId;
    if (filters.provider) query.provider = filters.provider;
    if (filters.metric) query.metric = filters.metric;
  }
  return { query };
}

// ============================================================================
// Error feedback
// ============================================================================

/** @param error Request failure. @param kind Active report. @returns A localized key and any associated form field. */
export function operationsRecordsError(
  error: unknown,
  kind: OperationsRecordsKind,
): OperationsRecordsError {
  if (!(error instanceof OperaApiError)) return { key: "failed" };
  if (error.status === 401) return { key: "sessionExpired" };
  if (error.status === 403) return { key: "accessDenied" };
  if (error.field === "cursor") return { key: "stalePage" };
  if (error.code === "OPS_REPORT_TOO_LARGE")
    return { key: "reportTooLarge", field: "from" };
  if (error.code === "OPS_REQUEST_INVALID") {
    const field = error.field;
    if (field === "id" && kind === "accountCosts") {
      return { key: "invalidFilter", field: "account_id" };
    }
    if (
      field &&
      Object.prototype.hasOwnProperty.call(recordFieldLabels, field)
    ) {
      return { key: "invalidFilter", field: field as RecordField };
    }
  }
  return {
    key: error.status === 0 || error.retryable ? "temporaryFailure" : "failed",
  };
}
