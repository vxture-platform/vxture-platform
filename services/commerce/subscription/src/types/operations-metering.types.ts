/**
 * Provider attempts, exact measurements and immutable receipts.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category types
 * @author AI-Generated
 * @date 2026-11-30
 */
export interface OperationsExecutionIdentity {
  id: string;
  subjectId: string;
  clientId: string;
  audience: string;
  authzRef: string;
  productId: string;
  productCode: string;
  environment: "stable" | "beta";
}
export interface OperationsBound {
  metric: string;
  amount: string;
}
export interface OperationsBeginInput {
  call_id: string;
  attempt_index: number;
  capability_ref: string;
  bounds: OperationsBound[];
  estimate_version: string;
  provider_code?: string;
}
export interface OperationsMeasurement {
  metric: string;
  amount: string;
  unit: string;
}
export interface OperationsSettleInput {
  source_event_id: string;
  occurred_at: string;
  outcome: "succeeded" | "failed" | "cancelled";
  measurements: OperationsMeasurement[];
  provider_request_id: string | null;
  billing_status: "charged" | "not_charged" | "unknown";
  price_evidence_ref: string | null;
}
export interface OperationsAttemptReceipt {
  receipt_id: string;
  source_event_id: string | null;
  reservation_id: string;
  state: "held" | "dispatched" | "unknown" | "settled" | "released";
  fact_recorded: boolean;
  quota_status: "reserved" | "settled" | "released" | "pending" | "overage";
  cost_status: "pending" | "confirmed";
  replayed: boolean;
  revision: string;
}
export interface OperationsReservation {
  reservation_id: string;
  state: "held";
  period_id: string | null;
  revision: string;
  expires_at: string;
  account_binding_id: string;
  rate_version_ids: string[];
  items: { metric: string; authorized_max: string; reserved: string }[];
}
export type OperationsAuthorityCheck = (
  identity: OperationsExecutionIdentity,
) => Promise<void>;
