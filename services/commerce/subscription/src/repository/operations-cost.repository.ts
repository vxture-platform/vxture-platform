/**
 * Transactional persistence for operations cost governance.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category repository
 * @author AI-Generated
 * @date 2026-11-29
 */
import { createHash, randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type {
  CostAccount,
  CostCommandResult,
  CostPrecondition,
  OperationsEnvironment,
  OperationsCostSubject,
  OperationsQuota,
  QuotaConfiguration,
} from "../types/operations-cost.types";
import { OperationsCostError } from "../service/operations-cost.validation";

type Db = Pick<PoolClient, "query">;
interface BindingRow {
  id: string;
  account_id: string;
  effective_from: Date;
  effective_to: Date | null;
  account_enabled: boolean;
}
interface SubjectRow {
  id: string;
  enabled: boolean;
  revision: string;
}
interface QuotaRow {
  quota_policy: "observe" | "hard";
  provider_audience: string | null;
  kind: "counter" | "gauge";
  metric_key: string;
  metric_unit: string | null;
  revision: string | null;
  versions: VersionRow[] | null;
}
interface VersionRow {
  revision: string;
  limit: string;
  scale: number;
  period: "none" | "day" | "month";
  effective_from: string;
}
const iso = (date: Date) => date.toISOString();
function quotaVersion(row: VersionRow): QuotaConfiguration {
  const raw = row.limit.padStart(row.scale + 1, "0");
  let fractionEnd = raw.length;
  const integerEnd = raw.length - row.scale;
  while (fractionEnd > integerEnd && raw[fractionEnd - 1] === "0")
    fractionEnd -= 1;
  const fraction = raw.slice(integerEnd, fractionEnd);
  const limit = row.scale
    ? `${raw.slice(0, integerEnd)}${fraction ? `.${fraction}` : ""}`
    : raw;
  return {
    revision: row.revision,
    limit,
    period: row.period,
    effective_from: new Date(row.effective_from).toISOString(),
  };
}

// ============================================================================
// Only this repository accesses configuration tables.
// ============================================================================
export class OperationsCostRepository {
  constructor(private readonly pool: Pool) {}

  async transaction<T>(
    actorId: string,
    resource: string,
    input: unknown,
    condition: CostPrecondition,
    action: (db: PoolClient, now: Date) => Promise<CostCommandResult<T>>,
    reason: string,
  ): Promise<CostCommandResult<T>> {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      // Same-resource serialization covers first creation, CAS and replay atomically.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        resource,
      ]);
      const hash = createHash("sha256")
        .update(JSON.stringify({ input, revision: condition.revision }))
        .digest("hex");
      const replay = await db.query<{
        request_hash: string;
        response: CostCommandResult<T>;
      }>(
        "SELECT request_hash,response FROM metering.operations_cost_commands WHERE actor_id=$1 AND resource=$2 AND idempotency_key=$3",
        [actorId, resource, condition.idempotencyKey],
      );
      if (replay.rows[0]) {
        if (replay.rows[0].request_hash !== hash)
          throw new OperationsCostError("OPS_IDEMPOTENCY_CONFLICT", 409);
        await db.query("COMMIT");
        return replay.rows[0].response;
      }
      const { rows } = await db.query<{ now: Date }>(
        "SELECT clock_timestamp() AS now",
      );
      const result = await action(db, rows[0]!.now);
      const revision = (result.value as { revision: string }).revision;
      const eventResource =
        resource === "accounts"
          ? `account/${(result.value as { id: string }).id}`
          : resource;
      await db.query(
        "INSERT INTO metering.operations_cost_events(resource,revision,actor_id,reason,snapshot) VALUES($1,$2,$3,$4,$5)",
        [
          eventResource,
          revision,
          actorId,
          reason,
          JSON.stringify(result.value),
        ],
      );
      await db.query(
        "INSERT INTO metering.operations_cost_commands(actor_id,resource,idempotency_key,request_hash,response) VALUES($1,$2,$3,$4,$5)",
        [
          actorId,
          resource,
          condition.idempotencyKey,
          hash,
          JSON.stringify(result),
        ],
      );
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK");
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "23505"
      )
        throw new OperationsCostError("OPS_IDEMPOTENCY_CONFLICT", 409);
      throw error;
    } finally {
      db.release();
    }
  }

  async accounts(db: Db = this.pool): Promise<CostAccount[]> {
    return (
      await db.query<CostAccount>(
        "SELECT id,account_type,display_name,external_reference,enabled,revision::text FROM metering.cost_accounts ORDER BY id",
      )
    ).rows;
  }
  async cursorKey(): Promise<Buffer> {
    await this.pool.query(
      "INSERT INTO metering.operations_cost_cursor_key(id,secret) VALUES(1,$1) ON CONFLICT(id) DO NOTHING",
      [randomBytes(32).toString("hex")],
    );
    const result = await this.pool.query<{ secret: string }>(
      "SELECT secret FROM metering.operations_cost_cursor_key WHERE id=1",
    );
    return Buffer.from(result.rows[0]!.secret, "hex");
  }
  async lockSubject(
    db: Db,
    productId: string,
    environment: OperationsEnvironment,
  ): Promise<void> {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `subject/${productId}/${environment}`,
    ]);
  }
  async createAccount(
    db: Db,
    input: {
      account_type: string;
      display_name: string;
      external_reference: string | null;
    },
  ): Promise<CostAccount> {
    return (
      await db.query<CostAccount>(
        "INSERT INTO metering.cost_accounts(account_type,display_name,external_reference) VALUES($1,$2,$3) RETURNING id,account_type,display_name,external_reference,enabled,revision::text",
        [input.account_type, input.display_name, input.external_reference],
      )
    ).rows[0]!;
  }
  async product(db: Db, id: string): Promise<void> {
    const result = await db.query(
      "SELECT id FROM product.products WHERE id=$1 AND layer IN ('L2','L3')",
      [id],
    );
    if (!result.rowCount)
      throw new OperationsCostError("OPS_RESOURCE_NOT_FOUND", 404);
  }
  async admission(db: Db, productId: string, lock = false): Promise<boolean> {
    const productOperations = await db.query<{ enabled: boolean }>(
      `SELECT enabled FROM admin.product_operations WHERE product_id=$1 ${lock ? "FOR SHARE" : ""}`,
      [productId],
    );
    const owners = await db.query(
      `SELECT a.id FROM admin.product_operations_members m JOIN admin.operator_account a ON a.id=m.operator_id WHERE m.product_id=$1 AND m.role='owner' AND m.revoked_at IS NULL AND a.status='active' AND a.deleted_at IS NULL AND a.is_workforce_visible ${lock ? "FOR SHARE OF m,a" : ""}`,
      [productId],
    );
    return productOperations.rows[0]?.enabled === true && !!owners.rowCount;
  }
  async executionProfile(
    db: Db,
    productId: string,
    environment: string,
  ): Promise<boolean> {
    return !!(
      await db.query(
        `SELECT 1 FROM appoidc.oidc_clients c
      JOIN admin.operations_execution_profiles x ON x.client_id=c.client_id
      JOIN product.products p ON p.id=c.product_id
      WHERE c.product_id=$1 AND c.release_channel=$2 AND c.realm='workforce' AND c.client_kind='product'
        AND c.status='active' AND c.token_endpoint_auth_method='client_secret_basic' AND x.enabled
        AND p.status='active' AND p.deleted_at IS NULL
        AND EXISTS(SELECT 1 FROM admin.operations_provider_profiles y
          JOIN appoidc.oidc_clients provider ON provider.client_id=y.audience AND provider.status='active' AND provider.client_kind='platform'
          WHERE y.enabled AND y.profile='cost-subject-v1')`,
        [productId, environment],
      )
    ).rowCount;
  }
  async resourceChannels(
    productId: string,
    environment: OperationsEnvironment,
  ) {
    const result = await this.pool.query<{ audience: string }>(
      `SELECT y.audience FROM appoidc.oidc_clients c
      JOIN product.products p ON p.id=c.product_id AND p.status='active' AND p.deleted_at IS NULL
      JOIN admin.operations_execution_profiles x ON x.client_id=c.client_id AND x.enabled
      JOIN admin.operations_provider_profiles y ON y.enabled AND y.profile='cost-subject-v1'
      JOIN appoidc.oidc_clients provider ON provider.client_id=y.audience AND provider.status='active' AND provider.client_kind='platform'
      WHERE c.product_id=$1 AND c.release_channel=$2 AND c.realm='workforce' AND c.client_kind='product'
      AND c.status='active' AND c.token_endpoint_auth_method='client_secret_basic'`,
      [productId, environment],
    );
    return new Set(result.rows.map((r) => r.audience));
  }
  async inventorySubject(
    productId: string,
    environment: OperationsEnvironment,
  ) {
    await this.product(this.pool, productId);
    const result = await this.pool.query<{
      id: string;
      enabled: boolean;
      admission: boolean;
      account_ready: boolean;
    }>(
      `SELECT c.id,c.enabled,admin.inventory_admission($1,$2) admission,
       EXISTS(SELECT 1 FROM metering.cost_subject_account_bindings b JOIN metering.cost_accounts a ON a.id=b.account_id
       WHERE b.subject_id=c.id AND b.effective_from<=now() AND (b.effective_to IS NULL OR b.effective_to>now()) AND a.enabled) account_ready
       FROM metering.cost_subjects c WHERE c.product_id=$1 AND c.environment=$2 AND c.kind='product_operations'`,
      [productId, environment],
    );
    return result.rows[0] ?? null;
  }
  async subject(
    productId: string,
    environment: OperationsEnvironment,
    db: Db = this.pool,
    now = new Date(),
  ): Promise<OperationsCostSubject> {
    await this.product(db, productId);
    const row = (
      await db.query<SubjectRow>(
        "SELECT id,enabled,revision::text FROM metering.cost_subjects WHERE product_id=$1 AND environment=$2 AND kind='product_operations'",
        [productId, environment],
      )
    ).rows[0];
    const errors: string[] = [];
    if (!row?.enabled) errors.push("SUBJECT_DISABLED");
    if (!(await this.admission(db, productId)))
      errors.push("OPERATIONS_OWNER_REQUIRED");
    const bindings = row
      ? (
          await db.query<BindingRow>(
            "SELECT b.*,a.enabled AS account_enabled FROM metering.cost_subject_account_bindings b JOIN metering.cost_accounts a ON a.id=b.account_id WHERE b.subject_id=$1 AND (b.effective_to IS NULL OR b.effective_to>$2) ORDER BY b.effective_from",
            [row.id, now],
          )
        ).rows
      : [];
    const current = bindings.find(
      (b) =>
        b.effective_from <= now && (!b.effective_to || b.effective_to > now),
    );
    if (!current?.account_enabled) errors.push("COST_ACCOUNT_REQUIRED");
    const project = (b: BindingRow | undefined) =>
      b
        ? {
            id: b.id,
            account_id: b.account_id,
            effective_from: iso(b.effective_from),
            effective_to: b.effective_to ? iso(b.effective_to) : null,
          }
        : null;
    return {
      id: row?.id ?? null,
      product_id: productId,
      environment,
      purpose: "product_operations",
      configured: !!row,
      enabled: row?.enabled ?? false,
      ready: errors.length === 0,
      readiness_errors: errors,
      revision: row?.revision ?? "0",
      account_binding: project(current),
      pending_account_binding: project(
        bindings.find((b) => b.effective_from > now),
      ),
      execution_available:
        errors.length === 0 &&
        (await this.executionProfile(db, productId, environment)),
    };
  }

  async saveSubject(
    db: Db,
    productId: string,
    environment: OperationsEnvironment,
    enabled: boolean,
  ): Promise<string> {
    return (
      await db.query<{ id: string }>(
        "INSERT INTO metering.cost_subjects(kind,product_id,environment,enabled,revision) VALUES('product_operations',$1,$2,$3,1) ON CONFLICT(product_id,environment) DO UPDATE SET enabled=EXCLUDED.enabled,revision=cost_subjects.revision+1,updated_at=now() RETURNING id",
        [productId, environment, enabled],
      )
    ).rows[0]!.id;
  }
  async bind(
    db: Db,
    subjectId: string,
    accountId: string,
    effective: Date,
    actorId: string,
    reason: string,
  ): Promise<void> {
    const account = await db.query(
      "SELECT id FROM metering.cost_accounts WHERE id=$1 AND enabled",
      [accountId],
    );
    if (!account.rowCount)
      throw new OperationsCostError(
        "OPS_RESOURCE_NOT_FOUND",
        404,
        "account_id",
      );
    const rows = (
      await db.query<BindingRow>(
        "SELECT * FROM metering.cost_subject_account_bindings WHERE subject_id=$1 ORDER BY effective_from DESC LIMIT 1 FOR UPDATE",
        [subjectId],
      )
    ).rows;
    const last = rows[0];
    if (
      last?.account_id === accountId &&
      (!last.effective_to || last.effective_to > effective)
    )
      return;
    // A scheduled responsibility transfer must be resolved before another is scheduled.
    if (last && last.effective_from >= effective)
      throw new OperationsCostError(
        "OPS_EFFECTIVE_TIME_INVALID",
        400,
        "account_effective_from",
      );
    if (last && !last.effective_to)
      await db.query(
        "UPDATE metering.cost_subject_account_bindings SET effective_to=$2 WHERE id=$1",
        [last.id, effective],
      );
    await db.query(
      "INSERT INTO metering.cost_subject_account_bindings(subject_id,account_id,effective_from,actor_id,reason) VALUES($1,$2,$3,$4,$5)",
      [subjectId, accountId, effective, actorId, reason],
    );
  }

  // ==========================================================================
  // Reads project current counters without creating or resetting a quota pool.
  // ==========================================================================
  async quotas(
    productId: string,
    environment: OperationsEnvironment,
    db: Db = this.pool,
    now = new Date(),
  ): Promise<OperationsQuota[]> {
    await this.product(db, productId);
    const rows = (
      await db.query<QuotaRow>(
        `WITH metrics AS (
      SELECT metric_key,metric_unit,kind,quota_policy,provider_audience FROM product.platform_metrics WHERE status='active'
      UNION ALL SELECT metric_key,metric_unit,'counter' AS kind,'hard',NULL FROM product.product_metrics WHERE product_id=$1 AND merge_strategy='pool' AND cost_class='cost_bearing'
      AND NOT EXISTS(SELECT 1 FROM product.platform_metrics pm WHERE pm.metric_key=product_metrics.metric_key)
    ) SELECT m.metric_key,m.metric_unit,m.kind,m.quota_policy,m.provider_audience,s.revision::text,
      (SELECT jsonb_agg(jsonb_build_object('revision',v.revision::text,'limit',v.quota_limit::text,'scale',v.amount_scale,'period',v.reset_period,'effective_from',v.effective_from) ORDER BY v.effective_from DESC,v.revision DESC)
       FROM metering.operations_quota_versions v WHERE v.setting_id=s.id AND v.superseded_at IS NULL) AS versions
      FROM metrics m LEFT JOIN metering.cost_subjects c ON c.product_id=$1 AND c.environment=$2 AND c.kind='product_operations'
      LEFT JOIN metering.operations_quota_settings s ON s.subject_id=c.id AND s.metric_key=m.metric_key ORDER BY m.metric_key`,
        [productId, environment],
      )
    ).rows;
    const counters = (
      await db.query<{ metric_key: string; used: string; reserved: string }>(
        `WITH configured AS (
      SELECT s.id,s.metric_key,c.enabled,v.reset_period,v.revision,
        (SELECT min(h.effective_from) FROM metering.operations_quota_versions h
         WHERE h.setting_id=s.id AND h.superseded_at IS NULL AND h.effective_from<=$3
           AND h.reset_period=v.reset_period AND h.revision>COALESCE((SELECT max(d.revision)
             FROM metering.operations_quota_versions d WHERE d.setting_id=s.id AND d.superseded_at IS NULL
               AND d.effective_from<=$3 AND d.reset_period<>v.reset_period),0)) epoch
      FROM metering.operations_quota_settings s JOIN metering.cost_subjects c ON c.id=s.subject_id
      JOIN LATERAL(SELECT * FROM metering.operations_quota_versions v WHERE v.setting_id=s.id
        AND v.effective_from<=$3 AND v.superseded_at IS NULL ORDER BY effective_from DESC,revision DESC LIMIT 1)v ON true
      WHERE c.product_id=$1 AND c.environment=$2
    ) SELECT v.metric_key,COALESCE(q.quota_used,0)::text used,COALESCE(p.reserved,0)::text reserved
      FROM configured v LEFT JOIN metering.operations_quota_periods p ON p.setting_id=v.id
        AND p.period_start=date_trunc('milliseconds',GREATEST(v.epoch,CASE v.reset_period
          WHEN 'day' THEN date_trunc('day',$3::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
          WHEN 'month' THEN date_trunc('month',$3::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
          ELSE v.epoch END))
      LEFT JOIN metering.quota_pools q ON q.id=p.pool_id`,
        [productId, environment, now],
      )
    ).rows;
    const gauges = (
      await db.query<{ metric_key: string; value: string }>(
        `SELECT g.metric_key,g.value::text FROM metering.usage_gauges g JOIN metering.cost_subjects c ON c.id=g.cost_subject_id
       WHERE c.product_id=$1 AND c.environment=$2 AND c.kind='product_operations'`,
        [productId, environment],
      )
    ).rows;
    const observations = (
      await db.query<{ metric_key: string; used: string }>(
        `SELECT u.metric_key,sum(u.total_amount)::text used FROM metering.usage_events u
       JOIN metering.cost_subjects c ON c.id=u.cost_subject_id JOIN product.platform_metrics m ON m.metric_key=u.metric_key
       WHERE c.product_id=$1 AND c.environment=$2 AND c.kind='product_operations' AND m.quota_policy='observe'
       GROUP BY u.metric_key`,
        [productId, environment],
      )
    ).rows;
    return rows.map((row) => {
      const versions = row.versions ?? [];
      const current = versions.find((v) => new Date(v.effective_from) <= now);
      const pending = versions.find((v) => new Date(v.effective_from) > now);
      const latest = versions.reduce<VersionRow | undefined>(
        (a, b) => (!a || BigInt(b.revision) > BigInt(a.revision) ? b : a),
        undefined,
      );
      const measured =
        row.kind === "gauge"
          ? undefined
          : counters.find((c) => c.metric_key === row.metric_key);
      const observed = observations.find(
        (o) => o.metric_key === row.metric_key,
      );
      const usage =
        row.quota_policy === "observe"
          ? observed
            ? { used: observed.used }
            : {}
          : current && measured
            ? (() => {
                const used = BigInt(measured.used),
                  reserved = BigInt(measured.reserved),
                  limit = BigInt(current.limit);
                const decimal = (value: bigint) =>
                  quotaVersion({ ...current, limit: value.toString() }).limit;
                return {
                  used: decimal(used),
                  reserved: decimal(reserved),
                  remaining: decimal(
                    limit > used + reserved ? limit - used - reserved : 0n,
                  ),
                  overage: decimal(used > limit ? used - limit : 0n),
                };
              })()
            : {};
      const gauge = gauges.find((g) => g.metric_key === row.metric_key);
      const gaugeUsage = gauge
        ? {
            value: gauge.value,
            ...(current
              ? {
                  remaining: (BigInt(current.limit) > BigInt(gauge.value)
                    ? BigInt(current.limit) - BigInt(gauge.value)
                    : 0n
                  ).toString(),
                  overage: (BigInt(gauge.value) > BigInt(current.limit)
                    ? BigInt(gauge.value) - BigInt(current.limit)
                    : 0n
                  ).toString(),
                }
              : {}),
          }
        : { value: null };
      return {
        quota_policy: row.quota_policy,
        provider_audience: row.provider_audience,
        kind: row.kind,
        metric: row.metric_key,
        unit: row.metric_unit,
        configured: !!latest,
        revision: row.revision ?? "0",
        configuration: latest ? quotaVersion(latest) : null,
        current: current ? quotaVersion(current) : null,
        pending: pending ? quotaVersion(pending) : null,
        metering_available:
          row.quota_policy === "observe"
            ? !!observed
            : !!current && (row.kind === "gauge" ? !!gauge : !!measured),
        ...(row.kind === "gauge" ? gaugeUsage : usage),
      };
    });
  }
  async saveQuota(
    db: Db,
    subjectId: string,
    metric: string,
    amount: bigint,
    period: string,
    effective: Date,
    actorId: string,
    reason: string,
    now: Date,
  ): Promise<void> {
    const setting = (
      await db.query<{ id: string; revision: string }>(
        "INSERT INTO metering.operations_quota_settings(subject_id,metric_key,revision) VALUES($1,$2,1) ON CONFLICT(subject_id,metric_key) DO UPDATE SET revision=operations_quota_settings.revision+1 RETURNING id,revision::text",
        [subjectId, metric],
      )
    ).rows[0]!;
    await db.query(
      "UPDATE metering.operations_quota_versions SET superseded_at=$2 WHERE setting_id=$1 AND effective_from>$2 AND superseded_at IS NULL",
      [setting.id, now],
    );
    await db.query(
      "INSERT INTO metering.operations_quota_versions(setting_id,revision,quota_limit,amount_scale,reset_period,effective_from,actor_id,reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
      [
        setting.id,
        setting.revision,
        amount.toString(),
        metric === "ai.credit" ? 6 : 0,
        period,
        effective,
        actorId,
        reason,
      ],
    );
  }
}
