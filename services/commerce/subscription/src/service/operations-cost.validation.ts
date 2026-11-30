/**
 * Exact configuration values shared by the operations cost service.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category validation
 * @author AI-Generated
 * @date 2026-11-29
 */
import type {
  CostPrecondition,
  OperationsEnvironment,
  OperationsPeriod,
} from "../types/operations-cost.types";

export class OperationsCostError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly field?: string,
  ) {
    super(code);
  }
}

/** @param field Invalid input name. @returns Never. @throws OperationsCostError */
export function invalidCostInput(field: string): never {
  throw new OperationsCostError("OPS_REQUEST_INVALID", 400, field);
}

/** @param value Untrusted identifier. @returns Canonical UUID. @throws OperationsCostError */
export function costUuid(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  )
    return invalidCostInput("id");
  return value.toLowerCase();
}

/** @param value Environment path value. @returns Supported environment. @throws OperationsCostError */
export function costEnvironment(value: string): OperationsEnvironment {
  if (value !== "stable" && value !== "beta")
    return invalidCostInput("environment");
  return value;
}

/** @param value Request body. @param keys Exact required keys. @returns Validated object. @throws OperationsCostError */
export function costBody(
  value: unknown,
  keys: string[],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return invalidCostInput("body");
  const body = value as Record<string, unknown>;
  if (
    Object.keys(body).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(body, key))
  )
    return invalidCostInput("body");
  return body;
}

/** @param value Text input. @param field Field name. @param max Maximum length. @returns Trimmed text. @throws OperationsCostError */
export function costText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    return invalidCostInput(field);
  return value.trim();
}

/** @param revision Quoted ETag. @param key Command key. @returns Preconditions. @throws OperationsCostError */
export function costPrecondition(
  revision?: string,
  key?: string,
): CostPrecondition {
  if (!revision || !/^"(0|[1-9][0-9]{0,18})"$/.test(revision) || !key)
    throw new OperationsCostError("OPS_PRECONDITION_REQUIRED", 428);
  if (
    !/^[\x21-\x7e]{1,128}$/.test(key) ||
    BigInt(revision.slice(1, -1)) > 9223372036854775807n
  )
    return invalidCostInput("headers");
  return { revision: revision.slice(1, -1), idempotencyKey: key };
}

// ============================================================================
// Quantities never pass through floating-point conversion.
// ============================================================================
/** @param value Decimal string. @param metric Registered metric. @returns Scaled bigint. @throws OperationsCostError */
export function operationsQuantity(value: unknown, metric: string): bigint {
  const scale = metric === "ai.credit" ? 6 : 0;
  if (
    typeof value !== "string" ||
    !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value) ||
    value.length > 32
  )
    return invalidCostInput("limit");
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > scale || (!scale && value.includes(".")))
    return invalidCostInput("limit");
  const amount =
    BigInt(whole!) * 10n ** BigInt(scale) +
    BigInt(fraction.padEnd(scale, "0") || "0");
  if (amount > 9223372036854775807n) return invalidCostInput("limit");
  return amount;
}

/** @param value Effective time. @param now Transaction time. @returns UTC instant. @throws OperationsCostError */
export function costEffectiveTime(value: unknown, now: Date): Date {
  if (value === "immediate") return now;
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)
  )
    throw new OperationsCostError(
      "OPS_EFFECTIVE_TIME_INVALID",
      400,
      "effective_from",
    );
  const date = new Date(value);
  if (
    !Number.isFinite(date.getTime()) ||
    date.toISOString().replace(".000Z", "Z") !== value.replace(".000Z", "Z") ||
    date < now
  )
    throw new OperationsCostError(
      "OPS_EFFECTIVE_TIME_INVALID",
      400,
      "effective_from",
    );
  return date;
}

/** @param now Current UTC instant. @param period Existing calendar period. @returns Next boundary. */
export function nextOperationsBoundary(
  now: Date,
  period: OperationsPeriod,
): Date {
  return period === "month"
    ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
    : new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
      );
}
