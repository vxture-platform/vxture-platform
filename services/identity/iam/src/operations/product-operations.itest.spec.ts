/**
 * Real PostgreSQL authorization, replay and employee lifecycle acceptance.
 * @package @vxture/service-iam
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-11-29
 */
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ProductOperationsService,
  parseOperationsCommand,
} from "./product-operations.service";
import type {
  OperationsActor,
  OperationsCommand,
} from "./product-operations.types";

// ============================================================================
// Dedicated disposable baseline only; never uses the application's DATABASE_URL.
// ============================================================================
const url = process.env.PRODUCT_OPERATIONS_TEST_URL;
describe.skipIf(!url)("product operations real PostgreSQL", () => {
  let pool: Pool, service: ProductOperationsService, product: string;
  let employees: string[], governance: OperationsActor;
  const actor = (id: string): OperationsActor => ({
    operatorId: id,
    console: "test-product",
    governance: false,
  });
  const sub = (id: string) => `opr_${id}`;
  async function command(
    input: OperationsCommand,
    who = governance,
    revision?: string,
    key = randomUUID(),
  ) {
    const current = await service.list(product, governance);
    return service.mutate(product, who, input, {
      revision: revision ?? current.revision,
      idempotencyKey: key,
    });
  }
  const grant = (id: string, role: "owner" | "member" = "owner") =>
    command({
      action: "grant",
      subject: sub(id),
      role,
      reason: "Acceptance assignment",
    });
  beforeAll(() => {
    const parsed = new URL(url!);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname))
      throw new Error("Acceptance requires an explicit loopback database");
    pool = new Pool({ connectionString: url, max: 8 });
    service = new ProductOperationsService(pool);
  });
  beforeEach(async () => {
    const role = randomUUID();
    employees = Array.from({ length: 4 }, () => randomUUID());
    await pool.query(
      `INSERT INTO admin.operator_role(id,role_code,role_name,role_name_key,created_by)
      VALUES($1,$2,'Acceptance employee','test.employee',$3)`,
      [role, `test-${role}`, employees[0]],
    );
    for (const [index, id] of employees.entries())
      await pool.query(
        `INSERT INTO admin.operator_account(id,role_id,username,display_name)
       VALUES($1,$2,$3,$4)`,
        [id, role, `employee-${id}`, `Employee ${index}`],
      );
    governance = {
      operatorId: employees[0]!,
      console: "opera",
      governance: true,
    };
    product = randomUUID();
    await pool.query(
      `INSERT INTO product.products(id,product_code,product_type,product_name,layer)
      VALUES($1,$2,'undefined','Acceptance product','L2')`,
      [product, `test-${product.slice(0, 8)}`],
    );
  });
  afterAll(async () => {
    await pool?.end();
  });

  // ==========================================================================
  // Admission and governance boundaries
  // ==========================================================================
  it("does not implicitly admit the platform governance actor", async () => {
    expect(await service.access(product, employees[0]!)).toMatchObject({
      authorized: false,
      role: null,
    });
    await expect(
      service.list(product, actor(employees[0]!)),
    ).rejects.toMatchObject({ status: 403 });
  });
  it("admits only explicitly assigned employees after an owner and enablement", async () => {
    await grant(employees[1]!);
    await grant(employees[2]!, "member");
    expect(await service.access(product, employees[2]!)).toMatchObject({
      authorized: false,
    });
    await command({
      action: "configure",
      enabled: true,
      reason: "Enable operations",
    });
    expect(await service.access(product, employees[2]!)).toMatchObject({
      authorized: true,
      role: "member",
    });
    await expect(
      service.list(product, actor(employees[2]!)),
    ).rejects.toMatchObject({ status: 403 });
    expect(await service.access(product, employees[0]!)).toMatchObject({
      authorized: false,
    });
  });
  it("requires an effective owner before enablement", async () => {
    await expect(
      command({ action: "configure", enabled: true, reason: "Enable" }),
    ).rejects.toMatchObject({ code: "OPERATIONS_OWNER_REQUIRED" });
  });
  it("does not let a product owner configure platform enablement", async () => {
    await grant(employees[1]!);
    await expect(
      command(
        { action: "configure", enabled: true, reason: "Enable" },
        actor(employees[1]!),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
  it("covers L3 through the same rules without tenant subscriptions", async () => {
    await pool.query("UPDATE product.products SET layer='L3' WHERE id=$1", [
      product,
    ]);
    await grant(employees[1]!);
    await command({ action: "configure", enabled: true, reason: "Enable L3" });
    expect(await service.access(product, employees[1]!)).toMatchObject({
      authorized: true,
      role: "owner",
    });
  });
  it("isolates assignments between products", async () => {
    await grant(employees[1]!);
    const other = randomUUID();
    await pool.query(
      `INSERT INTO product.products(id,product_code,product_type,product_name,layer)
      VALUES($1,$2,'undefined','Other product','L3')`,
      [other, `test-${other.slice(0, 8)}`],
    );
    expect(await service.access(other, employees[1]!)).toMatchObject({
      authorized: false,
    });
  });
  it("rejects customer subjects and inactive targets", async () => {
    expect(() =>
      parseOperationsCommand(
        { subject: `usr_${employees[1]}`, role: "owner", reason: "test" },
        "grant",
      ),
    ).toThrow();
    await pool.query(
      "UPDATE admin.operator_account SET status='disabled' WHERE id=$1",
      [employees[1]],
    );
    await expect(grant(employees[1]!)).rejects.toMatchObject({
      code: "OPERATIONS_EMPLOYEE_NOT_ACTIVE",
    });
  });

  // ==========================================================================
  // Serialization, replay, lifecycle and retained audit
  // ==========================================================================
  it("protects the final owner from revoke and demotion", async () => {
    await grant(employees[1]!);
    await expect(
      command({
        action: "revoke",
        subject: sub(employees[1]!),
        reason: "Remove",
      }),
    ).rejects.toMatchObject({ code: "OPERATIONS_LAST_OWNER" });
    await expect(grant(employees[1]!, "member")).rejects.toMatchObject({
      code: "OPERATIONS_LAST_OWNER",
    });
    expect((await service.list(product, governance)).owner_count).toBe(1);
  });
  it("serializes concurrent owner removals with one revision", async () => {
    await grant(employees[1]!);
    const before = await grant(employees[2]!);
    const results = await Promise.allSettled(
      [employees[1]!, employees[2]!].map((id) =>
        command(
          { action: "revoke", subject: sub(id), reason: "Concurrent removal" },
          governance,
          before.revision,
        ),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await service.list(product, governance)).owner_count).toBe(1);
  });
  it("atomically transfers ownership and retains the original actor", async () => {
    await grant(employees[1]!);
    const result = await command(
      {
        action: "transfer",
        subject: sub(employees[2]!),
        previous_owner_role: "revoked",
        reason: "Employee handover",
      },
      actor(employees[1]!),
    );
    expect(result.items.map((m) => m.subject)).toEqual([sub(employees[2]!)]);
    const audit = await pool.query(
      "SELECT actor_id,reason FROM admin.product_operations_events WHERE product_id=$1 AND action='operations.transfer'",
      [product],
    );
    expect(audit.rows[0]).toMatchObject({
      actor_id: employees[1],
      reason: "Employee handover",
    });
  });
  it("replays a committed write once and rejects key variants", async () => {
    const key = randomUUID(),
      input: OperationsCommand = {
        action: "grant",
        subject: sub(employees[1]!),
        role: "owner",
        reason: "Initial owner",
      };
    const first = await command(input, governance, "0", key);
    expect(await command(input, governance, "0", key)).toEqual(first);
    await expect(
      command({ ...input, role: "member" }, governance, "0", key),
    ).rejects.toMatchObject({ code: "OPERATIONS_IDEMPOTENCY_CONFLICT" });
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM admin.product_operations_events WHERE product_id=$1",
          [product],
        )
      ).rows[0].n,
    ).toBe(1);
  });
  it("disables the final owner centrally, denies members and supports recovery", async () => {
    await grant(employees[1]!);
    await grant(employees[2]!, "member");
    await command({ action: "configure", enabled: true, reason: "Enable" });
    await pool.query(
      "UPDATE admin.operator_account SET status='disabled' WHERE id=$1",
      [employees[1]],
    );
    expect((await service.list(product, governance)).owner_missing).toBe(true);
    expect(await service.access(product, employees[2]!)).toMatchObject({
      authorized: false,
      owner_missing: true,
    });
    await command({
      action: "recover",
      subject: sub(employees[3]!),
      reason: "Replace departed owner",
    });
    expect(await service.access(product, employees[2]!)).toMatchObject({
      authorized: true,
    });
    await pool.query(
      "UPDATE admin.operator_account SET status='active' WHERE id=$1",
      [employees[1]],
    );
    expect(await service.access(product, employees[1]!)).toMatchObject({
      authorized: false,
    });
  });
  it("retains revision-ordered events after a service restart", async () => {
    await grant(employees[1]!);
    await grant(employees[2]!);
    const restarted = new ProductOperationsService(pool);
    const page = await restarted.events(product, governance, "0", 1);
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBe("1");
    expect(
      (await restarted.events(product, governance, page.nextCursor!)).items,
    ).toHaveLength(1);
    await expect(
      pool.query(
        "DELETE FROM admin.product_operations_events WHERE product_id=$1",
        [product],
      ),
    ).rejects.toThrow("immutable");
  });
  it("replays a self-transfer after the actor lost owner access", async () => {
    await grant(employees[1]!);
    const current = await service.list(product, governance);
    const input = {
      action: "transfer",
      subject: sub(employees[2]!),
      previous_owner_role: "revoked",
      reason: "Handover retry",
    } as const;
    const key = randomUUID(),
      who = actor(employees[1]!);
    const first = await command(input, who, current.revision, key);
    expect(await command(input, who, current.revision, key)).toEqual(first);
  });
  it("binds roster pages to a product revision and rejects stale pagination", async () => {
    await grant(employees[1]!);
    await grant(employees[2]!, "member");
    const first = await service.membersPage(product, governance, { limit: 1 });
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    expect(
      (
        await service.membersPage(product, governance, {
          limit: 1,
          cursor: first.nextCursor,
        })
      ).items,
    ).toHaveLength(1);
    await grant(employees[3]!, "member");
    await expect(
      service.membersPage(product, governance, { cursor: first.nextCursor }),
    ).rejects.toMatchObject({ code: "OPERATIONS_ROSTER_CHANGED" });
    await expect(
      service.membersPage(product, governance, { limit: 101 }),
    ).rejects.toMatchObject({ status: 400 });
  });
  it("runs through restricted service roles and preserves disable authority", async () => {
    const serviceUrl = new URL(url!);
    serviceUrl.username = "svc_auth_bff";
    const identityPool = new Pool({
      connectionString: serviceUrl.toString(),
      max: 2,
    });
    const adminUrl = new URL(url!);
    adminUrl.username = "svc_admin_bff";
    const employeePool = new Pool({
      connectionString: adminUrl.toString(),
      max: 2,
    });
    try {
      const privileges = await pool.query<{ allowed: boolean }>(
        `SELECT has_table_privilege(r, 'admin.' || t, v) AS allowed
         FROM unnest(ARRAY['platform_svc','svc_auth_bff']) r,
              unnest(ARRAY['product_operations','product_operations_members']) t,
              unnest(ARRAY['DELETE','TRUNCATE']) v`,
      );
      expect(privileges.rows.every((row) => !row.allowed)).toBe(true);
      await expect(
        identityPool.query("DELETE FROM admin.product_operations_members"),
      ).rejects.toMatchObject({ code: "42501" });
      const restricted = new ProductOperationsService(identityPool);
      await restricted.mutate(
        product,
        governance,
        {
          action: "grant",
          subject: sub(employees[1]!),
          role: "owner",
          reason: "Restricted role acceptance",
        },
        { revision: "0", idempotencyKey: randomUUID() },
      );
      await expect(
        employeePool.query("SELECT * FROM admin.product_operations"),
      ).rejects.toThrow("permission denied");
      await employeePool.query(
        "UPDATE admin.operator_account SET status='disabled' WHERE id=$1",
        [employees[1]],
      );
      expect((await restricted.list(product, governance)).owner_missing).toBe(
        true,
      );
      await expect(
        identityPool.query(
          "UPDATE admin.product_operations_events SET reason='tamper'",
        ),
      ).rejects.toThrow("permission denied");
    } finally {
      await identityPool.end();
      await employeePool.end();
    }
  });
  it("keeps central disable free of a membership/configuration lock inversion", async () => {
    await grant(employees[1]!);
    const holder = await pool.connect();
    const label = "ops-disable-" + randomUUID();
    const disabling = new Pool({
      connectionString: url,
      application_name: label,
      max: 1,
    });
    let disable: Promise<unknown> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SET LOCAL statement_timeout='3000'");
      await holder.query(
        "SELECT product_id FROM admin.product_operations WHERE product_id=$1 FOR UPDATE",
        [product],
      );
      disable = disabling.query(
        "UPDATE admin.operator_account SET status='disabled' WHERE id=$1",
        [employees[1]],
      );
      const deadline = Date.now() + 3000;
      let waiting = false;
      while (Date.now() < deadline) {
        const r = await pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'",
          [label],
        );
        if (r.rowCount) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      // A personnel transaction can still acquire the member row while holding configuration.
      await holder.query(
        "UPDATE admin.product_operations_members SET updated_at=now() WHERE product_id=$1 AND operator_id=$2",
        [product, employees[1]],
      );
      await holder.query("COMMIT");
      await disable;
      expect((await service.list(product, governance)).owner_missing).toBe(
        true,
      );
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await disable;
      await disabling.end();
    }
  });
  it("rejects stale preconditions without updating an assignment", async () => {
    await grant(employees[1]!);
    await expect(
      command(
        {
          action: "grant",
          subject: sub(employees[2]!),
          role: "owner",
          reason: "Stale",
        },
        governance,
        "0",
      ),
    ).rejects.toMatchObject({ status: 412 });
    expect((await service.list(product, governance)).items).toHaveLength(1);
  });
});
