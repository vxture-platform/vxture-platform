/**
 * Provider attempt orchestration; live authority and metering share no tenant fallback.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category service
 * @author AI-Generated
 * @date 2026-11-30
 */
import type { Pool } from "pg";
import { OperationsMeteringRepository } from "../repository/operations-metering.repository";
import {
  costBody,
  costText,
  costUuid,
  operationsQuantity,
  OperationsCostError,
} from "./operations-cost.validation";
import type {
  OperationsAuthorityCheck,
  OperationsBeginInput,
  OperationsExecutionIdentity,
  OperationsSettleInput,
} from "../types/operations-metering.types";

function invalid(field: string): never {
  throw new OperationsCostError("OPS_REQUEST_INVALID", 400, field);
}
const ascii = (value: unknown, field: string, max = 128) => {
  const result = costText(value, field, max);
  if (!/^[\x21-\x7e]+$/.test(result)) return invalid(field);
  return result;
};
function key(value: string) {
  if (!/^[\x21-\x7e]{1,128}$/.test(value))
    throw new OperationsCostError("OPS_PRECONDITION_REQUIRED", 428);
}
function revision(value: string) {
  if (!/^(0|[1-9][0-9]{0,18})$/.test(value))
    throw new OperationsCostError("OPS_PRECONDITION_REQUIRED", 428);
}

// ============================================================================
// Raw facts may settle after revocation; new begin/dispatch must be authorized.
// ============================================================================
export class OperationsMeteringService {
  private readonly repository: OperationsMeteringRepository;
  constructor(
    pool: Pool,
    private readonly authority: OperationsAuthorityCheck,
  ) {
    this.repository = new OperationsMeteringRepository(pool);
  }
  private reporter(
    value: string,
    identity?: OperationsExecutionIdentity,
  ): void {
    if (
      !["atlas", "runos"].includes(value) ||
      (identity && identity.audience !== value)
    )
      throw new OperationsCostError("OPS_POLICY_DENIED", 403);
  }

  /** @param limit Bounded maintenance batch. @returns Released held reservations. @throws OperationsCostError */
  async expireHeld(limit = 100): Promise<number> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      return invalid("limit");
    return this.repository.transaction("operations/held-expiry", (db) =>
      this.repository.expireHeld(db, limit),
    );
  }
  /** @param reporter Verified delegated reporter. @param identity Signed execution identity. @param value Exact upper bounds. @param idempotencyKey Durable command key. @returns Reservation, never permission to dispatch upstream. @throws OperationsCostError */
  async begin(
    reporter: string,
    identity: OperationsExecutionIdentity,
    value: unknown,
    idempotencyKey: string,
  ) {
    this.reporter(reporter, identity);
    key(idempotencyKey);
    costUuid(identity.id);
    costUuid(identity.subjectId);
    const b = costBody(value, [
      "call_id",
      "attempt_index",
      "capability_ref",
      "bounds",
      "estimate_version",
      ...(value &&
      typeof value === "object" &&
      Object.hasOwn(value, "provider_code")
        ? ["provider_code"]
        : []),
    ]);
    if (
      !Number.isInteger(b.attempt_index) ||
      Number(b.attempt_index) < 0 ||
      Number(b.attempt_index) > 65535
    )
      return invalid("attempt_index");
    if (!Array.isArray(b.bounds) || !b.bounds.length || b.bounds.length > 32)
      return invalid("bounds");
    const bounds = b.bounds.map((v) => {
      const item = costBody(v, ["metric", "amount"]);
      const metric = ascii(item.metric, "metric", 64);
      if (
        typeof item.amount !== "string" ||
        operationsQuantity(item.amount, metric) <= 0n
      )
        return invalid("amount");
      return { metric, amount: item.amount };
    });
    if (new Set(bounds.map((v) => v.metric)).size !== bounds.length)
      return invalid("bounds");
    const input: OperationsBeginInput = {
      call_id: ascii(b.call_id, "call_id"),
      attempt_index: Number(b.attempt_index),
      capability_ref: ascii(b.capability_ref, "capability_ref"),
      estimate_version: ascii(b.estimate_version, "estimate_version"),
      bounds,
      ...(b.provider_code === undefined
        ? {}
        : { provider_code: ascii(b.provider_code, "provider_code", 64) }),
    };
    await this.authority(identity);
    const resource = `begin/${identity.id}/${input.call_id}/${input.attempt_index}`;
    return this.repository.transaction(`authority/${identity.clientId}`, (db) =>
      this.repository.command(
        db,
        reporter,
        resource,
        idempotencyKey,
        input,
        () => this.repository.begin(db, identity, reporter, input),
      ),
    );
  }

  /** @param reporter Verified provider. @param identity Live execution. @param value Model/provider and trusted maximum dimensions. @returns Rate-pinned conservative credit upper bound. @throws OperationsCostError */
  async estimate(
    reporter: string,
    identity: OperationsExecutionIdentity,
    value: unknown,
  ) {
    this.reporter(reporter, identity);
    if (reporter !== "atlas")
      throw new OperationsCostError("OPS_POLICY_DENIED", 403);
    const b = costBody(value, [
      "capability_ref",
      "provider_code",
      "input_tokens_max",
      "output_tokens_max",
      "rerank_candidates_max",
      "parse_pages_max",
    ]);
    const capability = ascii(b.capability_ref, "capability_ref"),
      provider = ascii(b.provider_code, "provider_code", 64);
    const maximum = (name: string) => {
      const v = b[name];
      if (typeof v !== "string" || !/^(0|[1-9][0-9]{0,15})$/.test(v))
        return invalid(name);
      return BigInt(v);
    };
    const maxima = {
      input: maximum("input_tokens_max"),
      output: maximum("output_tokens_max"),
      rerank: maximum("rerank_candidates_max"),
      pages: maximum("parse_pages_max"),
    };
    await this.authority(identity);
    return this.repository.estimate(capability, provider, maxima);
  }
  /** @param reporter Verified reporter. @param identity Signed execution. @param id Attempt UUID. @param expectedRevision Attempt revision. @param idempotencyKey Command key. @returns Durable dispatch authorization. @throws OperationsCostError */
  async dispatch(
    reporter: string,
    identity: OperationsExecutionIdentity,
    id: string,
    expectedRevision: string,
    idempotencyKey: string,
  ) {
    this.reporter(reporter, identity);
    costUuid(id);
    key(idempotencyKey);
    revision(expectedRevision);
    await this.authority(identity);
    return this.repository.transaction(
      `authority/${identity.clientId}`,
      async (db) => {
        await this.repository.execution(db, identity);
        await this.repository.subjectLock(db, identity);
        const attempt = await this.repository.attempt(db, id, reporter);
        if (attempt.execution_id !== identity.id)
          throw new OperationsCostError("OPS_RESOURCE_NOT_FOUND", 404);
        return this.repository.command(
          db,
          reporter,
          `dispatch/${id}`,
          idempotencyKey,
          { expectedRevision, execution: identity.id },
          () => this.repository.dispatch(db, attempt, expectedRevision),
        );
      },
    );
  }
  /** @param reporter Verified original reporter. @param id Attempt UUID. @param value Immutable provider fact. @param idempotencyKey Command key. @returns Durable receipt, including unknown or overage. @throws OperationsCostError */
  async settle(
    reporter: string,
    id: string,
    value: unknown,
    idempotencyKey: string,
  ) {
    this.reporter(reporter);
    costUuid(id);
    key(idempotencyKey);
    const b = costBody(value, [
      "source_event_id",
      "occurred_at",
      "outcome",
      "measurements",
      "provider_request_id",
      "billing_status",
      "price_evidence_ref",
    ]);
    if (
      !["succeeded", "failed", "cancelled"].includes(String(b.outcome)) ||
      !["charged", "not_charged", "unknown"].includes(String(b.billing_status))
    )
      return invalid("outcome");
    if (
      !Array.isArray(b.measurements) ||
      !b.measurements.length ||
      b.measurements.length > 32
    )
      return invalid("measurements");
    const measurements = b.measurements.map((v) => {
      const m = costBody(v, ["metric", "amount", "unit"]);
      const metric = ascii(m.metric, "metric", 64);
      if (typeof m.amount !== "string") return invalid("amount");
      operationsQuantity(m.amount, metric);
      return { metric, amount: m.amount, unit: costText(m.unit, "unit", 32) };
    });
    if (new Set(measurements.map((m) => m.metric)).size !== measurements.length)
      return invalid("measurements");
    const occurred = costText(b.occurred_at, "occurred_at", 32),
      date = new Date(occurred);
    if (
      !Number.isFinite(date.getTime()) ||
      !occurred.endsWith("Z") ||
      date.getTime() > Date.now() + 60000
    )
      return invalid("occurred_at");
    const input: OperationsSettleInput = {
      source_event_id: costUuid(b.source_event_id),
      occurred_at: date.toISOString(),
      outcome: b.outcome as OperationsSettleInput["outcome"],
      billing_status:
        b.billing_status as OperationsSettleInput["billing_status"],
      measurements,
      provider_request_id:
        b.provider_request_id === null
          ? null
          : ascii(b.provider_request_id, "provider_request_id"),
      price_evidence_ref:
        b.price_evidence_ref === null
          ? null
          : ascii(b.price_evidence_ref, "price_evidence_ref"),
    };
    return this.repository.transaction(`attempt/${id}`, async (db) => {
      const attempt = await this.repository.attempt(db, id, reporter);
      return this.repository.command(
        db,
        reporter,
        `settle/${id}`,
        idempotencyKey,
        input,
        () => this.repository.settle(db, attempt, input),
      );
    });
  }
  /** @param reporter Original reporter. @param id Attempt UUID. @param expectedRevision Revision. @param reason Audit reason. @param idempotencyKey Durable command key. @returns Released held attempt. @throws OperationsCostError */
  async release(
    reporter: string,
    id: string,
    expectedRevision: string,
    reason: string,
    idempotencyKey: string,
  ) {
    this.reporter(reporter);
    costUuid(id);
    key(idempotencyKey);
    revision(expectedRevision);
    costText(reason, "reason", 500);
    return this.repository.transaction(`attempt/${id}`, async (db) => {
      const attempt = await this.repository.attempt(db, id, reporter);
      return this.repository.command(
        db,
        reporter,
        `release/${id}`,
        idempotencyKey,
        { expectedRevision, reason },
        () => this.repository.release(db, attempt, expectedRevision, reason),
      );
    });
  }
  /** @param reporter Original reporter. @param id Attempt UUID. @returns Durable state; no token in query. @throws OperationsCostError */
  async receipt(reporter: string, id: string) {
    this.reporter(reporter);
    costUuid(id);
    return this.repository.transaction(`attempt/${id}`, async (db) =>
      this.repository.receipt(
        db,
        await this.repository.attempt(db, id, reporter),
      ),
    );
  }

  /** @param reporter Authenticated original reporter. @param value Evidence-bound monetary fact. @param idempotencyKey Stable source command key. @returns Append-only cost and receipt. @throws OperationsCostError */
  async appendCostFact(
    reporter: string,
    value: unknown,
    idempotencyKey: string,
  ) {
    this.reporter(reporter);
    key(idempotencyKey);
    const b = costBody(value, [
      "source_event_id",
      "reservation_id",
      "kind",
      "billing_status",
      "receipt_ref",
      "currency",
      "amount",
      "occurred_at",
      "adjusts_entry_id",
    ]);
    if (
      ![
        "billing_resolution",
        "supplier_confirmation",
        "supplier_adjustment",
      ].includes(String(b.kind))
    )
      return invalid("kind");
    if (b.billing_status !== "charged" && b.billing_status !== "not_charged")
      return invalid("billing_status");
    if (
      typeof b.amount !== "string" ||
      !/^(0|[1-9][0-9]{0,17})(\.[0-9]{1,6})?$/.test(b.amount)
    )
      return invalid("amount");
    if (typeof b.currency !== "string" || !/^[A-Z]{3}$/.test(b.currency))
      return invalid("currency");
    if (b.billing_status === "not_charged" && !/^0(\.0+)?$/.test(b.amount))
      return invalid("amount");
    const occurred = costText(b.occurred_at, "occurred_at", 32);
    if (
      !occurred.endsWith("Z") ||
      !Number.isFinite(new Date(occurred).getTime()) ||
      new Date(occurred).getTime() > Date.now() + 60000
    )
      return invalid("occurred_at");
    const id = costUuid(b.reservation_id),
      input = {
        source_event_id: costUuid(b.source_event_id),
        kind: String(b.kind),
        billing_status: b.billing_status as "charged" | "not_charged",
        receipt_ref: ascii(b.receipt_ref, "receipt_ref"),
        currency: b.currency,
        amount: b.amount,
        occurred_at: occurred,
        adjusts_entry_id:
          b.adjusts_entry_id === null ? null : costUuid(b.adjusts_entry_id),
      };
    return this.repository.transaction(`attempt/${id}`, async (db) =>
      this.repository.command(
        db,
        reporter,
        `cost/${id}`,
        idempotencyKey,
        input,
        async () =>
          this.repository.appendCostFact(
            db,
            await this.repository.attempt(db, id, reporter),
            input,
          ),
      ),
    );
  }
}
