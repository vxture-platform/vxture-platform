/**
 * pg-operator-subscription.repository.ts - Persists operator subscription writes.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category repository
 * @author AI-Generated
 * @date 2026-12-19
 */
import type { PoolClient } from "pg";
// ⚠️ 跨层引用: Use the shared suspension reason that also governs the database values.
import type { SuspensionReason } from "@vxture-platform/shared";

// ── Transaction data ─────────────────────────────────────────────────────

interface LockedSubscription {
  tenant_id: string;
  status: string;
  auto_renew: boolean;
  effective_end_at: Date | string | null;
  end_at: Date | string | null;
  plan_version_id: string;
}

interface OperatorAudit {
  tenantId: string;
  subscriptionId: string;
  actorId: string | null;
  remark: string | null;
  clientIp: string;
}

interface OperatorHistory extends OperatorAudit {
  changeType: string;
  fromStatus: string;
  toStatus: string;
  renewalRequestId: string | null;
}

interface OpenSuspension extends OperatorAudit {
  reason: SuspensionReason;
  extendsTerm: boolean;
  autoRenewBefore: boolean;
  expectedResumeAt: string | null;
}

// ── Writes on the caller's transaction ───────────────────────────────────

export class PgOperatorSubscriptionRepository {
  async lock(client: PoolClient, subscriptionId: string) {
    const { rows } = await client.query<LockedSubscription>(
      SUBSCRIPTION_LOCK_SQL,
      [subscriptionId],
    );
    return rows[0];
  }

  async findRenewalRequest(
    client: PoolClient,
    subscriptionId: string,
    actorId: string | null,
    renewalRequestId: string,
  ) {
    const { rows } = await client.query<{ remark: string | null }>(
      SUBSCRIPTION_RENEWAL_REQUEST_SQL,
      [subscriptionId, actorId, renewalRequestId],
    );
    return rows[0];
  }

  async updateAction(
    client: PoolClient,
    subscriptionId: string,
    status: string,
    action: "renew" | "suspend" | "resume" | "cancel",
  ): Promise<void> {
    await client.query(SUBSCRIPTION_ACTION_UPDATE_SQL, [
      subscriptionId,
      status,
      action,
    ]);
  }

  async insertHistory(client: PoolClient, entry: OperatorHistory) {
    const { rows } = await client.query<{ id: string }>(
      SUBSCRIPTION_HISTORY_INSERT_SQL,
      [
        entry.tenantId,
        entry.subscriptionId,
        entry.changeType,
        entry.fromStatus,
        entry.toStatus,
        entry.actorId,
        entry.remark,
        entry.clientIp,
        entry.renewalRequestId,
      ],
    );
    return rows[0]?.id;
  }

  async openSuspension(
    client: PoolClient,
    suspension: OpenSuspension,
  ): Promise<void> {
    await client.query(SUSPENSION_OPEN_SQL, [
      suspension.subscriptionId,
      suspension.tenantId,
      suspension.reason,
      suspension.remark,
      suspension.extendsTerm,
      suspension.autoRenewBefore,
      suspension.expectedResumeAt,
      suspension.actorId,
      suspension.clientIp,
    ]);
  }

  async closeSuspension(client: PoolClient, subscriptionId: string) {
    const { rows } = await client.query<{
      id: string;
      auto_renew_before: boolean | null;
    }>(SUSPENSION_CLOSE_SQL, [subscriptionId]);
    return rows[0];
  }

  async restoreAutoRenew(
    client: PoolClient,
    subscriptionId: string,
    autoRenew: boolean,
  ): Promise<void> {
    await client.query(SUSPENSION_RESTORE_AUTO_RENEW_SQL, [
      subscriptionId,
      autoRenew,
    ]);
  }

  async updateSuspensionEstimate(
    client: PoolClient,
    subscriptionId: string,
    expectedResumeAt: string | null,
  ) {
    const { rows } = await client.query<{ tenant_id: string }>(
      SUSPENSION_UPDATE_EXPECTED_SQL,
      [subscriptionId, expectedResumeAt],
    );
    return rows[0];
  }
}

// ── PostgreSQL statements ────────────────────────────────────────────────

const SUBSCRIPTION_LOCK_SQL = `
select
  s.id,
  s.tenant_id,
  s.status,
  s.auto_renew,
  s.cycle_unit,
  s.cycle_count,
  s.end_at,
  s.subscription_kind,
  -- Capture the locked plan version alongside status and the original term.
  s.plan_version_id,
  -- Include the elapsed time of a qualifying open suspension.
  s.end_at + coalesce((
    select now() - sus.paused_at
      from metering.subscription_suspensions sus
     where sus.subscription_id = s.id
       and sus.resumed_at is null
       and sus.extends_term
     limit 1
  ), interval '0') as effective_end_at
from metering.subscriptions s
where s.id = $1 and s.deleted_at is null
for update of s
`;

const SUBSCRIPTION_ACTION_UPDATE_SQL = `
update metering.subscriptions s
set
  status = $2,
  subscription_kind = case
    when $3 = 'renew' and s.subscription_kind = 'trial' then 'paid'
    else s.subscription_kind
  end,
  auto_renew = case
    when $3 in ('suspend', 'cancel') then false
    else s.auto_renew
  end,
  end_at = case
    when $3 = 'cancel' and s.cycle_unit <> 'perpetual' then now()
    when $3 = 'renew' and s.cycle_unit <> 'perpetual'
      then coalesce(greatest(s.end_at, now()), now()) + make_interval(
        years  => case when s.cycle_unit = 'year'  then s.cycle_count else 0 end,
        months => case when s.cycle_unit = 'month' then s.cycle_count else 0 end,
        weeks  => case when s.cycle_unit = 'week'  then s.cycle_count else 0 end,
        days   => case when s.cycle_unit = 'day'   then s.cycle_count else 0 end
      )
    else s.end_at
  end,
  updated_at = now()
where s.id = $1 and s.deleted_at is null
`;

const SUBSCRIPTION_RENEWAL_REQUEST_SQL = `
select remark
from metering.subscription_histories
where subscription_id = $1 and actor_id = $2 and renewal_request_id = $3
`;

const SUBSCRIPTION_HISTORY_INSERT_SQL = `
insert into metering.subscription_histories (
  tenant_id,
  subscription_id,
  change_type,
  from_status,
  to_status,
  actor_type,
  actor_id,
  remark,
  client_ip,
  renewal_request_id
) values ($1, $2, $3, $4, $5, 'operator', $6, $7, $8, $9)
returning id
`;

const SUSPENSION_OPEN_SQL = `
insert into metering.subscription_suspensions (
  subscription_id, tenant_id, reason, reason_note, extends_term, auto_renew_before,
  expected_resume_at, actor_type, actor_id, client_ip
) values ($1, $2, $3, $4, $5, $6, $7, 'operator', $8, $9)
`;

const SUSPENSION_CLOSE_SQL = `
update metering.subscription_suspensions
   set resumed_at = now(), updated_at = now()
 where subscription_id = $1 and resumed_at is null
returning id, auto_renew_before
`;

const SUSPENSION_RESTORE_AUTO_RENEW_SQL = `
update metering.subscriptions
   set auto_renew = $2,
       next_renewal_at = case when $2::boolean is false then null else next_renewal_at end,
       updated_at = now()
 where id = $1 and deleted_at is null
`;

const SUSPENSION_UPDATE_EXPECTED_SQL = `
update metering.subscription_suspensions
   set expected_resume_at = $2, updated_at = now()
 where subscription_id = $1 and resumed_at is null
returning tenant_id
`;
