/**
 * Explicit inventory maintenance authority independent of execution and employees.
 * @package @vxture/service-iam
 * @layer Domain
 * @category service
 * @author AI-Generated
 * @date 2026-11-30
 */
import type { Pool } from "pg";
import { OperationsError } from "./product-operations.service";
import { InventoryProfileRepository } from "./inventory-profile.repository";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// ============================================================================
// A profile only grants maintenance; it never creates employees or execution rights.
// ============================================================================
export class InventoryProfileService {
  private readonly repository: InventoryProfileRepository;
  constructor(pool: Pool) {
    this.repository = new InventoryProfileRepository(pool);
  }
  private scope(product: string, environment: string) {
    if (!uuid.test(product) || !["stable", "beta"].includes(environment))
      throw new OperationsError("INVALID_REQUEST", 400);
  }
  /** @param product Product UUID. @param environment Stable/beta. @returns Explicit maintenance profile. */
  read(product: string, environment: string) {
    this.scope(product, environment);
    return this.repository.read(product, environment);
  }
  /** @param client Authenticated confidential client. @returns Live maintenance authority. @throws OperationsError */
  authority(client: string) {
    return this.repository.authority(client);
  }
  /** @param actor Governance employee. @param product Product UUID. @param environment Stable/beta. @param body Exact configuration. @param condition CAS/replay preconditions. @returns Audited profile. @throws OperationsError */
  async save(
    actor: string,
    product: string,
    environment: string,
    body: unknown,
    condition: { revision: string; idempotencyKey: string },
  ) {
    this.scope(product, environment);
    if (
      !uuid.test(actor) ||
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    )
      throw new OperationsError("INVALID_REQUEST", 400);
    const b = body as Record<string, unknown>;
    if (
      Object.keys(b).length !== 2 ||
      typeof b.enabled !== "boolean" ||
      !Array.isArray(b.metrics) ||
      b.metrics.length !== 1 ||
      b.metrics[0] !== "storage.bytes"
    )
      throw new OperationsError("INVALID_REQUEST", 400);
    if (
      !/^(0|[1-9][0-9]{0,18})$/.test(condition.revision) ||
      BigInt(condition.revision) >= 9223372036854775807n ||
      !/^[\x21-\x7e]{1,128}$/.test(condition.idempotencyKey)
    )
      throw new OperationsError("INVALID_REQUEST", 400);
    await this.repository.read(product, environment);
    return this.repository.save(
      actor,
      product,
      environment,
      b.enabled,
      condition,
    );
  }
}
