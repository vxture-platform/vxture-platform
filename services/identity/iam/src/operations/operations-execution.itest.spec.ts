/**
 * Real PostgreSQL acceptance for explicit execution authority and revocation.
 * @package @vxture/service-iam
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OperationsExecutionService } from "./operations-execution.service";
import { OperationsProfileService } from "./operations-profile.service";
import type { OperationsEmployee } from "./operations-execution.types";

const url = process.env.OPERATIONS_EXECUTION_TEST_URL;
const precondition = (revision = "0", idempotencyKey = randomUUID()) => ({
  revision,
  idempotencyKey,
});
// ============================================================================
// Explicit disposable loopback database only; no production profile is enabled.
// ============================================================================
describe.skipIf(!url)("operations execution authority real PostgreSQL", () => {
  let pool: Pool,
    operationsPool: Pool,
    service: OperationsExecutionService,
    product: string,
    client: string,
    employee: OperationsEmployee,
    member: OperationsEmployee;
  let sessionValid: boolean;
  const command = (kind = "product_service") => ({
    kind,
    task_id: kind === "employee_delegated" ? "task-1" : null,
    task_type: "catalog-maintenance",
    audiences: ["atlas"],
    expires_at: new Date(Date.now() + 3600000).toISOString(),
    reason: "Acceptance authority",
  });
  const input = (callId = randomUUID()) => ({
    taskId: "task-1",
    runId: "run-1",
    callId,
    audience: "atlas",
  });
  beforeAll(() => {
    const parsed = new URL(url!);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
      !parsed.pathname.startsWith("/p2_cost_")
    )
      throw new Error("Explicit disposable loopback database required");
    pool = new Pool({ connectionString: url, max: 8 });
    operationsPool = new Pool({
      connectionString: url,
      options: "-c role=svc_auth_bff",
      max: 8,
    });
    service = new OperationsExecutionService(operationsPool, async () => {
      if (!sessionValid) throw new Error("Session revoked");
    });
  });
  beforeEach(async () => {
    await pool.query(
      "INSERT INTO appoidc.oidc_clients(client_id,product_id,client_kind,realm,redirect_uris) VALUES('atlas',NULL,'platform','customer','{}') ON CONFLICT(client_id) DO NOTHING",
    );
    sessionValid = true;
    product = randomUUID();
    client = `ops-${randomUUID()}`;
    employee = { operatorId: randomUUID(), sessionId: randomUUID() };
    member = { operatorId: randomUUID(), sessionId: randomUUID() };
    const role = randomUUID();
    await pool.query(
      "INSERT INTO admin.operator_role(id,role_code,role_name,role_name_key,created_by) VALUES($1,$2,'Test','test',$3)",
      [role, role, employee.operatorId],
    );
    for (const who of [employee, member])
      await pool.query(
        "INSERT INTO admin.operator_account(id,role_id,username,display_name) VALUES($1,$2,$3,'Authority acceptance')",
        [who.operatorId, role, who.operatorId],
      );
    await pool.query(
      "INSERT INTO product.products(id,product_code,product_type,product_name,layer) VALUES($1,$2,'undefined','Authority acceptance','L2')",
      [product, product.slice(0, 20)],
    );
    await pool.query(
      "INSERT INTO appoidc.oidc_clients(client_id,product_id,realm,redirect_uris,release_channel) VALUES($1,$2,'workforce','{}','stable')",
      [client, product],
    );
    await pool.query(
      "INSERT INTO admin.product_operations(product_id,enabled) VALUES($1,true)",
      [product],
    );
    for (const [who, kind] of [
      [employee, "owner"],
      [member, "member"],
    ] as const)
      await pool.query(
        "INSERT INTO admin.product_operations_members(product_id,operator_id,role) VALUES($1,$2,$3)",
        [product, who.operatorId, kind],
      );
    await pool.query(
      "INSERT INTO admin.operations_execution_profiles(client_id,enabled,audiences) VALUES($1,true,ARRAY['atlas'])",
      [client],
    );
    await pool.query(
      "INSERT INTO admin.operations_provider_profiles(audience,enabled) VALUES('atlas',true) ON CONFLICT(audience) DO UPDATE SET enabled=true",
    );
    const account = (
      await pool.query<{ id: string }>(
        "INSERT INTO metering.cost_accounts(account_type,display_name) VALUES('platform','Acceptance') RETURNING id",
      )
    ).rows[0]!.id;
    const subject = (
      await pool.query<{ id: string }>(
        "INSERT INTO metering.cost_subjects(kind,product_id,environment,enabled) VALUES('product_operations',$1,'stable',true) RETURNING id",
        [product],
      )
    ).rows[0]!.id;
    await pool.query(
      "INSERT INTO metering.cost_subject_account_bindings(subject_id,account_id,effective_from,actor_id,reason) VALUES($1,$2,now(),$3,'Acceptance')",
      [subject, account, employee.operatorId],
    );
    const setting = (
      await pool.query<{ id: string }>(
        "INSERT INTO metering.operations_quota_settings(subject_id,metric_key) VALUES($1,'ai.credit') RETURNING id",
        [subject],
      )
    ).rows[0]!.id;
    await pool.query(
      "INSERT INTO metering.operations_quota_versions(setting_id,revision,quota_limit,amount_scale,reset_period,effective_from,actor_id,reason) VALUES($1,1,1000000,6,'month',now(),$2,'Acceptance')",
      [setting, employee.operatorId],
    );
  });
  afterAll(async () => {
    await Promise.all([pool?.end(), operationsPool?.end()]);
  });
  it("keeps the Auth operations credentials outside foreign write paths", async () => {
    const candidate = await operationsPool.query(
      `select current_user::text as role,
         has_column_privilege('admin.operations_task_grants','revoked_at','UPDATE') as can_revoke,
         has_table_privilege('admin.operations_metering_profiles','SELECT') as can_read_inventory,
         has_any_column_privilege('billing.orders','UPDATE') as can_update_orders,
         has_any_column_privilege('metering.usage_events','INSERT') as can_insert_events,
         has_any_column_privilege('metering.usage_summary_hours','UPDATE') as can_update_rollups,
         has_any_column_privilege('provisioning.background_jobs','UPDATE') as can_update_jobs,
         exists (
           select from pg_partition_tree('metering.usage_events')
           where level > 0 and has_any_column_privilege(relid,'INSERT')
         ) as can_insert_event_partitions,
         exists (
           select from pg_default_acl d
           join pg_namespace n on n.oid=d.defaclnamespace
           cross join lateral aclexplode(d.defaclacl) acl
           where n.nspname in ('metering', 'provisioning') and d.defaclobjtype='r'
             and pg_get_userbyid(acl.grantee)=current_user
             and acl.privilege_type in ('INSERT', 'UPDATE', 'DELETE')
         ) as can_write_future_tables`,
    );
    expect(candidate.rows).toEqual([
      {
        role: "svc_auth_bff",
        can_revoke: true,
        can_read_inventory: true,
        can_update_orders: false,
        can_insert_events: false,
        can_update_rollups: false,
        can_update_jobs: false,
        can_insert_event_partitions: false,
        can_write_future_tables: false,
      },
    ]);
  });

  it("requires explicit client and provider profiles", async () => {
    await pool.query(
      "UPDATE admin.operations_execution_profiles SET enabled=false WHERE client_id=$1",
      [client],
    );
    await expect(
      service.admit(client, employee, input()),
    ).rejects.toMatchObject({ code: "OPS_EXECUTION_REVOKED" });
  });
  it("permits members to delegate only their own live employee session", async () => {
    await expect(
      service.createTaskGrant(client, member, command(), precondition()),
    ).rejects.toMatchObject({ code: "OPS_POLICY_DENIED" });
    const grant = await service.createTaskGrant(
      client,
      member,
      command("employee_delegated"),
      precondition(),
    );
    const execution = await service.admit(client, null, {
      ...input(),
      taskGrantId: grant.id,
    });
    expect(execution.execution).toMatchObject({
      actor_kind: "employee_delegated",
      employee_id: member.operatorId,
      session_id: member.sessionId,
    });
    sessionValid = false;
    await expect(service.revalidate(execution.execution.id)).rejects.toThrow(
      "Session revoked",
    );
  });
  it("keeps product automatic authority under current product owners after creator departure", async () => {
    const grant = await service.createTaskGrant(
      client,
      employee,
      command(),
      precondition(),
    );
    await pool.query(
      "UPDATE admin.product_operations_members SET role='owner' WHERE product_id=$1 AND operator_id=$2",
      [product, member.operatorId],
    );
    await pool.query(
      "UPDATE admin.operator_account SET status='disabled' WHERE id=$1",
      [employee.operatorId],
    );
    const execution = await service.admit(client, null, {
      ...input(),
      taskGrantId: grant.id,
    });
    expect(execution.execution).toMatchObject({
      actor_kind: "product_service",
      employee_id: null,
      session_id: null,
    });
    const revoked = await service.revokeTaskGrant(
      client,
      member,
      grant.id,
      "Responsibility transferred",
      precondition("1"),
    );
    expect(revoked.revoked).toBe(true);
    await expect(
      service.revalidate(execution.execution.id),
    ).rejects.toMatchObject({ code: "OPS_EXECUTION_REVOKED" });
  });
  it("serializes task grant replay and rejects variant commands", async () => {
    const body = command(),
      p = precondition();
    const grants = await Promise.all(
      Array.from({ length: 4 }, () =>
        service.createTaskGrant(client, employee, body, p),
      ),
    );
    expect(new Set(grants.map((g) => g.id)).size).toBe(1);
    await expect(
      service.createTaskGrant(
        client,
        employee,
        { ...body, reason: "Variant" },
        p,
      ),
    ).rejects.toMatchObject({ code: "OPS_IDEMPOTENCY_CONFLICT" });
  });
  it("pins one execution to client/call and rejects different run, actor or target", async () => {
    const body = input();
    const first = await service.admit(client, employee, body),
      second = await service.admit(client, employee, body);
    expect(second.execution.id).toBe(first.execution.id);
    await expect(
      service.admit(client, employee, { ...body, runId: "changed" }),
    ).rejects.toMatchObject({ code: "OPS_IDEMPOTENCY_CONFLICT" });
    await expect(service.admit(client, member, body)).rejects.toMatchObject({
      code: "OPS_IDEMPOTENCY_CONFLICT",
    });
    await expect(
      service.admit(client, employee, { ...body, audience: "runos" }),
    ).rejects.toMatchObject({ code: "OPS_POLICY_DENIED" });
    await pool.query(
      "UPDATE admin.product_operations_members SET revoked_at=now() WHERE product_id=$1 AND operator_id=$2",
      [product, employee.operatorId],
    );
    await expect(service.admit(client, employee, body)).rejects.toMatchObject({
      code: "OPS_EXECUTION_REVOKED",
    });
  });
  it("runs the execution path with actual auth-bff database privileges", async () => {
    const restricted = new Pool({
      connectionString: url,
      options: "-c role=svc_auth_bff",
    });
    try {
      const auth = new OperationsExecutionService(
        restricted,
        async () => undefined,
      );
      const grant = await auth.createTaskGrant(
        client,
        employee,
        command(),
        precondition(),
      );
      const result = await auth.admit(client, null, {
        ...input(),
        taskGrantId: grant.id,
      });
      expect(result.execution.subject_id).toBeTruthy();
    } finally {
      await restricted.end();
    }
  });
  it("scopes task reads to an active grant's own task without creating another execution", async () => {
    const grant = await service.createTaskGrant(
      client,
      employee,
      command(),
      precondition(),
    );
    await service.admit(client, null, { ...input(), taskGrantId: grant.id });
    expect(
      await service.queryScope(client, null, grant.id, "task-1"),
    ).toMatchObject({
      productId: product,
      environment: "stable",
      taskId: "task-1",
    });
    await expect(
      service.queryScope(client, null, grant.id, undefined),
    ).rejects.toMatchObject({ code: "OPS_POLICY_DENIED" });
    await expect(
      service.queryScope(client, null, grant.id, "another-task"),
    ).rejects.toMatchObject({ code: "OPS_POLICY_DENIED" });
    expect(
      (
        await pool.query(
          "SELECT id FROM metering.operations_executions WHERE client_id=$1",
          [client],
        )
      ).rowCount,
    ).toBe(1);
    await service.revokeTaskGrant(
      client,
      employee,
      grant.id,
      "Remove task reads",
      precondition(grant.revision),
    );
    await expect(
      service.queryScope(client, null, grant.id, "task-1"),
    ).rejects.toMatchObject({ code: "OPS_EXECUTION_REVOKED" });
    sessionValid = false;
    await expect(
      service.queryScope(client, employee, undefined, undefined),
    ).rejects.toThrow("Session revoked");
  });
  it("lets governance revoke tasks without product ownership and preserves scope, CAS and history", async () => {
    const grant = await service.createTaskGrant(
      client,
      employee,
      command(),
      precondition(),
    );
    const governor = randomUUID();
    const restricted = new Pool({
      connectionString: url,
      options: "-c role=platform_svc",
    });
    try {
      const profiles = new OperationsProfileService(restricted);
      expect(
        (await profiles.taskGrants(product, "stable")).items.map((g) => g.id),
      ).toContain(grant.id);
      expect((await profiles.taskGrants(product, "beta")).items).toEqual([]);
      await expect(
        profiles.revokeTask(
          governor,
          product,
          "beta",
          grant.id,
          { reason: "Scope test" },
          precondition(grant.revision),
        ),
      ).rejects.toMatchObject({ code: "OPS_RESOURCE_NOT_FOUND" });
      const condition = precondition(grant.revision),
        body = { reason: "Governance security response" };
      const revoked = await profiles.revokeTask(
        governor,
        product,
        "stable",
        grant.id,
        body,
        condition,
      );
      expect(revoked.revoked).toBe(true);
      expect(
        await profiles.revokeTask(
          governor,
          product,
          "stable",
          grant.id,
          body,
          condition,
        ),
      ).toEqual(revoked);
      await expect(
        service.admit(client, null, { ...input(), taskGrantId: grant.id }),
      ).rejects.toMatchObject({ code: "OPS_EXECUTION_REVOKED" });
      expect(
        (
          await pool.query(
            "SELECT 1 FROM admin.product_operations_members WHERE operator_id=$1",
            [governor],
          )
        ).rowCount,
      ).toBe(0);
      await expect(
        restricted.query(
          "UPDATE admin.operations_task_grants SET task_type='changed' WHERE id=$1",
          [grant.id],
        ),
      ).rejects.toThrow();
    } finally {
      await restricted.end();
    }
  });
  it("audits profile configuration with CAS, replay and restricted governance privileges", async () => {
    const restricted = new Pool({
      connectionString: url,
      options: "-c role=platform_svc",
    });
    try {
      const profiles = new OperationsProfileService(restricted);
      const current = await profiles.read(product, "stable");
      expect(current.client_id).toBe(client);
      const body = {
        enabled: false,
        audiences: ["atlas"],
        reason: "Verify profile governance",
      };
      const condition = precondition(current.revision);
      const saved = await profiles.save(
        employee.operatorId,
        product,
        "stable",
        body,
        condition,
        true,
      );
      expect(saved.enabled).toBe(false);
      expect(
        await profiles.save(
          employee.operatorId,
          product,
          "stable",
          body,
          condition,
          true,
        ),
      ).toEqual(saved);
      await expect(
        profiles.save(
          employee.operatorId,
          product,
          "stable",
          { ...body, enabled: true },
          precondition(saved.revision),
          false,
        ),
      ).rejects.toMatchObject({ code: "OPS_DURABLE_SESSION_REQUIRED" });
      await expect(
        profiles.save(
          employee.operatorId,
          product,
          "stable",
          body,
          precondition(current.revision),
          true,
        ),
      ).rejects.toMatchObject({ code: "OPS_REVISION_MISMATCH" });
      const enabled = await profiles.save(
        employee.operatorId,
        product,
        "stable",
        { ...body, enabled: true },
        precondition(saved.revision),
        true,
      );
      expect(enabled.enabled).toBe(true);
      expect(
        (
          await pool.query(
            "SELECT id FROM admin.operations_execution_events WHERE resource=$1",
            [`profile/${client}`],
          )
        ).rowCount,
      ).toBe(2);
      await expect(
        profiles.save(
          employee.operatorId,
          product,
          "stable",
          { ...body, enabled: true, audiences: ["unregistered"] },
          precondition(enabled.revision),
          true,
        ),
      ).rejects.toMatchObject({ code: "OPS_PROFILE_NOT_READY" });
    } finally {
      await restricted.end();
    }
  });
});
