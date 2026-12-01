/**
 * Operations cost configuration contracts; execution is introduced separately.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category types
 * @author AI-Generated
 * @date 2026-11-29
 */
export type OperationsEnvironment = "stable" | "beta";
export type OperationsPeriod = "none" | "day" | "month";
export interface CostAccount {
  id: string;
  account_type: "platform" | "partner";
  display_name: string;
  external_reference: string | null;
  enabled: boolean;
  revision: string;
}
export interface AccountBinding {
  id: string;
  account_id: string;
  effective_from: string;
  effective_to: string | null;
}
export interface OperationsCostSubject {
  id: string | null;
  product_id: string;
  environment: OperationsEnvironment;
  purpose: "product_operations";
  configured: boolean;
  enabled: boolean;
  ready: boolean;
  readiness_errors: string[];
  revision: string;
  account_binding: AccountBinding | null;
  pending_account_binding: AccountBinding | null;
  execution_available: boolean;
}
export interface QuotaConfiguration {
  revision: string;
  limit: string;
  period: OperationsPeriod;
  effective_from: string;
}
export interface OperationsQuota {
  quota_policy: "observe" | "hard";
  provider_audience: string | null;
  kind: "counter" | "gauge";
  value?: string | null;
  metric: string;
  unit: string | null;
  configured: boolean;
  revision: string;
  configuration: QuotaConfiguration | null;
  current: QuotaConfiguration | null;
  pending: QuotaConfiguration | null;
  metering_available: boolean;
  used?: string;
  reserved?: string;
  remaining?: string;
  overage?: string;
}
export interface CostPrecondition {
  revision: string;
  idempotencyKey: string;
}
export interface CostCommandResult<T> {
  status: number;
  value: T;
}
export interface AccountInput {
  account_type: "platform" | "partner";
  display_name: string;
  external_reference: string | null;
  reason: string;
}
export interface SubjectInput {
  enabled: boolean;
  account_id: string;
  account_effective_from: string;
  reason: string;
}
export interface QuotaInput {
  limit: string;
  period: OperationsPeriod;
  effective_from: string;
  reason: string;
}

// ============================================================================
// Quantity and money are independently sourced; unknown amounts remain null.
// ============================================================================
export interface OperationsCostGroup {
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
  product_id?: string;
  environment?: string;
}
