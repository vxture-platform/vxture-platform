/**
 * Product operations delegation: confidential workforce client plus live employee.
 * @package @vxture/bff-auth
 * @layer Application
 * @category router
 * @author AI-Generated
 * @date 2026-11-29
 */
import {
  Body,
  Controller,
  Header,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  Post,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import type { Pool } from "pg";
// ⚠️ 跨层引用: IAM owns client authentication and product employee authorization.
import {
  PgOidcClientRepository,
  ProductOperationsService,
  OperationsError,
  operationsEmployeeId,
  parseOperationsCommand,
  type OperationsActor,
  type OperationsCommand,
} from "@vxture/service-iam";
import { OidcService } from "../oidc/oidc.service";
import { OidcKeyService } from "../oidc/oidc-key.service";
import { parseSessionStatusCredentials } from "../oidc/session-status";

// ============================================================================
// No Cookie, shared-secret, tenant token or management-token fallback.
// ============================================================================
@Controller("oidc/operations")
export class ProductOperationsRouter {
  private readonly operations: ProductOperationsService;
  constructor(
    @Inject("COMMERCE_PG_POOL") private readonly pool: Pool,
    @Inject(PgOidcClientRepository)
    private readonly clients: PgOidcClientRepository,
    @Inject(OidcService) private readonly oidc: OidcService,
    @Inject(OidcKeyService) private readonly keys: OidcKeyService,
  ) {
    this.operations = new ProductOperationsService(pool);
  }

  private async run<T>(
    authorization: string | undefined,
    body: unknown,
    req: Request,
    allowed: string[],
    action: (
      productId: string,
      actor: OperationsActor,
      fields: Record<string, unknown>,
    ) => Promise<T>,
  ): Promise<T> {
    try {
      const credentials = parseSessionStatusCredentials(authorization);
      const client = await this.clients.authenticateClient(
        credentials.clientId,
        credentials.clientSecret!,
      );
      if (
        !client ||
        client.realm !== "workforce" ||
        client.tokenEndpointAuthMethod !== "client_secret_basic"
      )
        throw new OperationsError("OPERATIONS_CLIENT_INVALID", 401);
      if (
        !req.is("application/json") ||
        Object.keys(req.query).length ||
        !body ||
        typeof body !== "object" ||
        Array.isArray(body)
      )
        throw new OperationsError("OPERATIONS_REQUEST_INVALID", 400);
      const fields = body as Record<string, unknown>;
      if (
        Object.keys(fields).some(
          (key) => !["subject_token", ...allowed].includes(key),
        ) ||
        typeof fields.subject_token !== "string" ||
        fields.subject_token.length > 16384
      )
        throw new OperationsError("OPERATIONS_REQUEST_INVALID", 400);
      let claims: Record<string, unknown>;
      try {
        claims = this.keys.verify(fields.subject_token);
      } catch {
        throw new OperationsError("OPERATIONS_TOKEN_INVALID", 401);
      }
      if (
        claims.aud !== client.clientId ||
        claims.userType !== "operator" ||
        (claims.realm !== undefined && claims.realm !== "workforce") ||
        claims.active_org !== undefined ||
        claims.active_workspace !== undefined
      )
        throw new OperationsError("OPERATIONS_TOKEN_INVALID", 401);
      let operatorId: string;
      try {
        operatorId = operationsEmployeeId(claims.sub);
      } catch {
        throw new OperationsError("OPERATIONS_TOKEN_INVALID", 401);
      }
      // UserInfo checks the current client, blacklist, session binding and employee.
      await this.oidc.userinfo(fields.subject_token);
      const binding = await this.pool.query<{ product_id: string }>(
        `SELECT c.product_id FROM appoidc.oidc_clients c JOIN product.products p ON p.id=c.product_id
         WHERE c.client_id=$1 AND c.client_kind='product' AND c.realm='workforce' AND c.status='active'
           AND p.layer IN ('L2','L3') AND p.status='active' AND p.deleted_at IS NULL`,
        [client.clientId],
      );
      const productId = binding.rows[0]?.product_id;
      if (!productId) throw new OperationsError("POLICY_DENIED", 403);
      return await action(
        productId,
        { operatorId, console: client.clientId, governance: false },
        fields,
      );
    } catch (error) {
      if (error instanceof OperationsError)
        throw new HttpException(
          {
            code: error.code,
            message: error.code,
            retryable: error.code === "OPERATIONS_ROSTER_CHANGED",
            ...(error.field ? { field: error.field } : {}),
          },
          error.status,
        );
      if (error instanceof HttpException && error.getStatus() < 500)
        throw new HttpException(
          {
            code: "OPERATIONS_TOKEN_INVALID",
            message: "Invalid delegation credentials",
            retryable: false,
          },
          401,
        );
      throw new HttpException(
        {
          code: "OPERATIONS_UNAVAILABLE",
          message: "Operations authorization is unavailable",
          retryable: true,
        },
        503,
      );
    }
  }

  @Post("access")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  access(
    @Headers("authorization") auth: string | undefined,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    return this.run(auth, body, req, [], (id, actor) =>
      this.operations.access(id, actor.operatorId),
    );
  }

  @Post("members")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  members(
    @Headers("authorization") auth: string | undefined,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    return this.run(auth, body, req, ["cursor", "limit"], (id, actor, fields) =>
      this.operations.membersPage(id, actor, fields),
    );
  }

  @Post("events")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  events(
    @Headers("authorization") auth: string | undefined,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    return this.run(
      auth,
      body,
      req,
      ["after", "limit"],
      (id, actor, fields) => {
        if (
          typeof fields.after !== "string" ||
          (fields.limit !== undefined && typeof fields.limit !== "number")
        )
          throw new OperationsError("OPERATIONS_CURSOR_INVALID", 400);
        return this.operations.events(
          id,
          actor,
          fields.after,
          fields.limit as number | undefined,
        );
      },
    );
  }

  @Post("mutate")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  mutate(
    @Headers("authorization") auth: string | undefined,
    @Body() body: unknown,
    @Headers("if-match") revision: string | undefined,
    @Headers("idempotency-key") key: string | undefined,
    @Req() req: Request,
  ) {
    return this.run(
      auth,
      body,
      req,
      ["action", "command"],
      (id, actor, fields) => {
        if (!["grant", "revoke", "transfer"].includes(String(fields.action)))
          throw new OperationsError("POLICY_DENIED", 403);
        if (!revision || !/^"(0|[1-9][0-9]*)"$/.test(revision) || !key)
          throw new OperationsError("OPERATIONS_PRECONDITION_REQUIRED", 428);
        const command = parseOperationsCommand(
          fields.command,
          fields.action as OperationsCommand["action"],
        );
        return this.operations.mutate(id, actor, command, {
          revision: revision.slice(1, -1),
          idempotencyKey: key,
        });
      },
    );
  }
}
