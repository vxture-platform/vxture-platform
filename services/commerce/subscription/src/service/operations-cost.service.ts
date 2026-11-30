/**
 * Product × environment cost governance, independent of tenant subscriptions.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category service
 * @author AI-Generated
 * @date 2026-11-29
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { OperationsInventoryService } from "./operations-inventory.service";
import { OperationsCostRepository } from "../repository/operations-cost.repository";
import { OperationsReportRepository } from "../repository/operations-report.repository";
import type {
  AccountInput,
  CostPrecondition,
  QuotaInput,
  SubjectInput,
} from "../types/operations-cost.types";
import {
  costBody,
  costEffectiveTime,
  costEnvironment,
  costText,
  costUuid,
  invalidCostInput,
  nextOperationsBoundary,
  operationsQuantity,
  OperationsCostError,
} from "./operations-cost.validation";

interface PageQuery {
  limit?: string;
  cursor?: string;
  metric?: string;
  account_type?: string;
  enabled?: string;
  from?: string;
  to?: string;
  group_by?: string;
  task_id?: string;
  provider?: string;
  account_id?: string;
}
interface Cursor {
  identity: string;
  snapshot: string;
  offset: number;
  expires: number;
}

/** Operations configuration only; callers must apply live governance and step-up gates. */
export class OperationsCostService {
  private readonly repository: OperationsCostRepository;
  private readonly reports: OperationsReportRepository;
  private cursorKey: Promise<Buffer> | undefined;
  constructor(private readonly pool: Pool) {
    this.repository = new OperationsCostRepository(pool);
    this.reports = new OperationsReportRepository(pool);
  }

  // ==========================================================================
  // Input validation is also applied for non-HTTP consumers.
  // ==========================================================================
  private accountInput(input: unknown): AccountInput {
    const b = costBody(input, [
      "account_type",
      "display_name",
      "external_reference",
      "reason",
    ]);
    if (b.account_type !== "platform" && b.account_type !== "partner")
      return invalidCostInput("account_type");
    return {
      account_type: b.account_type,
      display_name: costText(b.display_name, "display_name", 128),
      external_reference:
        b.external_reference === null
          ? null
          : costText(b.external_reference, "external_reference", 128),
      reason: costText(b.reason, "reason", 500),
    };
  }
  private subjectInput(input: unknown): SubjectInput {
    const b = costBody(input, [
      "enabled",
      "account_id",
      "account_effective_from",
      "reason",
    ]);
    if (typeof b.enabled !== "boolean") return invalidCostInput("enabled");
    return {
      enabled: b.enabled,
      account_id: costUuid(b.account_id),
      account_effective_from: costText(
        b.account_effective_from,
        "account_effective_from",
        40,
      ),
      reason: costText(b.reason, "reason", 500),
    };
  }
  private quotaInput(input: unknown): QuotaInput {
    const b = costBody(input, ["limit", "period", "effective_from", "reason"]);
    if (b.period !== "none" && b.period !== "day" && b.period !== "month")
      return invalidCostInput("period");
    if (typeof b.limit !== "string" || b.limit.trim() !== b.limit)
      return invalidCostInput("limit");
    return {
      limit: costText(b.limit, "limit", 32),
      period: b.period,
      effective_from: costText(b.effective_from, "effective_from", 40),
      reason: costText(b.reason, "reason", 500),
    };
  }
  private revision(actual: string, condition: CostPrecondition): void {
    if (actual !== condition.revision)
      throw new OperationsCostError("OPS_REVISION_MISMATCH", 412);
  }

  /** @param actorId Governance employee. @param input Full account fields. @param condition CAS/replay headers. @returns Atomic result. @throws OperationsCostError */
  createAccount(actorId: string, input: unknown, condition: CostPrecondition) {
    const body = this.accountInput(input);
    return this.repository.transaction(
      costUuid(actorId),
      "accounts",
      body,
      condition,
      async (db) => {
        this.revision("0", condition);
        return {
          status: 201,
          value: await this.repository.createAccount(db, body),
        };
      },
      body.reason,
    );
  }

  /** @param productId Product UUID. @param environment stable/beta. @returns Effective configuration and readiness. @throws OperationsCostError */
  getSubject(productId: string, environment: string) {
    return this.repository.subject(
      costUuid(productId),
      costEnvironment(environment),
    );
  }

  /** @param actorId Governance employee. @param productId Product UUID. @param environment stable/beta. @param input Full state. @param condition CAS/replay headers. @returns Atomic result. @throws OperationsCostError */
  putSubject(
    actorId: string,
    productId: string,
    environment: string,
    input: unknown,
    condition: CostPrecondition,
  ) {
    const id = costUuid(productId),
      env = costEnvironment(environment),
      actor = costUuid(actorId);
    const body = this.subjectInput(input);
    // All writes for one subject serialize, including quota writes and first creation.
    return this.repository.transaction(
      actor,
      `subject/${id}/${env}`,
      body,
      condition,
      async (db, now) => {
        const current = await this.repository.subject(id, env, db, now);
        this.revision(current.revision, condition);
        if (body.enabled && !(await this.repository.admission(db, id, true)))
          throw new OperationsCostError(
            "OPS_SUBJECT_NOT_READY",
            409,
            "enabled",
          );
        const effective = costEffectiveTime(body.account_effective_from, now);
        const subjectId = await this.repository.saveSubject(
          db,
          id,
          env,
          body.enabled,
        );
        await this.repository.bind(
          db,
          subjectId,
          body.account_id,
          effective,
          actor,
          body.reason,
        );
        const value = await this.repository.subject(id, env, db, now);
        if (body.enabled && !value.ready)
          throw new OperationsCostError(
            "OPS_SUBJECT_NOT_READY",
            409,
            "enabled",
          );
        return {
          status: current.configured ? 200 : 201,
          value,
        };
      },
      body.reason,
    );
  }

  /** @param productId Product UUID. @param environment Stable/beta. @returns Independently gated resource configuration. @throws OperationsCostError */
  async resourceAvailability(productId: string, environment: string) {
    const id = costUuid(productId),
      env = costEnvironment(environment);
    const subject = await this.repository.subject(id, env),
      quotas = await this.repository.quotas(id, env),
      channels = await this.repository.resourceChannels(id, env);
    const storage = await new OperationsInventoryService(this.pool).read(
      id,
      env,
    );
    return quotas.map((q) => {
      const provider = q.provider_audience;
      const reason =
        q.kind === "gauge"
          ? storage.items[0]!.admission === "allowed"
            ? null
            : storage.items[0]!.admission
          : !subject.ready
            ? (subject.readiness_errors[0] ?? "SUBJECT_NOT_READY")
            : !q.current && q.quota_policy !== "observe"
              ? "QUOTA_REQUIRED"
              : provider && !channels.has(provider)
                ? "EXECUTION_CHANNEL_UNAVAILABLE"
                : null;
      const reasons =
        q.kind === "gauge"
          ? reason
            ? [reason]
            : []
          : [
              ...subject.readiness_errors,
              ...(!q.current && q.quota_policy !== "observe"
                ? ["QUOTA_REQUIRED"]
                : []),
              ...(provider && !channels.has(provider)
                ? ["EXECUTION_CHANNEL_UNAVAILABLE"]
                : []),
            ];
      return {
        metric: q.metric,
        kind: q.kind,
        quota_policy: q.quota_policy,
        provider_audience: provider,
        ready: reasons.length === 0,
        reason: reasons[0] ?? null,
        reasons,
      };
    });
  }

  /** @param actorId Governance employee. @param productId Product UUID. @param environment stable/beta. @param metric Registered cost-bearing metric. @param input Exact quantity and period. @param condition CAS/replay headers. @returns Atomic quota version. @throws OperationsCostError */
  putQuota(
    actorId: string,
    productId: string,
    environment: string,
    metric: string,
    input: unknown,
    condition: CostPrecondition,
  ) {
    const id = costUuid(productId),
      env = costEnvironment(environment),
      actor = costUuid(actorId);
    if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(metric))
      return invalidCostInput("metric");
    const body = this.quotaInput(input),
      amount = operationsQuantity(body.limit, metric);
    return this.repository.transaction(
      actor,
      `subject/${id}/${env}/quota/${metric}`,
      body,
      condition,
      async (db, now) => {
        // Lock the parent resource as well: different metric writes cannot race subject creation.
        await this.repository.lockSubject(db, id, env);
        const subject = await this.repository.subject(id, env, db, now);
        if (!subject.id)
          throw new OperationsCostError("OPS_SUBJECT_NOT_READY", 409);
        const current = (await this.repository.quotas(id, env, db, now)).find(
          (q) => q.metric === metric,
        );
        if (!current)
          throw new OperationsCostError("OPS_METRIC_INVALID", 400, "metric");
        if (current.quota_policy === "observe")
          return invalidCostInput("metric");
        if (current.kind === "gauge" && body.period !== "none")
          throw new OperationsCostError("OPS_REQUEST_INVALID", 400, "period");
        this.revision(current.revision, condition);
        let effective = costEffectiveTime(body.effective_from, now);
        if (current.current && current.current.period !== body.period) {
          const boundary = nextOperationsBoundary(
            now,
            current.current.period === "none"
              ? body.period
              : current.current.period,
          );
          if (body.effective_from === "immediate") effective = boundary;
          else if (effective.getTime() !== boundary.getTime())
            throw new OperationsCostError(
              "OPS_EFFECTIVE_TIME_INVALID",
              400,
              "effective_from",
            );
        }
        await this.repository.saveQuota(
          db,
          subject.id,
          metric,
          amount,
          body.period,
          effective,
          actor,
          body.reason,
          now,
        );
        const value = (await this.repository.quotas(id, env, db, now)).find(
          (q) => q.metric === metric,
        )!;
        return { status: current.configured ? 200 : 201, value };
      },
      body.reason,
    );
  }

  // ==========================================================================
  // Short-lived cursors are bound to caller, filters and a configuration snapshot.
  // ==========================================================================
  private batchInput(value: unknown) {
    const body = costBody(value, ["entries", "reason"]);
    const reason = costText(body.reason, "reason", 500);
    if (
      !Array.isArray(body.entries) ||
      !body.entries.length ||
      body.entries.length > 32
    )
      return invalidCostInput("entries");
    const entries = body.entries.map((value) => {
      const item = costBody(value, [
        "metric",
        "revision",
        "limit",
        "period",
        "effective_from",
      ]);
      const metric = costText(item.metric, "metric", 64);
      if (
        !/^[a-z][a-z0-9_.-]{0,63}$/.test(metric) ||
        typeof item.revision !== "string" ||
        !/^(0|[1-9][0-9]{0,18})$/.test(item.revision)
      )
        return invalidCostInput("entries");
      const quota = this.quotaInput({
        limit: item.limit,
        period: item.period,
        effective_from: item.effective_from,
        reason,
      });
      operationsQuantity(quota.limit, metric);
      return { metric, revision: item.revision, ...quota };
    });
    if (new Set(entries.map((e) => e.metric)).size !== entries.length)
      return invalidCostInput("entries");
    return { entries, reason };
  }

  /** @param productId Product UUID. @param environment Target environment. @param value Explicit template values. @returns Read-only proposal with current CAS revisions. @throws OperationsCostError */
  async previewQuotaBatch(
    productId: string,
    environment: string,
    value: unknown,
  ) {
    const id = costUuid(productId),
      env = costEnvironment(environment),
      body = this.batchInput(value);
    const [subject, quotas] = await Promise.all([
      this.repository.subject(id, env),
      this.repository.quotas(id, env),
    ]);
    if (!subject.id)
      throw new OperationsCostError("OPS_SUBJECT_NOT_READY", 409);
    const entries = body.entries.map((entry) => {
      const current = quotas.find((q) => q.metric === entry.metric);
      if (!current)
        throw new OperationsCostError("OPS_METRIC_INVALID", 400, "metric");
      if (entry.revision !== current.revision)
        throw new OperationsCostError("OPS_REVISION_MISMATCH", 412, "revision");
      if (current.quota_policy === "observe")
        throw new OperationsCostError("OPS_REQUEST_INVALID", 400, "metric");
      if (current.kind === "gauge" && entry.period !== "none")
        return invalidCostInput("period");
      const now = new Date();
      let effective = costEffectiveTime(entry.effective_from, now);
      if (current.current && current.current.period !== entry.period) {
        const boundary = nextOperationsBoundary(
          now,
          current.current.period === "none"
            ? entry.period
            : current.current.period,
        );
        if (entry.effective_from === "immediate") effective = boundary;
        else if (effective.getTime() !== boundary.getTime())
          return invalidCostInput("effective_from");
      }
      return {
        ...entry,
        unit: current.unit,
        quota_policy: current.quota_policy,
        previous: current.current,
        effective_at: effective.toISOString(),
      };
    });
    return {
      product_id: id,
      environment: env,
      subject_revision: subject.revision,
      entries,
      reason: body.reason,
    };
  }

  /** @param actorId Governance employee. @param productId Product UUID. @param environment Target environment. @param value Reviewed batch. @param condition Subject CAS and retry identity. @returns All quota changes committed atomically. @throws OperationsCostError */
  async putQuotaBatch(
    actorId: string,
    productId: string,
    environment: string,
    value: unknown,
    condition: CostPrecondition,
  ) {
    const id = costUuid(productId),
      env = costEnvironment(environment),
      actor = costUuid(actorId),
      body = this.batchInput(value);
    return this.repository.transaction(
      actor,
      `subject/${id}/${env}/quota-batch`,
      body,
      condition,
      async (db, now) => {
        await this.repository.lockSubject(db, id, env);
        const subject = await this.repository.subject(id, env, db, now);
        this.revision(subject.revision, condition);
        if (!subject.id)
          throw new OperationsCostError("OPS_SUBJECT_NOT_READY", 409);
        const quotas = await this.repository.quotas(id, env, db, now);
        for (const entry of body.entries) {
          const current = quotas.find((q) => q.metric === entry.metric);
          if (!current)
            throw new OperationsCostError("OPS_METRIC_INVALID", 400, "metric");
          this.revision(current.revision, {
            ...condition,
            revision: entry.revision,
          });
          if (
            current.quota_policy === "observe" ||
            (current.kind === "gauge" && entry.period !== "none")
          )
            return invalidCostInput("entries");
          let effective = costEffectiveTime(entry.effective_from, now);
          if (current.current && current.current.period !== entry.period) {
            const boundary = nextOperationsBoundary(
              now,
              current.current.period === "none"
                ? entry.period
                : current.current.period,
            );
            if (entry.effective_from === "immediate") effective = boundary;
            else if (effective.getTime() !== boundary.getTime())
              return invalidCostInput("effective_from");
          }
          await this.repository.saveQuota(
            db,
            subject.id,
            entry.metric,
            operationsQuantity(entry.limit, entry.metric),
            entry.period,
            effective,
            actor,
            body.reason,
            now,
          );
        }
        const journal = (
          await db.query<{ revision: string }>(
            "SELECT (COALESCE(max(revision),0)+1)::text revision FROM metering.operations_cost_events WHERE resource=$1",
            [`subject/${id}/${env}/quota-batch`],
          )
        ).rows[0]!;
        return {
          status: 200,
          value: {
            revision: journal.revision,
            subject_revision: subject.revision,
            items: (await this.repository.quotas(id, env, db, now)).filter(
              (q) => body.entries.some((e) => e.metric === q.metric),
            ),
          },
        };
      },
      body.reason,
    );
  }

  private async page<T>(
    items: T[],
    actor: string,
    resource: string,
    query: PageQuery,
  ) {
    this.cursorKey ??= this.repository.cursorKey().catch((error) => {
      this.cursorKey = undefined;
      throw error;
    });
    const cursorKey = await this.cursorKey;
    const { cursor, ...filters } = query;
    const limitText = query.limit ?? "50";
    if (!/^[1-9][0-9]{0,2}$/.test(limitText) || Number(limitText) > 100)
      return invalidCostInput("limit");
    const limit = Number(limitText);
    const identity = JSON.stringify({
      actor,
      resource,
      filters: Object.entries(filters).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      ),
    });
    const snapshot = createHash("sha256")
      .update(JSON.stringify(items))
      .digest("hex");
    let offset = 0;
    if (cursor) {
      if (cursor.length > 4096) return invalidCostInput("cursor");
      const [payload, signature, extra] = cursor.split(".");
      if (!payload || !signature || extra) return invalidCostInput("cursor");
      const expected = createHmac("sha256", cursorKey).update(payload).digest();
      const received = Buffer.from(signature, "base64url");
      if (
        received.length !== expected.length ||
        !timingSafeEqual(expected, received)
      )
        return invalidCostInput("cursor");
      let decoded: Cursor;
      try {
        decoded = JSON.parse(
          Buffer.from(payload, "base64url").toString(),
        ) as Cursor;
      } catch {
        return invalidCostInput("cursor");
      }
      if (decoded.expires < Date.now())
        throw new OperationsCostError("OPS_CURSOR_EXPIRED", 410, "cursor");
      if (decoded.identity !== identity) return invalidCostInput("cursor");
      if (decoded.snapshot !== snapshot)
        throw new OperationsCostError("OPS_CURSOR_CHANGED", 409, "cursor");
      offset = decoded.offset;
    }
    const next = offset + limit;
    let nextCursor: string | null = null;
    if (next < items.length) {
      const payload = Buffer.from(
        JSON.stringify({
          identity,
          snapshot,
          offset: next,
          expires: Date.now() + 300_000,
        }),
      ).toString("base64url");
      nextCursor = `${payload}.${createHmac("sha256", cursorKey).update(payload).digest("base64url")}`;
    }
    return { items: items.slice(offset, next), nextCursor };
  }
  /** @param actor Caller identity. @param query Supported list filters. @returns Caller-bound page. @throws OperationsCostError */
  async listAccounts(actor: string, query: PageQuery) {
    if (
      Object.keys(query).some(
        (k) => !["account_type", "enabled", "limit", "cursor"].includes(k),
      )
    )
      return invalidCostInput("query");
    if (
      query.account_type !== undefined &&
      !["platform", "partner"].includes(query.account_type)
    )
      return invalidCostInput("account_type");
    if (
      query.enabled !== undefined &&
      !["true", "false"].includes(query.enabled)
    )
      return invalidCostInput("enabled");
    const rows = (await this.repository.accounts()).filter(
      (a) =>
        (!query.account_type || a.account_type === query.account_type) &&
        (query.enabled === undefined ||
          a.enabled === (query.enabled === "true")),
    );
    return this.page(rows, actor, "accounts", query);
  }
  /** @param actor Caller identity. @param productId Product UUID. @param environment stable/beta. @param query Supported list filters. @returns Configuration page without invented usage. @throws OperationsCostError */
  async listQuotas(
    actor: string,
    productId: string,
    environment: string,
    query: PageQuery,
  ) {
    if (
      Object.keys(query).some((k) => !["metric", "limit", "cursor"].includes(k))
    )
      return invalidCostInput("query");
    const rows = (
      await this.repository.quotas(
        costUuid(productId),
        costEnvironment(environment),
      )
    ).filter((q) => !query.metric || q.metric === query.metric);
    return this.page(rows, actor, `quotas/${productId}/${environment}`, query);
  }

  /** @param actor Verified governance employee. @param productId Scoped product. @param environment Stable/beta. @param kind Quantity or money. @param query UTC range and grouping. @returns Signed snapshot page. @throws OperationsCostError */
  async report(
    actor: string,
    productId: string,
    environment: string,
    kind: "usage" | "costs",
    query: PageQuery,
  ) {
    if (
      Object.keys(query).some(
        (k) => !["from", "to", "group_by", "limit", "cursor"].includes(k),
      )
    )
      return invalidCostInput("query");
    const id = costUuid(productId),
      env = costEnvironment(environment);
    const parse = (value: unknown, field: string) => {
      if (
        typeof value !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value) ||
        !Number.isFinite(Date.parse(value))
      )
        return invalidCostInput(field);
      const date = new Date(value);
      if (
        date.toISOString().replace(".000Z", "Z") !== value.replace(".000Z", "Z")
      )
        return invalidCostInput(field);
      return date;
    };
    const from = parse(query.from, "from"),
      to = parse(query.to, "to"),
      group = query.group_by ?? "day";
    if (
      to <= from ||
      to.getTime() - from.getTime() > (kind === "usage" ? 31 : 366) * 86400000
    )
      return invalidCostInput("to");
    if (
      !(
        kind === "usage"
          ? ["day", "month", "provider", "metric"]
          : ["day", "month", "provider"]
      ).includes(group)
    )
      return invalidCostInput("group_by");
    await this.reports.product(id);
    const rows = await this.reports.report(
      id,
      env,
      kind,
      from.toISOString(),
      to.toISOString(),
      group,
    );
    if (rows.length > 10000)
      throw new OperationsCostError("OPS_REPORT_TOO_LARGE", 400, "from");
    return this.page(rows, actor, `${kind}/${id}/${env}`, query);
  }

  /** @param actor Verified employee. @param productId Product scope. @param environment Stable/beta. @param query Bounded UTC range and exact filters. @returns Raw attempt records. @throws OperationsCostError */
  async usageDetails(
    actor: string,
    productId: string,
    environment: string,
    query: PageQuery,
  ) {
    if (
      Object.keys(query).some(
        (k) =>
          ![
            "from",
            "to",
            "task_id",
            "provider",
            "metric",
            "limit",
            "cursor",
          ].includes(k),
      )
    )
      return invalidCostInput("query");
    const id = costUuid(productId),
      env = costEnvironment(environment);
    const from = query.from,
      to = query.to;
    if (
      !from ||
      !to ||
      ![from, to].every(
        (v) =>
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(v) &&
          Number.isFinite(Date.parse(v)) &&
          new Date(v).toISOString().replace(".000Z", "Z") ===
            v.replace(".000Z", "Z"),
      )
    )
      return invalidCostInput("from");
    const duration = Date.parse(to) - Date.parse(from);
    if (duration <= 0 || duration > 31 * 86400000)
      return invalidCostInput("to");
    for (const name of ["task_id", "provider", "metric"] as const)
      if (
        query[name] !== undefined &&
        !/^[\x21-\x7e]{1,128}$/.test(query[name]!)
      )
        return invalidCostInput(name);
    await this.reports.product(id);
    const rows = await this.reports.usage(id, env, from, to, query);
    if (rows.length > 10000)
      throw new OperationsCostError("OPS_REPORT_TOO_LARGE", 400, "from");
    return this.page(rows, actor, `usage-details/${id}/${env}`, query);
  }

  // ==========================================================================
  // Governance reports retain responsibility as it was at the actual call.
  // ==========================================================================
  private costRange(query: PageQuery, accountReport: boolean) {
    const allowed = accountReport
      ? ["from", "to", "group_by", "limit", "cursor"]
      : ["from", "to", "group_by", "account_id", "limit", "cursor"];
    if (Object.keys(query).some((key) => !allowed.includes(key)))
      return invalidCostInput("query");
    const { from, to } = query;
    if (
      !from ||
      !to ||
      ![from, to].every(
        (v) =>
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(v) &&
          Number.isFinite(Date.parse(v)) &&
          new Date(v).toISOString().replace(".000Z", "Z") ===
            v.replace(".000Z", "Z"),
      )
    )
      return invalidCostInput("from");
    const duration = Date.parse(to) - Date.parse(from);
    if (duration <= 0 || duration > 366 * 86400000)
      return invalidCostInput("to");
    const group = query.group_by ?? (accountReport ? "product" : "day");
    if (
      !(
        accountReport
          ? ["product", "environment"]
          : ["day", "month", "provider", "metric"]
      ).includes(group)
    )
      return invalidCostInput("group_by");
    return { from, to, group };
  }

  /** @param actor Verified governance caller. @param productId Product UUID. @param environment Stable/beta. @param query UTC range and historical account filter. @returns Separate quantity and currency aggregates. @throws OperationsCostError */
  async costSummary(
    actor: string,
    productId: string,
    environment: string,
    query: PageQuery,
    taskId?: string,
  ) {
    const id = costUuid(productId),
      env = costEnvironment(environment);
    const { from, to, group } = this.costRange(query, false);
    const accountId =
      query.account_id === undefined ? undefined : costUuid(query.account_id);
    await this.reports.product(id);
    const rows = await this.reports.costs(
      {
        productId: id,
        environment: env,
        ...(accountId ? { accountId } : {}),
        ...(taskId ? { taskId } : {}),
      },
      from,
      to,
      group,
    );
    if (rows.length > 10000)
      throw new OperationsCostError("OPS_REPORT_TOO_LARGE", 400, "from");
    return this.page(
      rows,
      actor,
      `cost-summary/${id}/${env}/${taskId ?? "all"}`,
      query,
    );
  }

  /** @param actor Verified governance caller. @param accountId Historical responsibility account. @param query UTC range and product/environment grouping. @returns Cross-product cost groups. @throws OperationsCostError */
  async accountCostSummary(actor: string, accountId: string, query: PageQuery) {
    const id = costUuid(accountId),
      { from, to, group } = this.costRange(query, true);
    await this.reports.account(id);
    const rows = await this.reports.costs({ accountId: id }, from, to, group);
    if (rows.length > 10000)
      throw new OperationsCostError("OPS_REPORT_TOO_LARGE", 400, "from");
    return this.page(rows, actor, `account-cost-summary/${id}`, query);
  }
}
