/**
 * Immutable independently reviewed supplier evidence for operations costs.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category repository
 * @author AI-Generated
 * @date 2026-11-30
 */
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { OperationsCostError } from "../service/operations-cost.validation";

export interface OperationsEvidenceInput {
  receipt_ref: string;
  reservation_id: string;
  billing_status: "charged" | "not_charged";
  currency: string;
  amount: string;
  provider_request_id: string;
  source_uri: string;
  source_sha256: string;
  reason: string;
}

// ============================================================================
// Reviewer identity comes from the governance session, never the submitted body.
// ============================================================================
export class OperationsEvidenceRepository {
  constructor(private readonly pool: Pool) {}
  async verify(
    actor: string,
    productId: string,
    environment: string,
    input: OperationsEvidenceInput,
  ) {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `evidence/${input.receipt_ref}`,
      ]);
      const digest = createHash("sha256")
        .update(JSON.stringify({ actor, productId, environment, input }))
        .digest("hex");
      const old = await db.query<{ request_hash: string; response: unknown }>(
        "SELECT request_hash,response FROM metering.operations_evidence_reviews WHERE receipt_ref=$1",
        [input.receipt_ref],
      );
      if (old.rows[0]) {
        if (old.rows[0].request_hash !== digest)
          throw new OperationsCostError("OPS_FACT_CONFLICT", 409);
        await db.query("COMMIT");
        return old.rows[0].response;
      }
      // Scope and raw facts are immutable. Reporter posting owns settlement locks;
      // evidence review must not require UPDATE authority on execution facts.
      const attempt = await db.query<{
        reporter: string;
        provider_request_id: string | null;
      }>(
        `SELECT a.reporter,f.fact->>'provider_request_id' provider_request_id FROM metering.operations_attempts a
         JOIN metering.operations_executions e ON e.id=a.execution_id JOIN metering.cost_subjects c ON c.id=e.subject_id
         JOIN metering.operations_attempt_facts f ON f.attempt_id=a.id
         WHERE a.id=$1 AND c.product_id=$2 AND c.environment=$3 AND a.state IN ('unknown','settled')`,
        [input.reservation_id, productId, environment],
      );
      const row = attempt.rows[0];
      if (!row) throw new OperationsCostError("OPS_RESOURCE_NOT_FOUND", 404);
      if (row.provider_request_id !== input.provider_request_id)
        throw new OperationsCostError("OPS_FACT_CONFLICT", 409);
      await db.query(
        `INSERT INTO metering.operations_cost_evidence(receipt_ref,reporter,attempt_id,billing_status,currency,amount,verified_by)
        VALUES($1,$2,$3,$4,$5,$6::numeric,$7)`,
        [
          input.receipt_ref,
          row.reporter,
          input.reservation_id,
          input.billing_status,
          input.currency,
          input.amount,
          actor,
        ],
      );
      const response = {
        receipt_ref: input.receipt_ref,
        reservation_id: input.reservation_id,
        reporter: row.reporter,
        verified: true,
      };
      await db.query(
        `INSERT INTO metering.operations_evidence_reviews(receipt_ref,source_uri,source_sha256,provider_request_id,reason,request_hash,response)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [
          input.receipt_ref,
          input.source_uri,
          input.source_sha256,
          input.provider_request_id,
          input.reason,
          digest,
          JSON.stringify(response),
        ],
      );
      await db.query("COMMIT");
      return response;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  }
}
