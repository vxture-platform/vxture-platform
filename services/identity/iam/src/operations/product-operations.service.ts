/**
 * Transactional product operations admission; no implicit platform administrator.
 * @package @vxture/service-iam
 * @layer Domain
 * @category service
 * @author AI-Generated
 * @date 2026-11-29
 */
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type {
  OperationsActor,
  OperationsCommand,
  OperationsPreconditions,
  OperationsView,
  OperationsMember,
  OperationsRole,
} from "./product-operations.types";

// ============================================================================
// Errors and strict boundary validation
// ============================================================================
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REVISION = /^(0|[1-9][0-9]{0,18})$/;
export class OperationsError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly field?: string,
  ) {
    super(code);
  }
}
/** @param subject Workforce subject. @returns Bare employee UUID. @throws OperationsError Invalid subject. */
export function operationsEmployeeId(subject: unknown): string {
  if (
    typeof subject !== "string" ||
    !subject.startsWith("opr_") ||
    !UUID.test(subject.slice(4))
  )
    throw new OperationsError("OPERATIONS_SUBJECT_INVALID", 400, "subject");
  return subject.slice(4);
}
/** @param body Untrusted mutation. @param action Selected route operation. @returns Validated command. @throws OperationsError Invalid fields. */
export function parseOperationsCommand(
  body: unknown,
  action: OperationsCommand["action"],
): OperationsCommand {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new OperationsError("OPERATIONS_REQUEST_INVALID", 400);
  const input = body as Record<string, unknown>;
  const allowed: Record<OperationsCommand["action"], string[]> = {
    grant: ["subject", "role", "reason"],
    revoke: ["subject", "reason"],
    transfer: ["subject", "previous_owner_role", "reason"],
    recover: ["subject", "reason"],
    configure: ["enabled", "reason"],
  };
  if (
    Object.keys(input).some((key) => !allowed[action].includes(key)) ||
    typeof input.reason !== "string" ||
    !input.reason.trim() ||
    input.reason.trim().length > 500
  )
    throw new OperationsError("OPERATIONS_REQUEST_INVALID", 400);
  const command: OperationsCommand = { action, reason: input.reason.trim() };
  if (action !== "configure") {
    operationsEmployeeId(input.subject);
    command.subject = input.subject as string;
  }
  if (action === "grant") {
    if (input.role !== "owner" && input.role !== "member")
      throw new OperationsError("OPERATIONS_ROLE_INVALID", 400, "role");
    command.role = input.role;
  }
  if (action === "transfer") {
    if (
      input.previous_owner_role !== "member" &&
      input.previous_owner_role !== "revoked"
    )
      throw new OperationsError(
        "OPERATIONS_REQUEST_INVALID",
        400,
        "previous_owner_role",
      );
    command.previous_owner_role = input.previous_owner_role;
  }
  if (action === "configure") {
    if (typeof input.enabled !== "boolean")
      throw new OperationsError("OPERATIONS_REQUEST_INVALID", 400, "enabled");
    command.enabled = input.enabled;
  }
  return command;
}

// ============================================================================
// Live reads: product-wide across release channels, never a tenant entitlement
// ============================================================================
export class ProductOperationsService {
  constructor(private readonly pool: Pool) {}

  private async product(
    q: Pool | PoolClient,
    productId: string,
    active = false,
  ) {
    if (!UUID.test(productId))
      throw new OperationsError("OPERATIONS_PRODUCT_INVALID", 400);
    const r = await q.query(
      `SELECT id FROM product.products WHERE id=$1 AND layer IN ('L2','L3')
        AND deleted_at IS NULL AND ($2::boolean=false OR status='active')`,
      [productId, active],
    );
    if (!r.rowCount)
      throw new OperationsError("OPERATIONS_PRODUCT_NOT_FOUND", 404);
  }

  private async view(
    q: Pool | PoolClient,
    productId: string,
  ): Promise<OperationsView> {
    const state = await q.query<{ enabled: boolean; revision: string }>(
      "SELECT enabled,revision::text FROM admin.product_operations WHERE product_id=$1",
      [productId],
    );
    const members = await q.query<{
      operator_id: string;
      display_name: string;
      role: OperationsRole;
      effective: boolean;
    }>(
      `SELECT m.operator_id,NULLIF(btrim(a.display_name),'') AS display_name,m.role,
          (a.status='active' AND a.deleted_at IS NULL AND a.is_workforce_visible) AS effective
       FROM admin.product_operations_members m JOIN admin.operator_account a ON a.id=m.operator_id
       WHERE m.product_id=$1 AND m.revoked_at IS NULL ORDER BY m.operator_id`,
      [productId],
    );
    const items: OperationsMember[] = members.rows.map((row) => ({
      subject: `opr_${row.operator_id}`,
      display_name: row.display_name,
      role: row.role,
      effective: row.effective,
    }));
    const count = items.filter((m) => m.role === "owner" && m.effective).length;
    return {
      product_id: productId,
      enabled: state.rows[0]?.enabled ?? false,
      revision: state.rows[0]?.revision ?? "0",
      owner_count: count,
      owner_missing: count === 0,
      recommended_owner_count: 2,
      items,
    };
  }

  private async actor(
    q: Pool | PoolClient,
    productId: string,
    actor: OperationsActor,
    owner: boolean,
  ) {
    if (!UUID.test(actor.operatorId))
      throw new OperationsError("OPERATIONS_TOKEN_INVALID", 401);
    const r = await q.query<{ role: OperationsRole | null }>(
      `SELECT m.role FROM admin.operator_account a
       LEFT JOIN admin.product_operations_members m
         ON m.operator_id=a.id AND m.product_id=$2 AND m.revoked_at IS NULL
       WHERE a.id=$1 AND a.status='active' AND a.deleted_at IS NULL AND a.is_workforce_visible`,
      [actor.operatorId, productId],
    );
    if (!r.rowCount) throw new OperationsError("OPERATIONS_TOKEN_INVALID", 401);
    if (
      !actor.governance &&
      (!r.rows[0]?.role || (owner && r.rows[0].role !== "owner"))
    )
      throw new OperationsError("POLICY_DENIED", 403);
    return r.rows[0]?.role ?? null;
  }

  /** @param productId Registered product UUID. @param actor Authenticated workforce principal. @returns Current assignments. @throws OperationsError Missing admission. */
  async list(
    productId: string,
    actor: OperationsActor,
  ): Promise<OperationsView> {
    return this.snapshot(async (q) => {
      await this.product(q, productId);
      await this.actor(q, productId, actor, true);
      return this.view(q, productId);
    });
  }

  /** @param productId Bound product UUID. @param operatorId Live employee UUID. @returns Current operations decision. @throws OperationsError Invalid product or employee. */
  async access(productId: string, operatorId: string) {
    return this.snapshot(async (q) => {
      await this.product(q, productId, true);
      // Check the employee even when no assignment exists, without granting governance.
      await this.actor(
        q,
        productId,
        { operatorId, console: "", governance: true },
        false,
      );
      const result = await q.query<{
        enabled: boolean;
        revision: string;
        role: OperationsRole | null;
        has_owner: boolean;
      }>(
        `SELECT coalesce(c.enabled,false) AS enabled,coalesce(c.revision,0)::text AS revision,m.role,
          EXISTS(SELECT 1 FROM admin.product_operations_members o
            JOIN admin.operator_account a ON a.id=o.operator_id
            WHERE o.product_id=p.id AND o.role='owner' AND o.revoked_at IS NULL
              AND a.status='active' AND a.deleted_at IS NULL AND a.is_workforce_visible) AS has_owner
         FROM product.products p LEFT JOIN admin.product_operations c ON c.product_id=p.id
         LEFT JOIN admin.product_operations_members m
           ON m.product_id=p.id AND m.operator_id=$2 AND m.revoked_at IS NULL
         WHERE p.id=$1`,
        [productId, operatorId],
      );
      const row = result.rows[0]!;
      const authorized = row.enabled && row.has_owner && row.role !== null;
      return {
        product_id: productId,
        subject: `opr_${operatorId}`,
        authorized,
        role: authorized ? row.role : null,
        revision: row.revision,
        owner_missing: !row.has_owner,
      };
    });
  }

  /** @param productId Bound product UUID. @param actor Current owner. @param fields Untrusted pagination. @returns A version-bound roster page. @throws OperationsError Invalid or stale cursor. */
  async membersPage(
    productId: string,
    actor: OperationsActor,
    fields: Record<string, unknown>,
  ) {
    const limit = fields.limit ?? 20;
    if (
      typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (fields.cursor !== undefined &&
        (typeof fields.cursor !== "string" ||
          !fields.cursor ||
          fields.cursor.length > 512))
    )
      throw new OperationsError("OPERATIONS_PAGE_INVALID", 400);
    const view = await this.list(productId, actor);
    let after = "";
    if (fields.cursor !== undefined) {
      let cursor: unknown;
      try {
        cursor = JSON.parse(
          Buffer.from(fields.cursor as string, "base64url").toString("utf8"),
        );
      } catch {
        throw new OperationsError("OPERATIONS_CURSOR_INVALID", 400);
      }
      if (
        !Array.isArray(cursor) ||
        cursor.length !== 3 ||
        cursor[0] !== productId ||
        typeof cursor[1] !== "string" ||
        typeof cursor[2] !== "string"
      )
        throw new OperationsError("OPERATIONS_CURSOR_INVALID", 400);
      operationsEmployeeId(cursor[2]);
      if (cursor[1] !== view.revision)
        throw new OperationsError("OPERATIONS_ROSTER_CHANGED", 409);
      after = cursor[2];
    }
    const available = view.items.filter((member) => member.subject > after);
    const items = available.slice(0, limit);
    const nextCursor =
      available.length > limit
        ? Buffer.from(
            JSON.stringify([productId, view.revision, items.at(-1)!.subject]),
          ).toString("base64url")
        : null;
    return { ...view, items, nextCursor };
  }

  /** @param term Exact employee username or workforce subject. @returns A single active employee without contact data. @throws OperationsError Invalid lookup. */
  async resolve(term: unknown) {
    if (typeof term !== "string" || !term.trim() || term.length > 128)
      throw new OperationsError("OPERATIONS_REQUEST_INVALID", 400);
    const r = await this.pool.query<{ id: string; display_name: string }>(
      `SELECT id,NULLIF(btrim(display_name),'') AS display_name FROM admin.operator_account
       WHERE (username=$1 OR 'opr_'||id::text=$1) AND status='active'
         AND deleted_at IS NULL AND is_workforce_visible LIMIT 1`,
      [term.trim()],
    );
    return {
      items: r.rows.map((row) => ({
        subject: `opr_${row.id}`,
        display_name: row.display_name,
      })),
    };
  }

  private async snapshot<T>(run: (q: PoolClient) => Promise<T>): Promise<T> {
    const q = await this.pool.connect();
    try {
      await q.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const result = await run(q);
      await q.query("COMMIT");
      return result;
    } catch (error) {
      await q.query("ROLLBACK");
      throw error;
    } finally {
      q.release();
    }
  }

  // ==========================================================================
  // Serialized mutations, optimistic versions, atomic handover and replay
  // ==========================================================================
  /** @param productId Product UUID. @param actor Trusted authenticated actor. @param command Validated mutation. @param preconditions Version and replay key. @returns Committed view. @throws OperationsError Conflict or denied mutation. */
  async mutate(
    productId: string,
    actor: OperationsActor,
    command: OperationsCommand,
    preconditions: OperationsPreconditions,
  ): Promise<OperationsView> {
    if (
      !REVISION.test(preconditions.revision) ||
      BigInt(preconditions.revision) > 9223372036854775807n ||
      !/^[\x21-\x7e]{1,128}$/.test(preconditions.idempotencyKey)
    )
      throw new OperationsError("OPERATIONS_PRECONDITION_REQUIRED", 428);
    command = parseOperationsCommand(
      Object.fromEntries(
        Object.entries(command).filter(([key]) => key !== "action"),
      ),
      command.action,
    );
    const hash = createHash("sha256")
      .update(JSON.stringify([command, preconditions.revision]))
      .digest("hex");
    const q = await this.pool.connect();
    try {
      await q.query("BEGIN");
      await this.product(q, productId);
      await q.query(
        "INSERT INTO admin.product_operations(product_id) VALUES($1) ON CONFLICT DO NOTHING",
        [productId],
      );
      await q.query(
        "SELECT product_id FROM admin.product_operations WHERE product_id=$1 FOR UPDATE",
        [productId],
      );
      // A retry may follow a successful self-transfer; validate the live employee first.
      await this.actor(q, productId, { ...actor, governance: true }, false);
      const before = await this.view(q, productId);
      const replay = await q.query<{
        request_hash: string;
        response: OperationsView;
      }>(
        "SELECT request_hash,response FROM admin.product_operations_commands WHERE product_id=$1 AND actor_id=$2 AND idempotency_key=$3",
        [productId, actor.operatorId, preconditions.idempotencyKey],
      );
      if (replay.rows[0]) {
        if (replay.rows[0].request_hash !== hash)
          throw new OperationsError("OPERATIONS_IDEMPOTENCY_CONFLICT", 409);
        await q.query("COMMIT");
        return replay.rows[0].response;
      }
      const role = await this.actor(q, productId, actor, true);
      if (before.revision !== preconditions.revision)
        throw new OperationsError("OPERATIONS_REVISION_CONFLICT", 412);
      const subject = command.subject
        ? operationsEmployeeId(command.subject)
        : null;
      if (command.action === "configure" && !actor.governance)
        throw new OperationsError("POLICY_DENIED", 403);
      if (
        command.action === "recover" &&
        (!actor.governance || !before.owner_missing)
      )
        throw new OperationsError("OPERATIONS_RECOVERY_DENIED", 409);
      if (
        command.action === "transfer" &&
        (role !== "owner" || subject === actor.operatorId)
      )
        throw new OperationsError("OPERATIONS_TRANSFER_INVALID", 409);
      if (subject && command.action !== "revoke") {
        const target = await q.query(
          `SELECT id FROM admin.operator_account WHERE id=$1 AND status='active'
          AND deleted_at IS NULL AND is_workforce_visible`,
          [subject],
        );
        if (!target.rowCount)
          throw new OperationsError("OPERATIONS_EMPLOYEE_NOT_ACTIVE", 400);
      }
      if (command.action === "configure") {
        if (command.enabled && before.owner_missing)
          throw new OperationsError("OPERATIONS_OWNER_REQUIRED", 409);
        await q.query(
          "UPDATE admin.product_operations SET enabled=$2 WHERE product_id=$1",
          [productId, command.enabled],
        );
      } else if (command.action === "revoke") {
        await q.query(
          "UPDATE admin.product_operations_members SET revoked_at=now(),updated_at=now() WHERE product_id=$1 AND operator_id=$2 AND revoked_at IS NULL",
          [productId, subject],
        );
      } else {
        await q.query(
          `INSERT INTO admin.product_operations_members(product_id,operator_id,role) VALUES($1,$2,$3)
          ON CONFLICT(product_id,operator_id) DO UPDATE SET role=EXCLUDED.role,revoked_at=NULL,updated_at=now()`,
          [
            productId,
            subject,
            command.action === "grant" ? command.role : "owner",
          ],
        );
        if (command.action === "transfer")
          await q.query(
            `UPDATE admin.product_operations_members SET role='member',revoked_at=CASE WHEN $3='revoked' THEN now() ELSE NULL END,
            updated_at=now() WHERE product_id=$1 AND operator_id=$2`,
            [productId, actor.operatorId, command.previous_owner_role],
          );
      }
      const changed = await this.view(q, productId);
      if (before.owner_count > 0 && changed.owner_missing)
        throw new OperationsError("OPERATIONS_LAST_OWNER", 409);
      await q.query(
        "UPDATE admin.product_operations SET revision=revision+1,updated_at=now() WHERE product_id=$1",
        [productId],
      );
      const after = await this.view(q, productId);
      await q.query(
        `INSERT INTO admin.product_operations_events(product_id,revision,actor_id,actor_console,action,subject_id,reason,data)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          productId,
          after.revision,
          actor.operatorId,
          actor.console,
          `operations.${command.action}`,
          subject,
          command.reason,
          JSON.stringify({ before, after }),
        ],
      );
      await this.audit(q, productId, actor, command, "success");
      await q.query(
        `INSERT INTO admin.product_operations_commands(product_id,actor_id,idempotency_key,request_hash,response)
        VALUES($1,$2,$3,$4,$5)`,
        [
          productId,
          actor.operatorId,
          preconditions.idempotencyKey,
          hash,
          JSON.stringify(after),
        ],
      );
      await q.query("COMMIT");
      return after;
    } catch (error) {
      await q.query("ROLLBACK");
      if (error instanceof OperationsError)
        await this.audit(q, productId, actor, command, "denied", error.code);
      throw error;
    } finally {
      q.release();
    }
  }

  private async audit(
    q: Pool | PoolClient,
    productId: string,
    actor: OperationsActor,
    command: OperationsCommand,
    result: string,
    code?: string,
  ) {
    await q.query(
      `INSERT INTO support.audit_logs(actor_type,actor_id,actor_console,action,result,resource_type,resource_id,error_code,after)
      VALUES('operator',$1,$2,$3,$4,'product_operations',$5,$6,$7)`,
      [
        actor.operatorId,
        actor.console,
        `operations.${command.action}`,
        result,
        productId,
        code ?? null,
        JSON.stringify({
          subject: command.subject ?? null,
          reason: command.reason,
        }),
      ],
    );
  }

  /** @param productId Bound product UUID. @param actor Authorized reader. @param after Revision waterline. @param limit Bounded page size. @returns Durable ordered invalidations; never permission grants. @throws OperationsError Invalid cursor or denied access. */
  async events(
    productId: string,
    actor: OperationsActor,
    after: string,
    limit = 100,
  ) {
    if (
      !REVISION.test(after) ||
      BigInt(after) > 9223372036854775807n ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new OperationsError("OPERATIONS_CURSOR_INVALID", 400);
    return this.snapshot(async (q) => {
      await this.product(q, productId);
      await this.actor(q, productId, actor, true);
      const result = await q.query(
        `SELECT id AS event_id,revision::text,action,occurred_at,
        CASE WHEN subject_id IS NULL THEN NULL ELSE 'opr_'||subject_id::text END AS subject
        FROM admin.product_operations_events WHERE product_id=$1 AND revision>$2
        ORDER BY revision LIMIT $3`,
        [productId, after, limit + 1],
      );
      const items = result.rows.slice(0, limit);
      return {
        items,
        nextCursor:
          result.rows.length > limit ? String(items.at(-1)?.revision) : null,
      };
    });
  }
}
