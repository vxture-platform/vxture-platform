/**
 * Governance validation for explicit product operations execution profiles.
 * @package @vxture/service-iam
 * @layer Domain
 * @category service
 * @author AI-Generated
 * @date 2026-11-30
 */
import type { Pool } from "pg";
import { OperationsError } from "./product-operations.service";
import { OperationsProfileRepository } from "./operations-profile.repository";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export class OperationsProfileService {
  private readonly repository: OperationsProfileRepository;
  constructor(pool: Pool) {
    this.repository = new OperationsProfileRepository(pool);
  }
  private scope(productId: string, environment: string) {
    if (!uuid.test(productId) || !["stable", "beta"].includes(environment))
      throw new OperationsError("OPS_REQUEST_INVALID", 400);
  }
  /** @param productId Product UUID. @param environment Stable/beta. @returns Explicit configuration without implied access. @throws OperationsError */
  read(productId: string, environment: string) {
    this.scope(productId, environment);
    return this.repository.view(productId, environment);
  }
  /** @param productId Product UUID. @param environment Stable/beta. @param cursor Last grant UUID. @returns Bounded governance view. */
  taskGrants(productId: string, environment: string, cursor?: string) {
    this.scope(productId, environment);
    if (cursor !== undefined && !uuid.test(cursor))
      throw new OperationsError("OPS_REQUEST_INVALID", 400);
    return this.repository.taskGrants(productId, environment, cursor ?? null);
  }
  /** @param actorId Explicit governance actor. @param productId Product scope. @param environment Stable/beta. @param id Grant UUID. @param value Revocation reason. @param condition CAS/replay guard. @returns Audited revocation without product admission. */
  revokeTask(
    actorId: string,
    productId: string,
    environment: string,
    id: string,
    value: unknown,
    condition: { revision: string; idempotencyKey: string },
  ) {
    this.scope(productId, environment);
    if (
      !uuid.test(actorId) ||
      !uuid.test(id) ||
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      Object.keys(value).join() !== "reason"
    )
      throw new OperationsError("OPS_REQUEST_INVALID", 400);
    const reason = (value as { reason: unknown }).reason;
    if (typeof reason !== "string" || !reason.trim() || reason.length > 500)
      throw new OperationsError("OPS_REQUEST_INVALID", 400);
    if (
      !/^[1-9][0-9]{0,18}$/.test(condition.revision) ||
      !/^[\x21-\x7e]{1,128}$/.test(condition.idempotencyKey)
    )
      throw new OperationsError("OPS_PRECONDITION_REQUIRED", 428);
    return this.repository.revokeTask(
      actorId,
      productId,
      environment,
      id,
      reason.trim(),
      condition,
    );
  }
  /** @param actorId Governance employee. @param productId Product UUID. @param environment Stable/beta. @param value Full profile command. @param condition CAS/idempotency. @param durableEnabled Deployment prerequisite. @returns Audited profile. @throws OperationsError */
  async save(
    actorId: string,
    productId: string,
    environment: string,
    value: unknown,
    condition: { revision: string; idempotencyKey: string },
    durableEnabled: boolean,
  ) {
    this.scope(productId, environment);
    if (
      !uuid.test(actorId) ||
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    )
      throw new OperationsError("OPS_REQUEST_INVALID", 400);
    const b = value as Record<string, unknown>;
    if (
      Object.keys(b).length !== 3 ||
      typeof b.enabled !== "boolean" ||
      !Array.isArray(b.audiences) ||
      b.audiences.some(
        (a) => typeof a !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(a),
      ) ||
      new Set(b.audiences).size !== b.audiences.length ||
      typeof b.reason !== "string" ||
      !b.reason.trim() ||
      b.reason.length > 500 ||
      (b.enabled && !b.audiences.length)
    )
      throw new OperationsError("OPS_REQUEST_INVALID", 400);
    if (
      !/^(0|[1-9][0-9]{0,18})$/.test(condition.revision) ||
      !/^[\x21-\x7e]{1,128}$/.test(condition.idempotencyKey)
    )
      throw new OperationsError("OPS_PRECONDITION_REQUIRED", 428);
    if (b.enabled && !durableEnabled)
      throw new OperationsError("OPS_DURABLE_SESSION_REQUIRED", 409);
    return this.repository.save(
      actorId,
      productId,
      environment,
      {
        enabled: b.enabled,
        audiences: ([...b.audiences] as string[]).sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        ),
        reason: b.reason,
      },
      condition,
    );
  }
}
