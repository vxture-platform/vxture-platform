/**
 * Office persistence and live platform admission projection.
 * @package @vxture/service-office
 * @layer Domain
 * @category repository
 * @author AI-Generated
 * @date 2026-12-01
 */
import type { Pool } from "pg";
import type {
  OfficeCaller,
  OfficeEvent,
  OfficeSession,
  OfficeStore,
} from "./office.types";

// ============================================================================
// Live authority excludes workforce, legacy callers and unregistered channels.
// ============================================================================
export const OFFICE_AUTHORITY_SQL = `SELECT p.id AS product_id,pf.download_domain AS domain,pf.revision::text AS revision
FROM account.users u
JOIN tenancy.tenant_memberships tm ON tm.user_id=u.id AND tm.tenant_id=$2 AND tm.status='active'
JOIN tenancy.tenants t ON t.id=tm.tenant_id AND t.status='active' AND t.deleted_at IS NULL
JOIN tenancy.workspaces w ON w.id=$3 AND w.tenant_id=t.id AND w.status='active' AND w.deleted_at IS NULL
JOIN tenancy.workspace_memberships wm ON wm.workspace_id=w.id AND wm.tenant_id=t.id AND wm.user_id=u.id AND wm.status='active'
JOIN product.products p ON p.product_code=$4 AND p.status='active' AND p.deleted_at IS NULL
JOIN appoidc.oidc_clients c ON c.product_id=p.id AND c.client_id=$5 AND c.status='active' AND c.realm='customer'
 AND c.client_kind='product' AND c.release_channel=$6 AND c.token_endpoint_auth_method='client_secret_basic'
JOIN product.office_profiles pf ON pf.product_id=p.id AND pf.release_channel=c.release_channel AND pf.enabled
WHERE u.id=$1 AND u.status='active' AND u.deleted_at IS NULL
AND EXISTS(SELECT 1 FROM appoidc.oidc_clients target WHERE target.client_id='office' AND target.client_kind='platform' AND target.status='active')
AND EXISTS(SELECT 1 FROM metering.subscriptions s JOIN product.plan_versions pv ON pv.id=s.plan_version_id AND pv.is_locked
 JOIN product.plan_components pc ON pc.plan_version_id=s.plan_version_id AND pc.product_id=p.id
 JOIN metering.product_seats seat ON seat.subscription_id=s.id AND seat.workspace_id=w.id AND seat.product_id=p.id AND seat.user_id=u.id AND seat.revoked_at IS NULL
 WHERE s.workspace_id=w.id AND s.tenant_id=t.id AND s.deleted_at IS NULL AND s.status IN('active','trialing')
 AND s.start_at<=now() AND(s.end_at IS NULL OR s.end_at>now()) AND(s.status<>'trialing' OR s.trial_end_at IS NULL OR s.trial_end_at>now()))`;

export class OfficeSessionRepository implements OfficeStore {
  constructor(private readonly pool: Pool) {}
  async authority(caller: OfficeCaller) {
    const row = (
      await this.pool.query<{
        product_id: string;
        domain: string;
        revision: string;
      }>(OFFICE_AUTHORITY_SQL, [
        caller.userId,
        caller.tenantId,
        caller.workspaceId,
        caller.productCode,
        caller.clientId,
        caller.releaseChannel,
      ])
    ).rows[0];
    return row
      ? {
          productId: row.product_id,
          domain: row.domain,
          revision: row.revision,
        }
      : null;
  }
  async insert(session: OfficeSession, productId: string) {
    await this.pool.query(
      `INSERT INTO product.office_sessions(id,product_id,context,resource_id,resource_version,document_key,expires_at,mode,acl_revision,lease_expires_at,edit_deadline,profile_revision)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        session.id,
        productId,
        JSON.stringify(session.caller),
        session.resourceId,
        session.version,
        session.documentKey,
        session.expiresAt,
        session.mode,
        session.aclRevision,
        session.leaseExpiresAt,
        session.editDeadline,
        session.profileRevision,
      ],
    );
  }
  async read(id: string): Promise<OfficeSession | null> {
    const row = (
      await this.pool.query<{
        id: string;
        context: OfficeCaller;
        resource_id: string;
        resource_version: string;
        document_key: string;
        expires_at: Date;
        lease_expires_at: Date;
        edit_deadline: Date;
        profile_revision: string;
        mode: "view" | "edit";
        acl_revision: string;
        callback_events: OfficeEvent[];
      }>(
        `SELECT id,context,resource_id,resource_version,document_key,expires_at,lease_expires_at,edit_deadline,profile_revision::text,mode,acl_revision,callback_events FROM product.office_sessions WHERE id=$1`,
        [id],
      )
    ).rows[0];
    return row
      ? {
          id: row.id,
          caller: row.context,
          resourceId: row.resource_id,
          version: row.resource_version,
          documentKey: row.document_key,
          expiresAt: row.expires_at.toISOString(),
          leaseExpiresAt: row.lease_expires_at.toISOString(),
          editDeadline: row.edit_deadline.toISOString(),
          profileRevision: row.profile_revision,
          mode: row.mode,
          aclRevision: row.acl_revision,
          callbackEvents: row.callback_events,
        }
      : null;
  }
  async renew(id: string, leaseExpiresAt: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE product.office_sessions s SET lease_expires_at=greatest(s.lease_expires_at,$2::timestamptz)
       WHERE s.id=$1 AND s.lease_expires_at>now() AND s.edit_deadline>now() AND $2::timestamptz<=s.edit_deadline
       AND EXISTS(SELECT 1 FROM product.office_profiles pf WHERE pf.product_id=s.product_id
         AND pf.release_channel=s.context->>'releaseChannel' AND pf.enabled AND pf.revision=s.profile_revision)
       RETURNING s.id`,
      [id, leaseExpiresAt],
    );
    return result.rowCount === 1;
  }
  async append(id: string, event: OfficeEvent) {
    // One atomic row update serializes callbacks and keeps replay timestamps.
    // The trigger rejects changes to identity/version/ACL anchor fields.
    const result = await this.pool.query(
      `UPDATE product.office_sessions SET callback_events=callback_events||$2::jsonb
    WHERE id=$1 AND expires_at>now() AND jsonb_array_length(callback_events)<64
    AND lease_expires_at+interval '15 minutes'>now()
    AND EXISTS(SELECT 1 FROM product.office_profiles pf WHERE pf.product_id=office_sessions.product_id
      AND pf.release_channel=office_sessions.context->>'releaseChannel' AND pf.enabled AND pf.revision=office_sessions.profile_revision)
    AND NOT callback_events @> jsonb_build_array(jsonb_build_object('eventId',$3::text)) RETURNING id`,
      [id, JSON.stringify([event]), event.eventId],
    );
    if (result.rowCount === 0) {
      const state = await this.read(id);
      if (
        !state ||
        Date.parse(state.expiresAt) <= Date.now() ||
        !state.callbackEvents.some((value) => value.eventId === event.eventId)
      )
        throw new Error("Office callback receipt unavailable");
    }
  }
}
