/**
 * Explicit inventory maintenance authority independent of execution and employees.
 * @package @vxture/service-iam
 * @layer Domain
 * @category repository
 * @author AI-Generated
 * @date 2026-11-30
 */
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { OperationsError } from "./product-operations.service";

// ============================================================================
// Configuration is product/environment scoped; client bindings remain live.
// ============================================================================
export class InventoryProfileRepository {
  constructor(private readonly pool: Pool) {}
  async read(productId: string, environment: string) {
    const product = await this.pool.query(
      "SELECT 1 FROM product.products WHERE id=$1 AND layer IN ('L2','L3') AND deleted_at IS NULL",
      [productId],
    );
    if (!product.rowCount)
      throw new OperationsError("COST_SUBJECT_NOT_FOUND", 404);
    const result = await this.pool.query<{
      enabled: boolean;
      revision: string;
      metrics: string[];
    }>(
      "SELECT enabled,revision::text,metrics FROM admin.operations_metering_profiles WHERE product_id=$1 AND environment=$2",
      [productId, environment],
    );
    return (
      result.rows[0] ?? {
        enabled: false,
        revision: "0",
        metrics: ["storage.bytes"],
      }
    );
  }
  async authority(clientId: string) {
    const result = await this.pool.query<{
      product_id: string;
      environment: "stable" | "beta";
      cost_subject_id: string;
      revision: string;
    }>(
      `SELECT c.product_id,c.release_channel environment,s.id cost_subject_id,m.revision::text
   FROM appoidc.oidc_clients c JOIN product.products p ON p.id=c.product_id
   JOIN metering.cost_subjects s ON s.product_id=p.id AND s.environment=c.release_channel AND s.kind='product_operations'
   JOIN admin.operations_metering_profiles m ON m.product_id=p.id AND m.environment=c.release_channel AND m.enabled
   WHERE c.client_id=$1 AND c.status='active' AND c.realm='workforce' AND c.client_kind='product'
   AND c.token_endpoint_auth_method='client_secret_basic' AND c.release_channel IN ('stable','beta')
   AND p.layer IN ('L2','L3') AND p.status='active' AND p.deleted_at IS NULL`,
      [clientId],
    );
    if (!result.rows[0])
      throw new OperationsError("METERING_PROFILE_DISABLED", 403);
    return result.rows[0];
  }
  async save(
    actor: string,
    product: string,
    environment: string,
    enabled: boolean,
    condition: { revision: string; idempotencyKey: string },
  ) {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const resource = `inventory/${product}/${environment}`;
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        resource,
      ]);
      const digest = createHash("sha256")
        .update(JSON.stringify({ enabled, revision: condition.revision }))
        .digest("hex");
      const replay = await db.query<{
        request_hash: string;
        response: { enabled: boolean; revision: string; metrics: string[] };
      }>(
        "SELECT request_hash,response FROM admin.operations_execution_commands WHERE client_id=$1 AND actor_id=$2 AND command=$3 AND idempotency_key=$4",
        ["inventory", actor, resource, condition.idempotencyKey],
      );
      if (replay.rows[0]) {
        if (replay.rows[0].request_hash !== digest)
          throw new OperationsError("IDEMPOTENCY_CONFLICT", 409);
        await db.query("COMMIT");
        return replay.rows[0].response;
      }
      const previous = await db.query<{ revision: string }>(
        "SELECT revision::text FROM admin.operations_metering_profiles WHERE product_id=$1 AND environment=$2 FOR UPDATE",
        [product, environment],
      );
      if ((previous.rows[0]?.revision ?? "0") !== condition.revision)
        throw new OperationsError("REVISION_CONFLICT", 409);
      const result = await db.query<{
        enabled: boolean;
        revision: string;
        metrics: string[];
      }>(
        `INSERT INTO admin.operations_metering_profiles(product_id,environment,enabled,revision)
    VALUES($1,$2,$3,1) ON CONFLICT(product_id,environment) DO UPDATE SET enabled=EXCLUDED.enabled,revision=operations_metering_profiles.revision+1,updated_at=clock_timestamp()
    RETURNING enabled,revision::text,metrics`,
        [product, environment, enabled],
      );
      const value = result.rows[0]!;
      await db.query(
        "INSERT INTO admin.operations_execution_commands(client_id,actor_id,command,idempotency_key,request_hash,response) VALUES($1,$2,$3,$4,$5,$6)",
        [
          "inventory",
          actor,
          resource,
          condition.idempotencyKey,
          digest,
          JSON.stringify(value),
        ],
      );
      await db.query(
        "INSERT INTO admin.operations_execution_events(resource,revision,actor_id,reason,snapshot) VALUES($1,$2,$3,$4,$5)",
        [
          resource,
          value.revision,
          actor,
          enabled
            ? "Inventory maintenance enabled"
            : "Inventory maintenance revoked",
          JSON.stringify(value),
        ],
      );
      await db.query("COMMIT");
      return value;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  }
}
