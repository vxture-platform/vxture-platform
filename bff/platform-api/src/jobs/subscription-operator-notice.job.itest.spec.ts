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
  OperatorMirrorOutboxRepository,
  type NotifyInput,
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
import { OperatorMirrorOutboxJob } from "./operator-mirror-outbox.job";
import { SubscriptionOperatorNoticeJob } from "./subscription-operator-notice.job";

// ── Disposable database and fixtures ───────────────────────────────────────

describe.skipIf(process.env["VOUCHER_RECOVERY_ITEST"] !== "1")(
  "operator subscription notice recovery",
  () => {
    let owner: Pool;
    let worker: Pool;
    let admin: Pool;
    let reader: Pool;
    let consoleWriter: Pool;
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
      reader = new Pool({ ...settings, options: "-c role=reporting_ro" });
      consoleWriter = new Pool({
        ...settings,
        options: "-c role=svc_console_bff",
      });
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
      await Promise.all([
        owner?.end(),
        worker?.end(),
        admin?.end(),
        reader?.end(),
        consoleWriter?.end(),
      ]);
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

    function mirrorJob() {
      return new OperatorMirrorOutboxJob(
        worker,
        new JobHeartbeatService(worker),
      );
    }

    function mirrorInput(): NotifyInput {
      return {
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
      };
    }

    async function counts(input: NotifyInput) {
      const key = mirrorDedupeKey(input.templateCode, input.reference);
      const result = await owner.query<{
        inbox: number;
        notices: number;
        visible: number;
        pending: number;
        completed: number;
        attempts: number;
      }>(
        `select
           (select count(*)::int from support.inbox_messages where tenant_id=$1 and reference_id=$2) as inbox,
           (select count(*)::int from admin.operator_notices where reference_type='customer_event' and reference_id=$3) as notices,
           (select count(*)::int from admin.operator_notices where reference_type='customer_event' and reference_id=$3 and deleted_at is null) as visible,
           (select count(*)::int from support.operator_mirror_outbox where reference_id=$3 and completed_at is null) as pending,
           (select count(*)::int from support.operator_mirror_outbox where reference_id=$3 and completed_at is not null) as completed,
           coalesce((select attempt_count from support.operator_mirror_outbox where reference_id=$3), 0) as attempts`,
        [tenantId, input.reference.id, key],
      );
      return result.rows[0];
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
        operatorMirror: new OperatorMirror(worker, logger),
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
      await mirrorJob().tick();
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

    it("recovers a mirror after downstream failure without replaying customer channels", async () => {
      const input = mirrorInput();
      const key = mirrorDedupeKey(input.templateCode, input.reference);
      const mail = { send: vi.fn().mockResolvedValue(undefined) };
      const sms = { sendTemplate: vi.fn().mockResolvedValue("spec-message") };
      const logger = { warn: vi.fn() };
      const options = {
        mail,
        sms,
        smsTemplates: { "subscription.suspended": "SPEC" },
        prefs: { allows: async () => true },
        logger,
        operatorMirror: new OperatorMirror(worker, logger),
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
          smsSent: 1,
        });
        await mirrorJob().tick();
        expect(await counts(input)).toMatchObject({
          inbox: 1,
          notices: 0,
          pending: 1,
          attempts: 1,
        });
        const failure = await owner.query(
          "select status from provisioning.background_jobs where job_name='operator-mirror-outbox'",
        );
        expect(failure.rows).toEqual([{ status: "failed" }]);
      } finally {
        await owner.query(`
          drop trigger spec_reject_mirror on admin.operator_notices;
          drop function admin.spec_reject_mirror();
        `);
      }

      await expect(
        new NotificationDispatcher(worker, options).notify(input),
      ).resolves.toMatchObject({ inboxCreated: 0, emailsSent: 0, smsSent: 0 });
      await owner.query(
        "update support.operator_mirror_outbox set available_at=clock_timestamp() where reference_id=$1",
        [key],
      );
      await Promise.all([mirrorJob().tick(), mirrorJob().tick()]);
      expect(await counts(input)).toMatchObject({
        inbox: 1,
        notices: 1,
        pending: 0,
        completed: 1,
        attempts: 1,
      });
      const saved = await owner.query(
        `select q.body = n.body as matching_snapshot,
                strpos(q.body, i.body) > 0 as matches_inbox
           from support.operator_mirror_outbox q
           join admin.operator_notices n on n.reference_type='customer_event' and n.reference_id=q.reference_id
           join support.inbox_messages i on i.tenant_id=$1 and i.reference_id=$2
          where q.reference_id=$3`,
        [tenantId, input.reference.id, key],
      );
      expect(saved.rows).toEqual([
        { matching_snapshot: true, matches_inbox: true },
      ]);
      expect(mail.send).toHaveBeenCalledOnce();
      expect(sms.sendTemplate).toHaveBeenCalledOnce();

      await owner.query(
        "update admin.operator_notices set deleted_at=now() where reference_type='customer_event' and reference_id=$1",
        [key],
      );
      // A new recipient for the existing business event must not reopen its notice.
      const lateRecipient = randomUUID();
      await owner.query(
        "insert into account.users (id,account,phone,phone_verified_at) values ($1,$2,'13800008742',now())",
        [lateRecipient, "spec-late-" + lateRecipient.slice(0, 8)],
      );
      await new NotificationDispatcher(worker, options).notify({
        ...input,
        exactRecipients: [lateRecipient],
        inboxOnly: true,
      });
      await mirrorJob().tick();
      expect(await counts(input)).toMatchObject({
        inbox: 2,
        notices: 1,
        visible: 0,
        completed: 1,
      });
      expect(mail.send).toHaveBeenCalledOnce();
      expect(sms.sendTemplate).toHaveBeenCalledOnce();
    });

    it("rolls back the inbox insert when it cannot commit the mirror snapshot", async () => {
      const input = mirrorInput();
      const mail = { send: vi.fn().mockResolvedValue(undefined) };
      const logger = { warn: vi.fn() };
      const dispatcher = new NotificationDispatcher(worker, {
        mail,
        logger,
        operatorMirror: new OperatorMirror(worker, logger),
      });
      await owner.query(`
        create function support.spec_reject_mirror_snapshot() returns trigger language plpgsql as $$
        begin raise exception 'synthetic snapshot failure'; end $$;
        create trigger spec_reject_mirror_snapshot before insert on support.operator_mirror_outbox
        for each row execute function support.spec_reject_mirror_snapshot();
      `);
      try {
        await expect(dispatcher.notifyWithInboxOutcome(input)).resolves.toBe(
          "retry",
        );
        expect(await counts(input)).toMatchObject({ inbox: 0, pending: 0 });
        expect(mail.send).not.toHaveBeenCalled();
      } finally {
        await owner.query(`
          drop trigger spec_reject_mirror_snapshot on support.operator_mirror_outbox;
          drop function support.spec_reject_mirror_snapshot();
        `);
      }
      await expect(dispatcher.notifyWithInboxOutcome(input)).resolves.toBe(
        "delivered",
      );
      await mirrorJob().tick();
      expect(await counts(input)).toMatchObject({
        inbox: 1,
        notices: 1,
        completed: 1,
      });
      expect(mail.send).toHaveBeenCalledOnce();
    });

    it("rolls back the Notice insert when the database transaction cannot finish", async () => {
      const input = mirrorInput();
      const logger = { warn: vi.fn() };
      const dispatcher = new NotificationDispatcher(worker, {
        logger,
        operatorMirror: new OperatorMirror(worker, logger),
      });
      await dispatcher.notify(input);
      const mirrorQueue = new OperatorMirrorOutboxRepository(worker);
      const writer = new PgNoticeRepository(worker);
      const write = (
        notice: Parameters<PgNoticeRepository["createSystemNotice"]>[0],
        client: NonNullable<
          Parameters<PgNoticeRepository["createSystemNotice"]>[1]
        >,
      ) => writer.createSystemNotice(notice, client);
      let releaseWriter: () => void;
      const held = new Promise<void>((resolve) => {
        releaseWriter = resolve;
      });
      let announceClaim: () => void;
      const claimed = new Promise<void>((resolve) => {
        announceClaim = resolve;
      });
      const first = mirrorQueue.deliverNext(async (notice, client) => {
        await write(notice, client);
        announceClaim();
        await held;
        throw new Error("interrupt delivery before completion");
      });
      try {
        await Promise.race([claimed, first]);
        await expect(mirrorQueue.deliverNext(write)).resolves.toBe("empty");
        expect(await counts(input)).toMatchObject({
          inbox: 1,
          notices: 0,
          pending: 1,
        });
      } finally {
        releaseWriter!();
      }
      await expect(first).resolves.toBe("retry");
      expect(await counts(input)).toMatchObject({
        inbox: 1,
        notices: 0,
        pending: 1,
      });
      const key = mirrorDedupeKey(input.templateCode, input.reference);
      await owner.query(
        "update support.operator_mirror_outbox set available_at=clock_timestamp() where reference_id=$1",
        [key],
      );
      await expect(mirrorQueue.deliverNext(write)).resolves.toBe("delivered");
      expect(await counts(input)).toMatchObject({
        inbox: 1,
        notices: 1,
        completed: 1,
      });
    });

    it("limits queue privileges and never mirrors account security events", async () => {
      const auth = await owner.query(
        `select has_table_privilege('svc_auth_bff','support.operator_mirror_outbox','SELECT') as can_read,
                has_any_column_privilege('svc_auth_bff','support.operator_mirror_outbox','INSERT,UPDATE') as can_write`,
      );
      expect(auth.rows).toEqual([{ can_read: false, can_write: false }]);
      for (const role of [admin, consoleWriter, reader, worker]) {
        await expect(
          role.query(
            "update support.operator_mirror_outbox set body='changed'",
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          role.query("delete from support.operator_mirror_outbox"),
        ).rejects.toMatchObject({ code: "42501" });
      }
      for (const role of [admin, consoleWriter, reader]) {
        await expect(
          role.query(
            "update support.operator_mirror_outbox set completed_at=now()",
          ),
        ).rejects.toMatchObject({ code: "42501" });
      }
      const append = `insert into support.operator_mirror_outbox
        (reference_id,severity,title,body) values ($1,'info','Spec','Spec')`;
      await expect(
        reader.query(append, ["spec-reader-denied"]),
      ).rejects.toMatchObject({ code: "42501" });
      for (const role of [admin, consoleWriter]) {
        const ref = "spec-append:" + randomUUID();
        expect((await role.query(append, [ref])).rowCount).toBe(1);
        await owner.query(
          "delete from support.operator_mirror_outbox where reference_id=$1",
          [ref],
        );
      }
      const logger = { warn: vi.fn() };
      const input = {
        ...mirrorInput(),
        templateCode: "account.locked" as const,
        reference: { type: "security" as const, id: randomUUID() },
        exactRecipients: [userId],
        inboxOnly: true,
      };
      const prepare = vi.spyOn(new OperatorMirror(worker, logger), "prepare");
      await expect(
        new NotificationDispatcher(worker, {
          logger,
          operatorMirror: { prepare },
        }).notify(input),
      ).resolves.toMatchObject({ inboxCreated: 1 });
      expect(prepare).not.toHaveBeenCalled();
      expect(await counts(input)).toMatchObject({
        inbox: 1,
        notices: 0,
        pending: 0,
      });
    });
  },
);
