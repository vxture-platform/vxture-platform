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
import {
  COMMERCE_PG_POOL,
  PgUsageRollupRepository,
} from "@vxture/service-subscription";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { JobHeartbeatService } from "./job-heartbeat.service";
import { classifyJob, STARTUP_GRACE_MS } from "./job-health";
import {
  JOB_NAME,
  schedulesUsageRollupInApi,
  UsageRollupJob,
} from "./usage-rollup.job";
import {
  UsageRollupPoolLifecycle,
  usageRollupPoolProvider,
  usageRollupRepositoryProvider,
} from "./usage-rollup.provider";
import { runUsageRollupWorker } from "./usage-rollup.worker";

// --- Configuration and connection ownership ---------------------------------

describe("usage rollup pool configuration", () => {
  it("keeps API scheduling as the default and requires an explicit worker mode", async () => {
    expect(schedulesUsageRollupInApi(undefined)).toBe(true);
    expect(schedulesUsageRollupInApi("api")).toBe(true);
    expect(schedulesUsageRollupInApi("worker")).toBe(false);
    expect(() => schedulesUsageRollupInApi("workers")).toThrow(
      "USAGE_ROLLUP_SCHEDULER",
    );
    vi.stubEnv("USAGE_ROLLUP_SCHEDULER", "api");
    try {
      await expect(
        runUsageRollupWorker(new AbortController().signal),
      ).rejects.toThrow("requires USAGE_ROLLUP_SCHEDULER=worker");
    } finally {
      vi.unstubAllEnvs();
    }
  });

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
const eventHour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000);

describe.runIf(Boolean(baseUrl))(
  "usage rollup job with separate live roles",
  () => {
    let admin: Pool;
    let fixture: Pool;
    let commerce: Pool;
    let operaReader: Pool;
    let databaseUrl: string;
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
      databaseUrl = url.href;
      fixture = new Pool({ connectionString: databaseUrl });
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
        connectionString: databaseUrl,
        options: "-c role=platform_svc",
      });
      operaReader = new Pool({
        connectionString: databaseUrl,
        options: "-c role=reporting_ro",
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
        await operaReader?.end();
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
     values ($1,$2,'n08.rollup',$3,$4)`,
        [workspace, product, amount, eventHour],
      );

    async function status() {
      const { rows } = await operaReader.query<{
        status: string;
        started_at: string;
        last_items_processed: number | null;
        run_count: string;
        failure_count: string;
      }>(
        `select status,last_started_at::text as started_at,last_items_processed,run_count,failure_count
         from provisioning.background_jobs where job_name=$1`,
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

    it("keeps the current heartbeat through handoff and resuming the original scheduler", async () => {
      const originalJob = app.get(UsageRollupJob);
      const originalHeartbeat = app.get(JobHeartbeatService);
      const candidatePool = usageRollupPoolProvider.useFactory(commerce);
      const candidateHeartbeatPool = new Pool({
        connectionString: databaseUrl,
        options: "-c role=platform_svc",
      });
      const candidateHeartbeat = new JobHeartbeatService(
        candidateHeartbeatPool,
      );
      const candidateJob = new UsageRollupJob(
        new PgUsageRollupRepository(candidatePool),
        candidateHeartbeat,
      );
      const baseline = await status();
      const successful = BigInt(baseline?.run_count ?? 0);
      const failures = baseline?.failure_count ?? "0";
      const previous = (await summaries())[0] ?? "0";
      const expected = (BigInt(previous) + 3n).toString();
      const writeFailure =
        originalHeartbeat.recordFailure.bind(originalHeartbeat);
      let releaseFailure!: () => void;
      const delayedFailure = new Promise<void>((resolve) => {
        releaseFailure = resolve;
      });
      const fail = vi
        .spyOn(originalHeartbeat, "recordFailure")
        .mockImplementationOnce(async (...args) => {
          await delayedFailure;
          await writeFailure(...args);
        });
      let oldRun: Promise<void> | undefined;

      try {
        await seed(3);
        const lock = await fixture.connect();
        try {
          await lock.query("begin");
          await lock.query(
            "lock table metering.usage_summary_years in access exclusive mode",
          );
          oldRun = originalJob.tick();
          await vi.waitFor(() => expect(fail).toHaveBeenCalledOnce(), {
            timeout: 5_000,
          });
        } finally {
          await lock.query("rollback");
          lock.release();
        }

        await candidateJob.tick();
        const current = await status();
        expect(current).toMatchObject({
          status: "success",
          run_count: (successful + 1n).toString(),
          failure_count: failures,
        });
        expect(await summaries()).toEqual(Array(5).fill(expected));

        releaseFailure();
        await oldRun;
        await candidateHeartbeat.recordSuccess(
          JOB_NAME,
          0,
          0,
          current!.started_at,
        );
        expect(await status()).toEqual(current);

        await originalJob.tick();
        expect(await status()).toMatchObject({
          status: "success",
          run_count: (successful + 2n).toString(),
          failure_count: failures,
        });
        expect(await summaries()).toEqual(Array(5).fill(expected));
      } finally {
        releaseFailure();
        await oldRun;
        fail.mockRestore();
        await Promise.all([
          new UsageRollupPoolLifecycle(
            candidatePool,
            commerce,
          ).onModuleDestroy(),
          candidateHeartbeatPool.end(),
        ]);
      }
    }, 15_000);

    it("recomputes projections when the heartbeat connection cannot register a run", async () => {
      const baseline = await status();
      const prior = (await summaries())[0] ?? "0";
      const job = new UsageRollupJob(
        new PgUsageRollupRepository(runPool),
        new JobHeartbeatService(runPool),
      );
      await seed(2);
      await job.tick();
      expect(await summaries()).toEqual(
        Array(5).fill((BigInt(prior) + 2n).toString()),
      );
      expect(await status()).toEqual(baseline);
    });

    it("lets only the rollup login execute the scoped heartbeat functions", async () => {
      await expect(
        runPool.query(
          "update provisioning.background_jobs set status='failed' where job_name='order-payment-expiry'",
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        operaReader.query("select metering.start_usage_rollup_run(300000)"),
      ).rejects.toMatchObject({ code: "42501" });
      const start = async () =>
        (
          await runPool.query<{ stamp: string }>(
            "select metering.start_usage_rollup_run(300000) as stamp",
          )
        ).rows[0]!.stamp;
      const finish = async (stamp: string, error: string | null) =>
        (
          await runPool.query<{ accepted: boolean }>(
            "select metering.finish_usage_rollup_run($1, 20, 5, $2) as accepted",
            [stamp, error],
          )
        ).rows[0]!.accepted;
      const old = await start();
      const current = await start();
      expect(await finish(current, null)).toBe(true);
      const reported = await status();
      expect(await finish(old, "late failure")).toBe(false);
      expect(await finish(current, null)).toBe(false);
      expect(await status()).toEqual(reported);
    });

    it("reports worker failure, catch-up and silence before resuming API scheduling", async () => {
      const original = app.get(UsageRollupJob);
      const baseline = await status();
      const target = (BigInt((await summaries())[0] ?? "0") + 7n).toString();
      const runCount = BigInt(baseline?.run_count ?? 0);
      const failureCount = BigInt(baseline?.failure_count ?? 0);
      const controller = new AbortController();
      vi.stubEnv("USAGE_ROLLUP_SCHEDULER", "worker");
      vi.stubEnv("USAGE_ROLLUP_INTERVAL_MS", "5000");
      const reportedHealth = async () => {
        const { rows } = await operaReader.query<{
          status: string;
          interval_ms: number;
          last_started_at: Date;
          last_error: string | null;
          failure_count: string;
        }>(
          `select status,interval_ms,last_started_at,last_error,failure_count
             from provisioning.background_jobs where job_name=$1`,
          [JOB_NAME],
        );
        const row = rows[0]!;
        return {
          jobName: JOB_NAME,
          status: row.status,
          intervalMs: row.interval_ms,
          lastStartedAt: row.last_started_at,
          lastError: row.last_error,
          failureCount: Number(row.failure_count),
        };
      };
      await seed(7);
      const lock = await fixture.connect();
      let worker: Promise<void> | undefined;
      try {
        try {
          await lock.query("begin");
          await lock.query(
            "lock table metering.usage_summary_years in access exclusive mode",
          );
          worker = runUsageRollupWorker(controller.signal);
          await vi.waitFor(
            async () => {
              expect(await status()).toMatchObject({
                status: "failed",
                run_count: runCount.toString(),
                failure_count: (failureCount + 1n).toString(),
              });
            },
            { timeout: 5_000 },
          );
          expect(
            classifyJob(await reportedHealth(), Date.now(), STARTUP_GRACE_MS),
          ).toBe("failed");
        } finally {
          await lock.query("rollback");
          lock.release();
        }
        await vi.waitFor(
          async () => {
            expect(await status()).toMatchObject({
              status: "success",
              run_count: (runCount + 1n).toString(),
              failure_count: (failureCount + 1n).toString(),
            });
          },
          { timeout: 8_000 },
        );
        expect(await summaries()).toEqual(Array(5).fill(target));
        controller.abort();
        await worker;
        const stopped = await reportedHealth();
        const timeAfterSilence =
          stopped.lastStartedAt.getTime() + 15 * 60_000 + 1;
        expect(classifyJob(stopped, timeAfterSilence, STARTUP_GRACE_MS)).toBe(
          "stalled",
        );

        vi.stubEnv("USAGE_ROLLUP_SCHEDULER", "api");
        await original.tick();
        expect(
          classifyJob(await reportedHealth(), Date.now(), STARTUP_GRACE_MS),
        ).toBe("ok");
        expect(await summaries()).toEqual(Array(5).fill(target));
      } finally {
        controller.abort();
        await worker;
      }
    }, 20_000);
  },
);
