/**
 * Exact partition backlinks through the real token ingest and replay SQL.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-13
 */
import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
// ⚠️ 跨层引用: inject only the existing commercial engine contract.
import type { ConsumeService } from "@vxture/service-subscription";
import { TokenUsageService, type TokenUsageInput } from "./token-usage.service";

// --- Explicitly disposable database -----------------------------------------
const connectionString = process.env["CAPABILITY_USAGE_TEST_DATABASE_URL"];
const baseUrl = connectionString ? new URL(connectionString) : undefined;
if (
  baseUrl &&
  (baseUrl.pathname !== "/platform_usage_test" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(baseUrl.hostname))
) {
  throw new Error(
    "token precision tests require a local platform_usage_test database",
  );
}
const database = `token_precision_${randomUUID().replaceAll("-", "")}`;
const workspaceId = "11111111-1111-4111-8111-111111111111";
const productId = "22222222-2222-4222-8222-222222222222";
const timestamps = [
  "2026-12-13T05:03:38.123456Z",
  "2026-12-13T05:03:38.000001Z",
  "2026-12-13T05:03:38.999999Z",
  "2026-12-13T05:03:38.123000Z",
  "2026-03-08T01:59:59.999999-08:00",
  "2026-11-01T01:00:00.000001-07:00",
];

/**
 * Load the real four table definitions; unrelated platform bootstrap is not exercised.
 * @throws Error if an expected table definition is absent.
 */
function meteringTables(): string {
  const ddl = readFileSync(
    new URL("../../../../deploy/database/ddl/50_metering.sql", import.meta.url),
    "utf8",
  );
  return [
    "token_usage_events",
    "token_credit_rates",
    "token_credit_carry",
    "token_usage_idempotencies",
  ]
    .map((table) => {
      const start = ddl.indexOf(`CREATE TABLE metering.${table} (`);
      const closing = ddl.indexOf("\n)", start);
      const end = ddl.indexOf(";", closing);
      if (start < 0 || closing < start || end < closing)
        throw new Error(`Missing metering table: ${table}`);
      return ddl.slice(start, end + 1);
    })
    .join("\n");
}

// --- Service writes, partition identity and same-key recovery ----------------
describe.skipIf(!connectionString)(
  "token ingest PostgreSQL timestamp precision",
  () => {
    let admin: Pool;
    let pool: Pool;
    let created = false;
    const consume = vi.fn(async () => {
      throw new Error(
        "sub-credit precision cases must not call the commercial engine",
      );
    });
    let service: TokenUsageService;

    beforeAll(async () => {
      if (!baseUrl) throw new Error("Missing disposable database URL");
      admin = new Pool({ connectionString: baseUrl.href, max: 1 });
      await admin.query(`CREATE DATABASE "${database}"`);
      created = true;
      const testUrl = new URL(baseUrl);
      testUrl.pathname = `/${database}`;
      // One session keeps each timestamp/timezone fixture attached to the service queries.
      pool = new Pool({ connectionString: testUrl.href, max: 1 });
      await pool.query(`CREATE SCHEMA metering; ${meteringTables()}
      CREATE TABLE metering.token_usage_events_fixture
        PARTITION OF metering.token_usage_events DEFAULT;
      ALTER TABLE metering.token_usage_events ALTER COLUMN created_at
        SET DEFAULT current_setting('test.token_timestamp')::timestamptz;
      INSERT INTO metering.token_credit_rates (
        effective_from,input_micro_per_1k,output_micro_per_1k,
        cache_write_micro_per_1k,cache_read_micro_per_1k
      ) VALUES ('2000-01-01Z',500000,500000,500000,500000);`);
      service = new TokenUsageService(pool, {
        consume,
      } as unknown as ConsumeService);
    });

    afterAll(async () => {
      await pool?.end();
      try {
        if (created) await admin.query(`DROP DATABASE "${database}"`);
      } finally {
        await admin?.end();
      }
    });

    for (const timezone of ["UTC", "Asia/Shanghai"]) {
      it.each(timestamps)(
        `preserves %s with ${timezone} and one same-key replay`,
        async (timestamp) => {
          await pool.query(
            "SELECT set_config('TimeZone',$1,false),set_config('test.token_timestamp',$2,false)",
            [timezone, timestamp],
          );
          const input: TokenUsageInput = {
            workspaceId,
            productId,
            productCode: "qa",
            requestId: randomUUID(),
            attemptIndex: 0,
            outcome: "served",
            occurredAt: new Date("2026-12-13T00:00:00Z"),
            tokens: { input: 1n, output: 0n, cacheRead: 0n, cacheWrite: 0n },
            backfill: false,
          };
          const first = await service.ingest(input);
          expect(first).toMatchObject({
            replayed: false,
            creditsMicro: 500n,
            wholeDue: 0n,
          });
          const before = await pool.query<{ carry_micro: string }>(
            "SELECT carry_micro FROM metering.token_credit_carry WHERE workspace_id=$1 AND product_id=$2",
            [workspaceId, productId],
          );
          const original = await pool.query<{ fact: string }>(
            "SELECT row_to_json(r)::text AS fact FROM metering.token_usage_events r WHERE request_id=$1",
            [input.requestId],
          );
          const replay = await service.ingest(input);
          expect(replay).toMatchObject({
            replayed: true,
            tokenEventId: first.tokenEventId,
            creditsMicro: 500n,
          });
          const after = await pool.query<{ carry_micro: string }>(
            "SELECT carry_micro FROM metering.token_credit_carry WHERE workspace_id=$1 AND product_id=$2",
            [workspaceId, productId],
          );
          expect(after.rows).toEqual(before.rows);
          const unique = await pool.query<{ raw: number; claims: number }>(
            `SELECT
              (SELECT count(*)::int FROM metering.token_usage_events
               WHERE workspace_id=$1 AND product_id=$2 AND request_id=$3 AND attempt_index=0) AS raw,
              (SELECT count(*)::int FROM metering.token_usage_idempotencies
               WHERE workspace_id=$1 AND product_id=$2 AND request_id=$3 AND attempt_index=0) AS claims`,
            [workspaceId, productId, input.requestId],
          );
          expect(unique.rows[0]).toEqual({ raw: 1, claims: 1 });
          const linkage = await pool.query<{
            count: number;
            exact: boolean;
            instant: boolean;
            fact: string;
          }>(
            `SELECT count(*)::int AS count,
          bool_and(r.created_at=i.token_event_created_at) AS exact,
          bool_and(r.created_at=$2::timestamptz) AS instant,
          min(row_to_json(r)::text) AS fact
         FROM metering.token_usage_events r JOIN metering.token_usage_idempotencies i
           ON i.workspace_id=r.workspace_id AND i.product_id=r.product_id
          AND i.request_id=r.request_id AND i.attempt_index=r.attempt_index
          AND i.token_event_id=r.id
         WHERE r.request_id=$1`,
            [input.requestId, timestamp],
          );
          expect(linkage.rows[0]).toMatchObject({
            count: 1,
            exact: true,
            instant: true,
            fact: original.rows[0]?.fact,
          });
          expect(consume).not.toHaveBeenCalled();
        },
      );
    }
  },
);
