/**
 * Read workspace resources after live governance and product admission checks.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category service
 * @author AI-Generated
 * @date 2026-12-01
 */
import {
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Pool } from "pg";
// ⚠️ 跨层引用: reuse the domain snapshot and resource projection shared by Console.
import {
  MeteringReadService,
  buildWorkspaceResourceOverview,
} from "@vxture/service-subscription";
import type { WorkspaceResourceCaller } from "../authn/workspace-resources.guard";

// ============================================================================
// Live authority: membership, client binding, quota governance and paid coverage.
// ============================================================================
const AUTHORITY_SQL = `
SELECT 1 FROM account.users u
JOIN tenancy.tenant_memberships tm ON tm.user_id=u.id AND tm.tenant_id=$2 AND tm.status='active'
JOIN tenancy.tenants t ON t.id=tm.tenant_id AND t.status='active' AND t.deleted_at IS NULL
JOIN tenancy.workspaces w ON w.tenant_id=t.id AND w.id=$3 AND w.status='active' AND w.deleted_at IS NULL
JOIN tenancy.workspace_memberships wm ON wm.workspace_id=w.id AND wm.tenant_id=t.id AND wm.user_id=u.id AND wm.status='active'
JOIN product.products p ON p.product_code=$4 AND p.status='active' AND p.deleted_at IS NULL
JOIN appoidc.oidc_clients c ON c.product_id=p.id AND c.client_id=$5 AND c.status='active'
 AND c.realm='customer' AND c.client_kind='product' AND c.release_channel=$6 AND c.token_endpoint_auth_method='client_secret_basic'
WHERE u.id=$1 AND u.status='active' AND u.deleted_at IS NULL
AND EXISTS (SELECT 1 FROM access.roles r JOIN access.role_permissions rp ON rp.role_id=r.id
 JOIN access.permissions perm ON perm.id=rp.permission_id
 WHERE (r.id=tm.role_id OR r.id=wm.role_id) AND r.status='active'
 AND perm.is_active AND perm.perm_code IN ('tenant.quota.read','tenant.quota.manage'))
AND EXISTS (SELECT 1 FROM metering.subscriptions s JOIN product.plan_versions pv ON pv.id=s.plan_version_id AND pv.is_locked=true
 JOIN product.plan_components pc ON pc.plan_version_id=s.plan_version_id
 WHERE s.workspace_id=w.id AND s.tenant_id=t.id AND pc.product_id=p.id AND s.deleted_at IS NULL
 AND s.status IN ('active','trialing') AND s.start_at<=now() AND (s.end_at IS NULL OR s.end_at>now())
 AND (s.status<>'trialing' OR s.trial_end_at IS NULL OR s.trial_end_at>now())
 AND EXISTS (SELECT 1 FROM metering.product_seats seat WHERE seat.subscription_id=s.id AND seat.workspace_id=w.id AND seat.product_id=p.id AND seat.user_id=u.id AND seat.revoked_at IS NULL))`;

// ============================================================================
// Read-only transaction and public response
// ============================================================================
@Injectable()
export class WorkspaceResourcesService {
  constructor(
    @Inject("COMMERCE_PG_POOL") private readonly pool: Pool,
    @Inject(MeteringReadService) private readonly metering: MeteringReadService,
  ) {}

  /**
   * @param caller - Exact verified user/product/workspace binding.
   * @returns Current totals, finite quota semantics and gauge observation time.
   * @throws ForbiddenException If current governance or product admission is missing.
   * @throws ServiceUnavailableException If the database or resource data is unavailable.
   */
  async read(caller: WorkspaceResourceCaller) {
    const client = await this.pool.connect().catch(() => {
      throw new ServiceUnavailableException("workspace_resources_unavailable");
    });
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const authority = await client.query(AUTHORITY_SQL, [
        caller.userId,
        caller.tenantId,
        caller.workspaceId,
        caller.productCode,
        caller.clientId,
        caller.releaseChannel,
      ]);
      if (!authority.rows.length)
        throw new ForbiddenException("workspace_resources_forbidden");
      const rows = await this.metering.getQuotaOverviewRows(
        caller.workspaceId,
        client,
      );
      const totals = buildWorkspaceResourceOverview(rows);
      const resource = (
        key: string,
        total: { limit: number; used: number },
        unit: string,
      ) => ({
        ...total,
        unit,
        remaining: total.limit - total.used,
        unlimited: false,
        configured: rows.pools.some((row) => row.metricKey === key),
      });
      const observations = rows.gauges
        .filter((row) => row.metricKey === "storage.bytes")
        .map((row) => row.observedAt.getTime());
      if (!rows.asOf || observations.some((value) => !Number.isFinite(value)))
        throw new ServiceUnavailableException(
          "workspace_resources_unavailable",
        );
      const response = {
        workspace_id: caller.workspaceId,
        as_of: rows.asOf.toISOString(),
        storage: {
          ...resource("storage.bytes", totals.storage, "bytes"),
          measurement: "gauge",
          oldest_observed_at: observations.length
            ? new Date(Math.min(...observations)).toISOString()
            : null,
        },
        aiCredit: {
          ...resource("ai.credit", totals.aiCredit, "credits"),
          measurement: "counter",
        },
      };
      await client.query("COMMIT");
      return response;
    } catch (error) {
      await client.query("ROLLBACK");
      if (
        error instanceof ForbiddenException ||
        error instanceof ServiceUnavailableException
      )
        throw error;
      throw new ServiceUnavailableException("workspace_resources_unavailable");
    } finally {
      client.release();
    }
  }
}
