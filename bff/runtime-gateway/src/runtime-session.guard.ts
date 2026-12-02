/**
 * Registered desktop rpsid ingress only; user tokens never reach desktop clients.
 * @package @vxture/bff-runtime-gateway
 * @layer Application
 * @category guard
 * @author AI-Generated
 * @date 2026-12-01
 */
import {
  Inject,
  Injectable,
  UnauthorizedException,
  ServiceUnavailableException,
  type CanActivate,
  type ExecutionContext,
} from "@nestjs/common";
import { VxConfigService } from "@vxture/core-config";
import type { Request } from "express";
import type Redis from "ioredis";
export type RuntimeRequest = Request & { runtimeSubjectToken?: string };
@Injectable()
export class RuntimeSessionGuard implements CanActivate {
  constructor(
    @Inject("RUNTIME_REDIS") private readonly redis: Redis,
    @Inject(VxConfigService) private readonly config: VxConfigService,
  ) {}
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<RuntimeRequest>();
    delete req.runtimeSubjectToken;
    if (!this.config.platform.RUNTIME_GATEWAY_ENABLED)
      throw new ServiceUnavailableException("runtime_gateway_disabled");
    if (req.header("authorization") || req.header("x-vxture-delegation"))
      throw new UnauthorizedException("runtime_session_required");
    const rpsid = req.header("x-vxture-session");
    if (!rpsid || !/^[a-zA-Z0-9_-]{20,128}$/.test(rpsid))
      throw new UnauthorizedException("runtime_session_invalid");
    const prefix = this.config.redis.REDIS_KEY_PREFIX;
    let raw: string | null;
    try {
      raw = await this.redis.get(`${prefix}rp:ruyin-desktop:sess:${rpsid}`);
    } catch {
      throw new ServiceUnavailableException("runtime_session_unavailable");
    }
    if (!raw) throw new UnauthorizedException("runtime_session_invalid");
    try {
      const value: unknown = JSON.parse(raw);
      if (
        !value ||
        typeof value !== "object" ||
        !("sid" in value) ||
        !("accessToken" in value) ||
        typeof value.sid !== "string" ||
        typeof value.accessToken !== "string" ||
        !value.accessToken ||
        value.accessToken.length > 32768
      )
        throw new Error();
      if (
        await this.redis.get(`${prefix}rp:ruyin-desktop:revoked:${value.sid}`)
      )
        throw new UnauthorizedException("runtime_session_invalid");
      const claims = JSON.parse(
        Buffer.from(
          value.accessToken.split(".")[1] ?? "",
          "base64url",
        ).toString("utf8"),
      ) as Record<string, unknown>;
      const bound = "desktopScope" in value ? value.desktopScope : null;
      // This only checks the server-side scope binding; Auth verifies the token signature and live session.
      if (
        !bound ||
        typeof bound !== "object" ||
        !("tenantId" in bound) ||
        !("workspaceId" in bound) ||
        claims.aud !== "ruyin-desktop" ||
        claims.sid !== value.sid ||
        typeof claims.active_org !== "string" ||
        typeof claims.active_workspace !== "string" ||
        claims.active_org !== bound.tenantId ||
        claims.active_workspace !== bound.workspaceId
      )
        throw new UnauthorizedException("runtime_session_invalid");
      req.runtimeSubjectToken = value.accessToken;
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      throw new ServiceUnavailableException("runtime_session_unavailable");
    }
    return true;
  }
}
