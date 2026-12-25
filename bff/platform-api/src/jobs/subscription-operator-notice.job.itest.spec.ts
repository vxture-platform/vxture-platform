/**
 * Verifies committed subscription notice recovery using real PostgreSQL roles.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-17
 */
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
// ⚠️ 跨层引用: Exercise the actual subscription queue and notification dispatcher.
import { NotificationPreferencesService } from "@vxture/service-account";
import { PgNoticeRepository } from "@vxture/service-notice";
import {
  NotificationDispatcher,
  OperatorMirror,
  mirrorDedupeKey,
} from "@vxture/service-notification";
import {
  OperatorSubscriptionNoticeRepository,
  PgSubscriptionRepository,
  SubscriptionService,
} from "@vxture/service-subscription";
import type { ProvisioningService } from "@vxture/service-provisioning";
import type { CustomerNotificationsWiring } from "../notifications/customer-notifications.wiring";
import { JobHeartbeatService } from "./job-heartbeat.service";
import { SubscriptionOperatorNoticeJob } from "./subscription-operator-notice.job";

// ── Disposable database and fixtures ───────────────────────────────────────

describe.skipIf(process.env["VOUCHER_RECOVERY_ITEST"] !== "1")(
  "operator subscription notice recovery",
  () => {
    let owner: Pool;
    let worker: Pool;
    let admin: Pool;
    let queue: OperatorSubscriptionNoticeRepository;
    let subscriptionId: string;
    let tenantId: string;
    let userId: string;

    beforeAll(async () => {
      const runId = process.env["VOUCHER_RECOVERY_OWNED_RUN_ID"];
      expect(runId).toMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
      const url = new URL(
        process.env["VOUCHER_RECOVERY_OWNED_DATABASE_URL"] ?? "",
      );
      expect(url.protocol).toBe("postgresql:");
      expect(url.hostname).toBe("127.0.0.1");
      expect(url.username).toBe("postgres");
      expect(url.pathname).toBe("/voucher_recovery");
      expect(url.password + url.search + url.hash).toBe("");
      const settings = {
        connectionString: url.href,
        connectionTimeoutMillis: 3000,
        statement_timeout: 15000,
      };
      owner = new Pool(settings);
      const marker = await owner.query(
        "select shobj_description(oid, 'pg_database') as marker from pg_database where datname = current_database()",
      );
      expect(marker.rows).toEqual([
        { marker: "codex-voucher-recovery:" + runId },
      ]);
      worker = new Pool({ ...settings, options: "-c role=svc_platform_api" });
      admin = new Pool({ ...settings, options: "-c role=svc_admin_bff" });
      queue = new OperatorSubscriptionNoticeRepository(worker);
      userId = randomUUID();
      tenantId = randomUUID();
      subscriptionId = randomUUID();
      const workspaceId = randomUUID();
      const productId = randomUUID();
      const planId = randomUUID();
      const versionId = randomUUID();
      const tag = userId.slice(0, 8);
      await owner.query(
        "insert into account.users (id, account, email, phone, phone_verified_at) values ($1, $2, $3, $4, now())",
        [
          userId,
          "notice-" + tag,
          `notice-${tag}@example.invalid`,
          "13800008741",
        ],
      );
      await owner.query(
        "insert into tenancy.tenants (id, name, type, owner_user_id) values ($1, 'Notice test', 'personal', $2)",
        [tenantId, userId],
      );
      await owner.query(
        "insert into tenancy.workspaces (id, tenant_id, name, is_default) values ($1, $2, 'Default', true)",
        [workspaceId, tenantId],
      );
      await owner.query(
        `insert into product.products (id, product_code, product_type, product_name)
         values ($1, $2, 'service_platform', 'Notice test product')`,
        [productId, "notice-" + tag],
      );
      await owner.query(
        "insert into product.plans (id, plan_code, plan_name) values ($1, $2, 'Notice test plan')",
        [planId, "notice-" + tag],
      );
      await owner.query(
        "insert into product.plan_versions (id, plan_id, version_no) values ($1, $2, 1)",
        [versionId, planId],
      );
      await owner.query(
        `insert into metering.subscriptions (id, tenant_id, workspace_id, plan_version_id, product_id,
             subscription_kind, cycle_unit, start_at, end_at, created_by_type)
         values ($1, $2, $3, $4, $5, 'paid', 'month', now(), now() + interval '30 days', 'system')`,
        [subscriptionId, tenantId, workspaceId, versionId, productId],
      );
    }, 30000);

    afterAll(async () => {
      await Promise.all([owner?.end(), worker?.end(), admin?.end()]);
    });

    async function enqueue(
      actions: Array<"renewed" | "suspended" | "resumed">,
    ) {
      const writer = new SubscriptionService(
        new PgSubscriptionRepository(admin),
        {} as ProvisioningService,
      );
      const client = await admin.connect();
      try {
        await client.query("begin");
        await client.query(
          "select id from metering.subscriptions where id = $1 for update",
          [subscriptionId],
        );
        const historyIds: string[] = [];
        for (const action of actions) {
          const history = await client.query<{ id: string }>(
            `insert into metering.subscription_histories (subscription_id, tenant_id, change_type, actor_type)
             values ($1, $2, $3, 'operator') returning id`,
            [subscriptionId, tenantId, action],
          );
          const id = history.rows[0]!.id;
          await writer.enqueueOperatorStatusNotice(
            subscriptionId,
            id,
            action,
            client,
          );
          historyIds.push(id);
        }
        expect(await queue.claim()).toBeNull();
        await client.query("commit");
        return historyIds;
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    }

    function job(dispatcher: NotificationDispatcher) {
      return new SubscriptionOperatorNoticeJob(
        worker,
        new SubscriptionService(
          new PgSubscriptionRepository(worker),
          {} as ProvisioningService,
        ),
        { dispatcher } as CustomerNotificationsWiring,
        new JobHeartbeatService(worker),
      );
    }

    async function makeDue(historyId: string) {
      await owner.query(
        `update metering.operator_subscription_notices
                           set available_at = clock_timestamp() - interval '1 second'
                         where history_id = $1`,
        [historyId],
      );
    }

    async function outcomes() {
      const result = await owner.query<{ outcome: string }>(
        "select outcome from metering.operator_subscription_notices where subscription_id = $1 order by position",
        [subscriptionId],
      );
      return result.rows.map((row) => row.outcome);
    }

    // ── Recovery and role boundaries ────────────────────────────────────────

    it("recovers an expired lease, retries a failed inbox write, and delivers two distinct pauses in order", async () => {
      const ids = await enqueue(["suspended", "resumed", "suspended"]);
      const racingLeases = await Promise.all([queue.claim(), queue.claim()]);
      expect(racingLeases.filter(Boolean)).toHaveLength(1);
      const abandoned = racingLeases.find((lease) => lease !== null)!;
      expect(abandoned.historyId).toBe(ids[0]);
      await makeDue(abandoned.historyId);
      const lateWrite = vi.fn();
      await expect(queue.withClaim(abandoned, lateWrite)).rejects.toThrow(
        "lease expired",
      );
      expect(lateWrite).not.toHaveBeenCalled();

      const synthetic = new NotificationDispatcher(worker, {
        operatorMirror: null,
      });
      await owner.query(`
        create function support.spec_operator_notice_inbox_failure() returns trigger language plpgsql as $$
        begin raise exception 'synthetic inbox write failure'; end $$;
        create trigger spec_operator_notice_inbox_failure before insert on support.inbox_messages
        for each row execute function support.spec_operator_notice_inbox_failure();
      `);
      try {
        await job(synthetic).tick();
        expect(await outcomes()).toEqual(["pending", "pending", "pending"]);
        expect(await queue.complete(abandoned, "delivered")).toBe(false);
      } finally {
        await owner.query(
          "drop trigger spec_operator_notice_inbox_failure on support.inbox_messages; drop function support.spec_operator_notice_inbox_failure()",
        );
      }
      await makeDue(abandoned.historyId);
      const mail = {
        send: vi.fn().mockRejectedValue(new Error("synthetic SMTP error")),
      };
      const logger = { warn: vi.fn() };
      const dispatcher = new NotificationDispatcher(worker, {
        mail,
        logger,
        operatorMirror: new OperatorMirror(
          worker,
          new PgNoticeRepository(worker),
          logger,
        ),
        prefs: new NotificationPreferencesService(worker),
      });
      await Promise.all([job(dispatcher).tick(), job(dispatcher).tick()]);
      expect(await outcomes()).toEqual(["delivered", "delivered", "delivered"]);
      const messages = await owner.query<{
        reference_id: string;
        template_code: string;
      }>(
        "select reference_id, template_code from support.inbox_messages where tenant_id = $1 order by created_at",
        [tenantId],
      );
      expect(messages.rows).toEqual(
        ids.map((id, index) => ({
          reference_id: `${subscriptionId}:${id}`,
          template_code:
            index === 1 ? "subscription.resumed" : "subscription.suspended",
        })),
      );
      const mirrorKeys = messages.rows
        .map(
          ({ template_code, reference_id }) =>
            `${template_code}:subscription:${reference_id}`,
        )
        .sort();
      const mirrors = await owner.query(
        `select reference_id, target_planes from admin.operator_notices
          where reference_type = 'customer_event' and reference_id = any($1::text[])
          order by reference_id`,
        [mirrorKeys],
      );
      expect(mirrors.rows).toEqual(
        mirrorKeys.map((reference_id) => ({
          reference_id,
          target_planes: ["admin"],
        })),
      );
      expect(mail.send).toHaveBeenCalledTimes(3);
      await job(dispatcher).tick();
      expect(mail.send).toHaveBeenCalledTimes(3);

      // Neither runtime can write outside its own part of the queue.
      await expect(
        admin.query(
          "update metering.operator_subscription_notices set outcome = 'delivered'",
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        worker.query(
          "update metering.operator_subscription_notices set product_name = 'changed'",
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        worker.query("delete from metering.operator_subscription_notices"),
      ).rejects.toMatchObject({ code: "42501" });
    });

    it("recognizes a committed inbox row when a process stops before acknowledging it", async () => {
      await enqueue(["renewed"]);
      const claim = await queue.claim();
      expect(claim).not.toBeNull();
      const mail = { send: vi.fn().mockResolvedValue(undefined) };
      const dispatcher = new NotificationDispatcher(worker, {
        mail,
        operatorMirror: null,
      });
      const service = new SubscriptionService(
        new PgSubscriptionRepository(worker),
        {} as ProvisioningService,
      );
      await expect(
        dispatcher.notifyWithInboxOutcome(service.operatorStatusNotice(claim!)),
      ).resolves.toBe("delivered");
      expect(mail.send).toHaveBeenCalledTimes(1);
      await makeDue(claim!.historyId);
      await job(dispatcher).tick();
      expect((await outcomes()).at(-1)).toBe("delivered");
      expect(mail.send).toHaveBeenCalledTimes(1);
    });

    it("records a preference skip and ignores older history without a notice intent", async () => {
      await owner.query(
        `insert into metering.subscription_histories (subscription_id, tenant_id, change_type, actor_type)
         values ($1, $2, 'suspended', 'operator')`,
        [subscriptionId, tenantId],
      );
      expect(await queue.claim()).toBeNull();
      await enqueue(["suspended"]);
      const prefs = new NotificationPreferencesService(worker);
      await owner.query(
        `insert into account.user_profiles (user_id, preferences)
         values ($1, '{"notifications":{"subscription_expiry":{"inbox":false}}}')
         on conflict (user_id) do update set preferences = excluded.preferences`,
        [userId],
      );
      expect(await prefs.allows(userId, "subscription_expiry", "inbox")).toBe(
        false,
      );
      const mail = { send: vi.fn() };
      await job(new NotificationDispatcher(worker, { mail, prefs })).tick();
      expect((await outcomes()).at(-1)).toBe("preference_skipped");
      expect(mail.send).not.toHaveBeenCalled();
    });

    it("keeps customer delivery committed when the mirror write fails and replay skips it", async () => {
      const input = {
        tenantId,
        templateCode: "subscription.suspended",
        reference: {
          type: "subscription",
          id: "spec-mirror-replay:" + randomUUID(),
        },
        params: {
          productName: "Notice test product",
          planName: "Notice test plan",
        },
      } as const;
      const key = mirrorDedupeKey(input.templateCode, input.reference);
      const mail = { send: vi.fn().mockResolvedValue(undefined) };
      const logger = { warn: vi.fn() };
      const options = {
        mail,
        logger,
        operatorMirror: new OperatorMirror(
          worker,
          new PgNoticeRepository(worker),
          logger,
        ),
      };
      await owner.query(`
        create function admin.spec_reject_mirror() returns trigger language plpgsql as $$
        begin
          if new.reference_type = 'customer_event'
            and new.reference_id like 'subscription.suspended:subscription:spec-mirror-replay:%' then
            raise exception 'synthetic mirror write failure';
          end if;
          return new;
        end $$;
        create trigger spec_reject_mirror before insert on admin.operator_notices
        for each row execute function admin.spec_reject_mirror();
      `);
      try {
        await expect(
          new NotificationDispatcher(worker, options).notify(input),
        ).resolves.toMatchObject({
          inboxCreated: 1,
          emailsSent: 1,
        });
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining("synthetic mirror write failure"),
        );
      } finally {
        await owner.query(`
          drop trigger spec_reject_mirror on admin.operator_notices;
          drop function admin.spec_reject_mirror();
        `);
      }

      await expect(
        new NotificationDispatcher(worker, options).notify(input),
      ).resolves.toMatchObject({
        inboxCreated: 0,
        emailsSent: 0,
      });
      const recorded = await owner.query(
        `select
           (select count(*)::int from support.inbox_messages where tenant_id=$1 and reference_id=$2) as inbox,
           (select count(*)::int from admin.operator_notices where reference_type='customer_event' and reference_id=$3) as mirror`,
        [tenantId, input.reference.id, key],
      );
      expect(recorded.rows).toEqual([{ inbox: 1, mirror: 0 }]);
      expect(mail.send).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });
  },
);
