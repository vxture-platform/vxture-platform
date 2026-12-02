/**
 * Office-specific customer OBO admission, with no management/legacy fallback.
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
import type { OfficeCaller } from "@vxture/service-office";
import { S2sTokenVerifier } from "./s2s-token-verifier.service";
import { isProductCode } from "../platform/product-code";
export type OfficeRequest = Request & { officeCaller?: OfficeCaller };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
@Injectable()
export class OfficeSessionGuard implements CanActivate {
  constructor(
    @Inject(S2sTokenVerifier) private readonly verifier: S2sTokenVerifier,
  ) {}
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<OfficeRequest>();
    delete req.officeCaller;
    try {
      const header = req.header("authorization");
      if (!header?.startsWith("Bearer ")) throw new Error();
      const c = await this.verifier.verify(header.slice(7));
      const act = c["act"],
        product =
          act && typeof act === "object" && !Array.isArray(act)
            ? (act as Record<string, unknown>)["sub"]
            : null;
      const sub = c["sub"],
        tenant = c["tenant_id"],
        workspace = c["workspace_id"],
        channel = c["release_channel"],
        clientId = c["client_id"];
      if (
        c["aud"] !== "office" ||
        c["scope"] !== "tool:office" ||
        c["mode"] !== "obo" ||
        (c["realm"] !== undefined && c["realm"] !== "customer") ||
        c["userType"] === "operator" ||
        (c["delegated"] !== undefined && c["delegated"] !== false) ||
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
        typeof clientId !== "string" ||
        !clientId ||
        (channel !== "stable" && channel !== "beta" && channel !== "canary") ||
        typeof c["exp"] !== "number" ||
        !Number.isFinite(c["exp"]) ||
        c["exp"] <= Date.now() / 1000
      )
        throw new Error();
      req.officeCaller = {
        userId: sub.slice(4),
        tenantId: tenant,
        workspaceId: workspace,
        productCode: product,
        clientId,
        releaseChannel: channel,
      };
      return true;
    } catch {
      throw new UnauthorizedException("office_token_invalid");
    }
  }
}
