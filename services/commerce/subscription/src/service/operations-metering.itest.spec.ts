/**
 * Atomic reservation and shared-ledger acceptance on an isolated PostgreSQL.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OperationsMeteringService } from "./operations-metering.service";
import { OperationsCostService } from "./operations-cost.service";
import { OperationsEvidenceService } from "./operations-evidence.service";
import type { OperationsExecutionIdentity } from "../types/operations-metering.types";

const url = process.env.OPERATIONS_METERING_TEST_URL;
describe.skipIf(!url)("operations metering real PostgreSQL", () => {
  let pool: Pool,
    service: OperationsMeteringService,
    identity: OperationsExecutionIdentity,
    callId: string;
  let allowed: boolean;
  let rateId: string;
  const begin = (amount = "60") => ({
    call_id: callId,
    attempt_index: 0,
    capability_ref: "acceptance",
    bounds: [{ metric: "ai.credit", amount }],
    estimate_version: rateId,
  });
  const fact = (amount = "40", billing = "charged") => ({
    source_event_id: randomUUID(),
    occurred_at: new Date().toISOString(),
    outcome: "succeeded",
    measurements: [
      { metric: "tokens.input", amount, unit: "token" },
      ...["tokens.output", "tokens.cache_write", "tokens.cache_read"].map(
        (metric) => ({ metric, amount: "0", unit: "token" }),
      ),
    ],
    provider_request_id: "upstream-acceptance",
    billing_status: billing,
    price_evidence_ref: null,
  });
  beforeAll(() => {
    const parsed = new URL(url!);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
      !parsed.pathname.startsWith("/p2_cost_")
    )
      throw new Error("Isolated loopback database required");
    pool = new Pool({ connectionString: url, max: 10 });
    service = new OperationsMeteringService(pool, async () => {
      if (!allowed) throw new Error("Revoked authority");
    });
  });
  beforeEach(async () => {
    rateId = (
      await pool.query<{ id: string }>(
        "INSERT INTO metering.token_credit_rates(model_code,input_micro_per_1k,output_micro_per_1k,cache_write_micro_per_1k,cache_read_micro_per_1k) VALUES(NULL,1000000000,1000000000,1000000000,1000000000) RETURNING id",
      )
    ).rows[0]!.id;
    allowed = true;
    callId = randomUUID();
    const product = randomUUID(),
      subject = randomUUID(),
      client = `meter-${randomUUID()}`,
      account = randomUUID(),
      setting = randomUUID(),
      operator = randomUUID();
    identity = {
      id: randomUUID(),
      subjectId: subject,
      clientId: client,
      audience: "atlas",
      authzRef: randomUUID(),
      productId: product,
      productCode: product.slice(0, 20),
      environment: "stable",
    };
    await pool.query(
      "INSERT INTO product.products(id,product_code,product_type,product_name,layer) VALUES($1,$2,'undefined','Meter acceptance','L2')",
      [product, identity.productCode],
    );
    await pool.query(
      "INSERT INTO appoidc.oidc_clients(client_id,product_id,realm,redirect_uris) VALUES($1,$2,'workforce','{}')",
      [client, product],
    );
    const role = randomUUID();
    await pool.query(
      "INSERT INTO admin.operator_role(id,role_code,role_name,role_name_key,created_by) VALUES($1::uuid,$1::text,'Test','test',$2)",
      [role, operator],
    );
    await pool.query(
      "INSERT INTO admin.operator_account(id,role_id,username,display_name) VALUES($1::uuid,$2,$1::text,'Meter acceptance')",
      [operator, role],
    );
    await pool.query(
      "INSERT INTO admin.product_operations(product_id,enabled) VALUES($1,true)",
      [product],
    );
    await pool.query(
      "INSERT INTO admin.product_operations_members(product_id,operator_id,role) VALUES($1,$2,'owner')",
      [product, operator],
    );
    await pool.query(
      "INSERT INTO admin.operations_execution_profiles(client_id,enabled,audiences) VALUES($1,true,ARRAY['atlas'])",
      [client],
    );
    await pool.query(
      "INSERT INTO appoidc.oidc_clients(client_id,product_id,client_kind,realm,redirect_uris) VALUES('atlas',NULL,'platform','customer','{}') ON CONFLICT DO NOTHING",
    );
    await pool.query(
      "INSERT INTO admin.operations_provider_profiles(audience,enabled) VALUES('atlas',true) ON CONFLICT(audience) DO UPDATE SET enabled=true",
    );
    const sid = randomUUID();
    await pool.query(
      "INSERT INTO session.auth_sessions(sid,user_id,realm,auth_method,expires_at) VALUES($1,$2,'workforce','password',now()+interval '1 hour')",
      [sid, operator],
    );
    await pool.query(
      "INSERT INTO session.oidc_session_clients(sid,client_id,release_channel) VALUES($1,$2,'stable')",
      [sid, client],
    );
    await pool.query(
      "INSERT INTO metering.cost_accounts(id,account_type,display_name) VALUES($1,'platform','Meter acceptance')",
      [account],
    );
    await pool.query(
      "INSERT INTO metering.cost_subjects(id,kind,product_id,environment,enabled) VALUES($1,'product_operations',$2,'stable',true)",
      [subject, product],
    );
    await pool.query(
      "INSERT INTO metering.cost_subject_account_bindings(subject_id,account_id,effective_from,actor_id,reason) VALUES($1,$2,now(),$3,'Acceptance')",
      [subject, account, operator],
    );
    await pool.query(
      "INSERT INTO metering.operations_quota_settings(id,subject_id,metric_key) VALUES($1,$2,'ai.credit')",
      [setting, subject],
    );
    await pool.query(
      "INSERT INTO metering.operations_quota_versions(setting_id,revision,quota_limit,amount_scale,reset_period,effective_from,actor_id,reason) VALUES($1,1,100000000,6,'month',now(),$2,'Acceptance')",
      [setting, operator],
    );
    await pool.query(
      "INSERT INTO product.platform_metrics(metric_key,kind,consume_mode,metric_unit) VALUES('ai.credit','counter','divisible','credit') ON CONFLICT DO NOTHING",
    );
    await pool.query(
      "INSERT INTO metering.operations_executions(id,authz_ref,client_id,subject_id,actor_kind,employee_id,session_id,task_id,run_id,call_id,audience,request_hash,authorization_snapshot,expires_at) VALUES($1,$2,$3,$4,'employee',$5,$6,'task','run',$7,'atlas','hash','{}',now()+interval '5 minutes')",
      [identity.id, identity.authzRef, client, subject, operator, sid, callId],
    );
  });
  afterAll(async () => {
    await pool?.end();
  });
  async function pools() {
    return (
      await pool.query<{ quota_used: string; reserved: string }>(
        "SELECT q.quota_used::text,p.reserved::text FROM metering.quota_pools q JOIN metering.operations_quota_periods p ON p.pool_id=q.id WHERE q.cost_subject_id=$1",
        [identity.subjectId],
      )
    ).rows;
  }

  // ==========================================================================
  // Reservation, final facts and authorization are intentionally separate steps.
  // ==========================================================================
  it("reserves atomically without writing a settled usage fact", async () => {
    const result = await service.begin(
      "atlas",
      identity,
      begin(),
      randomUUID(),
    );
    expect(result.state).toBe("held");
    expect(await pools()).toEqual([{ quota_used: "0", reserved: "60000000" }]);
    expect(
      (
        await pool.query(
          "SELECT id FROM metering.usage_events WHERE cost_subject_id=$1",
          [identity.subjectId],
        )
      ).rowCount,
    ).toBe(0);
  });
  it("records a Runos call without quotas or a pool, retains attribution and deduplicates settlement", async () => {
    await pool.query(
      "INSERT INTO appoidc.oidc_clients(client_id,client_kind,realm,redirect_uris) VALUES('runos','platform','customer','{}') ON CONFLICT DO NOTHING",
    );
    await pool.query(
      "INSERT INTO admin.operations_provider_profiles(audience,enabled) VALUES('runos',true) ON CONFLICT(audience) DO UPDATE SET enabled=true",
    );
    const next = {
      ...identity,
      id: randomUUID(),
      authzRef: randomUUID(),
      audience: "runos",
    };
    callId = randomUUID();
    await pool.query(
      `INSERT INTO metering.operations_executions(id,authz_ref,client_id,subject_id,actor_kind,employee_id,session_id,task_id,run_id,call_id,audience,request_hash,authorization_snapshot,expires_at)
      SELECT $2,$3,client_id,subject_id,actor_kind,employee_id,session_id,task_id,run_id,$4,'runos',request_hash,authorization_snapshot,expires_at FROM metering.operations_executions WHERE id=$1`,
      [identity.id, next.id, next.authzRef, callId],
    );
    const input = {
      call_id: callId,
      attempt_index: 0,
      capability_ref: "any-product.any-skill",
      estimate_version: "runos-bounds-v1",
      bounds: [{ metric: "runos.call", amount: "1" }],
    };
    const held = await service.begin("runos", next, input, randomUUID());
    expect(held).toMatchObject({
      period_id: null,
      items: [{ metric: "runos.call", reserved: "0" }],
    });
    expect(await pools()).toEqual([]);
    await service.dispatch(
      "runos",
      next,
      held.reservation_id,
      "1",
      randomUUID(),
    );
    const event = {
      source_event_id: randomUUID(),
      occurred_at: new Date().toISOString(),
      outcome: "succeeded",
      measurements: [{ metric: "runos.call", amount: "1", unit: "call" }],
      provider_request_id: "skill-distribution",
      billing_status: "charged",
      price_evidence_ref: null,
    };
    const key = randomUUID();
    const receipt = await service.settle(
      "runos",
      held.reservation_id,
      event,
      key,
    );
    expect(receipt).toMatchObject({
      state: "settled",
      fact_recorded: true,
      cost_status: "pending",
    });
    expect(
      await service.settle("runos", held.reservation_id, event, key),
    ).toEqual(receipt);
    const facts = (
      await pool.query(
        "SELECT product_id,cost_subject_id,workspace_id,total_amount::text FROM metering.usage_events WHERE cost_subject_id=$1",
        [identity.subjectId],
      )
    ).rows;
    expect(facts).toEqual([
      {
        product_id: identity.productId,
        cost_subject_id: identity.subjectId,
        workspace_id: null,
        total_amount: "1",
      },
    ]);
    expect(await pools()).toEqual([]);
    expect(
      (
        await new OperationsCostService(pool).listQuotas(
          randomUUID(),
          identity.productId,
          "stable",
          {},
        )
      ).items.find((q) => q.metric === "runos.call"),
    ).toMatchObject({
      used: "1",
      configured: false,
      metering_available: true,
      quota_policy: "observe",
    });
    await expect(
      service.begin(
        "runos",
        next,
        {
          ...input,
          attempt_index: 1,
          bounds: [{ metric: "runos.sandbox_mb_ms", amount: "1" }],
        },
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: "OPS_QUOTA_UNCONFIGURED" });
  });
  it("estimates from existing provider/model rates and rounds the reservation upward", async () => {
    const provider = "estimate-vendor",
      model = "estimate-model";
    const exact = (
      await pool.query<{ id: string }>(
        "INSERT INTO metering.token_credit_rates(provider_code,model_code,input_micro_per_1k,output_micro_per_1k,cache_write_micro_per_1k,cache_read_micro_per_1k) VALUES($1,$2,1,2,3,4) RETURNING id",
        [provider, model],
      )
    ).rows[0]!.id;
    const estimate = await service.estimate("atlas", identity, {
      capability_ref: model,
      provider_code: provider,
      input_tokens_max: "1",
      output_tokens_max: "1",
      rerank_candidates_max: "0",
      parse_pages_max: "0",
    });
    expect(estimate).toMatchObject({
      estimate_version: exact,
      provider_code: provider,
      bounds: [{ metric: "ai.credit", amount: "0.000001" }],
    });
    // A valid default snapshot must not bypass a more specific effective rate.
    await expect(
      service.begin(
        "atlas",
        identity,
        {
          ...begin(),
          capability_ref: model,
          provider_code: provider,
          estimate_version: rateId,
        },
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: "OPS_RATE_UNCONFIGURED" });
    const held = await service.begin(
      "atlas",
      identity,
      {
        ...begin(),
        capability_ref: model,
        provider_code: provider,
        estimate_version: estimate.estimate_version,
        bounds: estimate.bounds,
      },
      randomUUID(),
    );
    expect(held.rate_version_ids).toEqual([exact]);
    await expect(
      service.estimate(
        "runos",
        { ...identity, audience: "runos" },
        { capability_ref: model },
      ),
    ).rejects.toMatchObject({ code: "OPS_POLICY_DENIED" });
    await expect(
      service.begin(
        "atlas",
        identity,
        {
          ...begin(),
          attempt_index: 1,
          capability_ref: model,
          provider_code: "another-vendor",
          estimate_version: exact,
        },
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: "OPS_RATE_UNCONFIGURED" });
  });
  it("allows only one concurrent reservation when the combined bound exceeds quota", async () => {
    const requests = [0, 1].map((attempt_index) =>
      service.begin(
        "atlas",
        identity,
        { ...begin(), attempt_index },
        randomUUID(),
      ),
    );
    const results = await Promise.allSettled(requests);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await pools()).toEqual([{ quota_used: "0", reserved: "60000000" }]);
  });
  it("dispatches once and settles into the existing ledger without double consumption", async () => {
    const held = await service.begin("atlas", identity, begin(), randomUUID());
    await service.dispatch(
      "atlas",
      identity,
      held.reservation_id,
      "1",
      randomUUID(),
    );
    const input = fact(),
      key = randomUUID();
    const first = await service.settle(
        "atlas",
        held.reservation_id,
        input,
        key,
      ),
      second = await service.settle("atlas", held.reservation_id, input, key);
    expect(first).toMatchObject({
      state: "settled",
      fact_recorded: true,
      quota_status: "settled",
    });
    expect(second).toEqual(first);
    expect(await pools()).toEqual([{ quota_used: "40000000", reserved: "0" }]);
    const reports = new OperationsCostService(pool),
      query = {
        from: new Date(Date.now() - 86400000).toISOString(),
        to: new Date(Date.now() + 86400000).toISOString(),
        group_by: "day",
      };
    const usage = await reports.report(
      randomUUID(),
      identity.productId,
      "stable",
      "usage",
      query,
    );
    expect(usage.items).toHaveLength(1);
    expect(usage.items[0]).toMatchObject({
      provider: "atlas",
      metric: "ai.credit",
    });
    expect(usage.items[0]!.amount).toMatch(/^40(?:\.0+)?$/);
    expect(
      (await reports.getSubject(identity.productId, "stable"))
        .execution_available,
    ).toBe(true);
    expect(
      (
        await reports.listQuotas(randomUUID(), identity.productId, "stable", {})
      ).items.find((q) => q.metric === "ai.credit"),
    ).toMatchObject({
      metering_available: true,
      used: "40",
      reserved: "0",
      remaining: "60",
      overage: "0",
    });
    await pool.query(
      "UPDATE admin.operations_execution_profiles SET enabled=false WHERE client_id=$1",
      [identity.clientId],
    );
    expect(
      (await reports.getSubject(identity.productId, "stable"))
        .execution_available,
    ).toBe(false);
    expect(
      (
        await reports.listQuotas(randomUUID(), identity.productId, "stable", {})
      ).items.find((q) => q.metric === "ai.credit"),
    ).toMatchObject({
      metering_available: true,
      used: "40",
      reserved: "0",
      remaining: "60",
    });
    await pool.query(
      "UPDATE admin.operations_execution_profiles SET enabled=true WHERE client_id=$1",
      [identity.clientId],
    );
    const pendingCosts = await reports.costSummary(
      randomUUID(),
      identity.productId,
      "stable",
      query,
    );
    expect(pendingCosts.items).toHaveLength(1);
    expect(pendingCosts.items[0]).toMatchObject({
      unit: "token",
      raw_amount: "40",
      credits_micro: "40000000",
      amounts: [
        {
          currency: null,
          estimated: null,
          confirmed: null,
          pending_count: "1",
        },
      ],
    });
    const detailQuery = {
      from: query.from,
      to: query.to,
      task_id: "task",
      provider: "atlas",
      metric: "ai.credit",
    };
    const details = await reports.usageDetails(
      randomUUID(),
      identity.productId,
      "stable",
      detailQuery,
    );
    expect(details.items).toHaveLength(1);
    expect(details.items[0]).toMatchObject({
      source_event_id: input.source_event_id,
      execution_id: identity.id,
      call_id: callId,
      attempt_index: 0,
      subject_id: identity.subjectId,
      product_id: identity.productId,
      environment: "stable",
      occurred_at: input.occurred_at,
      measurements: input.measurements,
      quota_status: "settled",
      cost_status: "pending",
    });
    for (const [environment, filters] of [
      ["beta", detailQuery],
      ["stable", { ...detailQuery, provider: "runos" }],
      ["stable", { ...detailQuery, task_id: "another-task" }],
      ["stable", { ...detailQuery, metric: "another.metric" }],
    ] as const) {
      expect(
        (
          await reports.usageDetails(
            randomUUID(),
            identity.productId,
            environment,
            filters,
          )
        ).items,
      ).toEqual([]);
    }
    const injectedQuery = { ...detailQuery, product_id: randomUUID() };
    await expect(
      reports.usageDetails(
        randomUUID(),
        identity.productId,
        "stable",
        injectedQuery,
      ),
    ).rejects.toMatchObject({ code: "OPS_REQUEST_INVALID" });
    expect(
      (
        await reports.report(
          randomUUID(),
          identity.productId,
          "beta",
          "usage",
          query,
        )
      ).items,
    ).toEqual([]);
    const events = await pool.query(
      "SELECT total_amount::text,workspace_id,amount_scale FROM metering.usage_events WHERE cost_subject_id=$1",
      [identity.subjectId],
    );
    expect(events.rows).toEqual([
      { total_amount: "40000000", workspace_id: null, amount_scale: 6 },
    ]);
    await expect(
      service.settle(
        "atlas",
        held.reservation_id,
        { ...input, outcome: "failed" },
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: "OPS_FACT_CONFLICT" });
    const secondHeld = await service.begin(
      "atlas",
      identity,
      { ...begin(), attempt_index: 1 },
      randomUUID(),
    );
    await service.dispatch(
      "atlas",
      identity,
      secondHeld.reservation_id,
      "1",
      randomUUID(),
    );
    await service.settle(
      "atlas",
      secondHeld.reservation_id,
      fact("120"),
      randomUUID(),
    );
    expect(
      (await service.receipt("atlas", held.reservation_id)).quota_status,
    ).toBe("settled");
    expect(
      (
        await reports.usageDetails(
          randomUUID(),
          identity.productId,
          "stable",
          detailQuery,
        )
      ).items.find((item) => item.source_event_id === input.source_event_id)
        ?.quota_status,
    ).toBe("settled");
  });
  it("holds unknown outcomes and refuses unsafe release", async () => {
    const held = await service.begin("atlas", identity, begin(), randomUUID());
    await service.dispatch(
      "atlas",
      identity,
      held.reservation_id,
      "1",
      randomUUID(),
    );
    const result = await service.settle(
      "atlas",
      held.reservation_id,
      fact("40", "unknown"),
      randomUUID(),
    );
    expect(result.state).toBe("unknown");
    expect(await pools()).toEqual([{ quota_used: "0", reserved: "60000000" }]);
    await expect(
      service.release(
        "atlas",
        held.reservation_id,
        "3",
        "Unknown upstream",
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: "OPS_OUTCOME_UNRESOLVED" });
  });
  it("records paid failures and overage rather than discarding real consumption", async () => {
    const held = await service.begin("atlas", identity, begin(), randomUUID());
    await service.dispatch(
      "atlas",
      identity,
      held.reservation_id,
      "1",
      randomUUID(),
    );
    const result = await service.settle(
      "atlas",
      held.reservation_id,
      { ...fact("120"), outcome: "failed" },
      randomUUID(),
    );
    expect(result).toMatchObject({ state: "settled", quota_status: "overage" });
    expect(await pools()).toEqual([{ quota_used: "120000000", reserved: "0" }]);
    await expect(
      service.begin(
        "atlas",
        identity,
        { ...begin("1"), attempt_index: 1 },
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: "OPS_QUOTA_EXHAUSTED" });
  });
  it("rejects dispatch after revocation while retaining settlement of already dispatched work", async () => {
    const held = await service.begin("atlas", identity, begin(), randomUUID());
    allowed = false;
    await expect(
      service.dispatch(
        "atlas",
        identity,
        held.reservation_id,
        "1",
        randomUUID(),
      ),
    ).rejects.toThrow("Revoked authority");
    allowed = true;
    await service.dispatch(
      "atlas",
      identity,
      held.reservation_id,
      "1",
      randomUUID(),
    );
    allowed = false;
    expect(
      (await service.settle("atlas", held.reservation_id, fact(), randomUUID()))
        .state,
    ).toBe("settled");
  });
  it("releases only held work and does not expose another reporter receipts", async () => {
    const held = await service.begin("atlas", identity, begin(), randomUUID());
    await expect(
      service.receipt("runos", held.reservation_id),
    ).rejects.toMatchObject({ code: "OPS_RESOURCE_NOT_FOUND" });
    expect(
      (
        await service.release(
          "atlas",
          held.reservation_id,
          "1",
          "Never dispatched",
          randomUUID(),
        )
      ).state,
    ).toBe("released");
    expect(await pools()).toEqual([{ quota_used: "0", reserved: "0" }]);
  });
  it("uses the actual platform-api role for reservations, dispatch and shared-ledger settlement", async () => {
    const restricted = new Pool({
      connectionString: url,
      options: "-c role=svc_platform_api",
    });
    try {
      const platform = new OperationsMeteringService(
        restricted,
        async () => undefined,
      );
      const held = await platform.begin(
        "atlas",
        identity,
        begin(),
        randomUUID(),
      );
      await platform.dispatch(
        "atlas",
        identity,
        held.reservation_id,
        "1",
        randomUUID(),
      );
      expect(
        (
          await platform.settle(
            "atlas",
            held.reservation_id,
            fact(),
            randomUUID(),
          )
        ).state,
      ).toBe("settled");
    } finally {
      await restricted.end();
    }
  });

  it("pins the admitted rate even when the current rate is subsequently changed", async () => {
    const held = await service.begin("atlas", identity, begin(), randomUUID());
    await pool.query(
      "UPDATE metering.token_credit_rates SET input_micro_per_1k=2000000000 WHERE id=$1",
      [rateId],
    );
    await service.dispatch(
      "atlas",
      identity,
      held.reservation_id,
      "1",
      randomUUID(),
    );
    await service.settle("atlas", held.reservation_id, fact(), randomUUID());
    expect(await pools()).toEqual([{ quota_used: "40000000", reserved: "0" }]);
  });

  it("preserves cumulative consumption through an immediate quota edit", async () => {
    const setting = (
      await pool.query(
        "SELECT id FROM metering.operations_quota_settings WHERE subject_id=$1",
        [identity.subjectId],
      )
    ).rows[0].id;
    await pool.query(
      "INSERT INTO metering.operations_quota_versions(setting_id,revision,quota_limit,amount_scale,reset_period,effective_from,actor_id,reason) VALUES($1,2,100000000,6,'none',now(),$2,'Cumulative test')",
      [setting, randomUUID()],
    );
    const held = await service.begin("atlas", identity, begin(), randomUUID());
    await service.dispatch(
      "atlas",
      identity,
      held.reservation_id,
      "1",
      randomUUID(),
    );
    await service.settle("atlas", held.reservation_id, fact(), randomUUID());
    await pool.query(
      "INSERT INTO metering.operations_quota_versions(setting_id,revision,quota_limit,amount_scale,reset_period,effective_from,actor_id,reason) VALUES($1,3,120000000,6,'none',now(),$2,'Raise explicit limit')",
      [setting, randomUUID()],
    );
    await service.begin(
      "atlas",
      identity,
      { ...begin("60"), attempt_index: 1 },
      randomUUID(),
    );
    expect(await pools()).toEqual([
      { quota_used: "40000000", reserved: "60000000" },
    ]);
  });

  it("rejects durable session revocation occurring after the remote authority check", async () => {
    const held = await service.begin("atlas", identity, begin(), randomUUID());
    const racing = new OperationsMeteringService(pool, async () => {
      await pool.query(
        "UPDATE session.auth_sessions SET status='revoked' WHERE sid=(SELECT session_id FROM metering.operations_executions WHERE id=$1)",
        [identity.id],
      );
    });
    await expect(
      racing.dispatch(
        "atlas",
        identity,
        held.reservation_id,
        "1",
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: "OPS_EXECUTION_REVOKED" });
    expect((await service.receipt("atlas", held.reservation_id)).state).toBe(
      "held",
    );
    expect(
      (
        await pool.query(
          "SELECT attempt_id FROM metering.operations_dispatch_outbox WHERE attempt_id=$1",
          [held.reservation_id],
        )
      ).rowCount,
    ).toBe(0);
  });

  it("holds durable authority locks through the dispatch transaction", async () => {
    const held = await service.begin("atlas", identity, begin(), randomUUID());
    const dispatch = await pool.connect(),
      revoker = await pool.connect();
    try {
      await dispatch.query("BEGIN");
      expect(
        (
          await dispatch.query(
            "SELECT admin.lock_operations_execution($1) allowed",
            [identity.id],
          )
        ).rows[0].allowed,
      ).toBe(true);
      await revoker.query("BEGIN");
      await revoker.query("SET LOCAL lock_timeout='100ms'");
      await expect(
        revoker.query(
          "UPDATE session.auth_sessions SET status='revoked' WHERE sid=(SELECT session_id FROM metering.operations_executions WHERE id=$1)",
          [identity.id],
        ),
      ).rejects.toMatchObject({ code: "55P03" });
      await revoker.query("ROLLBACK");
    } finally {
      await dispatch.query("ROLLBACK");
      await revoker.query("ROLLBACK");
      dispatch.release();
      revoker.release();
    }
    await service.dispatch(
      "atlas",
      identity,
      held.reservation_id,
      "1",
      randomUUID(),
    );
  });

  it("resolves unknown billing only from independently verified evidence and preserves the raw fact", async () => {
    const held = await service.begin("atlas", identity, begin(), randomUUID());
    await service.dispatch(
      "atlas",
      identity,
      held.reservation_id,
      "1",
      randomUUID(),
    );
    const raw = fact("40", "unknown");
    await service.settle("atlas", held.reservation_id, raw, randomUUID());
    const resolution = {
      source_event_id: randomUUID(),
      reservation_id: held.reservation_id,
      kind: "billing_resolution",
      billing_status: "charged",
      receipt_ref: randomUUID(),
      currency: "USD",
      amount: "0.123456",
      occurred_at: new Date().toISOString(),
      adjusts_entry_id: null,
    };
    await expect(
      service.appendCostFact("atlas", resolution, randomUUID()),
    ).rejects.toMatchObject({ code: "OPS_COST_EVIDENCE_UNVERIFIED" });
    expect(await pools()).toEqual([{ quota_used: "0", reserved: "60000000" }]);
    const reviewer = new Pool({
      connectionString: url,
      options: "-c role=platform_svc",
    });
    try {
      const reviews = new OperationsEvidenceService(reviewer),
        actor = randomUUID();
      const input = {
        receipt_ref: resolution.receipt_ref,
        reservation_id: held.reservation_id,
        billing_status: "charged",
        currency: "USD",
        amount: resolution.amount,
        provider_request_id: raw.provider_request_id,
        source_uri: "https://receipts.example.test/invoice",
        source_sha256: "a".repeat(64),
        reason: "Checked supplier invoice and request receipt",
      };
      await expect(
        reviews.verify(actor, identity.productId, "beta", input),
      ).rejects.toMatchObject({ code: "OPS_RESOURCE_NOT_FOUND" });
      const verified = await reviews.verify(
        actor,
        identity.productId,
        "stable",
        input,
      );
      expect(verified).toMatchObject({ verified: true, reporter: "atlas" });
      expect(
        await reviews.verify(actor, identity.productId, "stable", input),
      ).toEqual(verified);
      await expect(
        reviews.verify(actor, identity.productId, "stable", {
          ...input,
          amount: "2",
        }),
      ).rejects.toMatchObject({ code: "OPS_FACT_CONFLICT" });
      await expect(
        reviewer.query(
          "DELETE FROM metering.operations_evidence_reviews WHERE receipt_ref=$1",
          [resolution.receipt_ref],
        ),
      ).rejects.toThrow();
    } finally {
      await reviewer.end();
    }
    const key = randomUUID();
    const first = await service.appendCostFact("atlas", resolution, key);
    expect(first.receipt).toMatchObject({
      state: "settled",
      cost_status: "confirmed",
    });
    expect(await service.appendCostFact("atlas", resolution, key)).toEqual(
      first,
    );
    expect(await pools()).toEqual([{ quota_used: "40000000", reserved: "0" }]);
    expect(
      (
        await pool.query(
          "SELECT fact FROM metering.operations_attempt_facts WHERE attempt_id=$1",
          [held.reservation_id],
        )
      ).rows[0].fact,
    ).toEqual(raw);
    const adjustment = {
      ...resolution,
      source_event_id: randomUUID(),
      kind: "supplier_adjustment",
      receipt_ref: randomUUID(),
      amount: "0.100000",
      adjusts_entry_id: first.cost_entry_id,
    };
    await pool.query(
      "INSERT INTO metering.operations_cost_evidence(receipt_ref,reporter,attempt_id,billing_status,currency,amount,verified_by) VALUES($1,'atlas',$2,'charged','USD',$3,$4)",
      [
        adjustment.receipt_ref,
        held.reservation_id,
        adjustment.amount,
        randomUUID(),
      ],
    );
    await service.appendCostFact("atlas", adjustment, randomUUID());
    expect(
      (
        await pool.query(
          "SELECT sum(signed_delta)::text amount FROM metering.operations_cost_entries WHERE attempt_id=$1",
          [held.reservation_id],
        )
      ).rows[0].amount,
    ).toBe("0.100000");
    expect(await pools()).toEqual([{ quota_used: "40000000", reserved: "0" }]);
    const reports = new OperationsCostService(pool),
      query = {
        from: new Date(Date.now() - 86400000).toISOString(),
        to: new Date(Date.now() + 86400000).toISOString(),
        group_by: "day",
      };
    const costs = await reports.report(
      randomUUID(),
      identity.productId,
      "stable",
      "costs",
      query,
    );
    expect(costs.items).toHaveLength(1);
    expect(costs.items[0]).toMatchObject({
      currency: "USD",
      amount: "0.100000",
      pending_count: "0",
    });
    const owner = randomUUID();
    const summary = await reports.costSummary(
      owner,
      identity.productId,
      "stable",
      query,
    );
    expect(summary.items).toHaveLength(1);
    expect(summary.items[0]).toMatchObject({
      unit: "token",
      raw_amount: "40",
      credits_micro: "40000000",
      amounts: [
        {
          currency: "USD",
          estimated: null,
          confirmed: "0.100000",
          pending_count: "0",
        },
      ],
    });
    const authPool = new Pool({
      connectionString: url,
      options: "-c role=svc_auth_bff",
    });
    try {
      const authReads = new OperationsCostService(authPool);
      expect(
        (
          await authReads.costSummary(
            owner,
            identity.productId,
            "stable",
            query,
          )
        ).items,
      ).toEqual(summary.items);
      expect(
        (
          await authReads.usageDetails(owner, identity.productId, "stable", {
            from: query.from,
            to: query.to,
          })
        ).items,
      ).toHaveLength(1);
      expect(
        (
          await authReads.listQuotas(owner, identity.productId, "stable", {})
        ).items.find((q) => q.metric === "ai.credit"),
      ).toMatchObject({ used: "40", remaining: "60" });
      expect(
        (
          await pool.query(
            "SELECT has_table_privilege('svc_auth_bff','metering.cost_accounts','INSERT') allowed",
          )
        ).rows[0].allowed,
      ).toBe(false);
      expect(
        (
          await pool.query(
            "SELECT has_table_privilege('svc_auth_bff','metering.operations_cost_entries','INSERT') allowed",
          )
        ).rows[0].allowed,
      ).toBe(false);
    } finally {
      await authPool.end();
    }
    const account = (
      await pool.query<{ account_id: string }>(
        "SELECT b.account_id FROM metering.operations_attempts a JOIN metering.cost_subject_account_bindings b ON b.id=a.account_binding_id WHERE a.id=$1",
        [held.reservation_id],
      )
    ).rows[0]!.account_id;
    expect(
      (
        await reports.costSummary(owner, identity.productId, "stable", {
          ...query,
          account_id: randomUUID(),
        })
      ).items,
    ).toEqual([]);
    const accountSummary = await reports.accountCostSummary(owner, account, {
      from: query.from,
      to: query.to,
    });
    expect(accountSummary.items).toHaveLength(1);
    expect(accountSummary.items[0]).toMatchObject({
      key: identity.productId,
      product_id: identity.productId,
      environment: "stable",
      credits_micro: "40000000",
    });
    const metricQuery = { ...query, group_by: "metric", limit: "1" };
    const firstPage = await reports.costSummary(
      owner,
      identity.productId,
      "stable",
      metricQuery,
    );
    expect(firstPage.items).toHaveLength(1);
    expect(firstPage.items[0]!.key).toBe("ai.credit");
    expect(firstPage.nextCursor).toBeTruthy();
    const secondPage = await reports.costSummary(
      owner,
      identity.productId,
      "stable",
      { ...metricQuery, cursor: firstPage.nextCursor! },
    );
    expect(secondPage.items[0]!.key).not.toBe(firstPage.items[0]!.key);
    await expect(
      reports.costSummary(randomUUID(), identity.productId, "stable", {
        ...metricQuery,
        cursor: firstPage.nextCursor!,
      }),
    ).rejects.toMatchObject({ code: "OPS_REQUEST_INVALID" });
  });

  it("expires held reservations while retaining dispatched and unknown reservations", async () => {
    const attempts = [];
    for (let attempt_index = 0; attempt_index < 3; attempt_index++) {
      attempts.push(
        await service.begin(
          "atlas",
          identity,
          { ...begin("20"), attempt_index },
          randomUUID(),
        ),
      );
    }
    await service.dispatch(
      "atlas",
      identity,
      attempts[1]!.reservation_id,
      "1",
      randomUUID(),
    );
    await service.dispatch(
      "atlas",
      identity,
      attempts[2]!.reservation_id,
      "1",
      randomUUID(),
    );
    await service.settle(
      "atlas",
      attempts[2]!.reservation_id,
      fact("10", "unknown"),
      randomUUID(),
    );
    await pool.query(
      "UPDATE metering.operations_attempts SET expires_at=now()-interval '1 minute' WHERE execution_id=$1",
      [identity.id],
    );
    await Promise.all([service.expireHeld(), service.expireHeld()]);
    expect(
      (await service.receipt("atlas", attempts[0]!.reservation_id)).state,
    ).toBe("released");
    expect(
      (await service.receipt("atlas", attempts[1]!.reservation_id)).state,
    ).toBe("dispatched");
    expect(
      (await service.receipt("atlas", attempts[2]!.reservation_id)).state,
    ).toBe("unknown");
    expect(await pools()).toEqual([{ quota_used: "0", reserved: "40000000" }]);
  });
});
