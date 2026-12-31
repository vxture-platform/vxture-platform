/**
 * Preview or apply an explicit range of completed usage hours.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category job
 * @author AI-Generated
 * @date 2026-12-31
 */
// ⚠️ 跨层引用: The metering repository owns projection writes and their lock.
import { PgUsageRollupRepository } from "@vxture/service-subscription";
import { createDedicatedUsageRollupPool } from "./usage-rollup.provider";

const USAGE =
  "Usage: usage-rollup-repair <from-UTC-hour> <to-UTC-hour> [--apply] (YYYY-MM-DDTHH:00:00Z)";

function utcHour(value: string | undefined): Date {
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/.test(value)) {
    throw new Error(USAGE);
  }
  const parsed = new Date(value);
  if (
    !Number.isFinite(parsed.getTime()) ||
    parsed.toISOString() !== value.replace(/Z$/, ".000Z")
  ) {
    throw new Error(USAGE);
  }
  return parsed;
}

/**
 * Run one operation with the metering role, which has no ledger write access.
 * @param args - Start and end UTC hours followed by an optional apply flag.
 * @returns The range, execution mode, and projection counts.
 * @throws {Error} For an invalid range, role, or database operation.
 */
export async function runUsageRollupRepair(args: readonly string[]) {
  const [start, end, mode] = args;
  if (
    args.length < 2 ||
    args.length > 3 ||
    (mode !== undefined && mode !== "--apply")
  ) {
    throw new Error(USAGE);
  }
  const from = utcHour(start);
  const to = utcHour(end);
  if (from >= to) throw new Error(USAGE);
  const pool = createDedicatedUsageRollupPool(
    process.env.USAGE_ROLLUP_DATABASE_URL?.trim() ?? "",
    "usage-rollup-repair",
  );
  try {
    const { rows } = await pool.query<{ ready: boolean }>(
      "select current_user = 'svc_usage_rollup' and session_user = 'svc_usage_rollup' as ready",
    );
    if (!rows[0]?.ready) {
      throw new Error(
        "Usage rollup repair requires a dedicated metering database connection",
      );
    }
    const apply = mode === "--apply";
    const result = await new PgUsageRollupRepository(pool).repairHours(
      from,
      to,
      apply,
    );
    return {
      from: start,
      to: end,
      mode: apply ? "apply" : "preview",
      ...result,
    };
  } finally {
    await pool.end();
  }
}
