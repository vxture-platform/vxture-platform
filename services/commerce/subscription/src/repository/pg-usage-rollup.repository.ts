import { Inject, Injectable } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import { COMMERCE_PG_POOL } from "../tokens";
import { REBUCKET_HORIZON_DAYS } from "../service/usage-periods";

/**
 * Downsampling rollup for the usage_summary_* five-layer family
 * (data_commerce_200 §9): events → hours → days → weeks/months → years.
 * 纯统计/看板 — NEVER a billing basis (billing reads usage_events over the
 * subscription-anchored cycle window; the guardrail enforces the wording).
 *
 * Strategy: sliding-window RECOMPUTE, not incremental watermarks. Each pass
 * re-aggregates the recent window of the layer below and upserts with
 * `total_amount = EXCLUDED.total_amount` (each table's UNIQUE(workspace,
 * product, metric, period) key makes this idempotent). A recompute window
 * generously wider than the sweep cadence means missed ticks, restarts, and
 * cross-instance races all self-heal — the last writer recomputes the same
 * truth. Bucket boundaries are UTC throughout (matches the consume path's
 * UTC period logic); weeks are ISO Mondays per the DDL comment.
 *
 * Window bounds, the one pattern this file allows (owner ruling 4, 2026-10-04):
 * compute in timestamp-without-time-zone space first, convert to timestamptz
 * LAST with an explicit `at time zone 'UTC'`. The old days bound
 * `(now() at time zone 'UTC')::date - interval '35 days'` was a bare timestamp,
 * and comparing it to a timestamptz column made PostgreSQL interpret it in the
 * SESSION TimeZone: under Asia/Shanghai every pass rewrote UTC day D-36 as the
 * 8-hour sum of 16:00–23:59Z, then the day slid out of the window and was never
 * recomputed — every day older than 35 days stayed truncated, and weeks/months/
 * years summed the damage upward. `(date - N)::timestamp at time zone 'UTC'`
 * is session-independent (probed under four session zones: one instant); note
 * that `(date - N) at time zone 'UTC'` without the `::timestamp` is NOT (PG casts
 * the date through the session zone first), and `timestamptz - interval 'N days'`
 * is DST-shifted in a DST session zone. Integer-day subtraction on the date,
 * explicit cast, convert last.
 *
 * Second lock: the whole pass runs in one transaction under
 * `SET LOCAL TIME ZONE 'UTC'`, so even if the database-level default
 * (ALTER DATABASE … SET timezone = 'UTC', 00_schemas.sql) is ever changed
 * underneath us, this job's SQL sees UTC. The bounds above do not need it;
 * it is belt and braces for the one job that writes these tables. That claim
 * is locked on its own: HOURS_TO_DAYS_SQL is exported so the itest can run the
 * statement text on a plain non-UTC session WITHOUT the transaction — a text
 * revert reds there even though rollup() itself would stay green under SET LOCAL.
 */

/**
 * hours → days (recompute last REBUCKET_HORIZON_DAYS days; the same constant
 * bounds the console's per-user-zone re-bucketing of the hour table — both say
 * how many days of hours count as a reliable source). Module-level so the
 * itest can execute exactly this text outside rollup()'s SET LOCAL.
 */
const AUTOMATIC_DAY_RANGE = `h.period_hour >= ((now() at time zone 'UTC')::date - ${REBUCKET_HORIZON_DAYS})::timestamp at time zone 'UTC'`;

function hoursToDays(range: string, changedOnly: boolean): string {
  return `insert into metering.usage_summary_days
           (workspace_id, product_id, metric_key, period_day, total_amount, created_at, updated_at)
         select h.workspace_id, h.product_id, h.metric_key,
                (h.period_hour at time zone 'UTC')::date,
                sum(h.total_amount), now(), now()
           from metering.usage_summary_hours h
          where ${range}
          group by 1, 2, 3, 4
         on conflict (workspace_id, product_id, metric_key, period_day)
         do update set total_amount = excluded.total_amount, updated_at = now()
         ${changedOnly ? changedTotals("usage_summary_days") : ""}`;
}

export const HOURS_TO_DAYS_SQL = hoursToDays(AUTOMATIC_DAY_RANGE, false);

type RepairRange = readonly [from: Date, to: Date];

function affectedPeriods(
  column: string,
  unit: "day" | "week" | "month",
): string {
  return `${column} >= date_trunc('${unit}', $1::timestamptz)
    and ${column} < date_trunc('${unit}', $2::timestamptz - interval '1 microsecond') + interval '1 ${unit}'`;
}

function changedTotals(table: string): string {
  return `where ${table}.total_amount is distinct from excluded.total_amount`;
}

const ROLLUP_LOCK_SQL =
  "select pg_advisory_xact_lock(hashtextextended('metering.usage_rollup', 0))";

const RECENT_EVENTS =
  "(date_trunc('hour', now() at time zone 'UTC') - interval '26 hours') at time zone 'UTC'";
const FIXED_EVENT_RANGE = "$1::timestamptz and e.created_at < $2::timestamptz";

function hourlySource(range: string): string {
  return `select e.workspace_id, e.product_id, e.metric_key,
                date_trunc('hour', e.created_at, 'UTC') as period_hour,
                sum(e.total_amount) as total_amount
           from metering.usage_events e
          where e.created_at >= ${range}
            and e.workspace_id is not null
          group by 1, 2, 3, 4`;
}

function hourlyUpsert(range: string, changedOnly = false): string {
  return `insert into metering.usage_summary_hours
           (workspace_id, product_id, metric_key, period_hour, total_amount, created_at, updated_at)
         select workspace_id, product_id, metric_key, period_hour, total_amount, now(), now()
           from (${hourlySource(range)}) as totals
         on conflict (workspace_id, product_id, metric_key, period_hour)
         do update set total_amount = excluded.total_amount, updated_at = now()
         ${changedOnly ? changedTotals("usage_summary_hours") : ""}`;
}

const FIXED_RANGE_PREVIEW = `with proposed as (${hourlySource(FIXED_EVENT_RANGE)}),
    existing as (
      select workspace_id, product_id, metric_key, period_hour, total_amount
        from metering.usage_summary_hours
       where period_hour >= $1::timestamptz and period_hour < $2::timestamptz
    )
    select count(*) filter (where proposed.period_hour is not null)::int as "sourceBuckets",
           count(*) filter (where proposed.period_hour is not null
               and proposed.total_amount is distinct from existing.total_amount)::int as "changedBuckets",
           count(*) filter (where proposed.period_hour is null)::int as "missingSourceBuckets"
      from existing full join proposed using (workspace_id, product_id, metric_key, period_hour)`;

interface RollupRepairResult {
  sourceBuckets: number;
  changedBuckets: number;
  missingSourceBuckets: number;
  updatedRows: number;
}

@Injectable()
export class PgUsageRollupRepository {
  constructor(@Inject(COMMERCE_PG_POOL) private readonly pool: Pool) {}

  /** One full pass over all five layers; returns upserted row count. */
  async rollup(): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("begin isolation level read committed");
      // Serialize the passes before the first source snapshot. Otherwise a pass
      // waiting on an upsert can overwrite a newer total with its older snapshot.
      await client.query(ROLLUP_LOCK_SQL);
      // SET LOCAL ends with the transaction; it never leaks into the pooled
      // connection's next borrower.
      await client.query("set local time zone 'UTC'");
      const touched =
        (await this.exec(client, hourlyUpsert(RECENT_EVENTS))) +
        (await this.rollupSummaries(client));
      await client.query("commit");
      return touched;
    } catch (err) {
      await client.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Inspect or repair a fixed range of completed UTC hours.
   * @param from - Inclusive UTC hour within the supported day boundary.
   * @param to - Exclusive UTC hour, no later than the start of the current hour.
   * @param apply - Persist the projection repair when explicitly requested.
   * @returns Source and mismatch counts, and the rows written by an applied run.
   * @throws {Error} When the time range or its source partitions cannot be verified.
   */
  async repairHours(
    from: Date,
    to: Date,
    apply: boolean,
  ): Promise<RollupRepairResult> {
    const fromTime = from.getTime();
    const toTime = to.getTime();
    if (
      fromTime % 3_600_000 !== 0 ||
      toTime % 3_600_000 !== 0 ||
      fromTime >= toTime
    ) {
      throw new Error("Provide an increasing range of whole UTC hours");
    }

    const client = await this.pool.connect();
    try {
      await client.query(apply ? "begin" : "begin read only");
      if (apply) await client.query(ROLLUP_LOCK_SQL);
      await client.query("set local time zone 'UTC'");
      // Acquire the parent's read lock before verifying its partition catalog.
      await client.query(
        "select created_at from only metering.usage_events where false",
      );
      const {
        rows: [range],
      } = await client.query<{ inside: boolean }>(
        `select $1::timestamptz >= (current_date - ${REBUCKET_HORIZON_DAYS})::timestamp at time zone 'UTC'
                 and $2::timestamptz <= date_trunc('hour', now(), 'UTC') as inside`,
        [from, to],
      );
      if (!range?.inside) {
        throw new Error(
          `Use completed UTC hours within the ${REBUCKET_HORIZON_DAYS}-day recompute window`,
        );
      }
      const {
        rows: [coverage],
      } = await client.query<{ complete: boolean }>(
        `select not exists (
           select 1 from generate_series(
             date_trunc('month', $1::timestamptz),
             date_trunc('month', $2::timestamptz - interval '1 microsecond'),
             interval '1 month'
           ) as covered(month_start)
           where not exists (
             select 1 from pg_inherits i
             join pg_class c on c.oid = i.inhrelid
             where i.inhparent = 'metering.usage_events'::regclass
               and not i.inhdetachpending
               and pg_get_expr(c.relpartbound, c.oid) =
                 format('FOR VALUES FROM (%L) TO (%L)', covered.month_start,
                   covered.month_start + interval '1 month')
           )
         ) as complete`,
        [from, to],
      );
      if (!coverage?.complete) {
        throw new Error(
          "Monthly source partitions do not cover the requested range",
        );
      }

      const {
        rows: [counts],
      } = await client.query<Omit<RollupRepairResult, "updatedRows">>(
        FIXED_RANGE_PREVIEW,
        [from, to],
      );
      if (!counts) {
        throw new Error("Could not verify the requested usage range");
      }
      if (apply && counts.missingSourceBuckets !== 0) {
        throw new Error(
          "Existing hourly totals have no raw events in the requested range",
        );
      }

      let updatedRows = 0;
      if (apply && counts.changedBuckets > 0) {
        const range: RepairRange = [from, to];
        updatedRows =
          (await this.exec(
            client,
            hourlyUpsert(FIXED_EVENT_RANGE, true),
            range,
          )) + (await this.rollupSummaries(client, range));
      }
      await client.query("commit");
      return { ...counts, updatedRows };
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async rollupSummaries(
    client: PoolClient,
    range?: RepairRange,
  ): Promise<number> {
    // Rebuild the whole UTC periods that contain repaired hours.
    const days = range
      ? hoursToDays(affectedPeriods("h.period_hour", "day"), true)
      : HOURS_TO_DAYS_SQL;
    let touched = await this.exec(client, days, range);

    // days → weeks (ISO Monday; recompute last ~15 weeks). date vs timestamp
    // comparison never goes through a time zone, so these three stay as is.
    touched += await this.exec(
      client,
      `insert into metering.usage_summary_weeks
         (workspace_id, product_id, metric_key, period_week, total_amount, created_at, updated_at)
       select d.workspace_id, d.product_id, d.metric_key,
              date_trunc('week', d.period_day)::date,
              sum(d.total_amount), now(), now()
         from metering.usage_summary_days d
        where ${
          range
            ? affectedPeriods("d.period_day", "week")
            : "d.period_day >= date_trunc('week', (now() at time zone 'UTC')::date)::date - interval '15 weeks'"
        }
        group by 1, 2, 3, 4
       on conflict (workspace_id, product_id, metric_key, period_week)
       do update set total_amount = excluded.total_amount, updated_at = now()
       ${range ? changedTotals("usage_summary_weeks") : ""}`,
      range,
    );

    // days → months (YYYYMM; recompute current + 2 previous months. Days
    // retain ~13 months, so a month older than that can no longer recompute —
    // by then it is immutable history anyway.)
    touched += await this.exec(
      client,
      `insert into metering.usage_summary_months
         (workspace_id, product_id, metric_key, period_month, total_amount, created_at, updated_at)
       select d.workspace_id, d.product_id, d.metric_key,
              to_char(d.period_day, 'YYYYMM'),
              sum(d.total_amount), now(), now()
         from metering.usage_summary_days d
        where ${
          range
            ? affectedPeriods("d.period_day", "month")
            : "d.period_day >= date_trunc('month', (now() at time zone 'UTC')::date)::date - interval '2 months'"
        }
        group by 1, 2, 3, 4
       on conflict (workspace_id, product_id, metric_key, period_month)
       do update set total_amount = excluded.total_amount, updated_at = now()
       ${range ? changedTotals("usage_summary_months") : ""}`,
      range,
    );

    // months → years (YYYY; recompute current + previous year)
    touched += await this.exec(
      client,
      `insert into metering.usage_summary_years
         (workspace_id, product_id, metric_key, period_year, total_amount, created_at, updated_at)
       select m.workspace_id, m.product_id, m.metric_key,
              left(m.period_month, 4),
              sum(m.total_amount), now(), now()
         from metering.usage_summary_months m
        where ${
          range
            ? "m.period_month >= to_char($1::timestamptz, 'YYYY') || '01' and m.period_month <= to_char($2::timestamptz - interval '1 microsecond', 'YYYY') || '12'"
            : "left(m.period_month, 4) >= to_char((now() at time zone 'UTC')::date - interval '1 year', 'YYYY')"
        }
        group by 1, 2, 3, 4
       on conflict (workspace_id, product_id, metric_key, period_year)
       do update set total_amount = excluded.total_amount, updated_at = now()
       ${range ? changedTotals("usage_summary_years") : ""}`,
      range,
    );

    return touched;
  }

  private async exec(
    client: PoolClient,
    sql: string,
    range?: RepairRange,
  ): Promise<number> {
    const res = await client.query(sql, range ? [...range] : undefined);
    return res.rowCount ?? 0;
  }
}
