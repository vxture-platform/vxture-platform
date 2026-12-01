/**
 * Real PostgreSQL CAS, historical attribution, permissions and isolation checks.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-11-29
 */
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OperationsCostService } from "./operations-cost.service";

const url = process.env.OPERATIONS_COST_TEST_URL;
const condition = (revision = "0", idempotencyKey = randomUUID()) => ({
  revision,
  idempotencyKey,
});

// ============================================================================
// An explicit dedicated local database is required; never use DATABASE_URL.
// ============================================================================
describe.skipIf(!url)("operations cost real PostgreSQL", () => {
  let pool: Pool,
    service: OperationsCostService,
    product: string,
    actor: string,
    account: string;
  beforeAll(async () => {
    const parsed = new URL(url!);
    if (
      !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) ||
      !parsed.pathname.startsWith("/p2_cost_")
    )
      throw new Error("Dedicated local p2_cost_ database required");
    pool = new Pool({ connectionString: url, max: 10 });
    service = new OperationsCostService(pool);
    await pool.query(
      "INSERT INTO product.platform_metrics(metric_key,kind,consume_mode,metric_unit) VALUES('ai.credit','counter','divisible','credit') ON CONFLICT DO NOTHING",
    );
    await pool.query(
      "INSERT INTO product.platform_metrics(metric_key,kind,metric_unit) VALUES('storage.bytes','gauge','bytes') ON CONFLICT(metric_key) DO UPDATE SET kind='gauge',metric_unit='bytes',status='active',consume_mode=NULL",
    );
  });
  beforeEach(async () => {
    actor = randomUUID();
    product = randomUUID();
    const role = randomUUID();
    await pool.query(
      "INSERT INTO admin.operator_role(id,role_code,role_name,role_name_key,created_by) VALUES($1,$2,'Test','test',$3)",
      [role, role, actor],
    );
    await pool.query(
      "INSERT INTO admin.operator_account(id,role_id,username,display_name) VALUES($1,$2,$3,'Cost acceptance')",
      [actor, role, actor],
    );
    await pool.query(
      "INSERT INTO product.products(id,product_code,product_type,product_name,layer) VALUES($1,$2,'undefined','Cost acceptance','L2')",
      [product, product.slice(0, 20)],
    );
    const result = await service.createAccount(
      actor,
      {
        account_type: "platform",
        display_name: "Acceptance platform",
        external_reference: null,
        reason: "Acceptance",
      },
      condition(),
    );
    account = result.value.id;
  });
  afterAll(async () => {
    await pool?.end();
  });
  const subjectBody = (
    enabled = false,
    accountId = account,
    effective = "immediate",
  ) => ({
    enabled,
    account_id: accountId,
    account_effective_from: effective,
    reason: "Acceptance configuration",
  });
  const quotaBody = (limit = "100.000001", period = "month") => ({
    limit,
    period,
    effective_from: "immediate",
    reason: "Acceptance quota",
  });
  async function owner() {
    await pool.query(
      "INSERT INTO admin.product_operations(product_id,enabled) VALUES($1,true)",
      [product],
    );
    await pool.query(
      "INSERT INTO admin.product_operations_members(product_id,operator_id,role) VALUES($1,$2,'owner')",
      [product, actor],
    );
  }

  it("has no implicit subject, quota, owner or execution access", async () => {
    expect(await service.getSubject(product, "stable")).toMatchObject({
      id: null,
      configured: false,
      ready: false,
      revision: "0",
      execution_available: false,
    });
    const quotas = await service.listQuotas(actor, product, "stable", {});
    expect(quotas.items.find((q) => q.metric === "ai.credit")).toMatchObject({
      configured: false,
      current: null,
      metering_available: false,
    });
    await expect(
      service.putSubject(
        actor,
        product,
        "stable",
        subjectBody(true),
        condition(),
      ),
    ).rejects.toMatchObject({ code: "OPS_SUBJECT_NOT_READY" });
    expect((await service.getSubject(product, "stable")).id).toBeNull();
  });
  it("keeps configured hard-resource quotas when enabling a subject with an owner", async () => {
    await owner();
    const subject = await service.putSubject(
      actor,
      product,
      "stable",
      subjectBody(false),
      condition(),
    );
    expect(subject.value).toMatchObject({ enabled: false, ready: false });
    const quota = await service.putQuota(
      actor,
      product,
      "stable",
      "ai.credit",
      quotaBody(),
      condition(),
    );
    expect(quota.value.current).toMatchObject({
      limit: "100.000001",
      period: "month",
    });
    const enabled = await service.putSubject(
      actor,
      product,
      "stable",
      subjectBody(true),
      condition(subject.value.revision),
    );
    expect(enabled.value).toMatchObject({ enabled: true, ready: true });
    expect((await service.getSubject(product, "beta")).configured).toBe(false);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM metering.quota_pools WHERE cost_subject_id=$1",
          [subject.value.id],
        )
      ).rows[0].n,
    ).toBe(0);
    await pool.query(
      "UPDATE admin.operator_account SET status='disabled' WHERE id=$1",
      [actor],
    );
    expect((await service.getSubject(product, "stable")).ready).toBe(false);
  });
  it("enables an owned attributed subject without inventing any resource quota", async () => {
    await owner();
    const value = await service.putSubject(
      actor,
      product,
      "stable",
      subjectBody(true),
      condition(),
    );
    expect(value.value).toMatchObject({ enabled: true, ready: true });
    expect(
      (await service.listQuotas(actor, product, "stable", {})).items.every(
        (q) => !q.configured,
      ),
    ).toBe(true);
  });
  it("previews without writes and saves an explicit resource template atomically with CAS", async () => {
    await owner();
    const subject = await service.putSubject(
      actor,
      product,
      "stable",
      subjectBody(false),
      condition(),
    );
    const body = {
      reason: "Reviewed resource template",
      entries: [
        {
          metric: "ai.credit",
          revision: "0",
          limit: "100",
          period: "month",
          effective_from: "immediate",
        },
        {
          metric: "storage.bytes",
          revision: "0",
          limit: "10737418240",
          period: "none",
          effective_from: "immediate",
        },
      ],
    };
    const preview = await service.previewQuotaBatch(product, "stable", body);
    expect(preview.subject_revision).toBe(subject.value.revision);
    expect(
      (await service.listQuotas(actor, product, "stable", {})).items.every(
        (q) => !q.configured,
      ),
    ).toBe(true);
    const key = condition(subject.value.revision);
    const saved = await service.putQuotaBatch(
      actor,
      product,
      "stable",
      body,
      key,
    );
    expect(saved.value.items).toHaveLength(2);
    expect(
      await service.putQuotaBatch(actor, product, "stable", body, key),
    ).toEqual(saved);
    await expect(
      service.putQuotaBatch(
        actor,
        product,
        "stable",
        {
          ...body,
          entries: [
            { ...body.entries[0]!, revision: "1", limit: "200" },
            body.entries[1]!,
          ],
        },
        condition(subject.value.revision),
      ),
    ).rejects.toMatchObject({ code: "OPS_REVISION_MISMATCH" });
    expect(
      (await service.listQuotas(actor, product, "stable", {})).items.find(
        (q) => q.metric === "ai.credit",
      )?.current?.limit,
    ).toBe("100");
    expect(
      (await service.listQuotas(actor, product, "beta", {})).items.every(
        (q) => !q.configured,
      ),
    ).toBe(true);
  });
  it("serializes concurrent first creation and replays the original result", async () => {
    const key = randomUUID(),
      body = subjectBody();
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        service.putSubject(actor, product, "stable", body, condition("0", key)),
      ),
    );
    expect(new Set(results.map((r) => r.value.id)).size).toBe(1);
    expect(
      results.every((r) => r.status === 201 && r.value.revision === "1"),
    ).toBe(true);
    await expect(
      service.putSubject(
        actor,
        product,
        "stable",
        { ...body, reason: "Changed" },
        condition("0", key),
      ),
    ).rejects.toMatchObject({ code: "OPS_IDEMPOTENCY_CONFLICT" });
    await expect(
      service.putSubject(actor, product, "stable", body, condition()),
    ).rejects.toMatchObject({ code: "OPS_REVISION_MISMATCH" });
    expect(
      (
        await pool.query(
          "SELECT count(*)::int n FROM metering.operations_cost_events WHERE resource=$1",
          [`subject/${product}/stable`],
        )
      ).rows[0].n,
    ).toBe(1);
  });
  it("allows one quota CAS writer and keeps tenant pools untouched", async () => {
    await service.putSubject(
      actor,
      product,
      "stable",
      subjectBody(),
      condition(),
    );
    const before = await pool.query(
      "SELECT count(*)::text n,sum(quota_used)::text used FROM metering.quota_pools",
    );
    const results = await Promise.allSettled(
      ["10", "20"].map((n) =>
        service.putQuota(
          actor,
          product,
          "stable",
          "ai.credit",
          quotaBody(n),
          condition(),
        ),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({
      reason: { code: "OPS_REVISION_MISMATCH" },
    });
    expect(
      (
        await pool.query(
          "SELECT count(*)::text n,sum(quota_used)::text used FROM metering.quota_pools",
        )
      ).rows,
    ).toEqual(before.rows);
  });
  it("replaces pending changes without erasing configuration history or granting allowance", async () => {
    await service.putSubject(
      actor,
      product,
      "stable",
      subjectBody(),
      condition(),
    );
    await service.putQuota(
      actor,
      product,
      "stable",
      "ai.credit",
      quotaBody("100", "day"),
      condition(),
    );
    const scheduled = await service.putQuota(
      actor,
      product,
      "stable",
      "ai.credit",
      quotaBody("1000", "month"),
      condition("1"),
    );
    expect(scheduled.value.current?.limit).toBe("100");
    expect(scheduled.value.pending).toMatchObject({
      limit: "1000",
      period: "month",
    });
    const replacement = await service.putQuota(
      actor,
      product,
      "stable",
      "ai.credit",
      quotaBody("0", "month"),
      condition("2"),
    );
    expect(replacement.value.pending?.limit).toBe("0");
    const versions = await pool.query(
      "SELECT v.* FROM metering.operations_quota_versions v JOIN metering.operations_quota_settings s ON s.id=v.setting_id JOIN metering.cost_subjects c ON c.id=s.subject_id WHERE c.product_id=$1",
      [product],
    );
    expect(versions.rowCount).toBe(3);
    expect(versions.rows.filter((v) => v.superseded_at)).toHaveLength(1);
  });
  it("preserves historical responsibility and rejects overlap in PostgreSQL", async () => {
    const subject = await service.putSubject(
      actor,
      product,
      "stable",
      subjectBody(),
      condition(),
    );
    const second = (
      await service.createAccount(
        actor,
        {
          account_type: "partner",
          display_name: "Partner",
          external_reference: null,
          reason: "Acceptance",
        },
        condition(),
      )
    ).value;
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const result = await service.putSubject(
      actor,
      product,
      "stable",
      subjectBody(false, second.id, future),
      condition("1"),
    );
    expect(result.value.account_binding?.account_id).toBe(account);
    expect(result.value.pending_account_binding?.account_id).toBe(second.id);
    await expect(
      pool.query(
        "INSERT INTO metering.cost_subject_account_bindings(subject_id,account_id,effective_from,actor_id,reason) VALUES($1,$2,now(),$3,'overlap')",
        [subject.value.id, second.id, actor],
      ),
    ).rejects.toMatchObject({ code: "23P01" });
  });
  it("binds list cursors to caller, filters and changing configuration", async () => {
    const first = await service.listAccounts(actor, { limit: "1" });
    expect(first.nextCursor).not.toBeNull();
    await expect(
      service.listAccounts(randomUUID(), {
        limit: "1",
        cursor: first.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "OPS_REQUEST_INVALID" });
    await service.createAccount(
      actor,
      {
        account_type: "platform",
        display_name: "Another",
        external_reference: null,
        reason: "Acceptance",
      },
      condition(),
    );
    await expect(
      service.listAccounts(actor, { limit: "1", cursor: first.nextCursor! }),
    ).rejects.toMatchObject({ code: "OPS_CURSOR_CHANGED" });
  });
  it("prevents configuration writes through tenant/auth/platform API roles and preserves append-only audit", async () => {
    for (const role of [
      "svc_console_bff",
      "svc_admin_bff",
      "svc_auth_bff",
      "svc_platform_api",
    ]) {
      expect(
        (
          await pool.query(
            "SELECT has_table_privilege($1,'metering.cost_subjects','INSERT') AS allowed",
            [role],
          )
        ).rows[0].allowed,
      ).toBe(false);
    }
    expect(
      (
        await pool.query(
          "SELECT has_table_privilege('platform_svc','metering.operations_cost_events','UPDATE') AS allowed",
        )
      ).rows[0].allowed,
    ).toBe(false);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE platform_svc");
      await client.query("SELECT * FROM metering.cost_accounts LIMIT 1");
      await expect(
        client.query("DELETE FROM metering.cost_accounts WHERE id=$1", [
          account,
        ]),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
  it("runs the full configuration flow with the actual restricted Opera database role", async () => {
    await owner();
    const restricted = new Pool({
      connectionString: url,
      options: "-c role=platform_svc",
    });
    try {
      const opera = new OperationsCostService(restricted);
      const account = await opera.createAccount(
        actor,
        {
          account_type: "partner",
          display_name: "Role acceptance",
          external_reference: randomUUID(),
          reason: "Acceptance",
        },
        condition(),
      );
      const subject = await opera.putSubject(
        actor,
        product,
        "stable",
        subjectBody(false, account.value.id),
        condition(),
      );
      await opera.putQuota(
        actor,
        product,
        "stable",
        "ai.credit",
        quotaBody(),
        condition(),
      );
      await opera.putSubject(
        actor,
        product,
        "stable",
        subjectBody(true, account.value.id),
        condition(subject.value.revision),
      );
      expect((await opera.getSubject(product, "stable")).ready).toBe(true);
      expect(
        (await opera.listQuotas(actor, product, "stable", {})).items.length,
      ).toBeGreaterThan(0);
    } finally {
      await restricted.end();
    }
  });
});
