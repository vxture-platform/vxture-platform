/**
 * Authenticate workspace resource reads using user-bound product tickets.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category guard
 * @author AI-Generated
 * @date 2026-12-01
 */
import {
  Inject,
  Injectable,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from "@nestjs/common";
import type { Request } from "express";
import { S2sTokenVerifier } from "./s2s-token-verifier.service";
import { isProductCode } from "../platform/product-code";

export interface WorkspaceResourceCaller {
  userId: string;
  tenantId: string;
  workspaceId: string;
  productCode: string;
  clientId: string;
  releaseChannel: "stable" | "beta" | "canary";
}
export type WorkspaceResourceRequest = Request & {
  resourceCaller?: WorkspaceResourceCaller;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ============================================================================
// Verified customer OBO claims; there is no shared-secret fallback.
// ============================================================================
@Injectable()
export class WorkspaceResourcesGuard implements CanActivate {
  constructor(
    @Inject(S2sTokenVerifier) private readonly verifier: S2sTokenVerifier,
  ) {}

  /** Verify the ticket and bind its exact subject and context. */
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<WorkspaceResourceRequest>();
    delete req.resourceCaller;
    try {
      const authorization = req.header("authorization");
      if (!authorization?.startsWith("Bearer ") || !authorization.slice(7))
        throw new Error();
      const c = await this.verifier.verify(authorization.slice(7));
      const act = c["act"];
      const product =
        act && typeof act === "object" && !Array.isArray(act)
          ? (act as Record<string, unknown>)["sub"]
          : null;
      const sub = c["sub"],
        tenant = c["tenant_id"],
        workspace = c["workspace_id"],
        channel = c["release_channel"];
      if (
        c["aud"] !== "vxture" ||
        c["mode"] !== "obo" ||
        c["scope"] !== "tool:vxture" ||
        (c["delegated"] !== undefined && c["delegated"] !== false) ||
        (c["realm"] !== undefined && c["realm"] !== "customer") ||
        c["userType"] === "operator" ||
        typeof sub !== "string" ||
        !sub.startsWith("usr_") ||
        !UUID.test(sub.slice(4)) ||
        typeof tenant !== "string" ||
        !UUID.test(tenant) ||
        typeof workspace !== "string" ||
        !UUID.test(workspace) ||
        (c["org_id"] != null && c["org_id"] !== tenant) ||
        typeof product !== "string" ||
        !isProductCode(product) ||
        typeof c["client_id"] !== "string" ||
        !c["client_id"] ||
        (channel !== "stable" && channel !== "beta" && channel !== "canary") ||
        typeof c["exp"] !== "number" ||
        !Number.isFinite(c["exp"]) ||
        c["exp"] <= Date.now() / 1000
      )
        throw new Error();
      req.resourceCaller = {
        userId: sub.slice(4),
        tenantId: tenant,
        workspaceId: workspace,
        productCode: product,
        clientId: c["client_id"],
        releaseChannel: channel,
      };
      return true;
    } catch {
      throw new UnauthorizedException("workspace_resource_token_invalid");
    }
  }
}
