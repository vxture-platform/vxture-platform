/**
 * Product-scoped employee admission and mutation contracts.
 * @package @vxture/service-iam
 * @layer Domain
 * @category types
 * @author AI-Generated
 * @date 2026-11-29
 */
export type OperationsRole = "owner" | "member";
export interface OperationsActor {
  operatorId: string;
  console: string;
  /** Only the trusted Opera capability gate may set this flag. */
  governance: boolean;
}
export interface OperationsMember {
  subject: string;
  display_name: string | null;
  role: OperationsRole;
  effective: boolean;
}
export interface OperationsView {
  product_id: string;
  enabled: boolean;
  revision: string;
  owner_count: number;
  owner_missing: boolean;
  recommended_owner_count: number;
  items: OperationsMember[];
}
export interface OperationsCommand {
  action: "grant" | "revoke" | "transfer" | "recover" | "configure";
  subject?: string;
  role?: OperationsRole;
  previous_owner_role?: "member" | "revoked";
  enabled?: boolean;
  reason: string;
}
export interface OperationsPreconditions {
  revision: string;
  idempotencyKey: string;
}
