/**
 * Persistence boundary for explicit task and execution authority.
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
  OperationsEmployee,
  OperationsExecution,
  OperationsExecutionContext,
  OperationsGrantInput,
  OperationsTaskGrant,
} from "./operations-execution.types";

interface GrantRow {
  id: string;
  client_id: string;
  kind: OperationsTaskGrant["kind"];
  employee_id: string | null;
  session_id: string | null;
  task_id: string | null;
  task_type: string;
  audiences: string[];
  expires_at: Date;
  revoked_at: Date | null;
  revision: string;
}
const grantView = (g: GrantRow): OperationsTaskGrant => ({
  id: g.id,
  kind: g.kind,
  task_id: g.task_id,
  task_type: g.task_type,
  audiences: g.audiences,
  expires_at: g.expires_at.toISOString(),
  revoked: g.revoked_at !== null,
  revision: g.revision,
});

// ============================================================================
// Authenticated client identity is the only source of product/environment scope.
// ============================================================================
export class OperationsExecutionRepository {
  constructor(private readonly pool: Pool) {}
  async transaction<T>(
    resource: string,
    action: (db: PoolClient) => Promise<T>,
  ): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        resource,
      ]);
      const result = await action(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  }
  async context(
    clientId: string,
    db: Pool | PoolClient = this.pool,
  ): Promise<OperationsExecutionContext> {
    const result = await db.query<{
      product_id: string;
      product_code: string;
      release_channel: "stable" | "beta";
      revision: string;
      audiences: string[];
    }>(
      `SELECT p.id product_id,p.product_code,c.release_channel,o.revision::text,
      ARRAY(SELECT y.audience FROM admin.operations_provider_profiles y JOIN appoidc.oidc_clients provider
        ON provider.client_id=y.audience AND provider.status='active' AND provider.client_kind='platform'
        WHERE y.enabled AND y.profile='cost-subject-v1' ORDER BY y.audience) audiences
      FROM appoidc.oidc_clients c JOIN product.products p ON p.id=c.product_id
      JOIN admin.product_operations o ON o.product_id=p.id
      JOIN admin.operations_execution_profiles x ON x.client_id=c.client_id
      WHERE c.client_id=$1 AND c.status='active' AND c.client_kind='product' AND c.realm='workforce'
      AND c.token_endpoint_auth_method='client_secret_basic' AND c.release_channel IN ('stable','beta')
      AND p.layer IN ('L2','L3') AND p.status='active' AND p.deleted_at IS NULL AND o.enabled AND x.enabled
      AND EXISTS(SELECT 1 FROM admin.product_operations_members m JOIN admin.operator_account a ON a.id=m.operator_id
        WHERE m.product_id=p.id AND m.role='owner' AND m.revoked_at IS NULL AND a.status='active' AND a.deleted_at IS NULL AND a.is_workforce_visible)
      FOR SHARE OF c,p,o`,
      [clientId],
    );
    const row = result.rows[0];
    if (!row) throw new OperationsError("OPS_EXECUTION_REVOKED", 403);
    return {
      clientId,
      productId: row.product_id,
      productCode: row.product_code,
      environment: row.release_channel,
      operationsRevision: row.revision,
      audiences: row.audiences,
    };
  }
  async employeeRole(
    db: PoolClient,
    context: OperationsExecutionContext,
    employee: OperationsEmployee,
  ): Promise<"owner" | "member"> {
    const result = await db.query<{ role: "owner" | "member" }>(
      `SELECT m.role FROM admin.product_operations_members m JOIN admin.operator_account a ON a.id=m.operator_id
      WHERE m.product_id=$1 AND m.operator_id=$2 AND m.revoked_at IS NULL AND a.status='active' AND a.deleted_at IS NULL AND a.is_workforce_visible FOR SHARE OF m,a`,
      [context.productId, employee.operatorId],
    );
    if (!result.rows[0])
      throw new OperationsError("OPS_EXECUTION_REVOKED", 403);
    return result.rows[0].role;
  }
  async provider(db: PoolClient, audience: string): Promise<void> {
    const r = await db.query(
      "SELECT p.audience FROM admin.operations_provider_profiles p JOIN appoidc.oidc_clients c ON c.client_id=p.audience WHERE p.audience=$1 AND p.enabled AND p.profile='cost-subject-v1' AND c.status='active' AND c.client_kind='platform'",
      [audience],
    );
    if (!r.rowCount) throw new OperationsError("OPS_PROVIDER_UNAVAILABLE", 403);
  }
  async readySubject(
    db: PoolClient,
    context: OperationsExecutionContext,
  ): Promise<string> {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `subject/${context.productId}/${context.environment}`,
    ]);
    const r = await db.query<{ id: string }>(
      `SELECT c.id FROM metering.cost_subjects c
      WHERE c.product_id=$1 AND c.environment=$2 AND c.kind='product_operations' AND c.enabled
      AND EXISTS(SELECT 1 FROM metering.cost_subject_account_bindings b JOIN metering.cost_accounts a ON a.id=b.account_id
        WHERE b.subject_id=c.id AND a.enabled AND b.effective_from<=now() AND (b.effective_to IS NULL OR b.effective_to>now()))
      `,
      [context.productId, context.environment],
    );
    if (!r.rows[0]) throw new OperationsError("OPS_SUBJECT_NOT_READY", 409);
    return r.rows[0].id;
  }
  async grant(db: PoolClient, id: string, clientId: string): Promise<GrantRow> {
    const r = await db.query<GrantRow>(
      "SELECT *,revision::text FROM admin.operations_task_grants WHERE id=$1 AND client_id=$2 FOR SHARE",
      [id, clientId],
    );
    if (!r.rows[0]) throw new OperationsError("OPS_RESOURCE_NOT_FOUND", 404);
    return r.rows[0];
  }
  async taskBelongsToGrant(
    db: PoolClient,
    grantId: string,
    taskId: string,
  ): Promise<boolean> {
    return !!(
      await db.query(
        "SELECT 1 FROM metering.operations_executions WHERE task_grant_id=$1 AND task_id=$2 LIMIT 1",
        [grantId, taskId],
      )
    ).rowCount;
  }
  async insertGrant(
    db: PoolClient,
    context: OperationsExecutionContext,
    employee: OperationsEmployee,
    input: OperationsGrantInput,
  ): Promise<OperationsTaskGrant> {
    const r = await db.query<GrantRow>(
      `INSERT INTO admin.operations_task_grants(product_id,client_id,environment,kind,employee_id,session_id,created_by,task_id,task_type,audiences,expires_at,reason)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *,revision::text`,
      [
        context.productId,
        context.clientId,
        context.environment,
        input.kind,
        input.kind === "employee_delegated" ? employee.operatorId : null,
        input.kind === "employee_delegated" ? employee.sessionId : null,
        employee.operatorId,
        input.task_id,
        input.task_type,
        input.audiences,
        input.expires_at,
        input.reason,
      ],
    );
    return grantView(r.rows[0]!);
  }
  async revoke(db: PoolClient, id: string): Promise<OperationsTaskGrant> {
    const r = await db.query<GrantRow>(
      "UPDATE admin.operations_task_grants SET revoked_at=clock_timestamp(),revision=revision+1 WHERE id=$1 RETURNING *,revision::text",
      [id],
    );
    return grantView(r.rows[0]!);
  }
  viewGrant(row: GrantRow): OperationsTaskGrant {
    return grantView(row);
  }
  async replay<T>(
    db: PoolClient,
    clientId: string,
    actorId: string,
    command: string,
    key: string,
    hash: string,
  ): Promise<T | null> {
    const r = await db.query<{ request_hash: string; response: T }>(
      "SELECT request_hash,response FROM admin.operations_execution_commands WHERE client_id=$1 AND actor_id=$2 AND command=$3 AND idempotency_key=$4",
      [clientId, actorId, command, key],
    );
    if (!r.rows[0]) return null;
    if (r.rows[0].request_hash !== hash)
      throw new OperationsError("OPS_IDEMPOTENCY_CONFLICT", 409);
    return r.rows[0].response;
  }
  async record(
    db: PoolClient,
    context: OperationsExecutionContext,
    actorId: string,
    command: string,
    key: string,
    hash: string,
    value: OperationsTaskGrant,
    reason: string,
  ): Promise<void> {
    await db.query(
      "INSERT INTO admin.operations_execution_commands(client_id,actor_id,command,idempotency_key,request_hash,response) VALUES($1,$2,$3,$4,$5,$6)",
      [context.clientId, actorId, command, key, hash, JSON.stringify(value)],
    );
    await db.query(
      "INSERT INTO admin.operations_execution_events(resource,revision,actor_id,reason,snapshot) VALUES($1,$2,$3,$4,$5)",
      [
        `grant/${value.id}`,
        value.revision,
        actorId,
        reason,
        JSON.stringify(value),
      ],
    );
  }

  // ==========================================================================
  // Calls pin an immutable authority snapshot; every issuance still checks live authority.
  // ==========================================================================
  async existingExecution(
    db: PoolClient,
    clientId: string,
    callId: string,
  ): Promise<OperationsExecution | null> {
    return (
      (
        await db.query<OperationsExecution>(
          "SELECT * FROM metering.operations_executions WHERE client_id=$1 AND call_id=$2",
          [clientId, callId],
        )
      ).rows[0] ?? null
    );
  }
  async execution(id: string): Promise<OperationsExecution | null> {
    return (
      (
        await this.pool.query<OperationsExecution>(
          "SELECT * FROM metering.operations_executions WHERE id=$1",
          [id],
        )
      ).rows[0] ?? null
    );
  }
  async insertExecution(
    db: PoolClient,
    context: OperationsExecutionContext,
    subjectId: string,
    employee: OperationsEmployee | null,
    grant: GrantRow | null,
    input: { taskId: string; runId: string; callId: string; audience: string },
    hash: string,
  ): Promise<OperationsExecution> {
    const r = await db.query<OperationsExecution>(
      `INSERT INTO metering.operations_executions(client_id,subject_id,actor_kind,employee_id,session_id,task_grant_id,task_id,run_id,call_id,audience,request_hash,authorization_snapshot,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,LEAST(now()+interval '5 minutes',COALESCE($13::timestamptz,now()+interval '5 minutes'))) RETURNING *`,
      [
        context.clientId,
        subjectId,
        grant?.kind ?? "employee",
        employee?.operatorId ?? grant?.employee_id ?? null,
        employee?.sessionId ?? grant?.session_id ?? null,
        grant?.id ?? null,
        input.taskId,
        input.runId,
        input.callId,
        input.audience,
        hash,
        JSON.stringify({
          operations_revision: context.operationsRevision,
          grant_revision: grant?.revision ?? null,
        }),
        grant?.expires_at ?? null,
      ],
    );
    return r.rows[0]!;
  }
  hash(value: unknown): string {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
  }
}
