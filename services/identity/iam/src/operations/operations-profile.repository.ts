/**
 * Explicit operations execution profile governance persistence.
 * @package @vxture/service-iam
 * @layer Domain
 * @category repository
 * @author AI-Generated
 * @date 2026-11-30
 */
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { OperationsError } from "./product-operations.service";

import type {
  OperationsProfileView,
  OperationsTaskGrant,
} from "./operations-execution.types";

// ============================================================================
// Profiles never infer employee membership or enable a provider implicitly.
// ============================================================================
export class OperationsProfileRepository {
  constructor(private readonly pool: Pool) {}
  async taskGrants(
    productId: string,
    environment: string,
    after: string | null,
  ) {
    await this.view(productId, environment);
    const result = await this.pool.query<
      Omit<OperationsTaskGrant, "expires_at"> & { expires_at: Date }
    >(
      `SELECT id,kind,task_id,task_type,audiences,expires_at,revoked_at IS NOT NULL revoked,revision::text
       FROM admin.operations_task_grants WHERE product_id=$1 AND environment=$2 AND ($3::uuid IS NULL OR id>$3)
       ORDER BY id LIMIT 51`,
      [productId, environment, after],
    );
    const rows = result.rows.slice(0, 50);
    return {
      items: rows.map((row) => ({
        ...row,
        expires_at: row.expires_at.toISOString(),
      })),
      nextCursor: result.rows.length > 50 ? rows.at(-1)!.id : null,
    };
  }
  async revokeTask(
    actorId: string,
    productId: string,
    environment: string,
    id: string,
    reason: string,
    condition: { revision: string; idempotencyKey: string },
  ) {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const selected = await db.query<{ client_id: string }>(
        "SELECT client_id FROM admin.operations_task_grants WHERE id=$1 AND product_id=$2 AND environment=$3",
        [id, productId, environment],
      );
      const client = selected.rows[0]?.client_id;
      if (!client) throw new OperationsError("OPS_RESOURCE_NOT_FOUND", 404);
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `authority/${client}`,
      ]);
      const command = `grant/${id}/governance-revoke`;
      const digest = createHash("sha256")
        .update(JSON.stringify({ reason, revision: condition.revision }))
        .digest("hex");
      const replay = await db.query<{
        request_hash: string;
        response: OperationsTaskGrant;
      }>(
        "SELECT request_hash,response FROM admin.operations_execution_commands WHERE client_id=$1 AND actor_id=$2 AND command=$3 AND idempotency_key=$4",
        [client, actorId, command, condition.idempotencyKey],
      );
      if (replay.rows[0]) {
        if (replay.rows[0].request_hash !== digest)
          throw new OperationsError("OPS_IDEMPOTENCY_CONFLICT", 409);
        await db.query("COMMIT");
        return replay.rows[0].response;
      }
      const current = await db.query<{
        revision: string;
        revoked_at: Date | null;
      }>(
        "SELECT revision::text,revoked_at FROM admin.operations_task_grants WHERE id=$1 FOR UPDATE",
        [id],
      );
      if (current.rows[0]?.revision !== condition.revision)
        throw new OperationsError("OPS_REVISION_MISMATCH", 412);
      if (current.rows[0].revoked_at)
        throw new OperationsError("OPS_RESOURCE_FINAL", 409);
      const result = await db.query<
        Omit<OperationsTaskGrant, "expires_at"> & { expires_at: Date }
      >(
        `UPDATE admin.operations_task_grants SET revoked_at=clock_timestamp(),revision=revision+1 WHERE id=$1
         RETURNING id,kind,task_id,task_type,audiences,expires_at,true revoked,revision::text`,
        [id],
      );
      const value = {
        ...result.rows[0]!,
        expires_at: result.rows[0]!.expires_at.toISOString(),
      };
      await db.query(
        "INSERT INTO admin.operations_execution_commands(client_id,actor_id,command,idempotency_key,request_hash,response) VALUES($1,$2,$3,$4,$5,$6)",
        [
          client,
          actorId,
          command,
          condition.idempotencyKey,
          digest,
          JSON.stringify(value),
        ],
      );
      await db.query(
        "INSERT INTO admin.operations_execution_events(resource,revision,actor_id,reason,snapshot) VALUES($1,$2,$3,$4,$5)",
        [`grant/${id}`, value.revision, actorId, reason, JSON.stringify(value)],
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
  async view(
    productId: string,
    environment: string,
    db: Pool | PoolClient = this.pool,
  ): Promise<OperationsProfileView> {
    if (
      !(
        await db.query(
          "SELECT id FROM product.products WHERE id=$1 AND layer IN ('L2','L3') AND deleted_at IS NULL",
          [productId],
        )
      ).rowCount
    )
      throw new OperationsError("OPS_RESOURCE_NOT_FOUND", 404);
    const rows = await db.query<{
      client_id: string;
      enabled: boolean;
      audiences: string[];
      revision: string;
    }>(
      `SELECT c.client_id,COALESCE(x.enabled,false) enabled,
       ARRAY(SELECT y.audience FROM admin.operations_provider_profiles y JOIN appoidc.oidc_clients provider
         ON provider.client_id=y.audience AND provider.status='active' AND provider.client_kind='platform'
         WHERE y.enabled AND y.profile='cost-subject-v1' ORDER BY y.audience) audiences,COALESCE(x.revision,0)::text revision
       FROM appoidc.oidc_clients c LEFT JOIN admin.operations_execution_profiles x ON x.client_id=c.client_id
       WHERE c.product_id=$1 AND c.realm='workforce' AND c.client_kind='product' AND c.release_channel=$2`,
      [productId, environment],
    );
    if (rows.rows.length > 1)
      throw new OperationsError("OPS_PROFILE_AMBIGUOUS", 409);
    const providers = (
      await db.query<{
        audience: string;
        enabled: boolean;
      }>(`SELECT c.client_id audience,COALESCE(p.enabled,false) AND c.status='active' enabled
      FROM appoidc.oidc_clients c LEFT JOIN admin.operations_provider_profiles p ON p.audience=c.client_id AND p.profile='cost-subject-v1'
      WHERE p.audience IS NOT NULL AND c.client_kind='platform' ORDER BY c.client_id`)
    ).rows;
    return {
      ...(rows.rows[0] ?? {
        client_id: null,
        enabled: false,
        audiences: [],
        revision: "0",
      }),
      environment,
      providers,
    };
  }
  async save(
    actorId: string,
    productId: string,
    environment: string,
    input: { enabled: boolean; audiences: string[]; reason: string },
    condition: { revision: string; idempotencyKey: string },
  ) {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const initial = await this.view(productId, environment, db);
      if (!initial.client_id)
        throw new OperationsError("OPS_CLIENT_REQUIRED", 409);
      const client = initial.client_id,
        command = "profile/configure";
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `authority/${client}`,
      ]);
      const digest = createHash("sha256")
        .update(JSON.stringify({ input, revision: condition.revision }))
        .digest("hex");
      const previous = (
        await db.query<{
          request_hash: string;
          response: OperationsProfileView;
        }>(
          "SELECT request_hash,response FROM admin.operations_execution_commands WHERE client_id=$1 AND actor_id=$2 AND command=$3 AND idempotency_key=$4",
          [client, actorId, command, condition.idempotencyKey],
        )
      ).rows[0];
      if (previous) {
        if (previous.request_hash !== digest)
          throw new OperationsError("OPS_IDEMPOTENCY_CONFLICT", 409);
        await db.query("COMMIT");
        return previous.response;
      }
      const current = await this.view(productId, environment, db);
      if (current.revision !== condition.revision)
        throw new OperationsError("OPS_REVISION_MISMATCH", 412);
      if (input.enabled) {
        const ready = await db.query(
          `SELECT c.client_id FROM appoidc.oidc_clients c
          JOIN product.products p ON p.id=c.product_id JOIN admin.product_operations o ON o.product_id=p.id
          WHERE c.client_id=$1 AND c.status='active' AND c.token_endpoint_auth_method='client_secret_basic'
          AND p.status='active' AND o.enabled AND EXISTS(SELECT 1 FROM admin.product_operations_members m
            JOIN admin.operator_account a ON a.id=m.operator_id WHERE m.product_id=p.id AND m.role='owner'
            AND m.revoked_at IS NULL AND a.status='active' AND a.deleted_at IS NULL AND a.is_workforce_visible)
          FOR SHARE OF c,p,o`,
          [client],
        );
        if (
          !ready.rowCount ||
          input.audiences.length !== current.audiences.length ||
          input.audiences.some(
            (a) =>
              !current.providers.some((p) => p.audience === a && p.enabled),
          )
        )
          throw new OperationsError("OPS_PROFILE_NOT_READY", 409);
      }
      await db.query(
        `INSERT INTO admin.operations_execution_profiles(client_id,enabled,audiences) VALUES($1,$2,$3)
        ON CONFLICT(client_id) DO UPDATE SET enabled=EXCLUDED.enabled,audiences=EXCLUDED.audiences,
          revision=operations_execution_profiles.revision+1,updated_at=now()`,
        [client, input.enabled, input.audiences],
      );
      const result = await this.view(productId, environment, db);
      await db.query(
        "INSERT INTO admin.operations_execution_events(resource,revision,actor_id,reason,snapshot) VALUES($1,$2,$3,$4,$5)",
        [
          `profile/${client}`,
          result.revision,
          actorId,
          input.reason,
          JSON.stringify(result),
        ],
      );
      await db.query(
        "INSERT INTO admin.operations_execution_commands(client_id,actor_id,command,idempotency_key,request_hash,response) VALUES($1,$2,$3,$4,$5,$6)",
        [
          client,
          actorId,
          command,
          condition.idempotencyKey,
          digest,
          JSON.stringify(result),
        ],
      );
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  }
}
