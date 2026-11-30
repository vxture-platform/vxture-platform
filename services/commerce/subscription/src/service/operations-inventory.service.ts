/**
 * Operations inventory admission and receipts; no counter events or money writes.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category service
 * @author AI-Generated
 * @date 2026-11-30
 */
import type { Pool, PoolClient } from "pg";
import { InventoryRepository } from "../repository/inventory.repository";
import { OperationsCostRepository } from "../repository/operations-cost.repository";
import {
  costUuid,
  costEnvironment,
  costBody,
  OperationsCostError,
} from "./operations-cost.validation";
export interface InventoryIdentity {
  client_id: string;
  product_id: string;
  environment: "stable" | "beta";
  cost_subject_id: string;
  profile_revision: string;
}
/** @param claims Verified IdP claims. @returns Purpose-bound inventory scope. @throws OperationsCostError */
export function inventoryIdentity(
  claims: Record<string, unknown>,
): InventoryIdentity {
  const now = Date.now() / 1000;
  if (
    claims.aud !== "vxture" ||
    claims.purpose !== "operations_inventory" ||
    claims.scope !== "operations:storage:report" ||
    typeof claims.exp !== "number" ||
    !Number.isFinite(claims.exp) ||
    claims.exp <= now ||
    typeof claims.iat !== "number" ||
    !Number.isFinite(claims.iat) ||
    claims.iat > now + 60 ||
    claims.exp - claims.iat > 300 ||
    typeof claims.jti !== "string" ||
    !claims.jti ||
    [
      "sub",
      "workspace_id",
      "org_id",
      "tenant_id",
      "realm",
      "userType",
      "act",
      "delegated",
    ].some((k) => claims[k] !== undefined) ||
    typeof claims.client_id !== "string" ||
    !/^[\x21-\x7e]{1,64}$/.test(claims.client_id) ||
    typeof claims.profile_revision !== "string" ||
    !/^[1-9][0-9]{0,18}$/.test(claims.profile_revision) ||
    BigInt(claims.profile_revision) > 9223372036854775807n
  )
    throw new OperationsCostError("INVALID_TOKEN", 401);
  try {
    return {
      client_id: claims.client_id,
      product_id: costUuid(claims.product_id),
      environment: costEnvironment(String(claims.environment)),
      cost_subject_id: costUuid(claims.cost_subject_id),
      profile_revision: claims.profile_revision,
    };
  } catch {
    throw new OperationsCostError("INVALID_TOKEN", 401);
  }
}

// ============================================================================
// Authority locks serialize profile/client revocation with the actual write.
// ============================================================================
export class OperationsInventoryService {
  private readonly inventory: InventoryRepository;
  private readonly costs: OperationsCostRepository;
  constructor(private readonly pool: Pool) {
    this.inventory = new InventoryRepository(pool);
    this.costs = new OperationsCostRepository(pool);
  }
  private async authority(
    db: Pick<PoolClient, "query">,
    identity: InventoryIdentity,
  ) {
    const r = await db.query<{ allowed: boolean }>(
      "SELECT admin.lock_inventory_reporter($1,$2,$3,$4,$5) allowed",
      [
        identity.client_id,
        identity.product_id,
        identity.environment,
        identity.cost_subject_id,
        identity.profile_revision,
      ],
    );
    if (!r.rows[0]?.allowed)
      throw new OperationsCostError("REPORTER_REVOKED", 403);
  }
  /** @param identity Authenticated signed scope. @param input Absolute snapshot. @returns Ordered durable receipt. @throws OperationsCostError */
  async write(identity: InventoryIdentity, input: unknown) {
    const body = costBody(input, ["metric", "value", "observed_at"]);
    if (body.metric !== "storage.bytes")
      throw new OperationsCostError("REPORTER_SCOPE_MISMATCH", 403);
    if (
      typeof body.value !== "string" ||
      !/^(0|[1-9][0-9]{0,18})$/.test(body.value) ||
      BigInt(body.value) > 9223372036854775807n
    )
      throw new OperationsCostError("INVALID_GAUGE_VALUE", 422);
    if (
      typeof body.observed_at !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(body.observed_at)
    )
      throw new OperationsCostError("INVALID_REQUEST", 400);
    const observed = new Date(body.observed_at);
    if (
      !Number.isFinite(observed.getTime()) ||
      observed.toISOString() !== body.observed_at
    )
      throw new OperationsCostError("INVALID_REQUEST", 400);
    if (observed.getTime() > Date.now() + 300000)
      throw new OperationsCostError("FUTURE_OBSERVATION", 422);
    const result = await this.inventory.write(
      { productId: identity.product_id, subjectId: identity.cost_subject_id },
      "storage.bytes",
      body.value,
      observed,
      (db) => this.authority(db, identity),
    );
    return {
      scope: this.scope(
        identity.product_id,
        identity.environment,
        identity.cost_subject_id,
      ),
      metric: "storage.bytes",
      status: result.status,
      submitted: { value: body.value, observed_at: body.observed_at },
      current: {
        value: result.current.value,
        observed_at: result.current.observed_at.toISOString(),
      },
      received_at: result.current.received_at.toISOString(),
    };
  }
  private scope(product: string, environment: string, subject: string | null) {
    return {
      type: "operations" as const,
      product_id: product,
      environment,
      cost_subject_id: subject,
    };
  }
  /** @param identity Signed maintenance identity. @returns Own current inventory. @throws OperationsCostError */
  async own(identity: InventoryIdentity) {
    await this.authority(this.pool, identity);
    return this.read(identity.product_id, identity.environment);
  }
  /** @param productId Verified product UUID. @param environment Stable/beta. @returns Current inventory and explicit capacity. @throws OperationsCostError */
  async read(productId: string, environment: string) {
    const product = costUuid(productId),
      env = costEnvironment(environment),
      now = new Date();
    const subject = await this.costs.inventorySubject(product, env);
    const quotas = await this.costs.quotas(product, env);
    const quota =
      quotas.find((q) => q.metric === "storage.bytes")?.current ?? null;
    const snapshot = subject?.id
      ? await this.inventory.read(
          { productId: product, subjectId: subject?.id },
          "storage.bytes",
        )
      : null;
    const freshness = !snapshot
      ? "unreported"
      : now.getTime() -
            Math.min(
              snapshot.observed_at.getTime(),
              snapshot.received_at.getTime(),
            ) >
          900000
        ? "stale"
        : "current";
    const value = snapshot?.value ?? null;
    const remaining =
      quota && value !== null
        ? (BigInt(quota.limit) > BigInt(value)
            ? BigInt(quota.limit) - BigInt(value)
            : 0n
          ).toString()
        : null;
    const overage =
      quota && value !== null
        ? (BigInt(value) > BigInt(quota.limit)
            ? BigInt(value) - BigInt(quota.limit)
            : 0n
          ).toString()
        : null;
    const admission = !subject?.enabled
      ? "subject_disabled"
      : !quota
        ? "quota_unconfigured"
        : !snapshot
          ? "baseline_required"
          : freshness === "stale"
            ? "inventory_stale"
            : overage !== "0"
              ? "quota_exceeded"
              : !subject.admission || !subject.account_ready
                ? "subject_not_ready"
                : "allowed";
    return {
      scope: this.scope(product, env, subject?.id ?? null),
      as_of: now.toISOString(),
      items: [
        {
          metric: "storage.bytes",
          kind: "gauge",
          unit: "bytes",
          period: "none",
          value,
          observed_at: snapshot?.observed_at.toISOString() ?? null,
          received_at: snapshot?.received_at.toISOString() ?? null,
          freshness,
          stale_after_seconds: 900,
          quota: {
            configured: !!quota,
            limit: quota?.limit ?? null,
            remaining,
            overage,
          },
          admission,
        },
      ],
    };
  }
}
