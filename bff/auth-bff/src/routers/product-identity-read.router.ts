/**
 * RP-authenticated customer options and exact workforce subject lookup.
 * @package @vxture/bff-auth
 * @layer Application
 * @category router
 * @author AI-Generated
 * @date 2026-12-01
 */
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Headers,
  Inject,
  Post,
  Query,
  UnauthorizedException,
} from "@nestjs/common";
import { PgOidcClientRepository } from "@vxture/service-iam"; // ⚠️ 跨层引用: authenticated confidential client registration.
import { OidcService } from "../oidc/oidc.service";
import { ProductIdentityReadService } from "../oidc/product-identity-read.service";
import { parseSessionStatusCredentials } from "../oidc/session-status";

// ============================================================================
// Separate RP session identity from confidential workforce directory authority.
// ============================================================================
@Controller("oidc")
export class ProductIdentityReadRouter {
  constructor(
    @Inject(OidcService) private readonly oidc: OidcService,
    @Inject(ProductIdentityReadService)
    private readonly reads: ProductIdentityReadService,
    @Inject(PgOidcClientRepository)
    private readonly clients: PgOidcClientRepository,
  ) {}

  /**
   * @param authorization - Server-held customer RP access token; no cookie fallback.
   * @param query - Pagination only; no subject/tenant/workspace overrides.
   * @returns Display-only membership choices for a later OIDC hint round trip.
   * @throws {UnauthorizedException} For missing, workforce or non-session credentials.
   */
  @Get("tenant-context/options")
  @Header("Cache-Control", "private, no-store")
  async options(
    @Headers("authorization") authorization: string | undefined,
    @Query() query: Record<string, unknown>,
  ) {
    if (!authorization?.startsWith("Bearer ") || !authorization.slice(7))
      throw new UnauthorizedException("invalid_token");
    const identity = await this.oidc.userinfo(authorization.slice(7), false);
    if (typeof identity.sub !== "string" || !identity.sub.startsWith("usr_"))
      throw new UnauthorizedException("invalid_token");
    return this.reads.options(identity.sub.slice(4), query);
  }

  /**
   * @param authorization - Exact confidential workforce product client credentials.
   * @param body - One exact subject, no unbounded directory search.
   * @returns Display name and central account status, never product permissions.
   * @throws {UnauthorizedException} For customer, platform or public clients.
   * @throws {BadRequestException} For extra fields.
   */
  @Post("workforce/subject")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  async workforceSubject(
    @Headers("authorization") authorization: string | undefined,
    @Body() body: unknown,
  ) {
    const creds = parseSessionStatusCredentials(authorization);
    const client = await this.clients.authenticateClient(
      creds.clientId,
      creds.clientSecret!,
    );
    if (
      !client ||
      client.realm !== "workforce" ||
      !client.productCode ||
      client.tokenEndpointAuthMethod !== "client_secret_basic"
    )
      throw new UnauthorizedException("invalid_client");
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).length !== 1 ||
      !("sub" in body)
    )
      throw new BadRequestException("invalid_request");
    return this.reads.workforceSubject(body.sub);
  }
}
