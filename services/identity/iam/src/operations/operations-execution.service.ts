/**
 * Live task authority and explicit operations execution admission.
 * @package @vxture/service-iam
 * @layer Domain
 * @category service
 * @author AI-Generated
 * @date 2026-11-30
 */
import type { Pool } from "pg";
import { OperationsError } from "./product-operations.service";
import { OperationsExecutionRepository } from "./operations-execution.repository";
import type {
  OperationsEmployee,
  OperationsExecution,
  OperationsGrantInput,
  OperationsTaskGrant,
} from "./operations-execution.types";

interface Preconditions {
  revision: string;
  idempotencyKey: string;
}
interface ExecuteInput {
  taskId: string;
  runId: string;
  callId: string;
  audience: string;
  taskGrantId?: string;
}
export type OperationsSessionCheck = (
  employee: OperationsEmployee,
  clientId: string,
) => Promise<void>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function invalid(field: string): never {
  throw new OperationsError("OPS_REQUEST_INVALID", 400, field);
}
function text(value: unknown, field: string, max = 128): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    return invalid(field);
  return value;
}
function identifier(value: unknown, field: string, max = 128): string {
  const result = text(value, field, max);
  if (!/^[\x21-\x7e]+$/.test(result)) return invalid(field);
  return result;
}
function uuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID.test(value)) return invalid(field);
  return value.toLowerCase();
}

// ============================================================================
// Session validity is checked by the IdP, never inferred from product membership.
// ============================================================================
export class OperationsExecutionService {
  private readonly repository: OperationsExecutionRepository;
  constructor(
    pool: Pool,
    private readonly checkSession: OperationsSessionCheck,
  ) {
    this.repository = new OperationsExecutionRepository(pool);
  }
  private precondition(p: Preconditions): void {
    if (!/^(0|[1-9][0-9]{0,18})$/.test(p.revision) || !p.idempotencyKey)
      throw new OperationsError("OPS_PRECONDITION_REQUIRED", 428);
    if (!/^[\x21-\x7e]{1,128}$/.test(p.idempotencyKey))
      invalid("Idempotency-Key");
  }
  private input(value: unknown): OperationsGrantInput {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return invalid("body");
    const b = value as Record<string, unknown>;
    const fields = [
      "kind",
      "task_id",
      "task_type",
      "audiences",
      "expires_at",
      "reason",
    ];
    if (
      Object.keys(b).length !== fields.length ||
      fields.some((k) => !Object.hasOwn(b, k))
    )
      return invalid("body");
    if (b.kind !== "employee_delegated" && b.kind !== "product_service")
      return invalid("kind");
    if (
      !Array.isArray(b.audiences) ||
      !b.audiences.length ||
      b.audiences.length > 32
    )
      return invalid("audiences");
    const audiences = b.audiences.map((a) => identifier(a, "audiences", 64));
    if (new Set(audiences).size !== audiences.length)
      return invalid("audiences");
    const expires = text(b.expires_at, "expires_at", 32),
      date = new Date(expires);
    const maxDays = b.kind === "employee_delegated" ? 1 : 30;
    if (
      !Number.isFinite(date.getTime()) ||
      !expires.endsWith("Z") ||
      date <= new Date() ||
      date.getTime() > Date.now() + maxDays * 86400000
    )
      return invalid("expires_at");
    const taskId = b.task_id === null ? null : identifier(b.task_id, "task_id");
    if (b.kind === "employee_delegated" && !taskId) return invalid("task_id");
    return {
      kind: b.kind,
      task_id: taskId,
      task_type: identifier(b.task_type, "task_type"),
      audiences,
      expires_at: date.toISOString(),
      reason: text(b.reason, "reason", 500),
    };
  }
  /** @param clientId Authenticated workforce client. @param employee Verified employee/session. @param value Full grant fields. @param p CAS and replay key. @returns Audited grant. @throws OperationsError */
  async createTaskGrant(
    clientId: string,
    employee: OperationsEmployee,
    value: unknown,
    p: Preconditions,
  ): Promise<OperationsTaskGrant> {
    this.precondition(p);
    const input = this.input(value);
    uuid(employee.operatorId, "employee");
    await this.checkSession(employee, clientId);
    return this.repository.transaction(`authority/${clientId}`, async (db) => {
      const context = await this.repository.context(clientId, db),
        role = await this.repository.employeeRole(db, context, employee);
      if (input.kind === "product_service" && role !== "owner")
        throw new OperationsError("OPS_POLICY_DENIED", 403);
      if (input.audiences.some((a) => !context.audiences.includes(a)))
        throw new OperationsError("OPS_POLICY_DENIED", 403);
      for (const audience of input.audiences)
        await this.repository.provider(db, audience);
      const command = "grant/create",
        hash = this.repository.hash({ input, revision: p.revision });
      const replay = await this.repository.replay<OperationsTaskGrant>(
        db,
        clientId,
        employee.operatorId,
        command,
        p.idempotencyKey,
        hash,
      );
      if (replay) return replay;
      if (context.operationsRevision !== p.revision)
        throw new OperationsError("OPS_REVISION_MISMATCH", 412);
      const result = await this.repository.insertGrant(
        db,
        context,
        employee,
        input,
      );
      await this.repository.record(
        db,
        context,
        employee.operatorId,
        command,
        p.idempotencyKey,
        hash,
        result,
        input.reason,
      );
      return result;
    });
  }
  /** @param clientId Verified client. @param employee Current employee/session. @param grantId Scoped grant. @returns Non-sensitive grant projection. @throws OperationsError */
  async readTaskGrant(
    clientId: string,
    employee: OperationsEmployee,
    grantId: string,
  ): Promise<OperationsTaskGrant> {
    uuid(grantId, "grant_id");
    await this.checkSession(employee, clientId);
    return this.repository.transaction(`authority/${clientId}`, async (db) => {
      const context = await this.repository.context(clientId, db),
        role = await this.repository.employeeRole(db, context, employee),
        grant = await this.repository.grant(db, grantId, clientId);
      if (role !== "owner" && grant.employee_id !== employee.operatorId)
        throw new OperationsError("OPS_RESOURCE_NOT_FOUND", 404);
      return this.repository.viewGrant(grant);
    });
  }
  /** @param clientId Verified client. @param employee Current employee/session. @param grantId Scoped grant. @param reason Audit reason. @param p CAS/replay headers. @returns Revoked grant. @throws OperationsError */
  async revokeTaskGrant(
    clientId: string,
    employee: OperationsEmployee,
    grantId: string,
    reason: string,
    p: Preconditions,
  ): Promise<OperationsTaskGrant> {
    uuid(grantId, "grant_id");
    text(reason, "reason", 500);
    this.precondition(p);
    await this.checkSession(employee, clientId);
    return this.repository.transaction(`authority/${clientId}`, async (db) => {
      const context = await this.repository.context(clientId, db),
        role = await this.repository.employeeRole(db, context, employee),
        grant = await this.repository.grant(db, grantId, clientId);
      if (role !== "owner" && grant.employee_id !== employee.operatorId)
        throw new OperationsError("OPS_RESOURCE_NOT_FOUND", 404);
      const command = `grant/${grantId}/revoke`,
        hash = this.repository.hash({ reason, revision: p.revision });
      const replay = await this.repository.replay<OperationsTaskGrant>(
        db,
        clientId,
        employee.operatorId,
        command,
        p.idempotencyKey,
        hash,
      );
      if (replay) return replay;
      if (grant.revision !== p.revision)
        throw new OperationsError("OPS_REVISION_MISMATCH", 412);
      const result = grant.revoked_at
        ? this.repository.viewGrant(grant)
        : await this.repository.revoke(db, grantId);
      if (grant.revoked_at) return result;
      await this.repository.record(
        db,
        context,
        employee.operatorId,
        command,
        p.idempotencyKey,
        hash,
        result,
        reason,
      );
      return result;
    });
  }

  // ==========================================================================
  // No arbitrary workspace, product or environment can enter this method.
  // ==========================================================================
  /** @param clientId Authenticated product client. @param employee Current employee or null. @param taskGrantId Explicit task credential or undefined. @param taskId Requested task filter. @returns Authoritative read scope without creating an execution. @throws OperationsError */
  async queryScope(
    clientId: string,
    employee: OperationsEmployee | null,
    taskGrantId: string | undefined,
    taskId: string | undefined,
    purpose: "records" | "context" = "records",
  ) {
    if (!!employee === !!taskGrantId) return invalid("subject_token");
    if (taskId !== undefined) identifier(taskId, "task_id");
    if (taskGrantId) uuid(taskGrantId, "task_grant_id");
    if (employee) await this.checkSession(employee, clientId);
    return this.repository.transaction(`authority/${clientId}`, async (db) => {
      const context = await this.repository.context(clientId, db);
      if (employee) {
        await this.repository.employeeRole(db, context, employee);
        return { ...context, ...(taskId ? { taskId } : {}) };
      }
      const grant = await this.repository.grant(db, taskGrantId!, clientId);
      if (grant.revoked_at || grant.expires_at <= new Date())
        throw new OperationsError("OPS_EXECUTION_REVOKED", 403);
      if (grant.kind === "employee_delegated") {
        const delegated = {
          operatorId: grant.employee_id!,
          sessionId: grant.session_id!,
        };
        await this.checkSession(delegated, clientId);
        await this.repository.employeeRole(db, context, delegated);
      }
      const ownTask = grant.task_id ?? taskId;
      if (purpose === "context") return { ...context };
      if (
        !ownTask ||
        (taskId !== undefined && ownTask !== taskId) ||
        (grant.task_id === null &&
          !(await this.repository.taskBelongsToGrant(db, grant.id, ownTask)))
      )
        throw new OperationsError("OPS_POLICY_DENIED", 403);
      return { ...context, taskId: ownTask };
    });
  }
  /** @param clientId Authenticated client. @param employee Employee or null for an explicit task grant. @param input Correlation and target. @returns Immutable execution binding. @throws OperationsError */
  async admit(
    clientId: string,
    employee: OperationsEmployee | null,
    input: ExecuteInput,
  ): Promise<{
    execution: OperationsExecution;
    productCode: string;
    productId: string;
    environment: "stable" | "beta";
  }> {
    identifier(input.taskId, "task_id");
    identifier(input.runId, "run_id");
    identifier(input.callId, "call_id");
    identifier(input.audience, "audience", 64);
    if (!!employee === !!input.taskGrantId) return invalid("subject_token");
    if (input.taskGrantId) uuid(input.taskGrantId, "task_grant_id");
    if (employee) await this.checkSession(employee, clientId);
    return this.repository.transaction(`authority/${clientId}`, async (db) => {
      const context = await this.repository.context(clientId, db);
      if (!context.audiences.includes(input.audience))
        throw new OperationsError("OPS_POLICY_DENIED", 403);
      await this.repository.provider(db, input.audience);
      if (employee) await this.repository.employeeRole(db, context, employee);
      const grant = input.taskGrantId
        ? await this.repository.grant(db, input.taskGrantId, clientId)
        : null;
      if (grant) {
        if (
          grant.revoked_at ||
          grant.expires_at <= new Date() ||
          !grant.audiences.includes(input.audience) ||
          (grant.task_id !== null && grant.task_id !== input.taskId)
        )
          throw new OperationsError("OPS_EXECUTION_REVOKED", 403);
        if (grant.kind === "employee_delegated") {
          const delegated = {
            operatorId: grant.employee_id!,
            sessionId: grant.session_id!,
          };
          await this.checkSession(delegated, clientId);
          await this.repository.employeeRole(db, context, delegated);
        }
      }
      const subject = await this.repository.readySubject(db, context);
      const hash = this.repository.hash({
        taskId: input.taskId,
        runId: input.runId,
        callId: input.callId,
        audience: input.audience,
        employee: employee?.operatorId ?? null,
        session: employee?.sessionId ?? null,
        grant: input.taskGrantId ?? null,
      });
      const previous = await this.repository.existingExecution(
        db,
        clientId,
        input.callId,
      );
      if (
        previous &&
        (previous.request_hash !== hash || previous.subject_id !== subject)
      )
        throw new OperationsError("OPS_IDEMPOTENCY_CONFLICT", 409);
      if (previous && previous.expires_at <= new Date())
        throw new OperationsError("OPS_EXECUTION_REVOKED", 403);
      const execution =
        previous ??
        (await this.repository.insertExecution(
          db,
          context,
          subject,
          employee,
          grant,
          input,
          hash,
        ));
      return {
        execution,
        productCode: context.productCode,
        productId: context.productId,
        environment: context.environment,
      };
    });
  }
  /** @param id Signed execution UUID. @returns Current authorization, never cached permission. @throws OperationsError */
  async revalidate(id: string): Promise<{
    execution: OperationsExecution;
    productCode: string;
    productId: string;
    environment: "stable" | "beta";
  }> {
    uuid(id, "execution_id");
    const execution = await this.repository.execution(id);
    if (!execution || execution.expires_at <= new Date())
      throw new OperationsError("OPS_EXECUTION_REVOKED", 403);
    const result = await this.admit(
      execution.client_id,
      execution.actor_kind === "employee"
        ? {
            operatorId: execution.employee_id!,
            sessionId: execution.session_id!,
          }
        : null,
      {
        taskId: execution.task_id,
        runId: execution.run_id,
        callId: execution.call_id,
        audience: execution.audience,
        ...(execution.task_grant_id
          ? { taskGrantId: execution.task_grant_id }
          : {}),
      },
    );
    return result;
  }
}
