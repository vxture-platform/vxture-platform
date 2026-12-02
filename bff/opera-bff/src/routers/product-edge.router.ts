/**
 * Read-only product-edge reconciliation status; saving never asserts reachability.
 * @package @vxture/bff-opera
 * @layer Application
 * @category router
 * @author AI-Generated
 * @date 2026-12-01
 */
import {
  Controller,
  Get,
  Header,
  Inject,
  Param,
  Query,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import type { Pool } from "pg";
import { OPERA_BFF_RO_POOL } from "../tokens";
import type { RequestContext } from "../types/request-context";
import { ApiError, invalidRequest, notFound } from "../errors/api-error";
import { assertCanRead } from "./product-authz";
import { UUID_RE } from "./router.shared";

// ============================================================================
// Error projection preserves transaction rollback; no duplicate save attempt.
// ============================================================================
/**
 * @param error - PostgreSQL trigger or existing API error.
 * @throws ApiError For a registry policy rejection; otherwise rethrows unchanged.
 */
export function edgeRegistrationError(error: unknown): never {
  const message = error instanceof Error ? error.message : "";
  if (message.includes("EDGE_DOMAIN_CONFLICT"))
    throw new ApiError(
      409,
      "EDGE_DOMAIN_CONFLICT",
      "The edge hostname is already assigned",
      { field: "edgeDomain" },
    );
  if (message.includes("EDGE_RESERVED_DOMAIN"))
    throw invalidRequest(
      "EDGE_RESERVED_DOMAIN",
      "This hostname is reserved for platform infrastructure",
      "edgeDomain",
    );
  if (message.includes("EDGE_UPSTREAM_POLICY_DENIED"))
    throw new ApiError(
      403,
      "POLICY_DENIED",
      "Target is outside the provisioned edge policy",
      { field: "edgeUpstream" },
    );
  throw error;
}
export interface EdgeNodeRow {
  node_id: string;
  applied_revision: string | null;
  status: string;
  error_code: string | null;
  heartbeat_at: Date | null;
  probe_ok: boolean | null;
  probe_at: Date | null;
}
/**
 * @param enabled - Whether dynamic registry reconciliation is explicitly enabled.
 * @param revision - Current committed desired generation, represented as text.
 * @param nodes - Enrolled required nodes, not just nodes that have reported.
 * @param now - Observation instant for the heartbeat freshness check.
 * @returns Control-plane state, independent from public reachability.
 */
export function edgeRouteState(
  enabled: boolean,
  revision: string,
  nodes: EdgeNodeRow[],
  now: Date,
): string {
  if (!enabled) return "disabled";
  if (nodes.length === 0) return "pending";
  if (
    nodes.some(
      (node) =>
        !node.heartbeat_at ||
        now.getTime() - node.heartbeat_at.getTime() > 30000 ||
        node.heartbeat_at.getTime() > now.getTime() + 5000,
    )
  )
    return "stale";
  if (nodes.some((node) => node.status === "failed")) return "failed";
  if (
    nodes.every(
      (node) => node.status === "applied" && node.applied_revision === revision,
    )
  )
    return "applied";
  return "pending";
}

// ============================================================================
// One snapshot for desired generation and required-node observations
// ============================================================================
@Controller("api/products")
export class ProductEdgeRouter {
  constructor(@Inject(OPERA_BFF_RO_POOL) private readonly pool: Pool) {}
  /**
   * @param req - Authenticated Opera operator with product read capability.
   * @param id - Product UUID; no caller-provided targets or probe addresses.
   * @param query - Must be empty; this endpoint never executes probes.
   * @returns Desired/applied state and separately timestamped local-node probes.
   * @throws ApiError For missing product, malformed scope or unavailable observation.
   */
  @Get(":id/edge-status")
  @Header("Cache-Control", "private, no-store")
  async status(
    @Req() req: Request & RequestContext,
    @Param("id") id: string,
    @Query() query: Record<string, unknown> = {},
  ) {
    assertCanRead(req);
    if (!UUID_RE.test(id))
      throw invalidRequest("EDGE_INVALID_PRODUCT", "Invalid product id", "id");
    if (Object.keys(query).length)
      throw invalidRequest(
        "EDGE_QUERY_NOT_ALLOWED",
        "Query overrides are not supported",
      );
    try {
      const result = await this.pool.query<{
        domain: string | null;
        configured: boolean;
        managed: boolean;
        enabled: boolean;
        revision: string;
        nodes: EdgeNodeRow[];
        as_of: Date;
      }>(
        `
    SELECT coalesce(nullif(w.edge_domain,''),p.product_code||'.vxture.com') domain,
    nullif(w.edge_upstream,'') IS NOT NULL configured,
    coalesce(nullif(w.edge_domain,''),p.product_code||'.vxture.com') ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?\\.(vxture\\.com|ruyin\\.work)$' managed,
    c.enabled,c.revision::text,statement_timestamp() as_of,
    coalesce((SELECT jsonb_agg(jsonb_build_object('node_id',n.node_id,'applied_revision',n.applied_revision::text,'status',n.status,
     'error_code',n.error_code,'heartbeat_at',n.heartbeat_at,'probe_ok',n.probe_ok,'probe_at',n.probe_at) ORDER BY n.node_id)
     FROM product.edge_route_nodes n WHERE n.enabled),'[]'::jsonb) nodes
    FROM product.products p LEFT JOIN product.product_webhooks w ON w.product_id=p.id
    CROSS JOIN product.edge_route_control c WHERE p.id=$1 AND p.deleted_at IS NULL`,
        [id],
      );
      const row = result.rows[0];
      if (!row)
        throw notFound("CATALOG_PRODUCT_NOT_FOUND", "Product not found");
      const nodes = row.nodes.map((node) => ({
        ...node,
        heartbeat_at: node.heartbeat_at ? new Date(node.heartbeat_at) : null,
        probe_at: node.probe_at ? new Date(node.probe_at) : null,
      }));
      const state = !row.managed
        ? "external"
        : edgeRouteState(row.enabled, row.revision, nodes, row.as_of);
      return {
        productId: id,
        domain: row.domain,
        configured: row.configured,
        desiredRevision: row.revision,
        state,
        nodes: nodes.map((node) => ({
          nodeId: node.node_id,
          appliedRevision: node.applied_revision,
          status: node.status,
          errorCode: node.error_code,
          heartbeatAt: node.heartbeat_at?.toISOString() ?? null,
          probe: {
            scope: "upstream_readiness",
            ok: node.probe_ok,
            observedAt: node.probe_at?.toISOString() ?? null,
          },
        })),
        asOf: row.as_of.toISOString(),
        publicVerification: "not_performed",
      };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(
        503,
        "EDGE_STATUS_UNAVAILABLE",
        "Edge state is unavailable",
        { retryable: true },
      );
    }
  }
}
