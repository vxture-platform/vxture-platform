/**
 * sharing.service.ts — SharingGrant writes + lazy-TTL visible-set resolution +
 * grant.invalidated event production (product_310 P4.3).
 * @package @vxture/service-sharing
 * @layer Domain
 * @category service
 *
 * Evaluation stays at the L2 product entry (product_110 §8.4#2): this service
 * only stores policy, serves the grant-hit set, and invalidates. Events ride
 * the provisioning delivery queue (data_sharing_100 §1 — no second channel).
 */
import { Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
// ⚠️ 跨层引用: Provisioning owns the existing product delivery queue.
import { ProvisioningService } from "@vxture/service-provisioning";
import { PgSharingRepository } from "../repository/pg-sharing.repository";
import { SHARING_CONFIG } from "../tokens";
import {
  isFresh,
  mergeVisibleSet,
  toVisibleResource,
  type MergedVisibleRow,
} from "../visible-set";
import type {
  CreateGrantInput,
  GrantRecord,
  RevokeGrantInput,
  SharingConfig,
  VisibleSetResult,
} from "../types/sharing.types";

@Injectable()
export class SharingService {
  private readonly logger = new Logger(SharingService.name);

  // Explicit tokens: bff bundles (esbuild) emit no decorator metadata, so an
  // implicit constructor type silently injects undefined (repo-wide pattern).
  constructor(
    @Inject(PgSharingRepository)
    private readonly repo: PgSharingRepository,
    @Inject(ProvisioningService)
    private readonly provisioning: ProvisioningService,
    @Inject(SHARING_CONFIG)
    private readonly cfg: SharingConfig,
  ) {}

  /**
   * Resolve the caller's grant-hit visible set (C2 §3.2). Lazy materialization:
   * a fresh anchor serves the materialized rows; a missing/stale anchor
   * recomputes from the SoT. Concurrent recomputes are idempotent (delete +
   * insert converges), so no advisory lock.
   */
  async resolveVisibleSet(
    workspaceId: string,
    productCode: string,
  ): Promise<VisibleSetResult> {
    const caller = await this.repo.resolveCaller(workspaceId, productCode);
    if (!caller) {
      throw new NotFoundException(
        `unknown workspace ${workspaceId} or product ${productCode}`,
      );
    }
    const anchor = await this.repo.readAnchor(workspaceId, caller.productId);
    let rows: MergedVisibleRow[];
    let refreshedAt: Date;
    if (anchor && isFresh(anchor, this.cfg.ttlSeconds)) {
      rows = await this.repo.readRows(workspaceId, caller.productId);
      refreshedAt = anchor;
    } else {
      const hits = await this.repo.listHits(
        caller.tenantId,
        workspaceId,
        caller.productId,
      );
      rows = mergeVisibleSet(hits);
      refreshedAt = await this.repo.materialize(
        caller.tenantId,
        workspaceId,
        caller.productId,
        rows,
      );
    }
    return {
      workspace_id: workspaceId,
      product: productCode,
      resources: rows.map(toVisibleResource),
      refreshed_at: refreshedAt.toISOString(),
    };
  }

  /**
   * Create a grant. Materialization anchors are invalidated in the same tx;
   * no push on create (product_110 §8.5 pushes on revoke/expiry — new
   * visibility converges via the short TTL).
   */
  async createGrant(input: CreateGrantInput): Promise<GrantRecord> {
    return this.repo.createGrant(input);
  }

  /**
   * Commit the revocation and anchor invalidation before attempting delivery.
   * The committed grant remains the recovery source if queue insertion fails.
   */
  async revokeGrant(input: RevokeGrantInput): Promise<GrantRecord> {
    const record = await this.repo.revokeGrant(input);
    if (!record) {
      throw new NotFoundException(`grant ${input.grantId} not active`);
    }
    try {
      await this.enqueueInvalidated(record, "revoked");
    } catch (err) {
      this.logger.error(
        `grant.invalidated enqueue failed (grant=${record.id}) — ` +
          `revocation is committed and will be checked by the sweep: ${String(err)}`,
      );
    }
    return record;
  }

  /**
   * The expiry pass covers lapsed active grants. Each grant lifetime has
   * its own key because a re-grant always creates a new row.
   */
  async sweepExpired(): Promise<number> {
    const candidates = await this.repo.sweepExpiredCandidates(
      this.cfg.sweepBatch,
    );
    let enqueued = 0;
    for (const candidate of candidates) {
      const deliveryId = await this.enqueueInvalidated(
        candidate.record,
        "expired",
        candidate.resourceProductCode,
      );
      if (deliveryId !== null) enqueued += 1;
    }
    return enqueued;
  }

  /**
   * Retry missing revocation delivery rows. Finish the bounded batch even
   * when one candidate fails so other grants can converge on the same pass.
   */
  async sweepRevoked(): Promise<number> {
    const candidates = await this.repo.sweepRevokedCandidates(
      this.cfg.sweepBatch,
    );
    let enqueued = 0;
    let failed = 0;
    for (const candidate of candidates) {
      try {
        const deliveryId = await this.enqueueInvalidated(
          candidate.record,
          "revoked",
          candidate.resourceProductCode,
        );
        if (deliveryId !== null) enqueued += 1;
      } catch (error) {
        failed += 1;
        this.logger.error(
          `grant.invalidated recovery failed (grant=${candidate.record.id}): ${String(error)}`,
        );
      }
    }
    if (failed > 0) {
      throw new Error(`${failed} sharing revocations still need queueing`);
    }
    return enqueued;
  }

  private async enqueueInvalidated(
    g: GrantRecord,
    reason: "revoked" | "expired",
    knownProductCode?: string,
  ): Promise<string | null> {
    const appCode =
      knownProductCode ?? (await this.repo.productCode(g.resourceProductId));
    if (!appCode) return null;
    return this.provisioning.enqueueEvent({
      workspaceId: g.resourceWorkspaceId,
      tenantId: g.tenantId,
      applicationId: g.resourceProductId,
      appCode,
      event: "grant.invalidated",
      idempotencyKey: `${g.id}:grant.invalidated:${reason}`,
      ...(reason === "revoked" && g.revokedAt
        ? { occurredAt: Math.floor(g.revokedAt.getTime() / 1000) }
        : {}),
      data: {
        grant_id: g.id,
        tenant_id: g.tenantId,
        resource: {
          type: g.resourceType,
          product: appCode,
          workspace_id: g.resourceWorkspaceId,
          ref: g.resourceRef,
        },
        grantee: {
          type: g.granteeType,
          workspace_id: g.granteeWorkspaceId,
          product_id: g.granteeProductId,
        },
        scope: g.scope,
        reason,
      },
    });
  }
}
