/**
 * Explicit product operations execution authority contracts.
 * @package @vxture/service-iam
 * @layer Domain
 * @category types
 * @author AI-Generated
 * @date 2026-11-30
 */
export interface OperationsExecutionContext {
  clientId: string;
  productId: string;
  productCode: string;
  environment: "stable" | "beta";
  operationsRevision: string;
  audiences: string[];
}
export interface OperationsEmployee {
  operatorId: string;
  sessionId: string;
}
export interface OperationsTaskGrant {
  id: string;
  kind: "employee_delegated" | "product_service";
  task_id: string | null;
  task_type: string;
  audiences: string[];
  expires_at: string;
  revoked: boolean;
  revision: string;
}
export interface OperationsGrantInput {
  kind: OperationsTaskGrant["kind"];
  task_id: string | null;
  task_type: string;
  audiences: string[];
  expires_at: string;
  reason: string;
}
export interface OperationsExecution {
  id: string;
  authz_ref: string;
  subject_id: string;
  client_id: string;
  actor_kind: "employee" | "employee_delegated" | "product_service";
  employee_id: string | null;
  session_id: string | null;
  task_grant_id: string | null;
  task_id: string;
  run_id: string;
  call_id: string;
  audience: string;
  request_hash: string;
  expires_at: Date;
}

export interface OperationsProfileView {
  client_id: string | null;
  environment: string;
  enabled: boolean;
  audiences: string[];
  revision: string;
  providers: { audience: string; enabled: boolean }[];
}
