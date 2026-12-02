/**
 * Current-subject identity presentation and membership reads.
 * @package @vxture/bff-auth
 * @layer Application
 * @category service
 * @author AI-Generated
 * @date 2026-12-01
 */
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Pool } from "pg";

// ============================================================================
// Bounded membership pages; these are navigation choices, never product grants.
// ============================================================================
@Injectable()
export class ProductIdentityReadService {
  constructor(@Inject("COMMERCE_PG_POOL") private readonly pool: Pool) {}

  /**
   * @param userId - Customer identity derived from an authenticated RP session token.
   * @returns Display-only tri-state; no KYC documents, names or identifiers.
   */
  async realNameVerified(userId: string): Promise<boolean | null> {
    const result = await this.pool
      .query<{
        status: string;
      }>("select status from kyc.user_kycs where user_id=$1", [userId])
      .catch(() => {
        throw new ServiceUnavailableException({
          code: "IDENTITY_VERIFICATION_UNAVAILABLE",
          retryable: true,
        });
      });
    const status = result.rows[0]?.status;
    return status === "verified"
      ? true
      : ["unverified", "pending", "rejected"].includes(status ?? "")
        ? false
        : null;
  }

  /**
   * @param userId - The authenticated customer's UUID, never a request parameter.
   * @param query - Bounded keyset page parameters.
   * @returns Current active membership choices, without subscription or seat authority.
   * @throws {BadRequestException} For unsupported parameters or malformed cursors.
   */
  async options(userId: string, query: Record<string, unknown>) {
    if (Object.keys(query).some((k) => k !== "cursor" && k !== "limit"))
      throw new BadRequestException("invalid_identity_options_query");
    const rawLimit = query.limit ?? "100";
    if (
      typeof rawLimit !== "string" ||
      !/^\d+$/.test(rawLimit) ||
      !Number.isSafeInteger(Number(rawLimit)) ||
      Number(rawLimit) < 1 ||
      Number(rawLimit) > 200
    )
      throw new BadRequestException("invalid_identity_options_limit");
    let after: { tenant: string; workspace: string } | null = null;
    if (query.cursor !== undefined) {
      try {
        if (typeof query.cursor !== "string" || query.cursor.length > 512)
          throw new Error();
        const bytes = Buffer.from(query.cursor, "base64url");
        if (bytes.toString("base64url") !== query.cursor) throw new Error();
        const value = JSON.parse(bytes.toString("utf8")) as Record<
          string,
          unknown
        >;
        if (
          value.sub !== userId ||
          value.v !== 1 ||
          Object.keys(value).length !== 4 ||
          typeof value.tenant !== "string" ||
          typeof value.workspace !== "string" ||
          ![value.tenant, value.workspace].every((v) =>
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
              v,
            ),
          )
        )
          throw new Error();
        after = { tenant: value.tenant, workspace: value.workspace };
      } catch {
        throw new BadRequestException("invalid_identity_options_cursor");
      }
    }
    const limit = Number(rawLimit);
    // One statement observes both membership levels. No client-supplied tenant expands it.
    const result = await this.pool
      .query<{
        tenant_id: string;
        tenant_name: string;
        display_name: string | null;
        tenant_type: string;
        tenant_default: boolean;
        workspace_id: string;
        workspace_name: string;
        workspace_default: boolean;
      }>(
        `select t.id as tenant_id,t.name as tenant_name,t.display_name,t.type as tenant_type,
              tm.is_default as tenant_default,w.id as workspace_id,w.name as workspace_name,
              case when tm.default_workspace_id is not null then w.id=tm.default_workspace_id else w.is_default end as workspace_default
         from account.users u
         join tenancy.tenant_memberships tm on tm.user_id=u.id and tm.status='active'
         join tenancy.tenants t on t.id=tm.tenant_id and t.status='active' and t.deleted_at is null
         join tenancy.workspace_memberships wm on wm.tenant_id=t.id and wm.user_id=u.id and wm.status='active'
         join tenancy.workspaces w on w.id=wm.workspace_id and w.tenant_id=t.id and w.status='active' and w.deleted_at is null
        where u.id=$1 and u.status='active' and u.deleted_at is null
          and ($2::uuid is null or (t.id,w.id)>($2::uuid,$3::uuid))
        order by t.id,w.id limit $4`,
        [userId, after?.tenant ?? null, after?.workspace ?? null, limit + 1],
      )
      .catch(() => {
        throw new ServiceUnavailableException({
          code: "IDENTITY_OPTIONS_UNAVAILABLE",
          retryable: true,
        });
      });
    const rows = result.rows.slice(0, limit),
      last = rows.at(-1);
    return {
      items: rows.map((r) => ({
        tenant_id: r.tenant_id,
        name: r.tenant_name,
        display_name: r.display_name?.trim() || r.tenant_name,
        type: r.tenant_type,
        is_default: r.tenant_default,
        workspace: {
          id: r.workspace_id,
          name: r.workspace_name,
          is_default: r.workspace_default,
        },
      })),
      nextCursor:
        result.rows.length > limit && last
          ? Buffer.from(
              JSON.stringify({
                v: 1,
                sub: userId,
                tenant: last.tenant_id,
                workspace: last.workspace_id,
              }),
            ).toString("base64url")
          : null,
      authorization: "membership_only" as const,
    };
  }

  /**
   * @param subject - An exact workforce subject requested by a registered workforce product.
   * @returns Non-sensitive lookup result; no platform roles or product authorization.
   * @throws {BadRequestException} For malformed subjects.
   * @throws {NotFoundException} When the workforce account does not exist.
   */
  async workforceSubject(subject: unknown) {
    if (
      typeof subject !== "string" ||
      !/^opr_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
        subject,
      )
    )
      throw new BadRequestException("invalid_workforce_subject");
    const result = await this.pool.query<{
      display_name: string | null;
      username: string;
      status: string;
    }>(
      "select display_name,username,status from admin.operator_account where id=$1",
      [subject.slice(4)],
    );
    const row = result.rows[0];
    if (!row) throw new NotFoundException("workforce_subject_not_found");
    return {
      sub: subject,
      display_name: row.display_name ?? row.username,
      active: row.status === "active",
    };
  }
}
