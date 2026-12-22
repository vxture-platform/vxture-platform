/**
 * Verify real rollup and heartbeat writes under separate database roles.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-22
 */
import "reflect-metadata";
import { Module, type INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
// ⚠️ 跨层引用: Bind the production job to the domain pools.
import { PROVISIONING_PG_POOL } from "@vxture/service-provisioning";
import { COMMERCE_PG_POOL } from "@vxture/service-subscription";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { JobHeartbeatService } from "./job-heartbeat.service";
import { JOB_NAME, UsageRollupJob } from "./usage-rollup.job";
import {
  UsageRollupPoolLifecycle,
  usageRollupPoolProvider,
  usageRollupRepositoryProvider,
} from "./usage-rollup.provider";

// --- Configuration and connection ownership ---------------------------------

describe("usage rollup pool configuration", () => {
  it("uses the current pool when disabled and leaves its lifecycle to its owner", async () => {
    vi.stubEnv("USAGE_ROLLUP_DATABASE_URL", "");
    const existing = new Pool();
    const end = vi.spyOn(existing, "end");
    try {
      expect(usageRollupPoolProvider.useFactory(existing)).toBe(existing);
      await new UsageRollupPoolLifecycle(existing, existing).onModuleDestroy();
      expect(end).not.toHaveBeenCalled();
    } finally {
      await existing.end();
      vi.unstubAllEnvs();
    }
  });

  it("rejects an explicitly supplied shared identity", async () => {
    const existing = new Pool();
    vi.stubEnv(
      "USAGE_ROLLUP_DATABASE_URL",
      "postgresql://platform_svc@127.0.0.1/platform_usage_test",
    );
    try {
      expect(() => usageRollupPoolProvider.useFactory(existing)).toThrow(
        "requires the svc_usage_rollup role",
      );
    } finally {
      await existing.end();
      vi.unstubAllEnvs();
    }
  });
});

// --- Disposable local PostgreSQL -------------------------------------------

const baseUrl = process.env.CAPABILITY_USAGE_TEST_DATABASE_URL;
const database = `n08_rollup_${randomUUID().replaceAll("-", "")}`;
const workspace = randomUUID();
const product = randomUUID();

describe.runIf(Boolean(baseUrl))(
  "usage rollup job with separate live roles",
  () => {
    let admin: Pool;
    let fixture: Pool;
    let commerce: Pool;
    let runPool: Pool;
    let app: INestApplicationContext;
    let created = false;

    beforeAll(async () => {
      const url = new URL(baseUrl!);
      if (
        !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
        url.pathname !== "/platform_usage_test"
      ) {
        throw new Error(
          "Rollup tests require the disposable platform_usage_test database",
        );
      }
      admin = new Pool({ connectionString: url.href });
      await admin.query(`create database "${database}"`);
      created = true;
      url.pathname = `/${database}`;
      fixture = new Pool({ connectionString: url.href });
      await fixture.query(`do $$ begin
      if not exists (select from pg_roles where rolname = 'svc_opera_bff') then
        create role svc_opera_bff nologin;
      end if;
    end $$;`);
      const ddl = new URL("../../../../deploy/database/ddl/", import.meta.url);
      for (const file of readdirSync(ddl)
        .filter((path) => /^\d+_.*\.sql$/.test(path))
        .sort()) {
        await fixture.query(readFileSync(new URL(file, ddl), "utf8"));
      }
      const {
        rows: [user],
      } = await fixture.query<{ id: string }>(
        "insert into account.users(account,phone,phone_verified_at) values ('rollup-itest',$1,now()) returning id",
        [randomUUID().slice(0, 24)],
      );
      const {
        rows: [tenant],
      } = await fixture.query<{ id: string }>(
        "insert into tenancy.tenants(name,type,owner_user_id) values ('Rollup','organization',$1) returning id",
        [user!.id],
      );
      await fixture.query(
        "insert into tenancy.workspaces(id,tenant_id,name,is_default) values ($1,$2,'Rollup',true)",
        [workspace, tenant!.id],
      );
      await fixture.query(
        "insert into product.products(id,product_code,product_name,product_type,status) values ($1,'rollup-test','Rollup','agent','active')",
        [product],
      );
      commerce = new Pool({
        connectionString: url.href,
        options: "-c role=platform_svc",
      });
      url.username = "svc_usage_rollup";
      url.password = "";
      url.searchParams.set("options", "-c lock_timeout=250ms");
      vi.stubEnv("USAGE_ROLLUP_DATABASE_URL", url.href);

      @Module({
        providers: [
          { provide: COMMERCE_PG_POOL, useValue: commerce },
          { provide: PROVISIONING_PG_POOL, useValue: commerce },
          JobHeartbeatService,
          usageRollupPoolProvider,
          usageRollupRepositoryProvider,
          UsageRollupPoolLifecycle,
          UsageRollupJob,
        ],
      })
      class RollupTestModule {}
      app = await NestFactory.createApplicationContext(RollupTestModule, {
        logger: false,
        abortOnError: false,
      });
      runPool = app.get<Pool>(usageRollupPoolProvider.provide);
    }, 45_000);

    afterAll(async () => {
      try {
        await app?.close();
        await commerce?.end();
        await fixture?.end();
        if (created) await admin.query(`drop database "${database}"`);
      } finally {
        await admin?.end();
        vi.unstubAllEnvs();
      }
    });

    async function summaries() {
      const { rows } = await fixture.query(
        `select 'days' as level,total_amount::text from metering.usage_summary_days where workspace_id=$1
       union all select 'hours',total_amount::text from metering.usage_summary_hours where workspace_id=$1
       union all select 'months',total_amount::text from metering.usage_summary_months where workspace_id=$1
       union all select 'weeks',total_amount::text from metering.usage_summary_weeks where workspace_id=$1
       union all select 'years',total_amount::text from metering.usage_summary_years where workspace_id=$1
       order by level`,
        [workspace],
      );
      return rows.map((row: { total_amount: string }) => row.total_amount);
    }

    const seed = (amount: number) =>
      fixture.query(
        `insert into metering.usage_events(workspace_id,product_id,metric_key,total_amount,created_at)
     values ($1,$2,'n08.rollup',$3,date_trunc('hour',now()))`,
        [workspace, product, amount],
      );

    async function status() {
      const { rows } = await fixture.query(
        "select status,last_items_processed,run_count,failure_count from provisioning.background_jobs where job_name=$1",
        [JOB_NAME],
      );
      return rows[0];
    }

    it("uses the limited login, rolls back a failed pass, and recovers with the existing heartbeat", async () => {
      expect(
        (await runPool.query("select current_user,session_user")).rows,
      ).toEqual([
        { current_user: "svc_usage_rollup", session_user: "svc_usage_rollup" },
      ]);
      await expect(
        runPool.query(
          "update metering.usage_events set total_amount=0 where false",
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        runPool.query("select job_name from provisioning.background_jobs"),
      ).rejects.toMatchObject({ code: "42501" });
      const job = app.get(UsageRollupJob);
      await seed(6);
      await job.tick();
      expect(await summaries()).toEqual(Array(5).fill("6"));
      expect(await status()).toMatchObject({
        status: "success",
        last_items_processed: 5,
        run_count: "1",
      });
      await seed(4);
      const lock = await fixture.connect();
      try {
        await lock.query("begin");
        const held = await lock.query(
          "select 1 from metering.usage_summary_years where workspace_id=$1 for update",
          [workspace],
        );
        expect(held.rowCount).toBe(1);
        await job.tick();
        expect(await summaries()).toEqual(Array(5).fill("6"));
        expect(await status()).toMatchObject({
          status: "failed",
          run_count: "1",
          failure_count: "1",
        });
      } finally {
        await lock.query("rollback");
        lock.release();
      }

      await job.tick();
      await job.tick();
      expect(await summaries()).toEqual(Array(5).fill("10"));
      expect(await status()).toMatchObject({
        status: "success",
        run_count: "3",
        failure_count: "1",
      });
      expect(
        (
          await fixture.query(
            "select count(*)::int as count from metering.usage_events where workspace_id=$1",
            [workspace],
          )
        ).rows,
      ).toEqual([{ count: 2 }]);
    });
  },
);
