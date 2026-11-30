/**
 * Provider-only operations attempts with live IdP authority and durable receipts.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category router
 * @author AI-Generated
 * @date 2026-11-30
 */
import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  Optional,
  Param,
  Post,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import type { Pool } from "pg";
import { VxConfigService } from "@vxture/core-config";
// ⚠️ 跨层引用: commerce owns atomic operations reservation and settlement.
import {
  OperationsMeteringService,
  OperationsCostError,
  type OperationsExecutionIdentity,
} from "@vxture/service-subscription";
import { S2sTokenVerifier } from "../authn/s2s-token-verifier.service";
import { OPERATIONS_PG_POOL } from "../operations.pool";

// ============================================================================
// This surface never accepts the legacy shared secret or a product service token.
// ============================================================================
@Controller("usage/operations")
export class OperationsUsageRouter {
  constructor(
    @Inject("COMMERCE_PG_POOL") private readonly pool: Pool,
    @Inject(S2sTokenVerifier) private readonly verifier: S2sTokenVerifier,
    @Inject(VxConfigService) private readonly config: VxConfigService,
    @Optional() @Inject(OPERATIONS_PG_POOL) executionPool?: Pool,
  ) {
    this.pool = executionPool ?? this.pool;
  }
  private async reporter(
    req: Request,
  ): Promise<{ reporter: string; authorization: string }> {
    if (Object.keys(req.query).length)
      throw new OperationsCostError("OPS_REQUEST_INVALID", 400, "query");
    const authorization = req.header("authorization");
    if (!authorization?.startsWith("Bearer "))
      throw new OperationsCostError("OPS_AUTH_REQUIRED", 401);
    let claims: Record<string, unknown>;
    try {
      claims = await this.verifier.verify(authorization.slice(7));
    } catch {
      throw new OperationsCostError("OPS_AUTH_REQUIRED", 401);
    }
    const act = claims.act as { sub?: unknown } | undefined;
    if (
      claims.aud !== "vxture" ||
      claims.delegated !== true ||
      claims.mode !== "service" ||
      claims.scope !== "tool:vxture" ||
      !act ||
      !["atlas", "runos"].includes(String(act.sub)) ||
      typeof claims.exp !== "number" ||
      !Number.isFinite(claims.exp) ||
      claims.exp <= Date.now() / 1000 ||
      (claims.nbf !== undefined &&
        (typeof claims.nbf !== "number" ||
          !Number.isFinite(claims.nbf) ||
          claims.nbf > Date.now() / 1000)) ||
      ["sub", "workspace_id", "org_id", "tenant_id"].some(
        (k) => claims[k] !== undefined,
      )
    )
      throw new OperationsCostError("OPS_POLICY_DENIED", 403);
    return { reporter: String(act.sub), authorization };
  }
  private async authority(
    token: unknown,
    authorization: string,
  ): Promise<OperationsExecutionIdentity & { callId: string }> {
    if (typeof token !== "string" || !token || token.length > 16384)
      throw new OperationsCostError(
        "OPS_REQUEST_INVALID",
        400,
        "execution_token",
      );
    const base = (
      this.config.platform.AUTH_BFF_URL ?? this.config.auth.OIDC_ISSUER
    ).replace(/\/$/, "");
    let response: globalThis.Response;
    try {
      response = await fetch(`${base}/oidc/operations/executions/validate`, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ execution_token: token }),
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      });
    } catch {
      throw new OperationsCostError("OPS_UNAVAILABLE", 503);
    }
    if (!response.ok)
      throw new OperationsCostError(
        response.status >= 500 ? "OPS_UNAVAILABLE" : "OPS_EXECUTION_REVOKED",
        response.status >= 500 ? 503 : 403,
      );
    const value: unknown = await response.json();
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      !["id", "subjectId", "productId", "authzRef"].every(
        (key) =>
          typeof (value as Record<string, unknown>)[key] === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            String((value as Record<string, unknown>)[key]),
          ),
      ) ||
      !["clientId", "productCode", "callId", "audience"].every(
        (key) =>
          typeof (value as Record<string, unknown>)[key] === "string" &&
          /^[\x21-\x7e]{1,128}$/.test(
            String((value as Record<string, unknown>)[key]),
          ),
      ) ||
      !["stable", "beta"].includes(
        String((value as Record<string, unknown>).environment),
      )
    )
      throw new OperationsCostError("OPS_UNAVAILABLE", 503);
    return value as OperationsExecutionIdentity & { callId: string };
  }
  private async run<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (error instanceof OperationsCostError)
        throw new HttpException(
          {
            code: error.code,
            message: error.message,
            retryable: error.status >= 500,
            ...(error.field ? { field: error.field } : {}),
          },
          error.status,
        );
      throw new HttpException(
        {
          code: "OPS_UNAVAILABLE",
          message: "Operations metering unavailable",
          retryable: true,
        },
        503,
      );
    }
  }
  private service(token: unknown, authorization: string) {
    return new OperationsMeteringService(this.pool, async (identity) => {
      const current = await this.authority(token, authorization);
      if (
        current.id !== identity.id ||
        current.subjectId !== identity.subjectId
      )
        throw new OperationsCostError("OPS_EXECUTION_REVOKED", 403);
    });
  }
  private body(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new OperationsCostError("OPS_REQUEST_INVALID", 400);
    return value as Record<string, unknown>;
  }
  private revision(value: string | undefined): string {
    if (!value || !/^"(0|[1-9][0-9]{0,18})"$/.test(value))
      throw new OperationsCostError("OPS_PRECONDITION_REQUIRED", 428);
    return value.slice(1, -1);
  }

  @Post("begin")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  begin(
    @Req() req: Request,
    @Body() value: unknown,
    @Headers("idempotency-key") key: string | undefined,
  ) {
    return this.run(async () => {
      const caller = await this.reporter(req),
        body = this.body(value),
        identity = await this.authority(
          body.execution_token,
          caller.authorization,
        );
      if (body.call_id !== identity.callId)
        throw new OperationsCostError("OPS_POLICY_DENIED", 403);
      const input = Object.fromEntries(
        Object.entries(body).filter(([k]) => k !== "execution_token"),
      );
      return this.service(body.execution_token, caller.authorization).begin(
        caller.reporter,
        identity,
        input,
        key ?? "",
      );
    });
  }

  @Post("estimate")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  estimate(@Req() req: Request, @Body() value: unknown) {
    return this.run(async () => {
      const caller = await this.reporter(req),
        body = this.body(value);
      const identity = await this.authority(
        body.execution_token,
        caller.authorization,
      );
      const input = Object.fromEntries(
        Object.entries(body).filter(([k]) => k !== "execution_token"),
      );
      return this.service(body.execution_token, caller.authorization).estimate(
        caller.reporter,
        identity,
        input,
      );
    });
  }

  @Post(":id/dispatch")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  dispatch(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() value: unknown,
    @Headers("if-match") revision: string | undefined,
    @Headers("idempotency-key") key: string | undefined,
  ) {
    return this.run(async () => {
      const caller = await this.reporter(req),
        body = this.body(value);
      if (Object.keys(body).join() !== "execution_token")
        throw new OperationsCostError("OPS_REQUEST_INVALID", 400);
      const identity = await this.authority(
        body.execution_token,
        caller.authorization,
      );
      return this.service(body.execution_token, caller.authorization).dispatch(
        caller.reporter,
        identity,
        id,
        this.revision(revision),
        key ?? "",
      );
    });
  }

  @Post(":id/settle")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  settle(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() value: unknown,
    @Headers("idempotency-key") key: string | undefined,
  ) {
    return this.run(async () => {
      const caller = await this.reporter(req);
      return new OperationsMeteringService(this.pool, async () => {
        throw new Error("Settlement cannot admit execution");
      }).settle(caller.reporter, id, value, key ?? "");
    });
  }

  @Post(":id/release")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  release(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() value: unknown,
    @Headers("if-match") revision: string | undefined,
    @Headers("idempotency-key") key: string | undefined,
  ) {
    return this.run(async () => {
      const caller = await this.reporter(req),
        body = this.body(value);
      if (
        Object.keys(body).length !== 2 ||
        !Object.hasOwn(body, "reason") ||
        body.evidence_ref !== null ||
        typeof body.reason !== "string"
      )
        throw new OperationsCostError("OPS_REQUEST_INVALID", 400);
      return new OperationsMeteringService(
        this.pool,
        async () => undefined,
      ).release(
        caller.reporter,
        id,
        this.revision(revision),
        body.reason,
        key ?? "",
      );
    });
  }

  @Get(":id")
  @Header("Cache-Control", "no-store")
  receipt(@Req() req: Request, @Param("id") id: string) {
    return this.run(async () => {
      const caller = await this.reporter(req);
      return new OperationsMeteringService(
        this.pool,
        async () => undefined,
      ).receipt(caller.reporter, id);
    });
  }

  @Post("cost-facts")
  @HttpCode(201)
  @Header("Cache-Control", "no-store")
  costFact(
    @Req() req: Request,
    @Body() value: unknown,
    @Headers("idempotency-key") key: string | undefined,
  ) {
    return this.run(async () => {
      const caller = await this.reporter(req);
      return new OperationsMeteringService(
        this.pool,
        async () => undefined,
      ).appendCostFact(caller.reporter, value, key ?? "");
    });
  }
}
