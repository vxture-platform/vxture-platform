/**
 * Browser-only transport projections for operations cost configuration.
 * @package @vxture/opera
 * @layer Presentation
 * @category api
 * @author AI-Generated
 * @date 2026-11-29
 */
import { api } from "@/lib/api";

export type CostEnvironment = "stable" | "beta";
export interface MeteringProfileView {
  enabled: boolean;
  revision: string;
  metrics: ["storage.bytes"];
}
export interface InventoryView {
  as_of: string;
  items: {
    metric: "storage.bytes";
    kind: "gauge";
    unit: "bytes";
    period: "none";
    value: string | null;
    observed_at: string | null;
    received_at: string | null;
    freshness: "unreported" | "stale" | "current";
    stale_after_seconds: number;
    quota: {
      configured: boolean;
      limit: string | null;
      remaining: string | null;
      overage: string | null;
    };
    admission:
      | "subject_disabled"
      | "quota_unconfigured"
      | "baseline_required"
      | "inventory_stale"
      | "quota_exceeded"
      | "subject_not_ready"
      | "allowed";
  }[];
}
export interface OperationsTaskGrantView {
  id: string;
  kind: "employee_delegated" | "product_service";
  task_id: string | null;
  task_type: string;
  audiences: string[];
  expires_at: string;
  revoked: boolean;
  revision: string;
}
export interface ExecutionProfileView {
  client_id: string | null;
  environment: string;
  enabled: boolean;
  audiences: string[];
  revision: string;
  providers: { audience: string; enabled: boolean }[];
}
export interface CostAccountView {
  id: string;
  account_type: "platform" | "partner";
  display_name: string;
  external_reference: string | null;
  enabled: boolean;
  revision: string;
}
export interface CostBindingView {
  id: string;
  account_id: string;
  effective_from: string;
  effective_to: string | null;
}
export interface CostSubjectView {
  id: string | null;
  revision: string;
  configured: boolean;
  enabled: boolean;
  ready: boolean;
  readiness_errors: string[];
  account_binding: CostBindingView | null;
  pending_account_binding: CostBindingView | null;
  execution_available: boolean;
}
export interface CostQuotaConfig {
  limit: string;
  period: "none" | "day" | "month";
  effective_from: string;
  revision: string;
}
export interface CostQuotaView {
  quota_policy: "observe" | "hard";
  provider_audience: string | null;
  metric: string;
  kind: "counter" | "gauge";
  value?: string | null;
  unit: string | null;
  configured: boolean;
  revision: string;
  configuration: CostQuotaConfig | null;
  current: CostQuotaConfig | null;
  pending: CostQuotaConfig | null;
  metering_available: boolean;
  used?: string;
  reserved?: string;
  remaining?: string;
  overage?: string;
}
interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
export interface QuotaBatchEntry {
  metric: string;
  revision: string;
  limit: string;
  period: CostQuotaConfig["period"];
  effective_from: string;
}
export interface QuotaBatchInput {
  entries: QuotaBatchEntry[];
  reason: string;
}
export interface QuotaBatchPreview extends QuotaBatchInput {
  entries: (QuotaBatchEntry & {
    unit: string | null;
    previous: CostQuotaConfig | null;
    effective_at: string;
  })[];
  product_id: string;
  environment: CostEnvironment;
  subject_revision: string;
}
export interface ResourceAvailabilityView {
  metric: string;
  quota_policy: "observe" | "hard";
  provider_audience: string | null;
  ready: boolean;
  reason: string | null;
  reasons: string[];
}
export interface OperationsReportRow {
  bucket: string;
  provider: string;
  metric: string | null;
  currency: string | null;
  account_id: string;
  amount: string | null;
  pending_count: string;
  fact_count: string;
}
export interface OperationsCostGroupView {
  product_id?: string;
  environment?: string;
  key: string;
  unit: string | null;
  raw_amount: string | null;
  credits_micro: string;
  amounts: {
    currency: string | null;
    estimated: string | null;
    confirmed: string | null;
    pending_count: string;
  }[];
  snapshot_at: string;
}
export interface OperationsUsageDetailView {
  reservation_id: string;
  provider_request_id: string | null;
  execution_id: string;
  source_event_id: string | null;
  task_id: string;
  run_id: string;
  call_id: string;
  attempt_index: number;
  reporter: string;
  occurred_at: string;
  measurements: { metric: string; amount: string; unit: string }[];
  quota_status: string;
  cost_status: string;
}

/** @param productId Product UUID. @param environment stable/beta. @returns Same-origin resource path. */
export function costResource(
  productId: string,
  environment: CostEnvironment,
): string {
  return `/api/products/${encodeURIComponent(productId)}/operations/environments/${environment}`;
}

/** @param path First page URL. @returns All pages, rejecting stale cursors. */
async function allPages<T>(path: string): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  do {
    const page: Page<T> = await api.get<Page<T>>(
      `${path}${path.includes("?") ? "&" : "?"}limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}
export const operationsCostApi = {
  resources: (productId: string, environment: CostEnvironment) =>
    api.get<ResourceAvailabilityView[]>(
      `${costResource(productId, environment)}/resources`,
    ),
  previewQuotaBatch: (
    productId: string,
    environment: CostEnvironment,
    body: QuotaBatchInput,
  ) =>
    api.post<QuotaBatchPreview>(
      `${costResource(productId, environment)}/quota-batch/preview`,
      body,
    ),
  putQuotaBatch: (
    productId: string,
    environment: CostEnvironment,
    body: QuotaBatchInput,
    headers: Record<string, string>,
  ) =>
    api.putWithHeaders<{ items: CostQuotaView[] }>(
      `${costResource(productId, environment)}/quota-batch`,
      body,
      headers,
    ),
  gauges: (productId: string, environment: CostEnvironment) =>
    api.get<InventoryView>(`${costResource(productId, environment)}/gauges`),
  meteringProfile: (productId: string, environment: CostEnvironment) =>
    api.get<MeteringProfileView>(
      `${costResource(productId, environment)}/metering-profile`,
    ),
  putMeteringProfile: (
    productId: string,
    environment: CostEnvironment,
    body: Pick<MeteringProfileView, "enabled" | "metrics">,
    headers: Record<string, string>,
  ) =>
    api.putWithHeaders<MeteringProfileView>(
      `${costResource(productId, environment)}/metering-profile`,
      body,
      headers,
    ),
  verifyEvidence: (
    productId: string,
    environment: CostEnvironment,
    body: unknown,
  ) =>
    api.post(
      `/api/products/${encodeURIComponent(productId)}/operations/environments/${environment}/cost-evidence`,
      body,
    ),
  taskGrants: (
    productId: string,
    environment: CostEnvironment,
    cursor?: string,
  ) =>
    api.get<Page<OperationsTaskGrantView>>(
      `${costResource(productId, environment)}/task-grants${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
    ),
  revokeTask: (
    productId: string,
    environment: CostEnvironment,
    id: string,
    body: unknown,
    headers: Record<string, string>,
  ) =>
    api.postWithHeaders<OperationsTaskGrantView>(
      `${costResource(productId, environment)}/task-grants/${encodeURIComponent(id)}/revoke`,
      body,
      headers,
    ),
  usageDetails: (
    productId: string,
    environment: CostEnvironment,
    query: Record<string, string>,
  ) =>
    api.get<Page<OperationsUsageDetailView>>(
      `${costResource(productId, environment)}/usage?${new URLSearchParams(query)}`,
    ),
  accountCosts: (accountId: string, query: Record<string, string>) =>
    api.get<Page<OperationsCostGroupView>>(
      `/api/operations/cost-accounts/${encodeURIComponent(accountId)}/costs?${new URLSearchParams(query)}`,
    ),
  profile: (productId: string, environment: CostEnvironment) =>
    api.get<ExecutionProfileView>(
      `${costResource(productId, environment)}/execution-profile`,
    ),
  putProfile: (
    productId: string,
    environment: CostEnvironment,
    body: unknown,
    headers: Record<string, string>,
  ) =>
    api.putWithHeaders<ExecutionProfileView>(
      `${costResource(productId, environment)}/execution-profile`,
      body,
      headers,
    ),
  report: (
    productId: string,
    environment: CostEnvironment,
    kind: "usage" | "costs",
    query: Record<string, string>,
  ) =>
    api.get<Page<OperationsReportRow | OperationsCostGroupView>>(
      `${costResource(productId, environment)}/${kind === "usage" ? "usage/summary" : "costs"}?${new URLSearchParams(query)}`,
    ),
  accounts: () =>
    allPages<CostAccountView>("/api/operations/cost-accounts?enabled=true"),
  subject: (productId: string, environment: CostEnvironment) =>
    api.get<CostSubjectView>(
      `${costResource(productId, environment)}/cost-subject`,
    ),
  quotas: (productId: string, environment: CostEnvironment) =>
    allPages<CostQuotaView>(`${costResource(productId, environment)}/quotas`),
  putSubject: (
    productId: string,
    environment: CostEnvironment,
    body: unknown,
    headers: Record<string, string>,
  ) =>
    api.putWithHeaders<CostSubjectView>(
      `${costResource(productId, environment)}/cost-subject`,
      body,
      headers,
    ),
  putQuota: (
    productId: string,
    environment: CostEnvironment,
    metric: string,
    body: unknown,
    headers: Record<string, string>,
  ) =>
    api.putWithHeaders<CostQuotaView>(
      `${costResource(productId, environment)}/quotas/${encodeURIComponent(metric)}`,
      body,
      headers,
    ),
  createAccount: (body: unknown, headers: Record<string, string>) =>
    api.postWithHeaders<CostAccountView>(
      "/api/operations/cost-accounts",
      body,
      headers,
    ),
};
