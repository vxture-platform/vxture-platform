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
import { Logger, type INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
// ⚠️ 跨层引用: inject only the existing commercial engine contract.
import type { ConsumeService } from "@vxture/service-subscription";
import { TokenUsageService, type TokenUsageInput } from "./token-usage.service";
import { buildTokenConsumeResponse } from "./usage-view";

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

/** Load the repository's DDL for the tables reached by the real consume paths. */
function fixtureTables(): string {
  const directory = new URL(
    "../../../../deploy/database/ddl/",
    import.meta.url,
  );
  const metering = readFileSync(new URL("50_metering.sql", directory), "utf8");
  const product = readFileSync(new URL("40_product.sql", directory), "utf8");
  return [
    tableDefinition(product, "product.platform_metrics"),
    ...[
      "subscriptions",
      "quota_pools",
      "quota_pool_resets",
      "resource_sharing_policies",
      "usage_events",
      "usage_event_pools",
      "usage_idempotencies",
      "token_usage_events",
      "token_credit_rates",
      "token_credit_carry",
      "token_usage_idempotencies",
    ].map((table) => tableDefinition(metering, "metering." + table)),
  ].join("\n");
}

function tableDefinition(ddl: string, table: string): string {
  const start = ddl.indexOf(`CREATE TABLE ${table} (`);
  const closing = ddl.indexOf("\n)", start);
  const end = ddl.indexOf(";", closing);
  if (start < 0 || closing < start || end < closing)
    throw new Error(`Missing fixture table: ${table}`);
  return ddl.slice(start, end + 1);
}

// --- Service writes, partition identity and same-key recovery ----------------
describe.skipIf(!connectionString)(
  "token ingest PostgreSQL timestamp precision",
  () => {
    let admin: Pool;
    let pool: Pool;
    let created = false;
    let app: INestApplicationContext | undefined;
    let commercialPool: Pool | undefined;
    let commercial: ConsumeService;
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
      await pool.query(`CREATE SCHEMA metering; CREATE SCHEMA product; ${fixtureTables()}
      CREATE TABLE metering.usage_events_fixture
        PARTITION OF metering.usage_events DEFAULT;
      CREATE TABLE metering.usage_event_pools_fixture
        PARTITION OF metering.usage_event_pools DEFAULT;
      INSERT INTO product.platform_metrics (metric_key, kind, consume_mode)
      VALUES ('ai.credit', 'counter', 'atomic');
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
      // Config is resolved when SubscriptionModule loads. Bind that real module
      // to the disposable database before creating its commercial providers.
      const previous = process.env.DATABASE_URL;
      process.env.DATABASE_URL = testUrl.href;
      try {
        vi.resetModules();
        const subscription = await import("@vxture/service-subscription");
        app = await NestFactory.createApplicationContext(
          subscription.SubscriptionModule,
          { logger: false, abortOnError: false },
        );
        const module = app.select(subscription.SubscriptionModule);
        commercialPool = module.get<Pool>(subscription.COMMERCE_PG_POOL, {
          strict: true,
        });
        expect(commercialPool.options.connectionString).toBe(testUrl.href);
        commercial = module.get(subscription.ConsumeService, { strict: true });
      } finally {
        if (previous === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = previous;
      }
    });

    afterAll(async () => {
      await app?.close();
      await commercialPool?.end();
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

    // --- Commercial settlement and receipt replay --------------------------

    function makeReport(): TokenUsageInput {
      return {
        workspaceId: randomUUID(),
        productId,
        productCode: "qa",
        requestId: randomUUID(),
        attemptIndex: 0,
        outcome: "served",
        occurredAt: new Date("2026-12-13T00:00:00Z"),
        tokens: { input: 4000n, output: 0n, cacheRead: 0n, cacheWrite: 0n },
        backfill: false,
      };
    }

    it.each([
      ["atomic", 0, 0],
      ["divisible", 1, 1],
      ["atomic", 3, 2],
    ] as const)(
      "replays %s quota of %i with %i credits deducted",
      async (mode, limit, deducted) => {
        const input = makeReport();
        await pool.query(
          "update product.platform_metrics set consume_mode=$1 where metric_key='ai.credit'",
          [mode],
        );
        await pool.query(
          `insert into metering.quota_pools (workspace_id, product_id, metric_key, quota_limit, pool_source)
         values ($1, $2, 'ai.credit', $3, 'manual_override')`,
          [input.workspaceId, input.productId, limit],
        );
        const live = new TokenUsageService(pool, commercial);
        const first = buildTokenConsumeResponse(
          await live.ingest(input),
          [],
        ).body;
        expect(first).toMatchObject({
          consumed: 2,
          credits_deducted: deducted,
          gated: deducted < 2,
        });
        expect(first.event_id).toBeTruthy();
        expect(first.token_event_id).toBeTruthy();
        const key = {
          workspaceId: input.workspaceId,
          productId: input.productId,
          idempotencyKey: `tok:${input.requestId}:0`,
        };
        const firstEvent = first.event_id!;
        await expect(
          commercial.findRecordedConsume({ ...key, workspaceId }, firstEvent),
        ).resolves.toBeNull();
        await expect(
          commercial.findRecordedConsume(
            { ...key, productId: randomUUID() },
            firstEvent,
          ),
        ).resolves.toBeNull();
        await expect(
          commercial.findRecordedConsume(key, randomUUID()),
        ).resolves.toBeNull();

        // A replay uses the accounting evidence even after pool limits have changed.
        await pool.query(
          "update metering.quota_pools set quota_limit=10 where workspace_id=$1",
          [input.workspaceId],
        );
        const retry = { ...input, tokens: { ...input.tokens, input: 9999n } };
        const receipts = await Promise.all([
          live.ingest(retry),
          live.ingest(retry),
        ]);
        for (const receipt of receipts) {
          expect(buildTokenConsumeResponse(receipt, []).body).toEqual({
            ...first,
            replayed: true,
          });
        }
        const evidence = await pool.query<{
          raw: number;
          commercial: number;
          deducted: string;
        }>(
          `select
           (select count(*)::int from metering.token_usage_events where request_id=$1) as raw,
           (select count(*)::int from metering.usage_events where request_id=$1) as commercial,
           (select quota_used from metering.quota_pools where workspace_id=$2) as deducted`,
          [input.requestId, input.workspaceId],
        );
        expect(evidence.rows).toEqual([
          { raw: 1, commercial: 1, deducted: String(deducted) },
        ]);
      },
    );

    it.each(["debit", "backlink"])(
      "recovers an interrupted %s without double charging",
      async (phase) => {
        const input = makeReport();
        await pool.query(
          `insert into metering.quota_pools (workspace_id, product_id, metric_key, quota_limit, pool_source)
           values ($1, $2, 'ai.credit', 3, 'manual_override')`,
          [input.workspaceId, input.productId],
        );
        const affected =
          phase === "debit" ? "usage_events" : "token_usage_idempotencies";
        const operation =
          phase === "debit" ? "insert" : "update of usage_event_id";
        await pool.query(
          `update product.platform_metrics set consume_mode='atomic' where metric_key='ai.credit';
         create function metering.fail_token_settlement() returns trigger language plpgsql
         as $$ begin raise exception 'fixture settlement failure'; end $$;
         create trigger fail_token_settlement before ${operation} on metering.${affected}
         for each row execute function metering.fail_token_settlement();`,
        );
        const log = vi
          .spyOn(Logger.prototype, "error")
          .mockImplementation(() => {});
        const live = new TokenUsageService(pool, commercial);
        let tokenId: string | undefined;
        try {
          const pending = buildTokenConsumeResponse(
            await live.ingest(input),
            [],
          );
          expect(pending.statusCode).toBe(200);
          tokenId = pending.body.token_event_id;
          expect(tokenId).toBeTruthy();
          expect(pending.body).not.toHaveProperty("event_id");
          expect(pending.body).not.toHaveProperty("credits_deducted");
          expect(log).toHaveBeenCalledWith(
            expect.stringContaining("fixture settlement failure"),
          );
          const before = await pool.query<{ quota_used: string }>(
            "select quota_used from metering.quota_pools where workspace_id=$1",
            [input.workspaceId],
          );
          expect(before.rows).toEqual([
            { quota_used: phase === "debit" ? "0" : "2" },
          ]);
        } finally {
          log.mockRestore();
          await pool.query(
            `drop trigger fail_token_settlement on metering.${affected};
           drop function metering.fail_token_settlement();`,
          );
        }

        const retries = await Promise.all([
          live.ingest(input),
          live.ingest(input),
        ]);
        const receipts = retries.map(
          (receipt) => buildTokenConsumeResponse(receipt, []).body,
        );
        expect(receipts[0]).toMatchObject({
          token_event_id: tokenId,
          consumed: 2,
          credits_deducted: 2,
          gated: false,
          replayed: true,
        });
        const evidence = await pool.query<{ id: string; total_amount: string }>(
          "select id, total_amount from metering.usage_events where request_id=$1",
          [input.requestId],
        );
        expect(evidence.rows).toEqual([
          { id: receipts[0]?.event_id, total_amount: "2" },
        ]);
        expect(receipts[1]).toEqual(receipts[0]);
        const after = await pool.query<{ quota_used: string }>(
          "select quota_used from metering.quota_pools where workspace_id=$1",
          [input.workspaceId],
        );
        expect(after.rows).toEqual([{ quota_used: "2" }]);
      },
    );
  },
);
