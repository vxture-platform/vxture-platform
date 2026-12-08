/**
 * Governed product Office enrollment; no per-product environment configuration.
 * @package @vxture/bff-opera
 * @layer Application
 * @category router
 * @author AI-Generated
 * @date 2026-12-06
 */
import {
  Body,
  Controller,
  Get,
  Header,
  Inject,
  Param,
  Put,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import type { Pool } from "pg";
import { insertOperatorAuditLog } from "../audit/audit-log";
import { RequireStepUp } from "../auth/step-up.decorator";
import { withTransaction } from "../db/tx";
import { ApiError, invalidRequest, notFound } from "../errors/api-error";
import { OPERA_BFF_RW_POOL } from "../tokens";
import type { RequestContext } from "../types/request-context";
import { assertCanManage, assertCanRead } from "./product-authz";
import { requireOperatorId, UUID_RE } from "./router.shared";

// ============================================================================
// Strict optimistic concurrency and existing product identity/channel binding.
// ============================================================================
interface Profile {
  enabled: boolean;
  downloadDomain: string;
  revision: string;
}
/**
 * @param body - Untrusted management request.
 * @returns Exact profile fields and expected revision; zero means not enrolled.
 * @throws ApiError For caller overrides, invalid hosts or missing concurrency state.
 */
export function parseOfficeEnrollment(body: unknown): Profile {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw invalidRequest("OFFICE_ENROLLMENT_INVALID", "Invalid enrollment");
  const value = body as Record<string, unknown>;
  if (
    Object.keys(value).some(
      (key) => !["enabled", "downloadDomain", "revision"].includes(key),
    ) ||
    typeof value["enabled"] !== "boolean" ||
    typeof value["revision"] !== "string" ||
    !/^(0|[1-9][0-9]{0,17})$/.test(value["revision"]) ||
    typeof value["downloadDomain"] !== "string" ||
    value["downloadDomain"].length > 253 ||
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(
      value["downloadDomain"],
    )
  )
    throw invalidRequest(
      "OFFICE_ENROLLMENT_INVALID",
      "Invalid enrollment fields",
    );
  return {
    enabled: value["enabled"],
    downloadDomain: value["downloadDomain"],
    revision: value["revision"],
  };
}
function scope(id: string, channel: string, req: Request) {
  if (
    !UUID_RE.test(id) ||
    !["stable", "beta", "canary"].includes(channel) ||
    Object.keys(req.query ?? {}).length
  )
    throw invalidRequest("OFFICE_SCOPE_INVALID", "Invalid product or channel");
}

@Controller("api/products")
export class ProductOfficeRouter {
  constructor(@Inject(OPERA_BFF_RW_POOL) private readonly pool: Pool) {}
  @Get(":id/office/:channel")
  @Header("Cache-Control", "private, no-store")
  async read(
    @Req() req: Request & RequestContext,
    @Param("id") id: string,
    @Param("channel") channel: string,
  ) {
    assertCanRead(req);
    scope(id, channel, req);
    const result = await this.pool.query<
      Profile & { registeredDomain: string }
    >(
      `SELECT coalesce(pf.enabled,false) enabled,coalesce(pf.download_domain,'') "downloadDomain",
        coalesce(pf.revision,0)::text revision,coalesce(nullif(w.edge_domain,''),p.product_code||'.vxture.com') "registeredDomain"
       FROM product.products p LEFT JOIN product.product_webhooks w ON w.product_id=p.id
       LEFT JOIN product.office_profiles pf ON pf.product_id=p.id AND pf.release_channel=$2
       WHERE p.id=$1 AND p.deleted_at IS NULL`,
      [id, channel],
    );
    if (!result.rows[0])
      throw notFound("CATALOG_PRODUCT_NOT_FOUND", "Product not found");
    return result.rows[0];
  }
  @Put(":id/office/:channel")
  @Header("Cache-Control", "private, no-store")
  @RequireStepUp()
  async save(
    @Req() req: Request & RequestContext,
    @Param("id") id: string,
    @Param("channel") channel: string,
    @Body() body: unknown,
  ) {
    assertCanManage(req);
    requireOperatorId(req);
    scope(id, channel, req);
    const value = parseOfficeEnrollment(body);
    return withTransaction(this.pool, async (db) => {
      // Serialize both initial enrollment and updates using the existing product row.
      const product = (
        await db.query<{ domain: string }>(
          `SELECT coalesce(nullif(w.edge_domain,''),p.product_code||'.vxture.com') domain
         FROM product.products p LEFT JOIN product.product_webhooks w ON w.product_id=p.id
         WHERE p.id=$1 AND p.deleted_at IS NULL FOR UPDATE OF p`,
          [id],
        )
      ).rows[0];
      if (!product)
        throw notFound("CATALOG_PRODUCT_NOT_FOUND", "Product not found");
      const before = (
        await db.query<Profile>(
          `SELECT enabled,download_domain "downloadDomain",revision::text FROM product.office_profiles
         WHERE product_id=$1 AND release_channel=$2 FOR UPDATE`,
          [id, channel],
        )
      ).rows[0];
      if ((before?.revision ?? "0") !== value.revision)
        throw new ApiError(
          409,
          "OFFICE_ENROLLMENT_CONFLICT",
          "Reload the enrollment before saving",
        );
      if (value.enabled) {
        if (value.downloadDomain !== product.domain)
          throw invalidRequest(
            "OFFICE_DOMAIN_NOT_REGISTERED",
            "Use the product's registered domain",
            "downloadDomain",
          );
        const clients = await db.query(
          `SELECT client_id FROM appoidc.oidc_clients WHERE product_id=$1 AND release_channel=$2
           AND status='active' AND realm='customer' AND client_kind='product' AND token_endpoint_auth_method='client_secret_basic'`,
          [id, channel],
        );
        if (!clients.rows.length)
          throw invalidRequest(
            "OFFICE_CLIENT_REQUIRED",
            "Register an active confidential customer client first",
          );
      }
      const after = (
        await db.query<Profile>(
          `INSERT INTO product.office_profiles(product_id,release_channel,enabled,download_domain) VALUES($1,$2,$3,$4)
         ON CONFLICT(product_id,release_channel) DO UPDATE SET enabled=EXCLUDED.enabled,download_domain=EXCLUDED.download_domain
         RETURNING enabled,download_domain "downloadDomain",revision::text`,
          [id, channel, value.enabled, value.downloadDomain],
        )
      ).rows[0]!;
      await insertOperatorAuditLog(db, req, {
        action: "integration.office.enroll",
        resourceType: "product",
        resourceId: id,
        before: { channel, profile: before ?? null },
        after: { channel, profile: after },
      });
      return after;
    });
  }
}
