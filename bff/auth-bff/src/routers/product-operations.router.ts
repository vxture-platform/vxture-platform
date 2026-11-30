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
  Optional,
  Post,
  Req,
  Res,
} from "@nestjs/common";
import type { Request, Response } from "express";
import type { Pool } from "pg";
// ⚠️ 跨层引用: IAM owns client authentication and product employee authorization.
import {
  PgOidcClientRepository,
  InventoryProfileService,
  ProductOperationsService,
  OperationsError,
  OperationsExecutionService,
  operationsEmployeeId,
  parseOperationsCommand,
  type OperationsActor,
  type OperationsCommand,
} from "@vxture/service-iam";
import { OidcService } from "../oidc/oidc.service";
import { OidcKeyService } from "../oidc/oidc-key.service";
import { OPERATIONS_PG_POOL } from "../operations.pool";
import { parseSessionStatusCredentials } from "../oidc/session-status";
// ⚠️ 跨层引用: Auth orchestrates product-scoped reads without sharing IAM internals.
import {
  OperationsCostService,
  OperationsCostError,
} from "@vxture/service-subscription";

// ============================================================================
// No Cookie, shared-secret, tenant token or management-token fallback.
// ============================================================================
@Controller("oidc/operations")
export class ProductOperationsRouter {
  private readonly operations: ProductOperationsService;
  private readonly execution: OperationsExecutionService;
  private readonly executionPool: Pool;
  constructor(
    @Inject("COMMERCE_PG_POOL") private readonly pool: Pool,
    @Inject(PgOidcClientRepository)
    private readonly clients: PgOidcClientRepository,
    @Inject(OidcService) private readonly oidc: OidcService,
    @Inject(OidcKeyService) private readonly keys: OidcKeyService,
    @Optional() @Inject(OPERATIONS_PG_POOL) executionPool?: Pool,
  ) {
    this.executionPool = executionPool ?? pool;
    this.operations = new ProductOperationsService(pool);
    this.execution = new OperationsExecutionService(
      this.executionPool,
      (employee, clientId) =>
        this.oidc.requireOperationsSession(employee, clientId),
    );
  }

  @Post("metering-token")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  async inventoryToken(
    @Headers("authorization") authorization: string | undefined,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    try {
      if (
        !req.is("application/json") ||
        Object.keys(req.query).length ||
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).join() !== "scope" ||
        (body as { scope: unknown }).scope !== "operations:storage:report"
      )
        throw new OperationsError("INVALID_REQUEST", 400);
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
        throw new OperationsError("INVALID_CLIENT", 401);
      const authority = await new InventoryProfileService(
        this.executionPool,
      ).authority(client.clientId);
      const access_token = this.keys.sign(
        {
          purpose: "operations_inventory",
          scope: "operations:storage:report",
          client_id: client.clientId,
          product_id: authority.product_id,
          environment: authority.environment,
          cost_subject_id: authority.cost_subject_id,
          profile_revision: authority.revision,
        },
        { audience: "vxture", expiresInSec: 300 },
      );
      return {
        access_token,
        token_type: "Bearer",
        expires_in: 300,
        scope: "operations:storage:report",
        product_id: authority.product_id,
        environment: authority.environment,
        cost_subject_id: authority.cost_subject_id,
      };
    } catch (error) {
      if (error instanceof OperationsError)
        throw new HttpException(
          { code: error.code, message: error.code, retryable: false },
          error.status,
        );
      if (error instanceof HttpException && error.getStatus() < 500)
        throw new HttpException(
          {
            code: "INVALID_CLIENT",
            message: "Invalid client",
            retryable: false,
          },
          401,
        );
      throw new HttpException(
        {
          code: "METERING_UNAVAILABLE",
          message: "Inventory authority unavailable",
          retryable: true,
        },
        503,
      );
    }
  }

  private executionPrecondition(revision?: string, key?: string) {
    if (!revision || !/^"(0|[1-9][0-9]{0,18})"$/.test(revision) || !key)
      throw new OperationsError("OPS_PRECONDITION_REQUIRED", 428);
    return { revision: revision.slice(1, -1), idempotencyKey: key };
  }

  // ==========================================================================
  // Product query scope comes exclusively from authenticated client/grant state.
  // ==========================================================================
  private async queryOwn(
    kind: "usage" | "costs" | "context",
    authorization: string | undefined,
    body: unknown,
    req: Request,
  ) {
    try {
      if (
        !req.is("application/json") ||
        Object.keys(req.query).length ||
        !body ||
        typeof body !== "object" ||
        Array.isArray(body)
      )
        throw new OperationsError("OPS_REQUEST_INVALID", 400);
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
      const fields = body as Record<string, unknown>;
      const allowed =
        kind === "context"
          ? []
          : kind === "usage"
            ? ["from", "to", "task_id", "provider", "metric", "limit", "cursor"]
            : ["from", "to", "task_id", "group_by", "limit", "cursor"];
      if (
        Object.keys(fields).some(
          (k) => !["subject_token", "task_grant_id", ...allowed].includes(k),
        ) ||
        (fields.subject_token !== undefined) ===
          (fields.task_grant_id !== undefined)
      )
        throw new OperationsError("OPS_REQUEST_INVALID", 400);
      let employee: { operatorId: string; sessionId: string } | null = null;
      if (fields.subject_token !== undefined) {
        if (
          typeof fields.subject_token !== "string" ||
          fields.subject_token.length > 16384
        )
          throw new OperationsError("OPERATIONS_TOKEN_INVALID", 401);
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
          typeof claims.sid !== "string" ||
          typeof claims.exp !== "number" ||
          !Number.isFinite(claims.exp) ||
          claims.exp <= Date.now() / 1000 ||
          [
            "active_org",
            "active_workspace",
            "workspace_id",
            "org_id",
            "tenant_id",
          ].some((k) => claims[k] !== undefined)
        )
          throw new OperationsError("OPERATIONS_TOKEN_INVALID", 401);
        employee = {
          operatorId: operationsEmployeeId(claims.sub),
          sessionId: claims.sid,
        };
        await this.oidc.userinfo(fields.subject_token);
      }
      if (
        fields.task_grant_id !== undefined &&
        typeof fields.task_grant_id !== "string"
      )
        throw new OperationsError("OPS_REQUEST_INVALID", 400, "task_grant_id");
      const query: Record<string, string> = {};
      for (const name of allowed) {
        if (fields[name] !== undefined) {
          if (typeof fields[name] !== "string")
            throw new OperationsError("OPS_REQUEST_INVALID", 400, name);
          query[name] = fields[name];
        }
      }
      const grantId = fields.task_grant_id as string | undefined;
      const scope = await this.execution.queryScope(
        client.clientId,
        employee,
        grantId,
        query.task_id,
        kind === "context" ? "context" : "records",
      );
      const actor = employee?.operatorId ?? grantId!;
      const costs = new OperationsCostService(this.executionPool);
      if (kind === "context") {
        const subject = await costs.getSubject(
          scope.productId,
          scope.environment,
        );
        const quotas = await costs.listQuotas(
          actor,
          scope.productId,
          scope.environment,
          {},
        );
        // Responsibility accounts are governance data and never leave this boundary.
        return {
          product_id: scope.productId,
          environment: scope.environment,
          cost_subject_id: subject.id,
          enabled: subject.enabled,
          ready: subject.ready,
          execution_available: subject.execution_available,
          quotas,
          resource_availability: await costs.resourceAvailability(
            scope.productId,
            scope.environment,
          ),
        };
      }
      if (kind === "usage")
        return await costs.usageDetails(
          actor,
          scope.productId,
          scope.environment,
          { ...query, ...(scope.taskId ? { task_id: scope.taskId } : {}) },
        );
      delete query.task_id;
      return await costs.costSummary(
        actor,
        scope.productId,
        scope.environment,
        query,
        scope.taskId,
      );
    } catch (error) {
      if (
        error instanceof OperationsError ||
        error instanceof OperationsCostError
      )
        throw new HttpException(
          {
            code: error.code,
            message: error.code,
            retryable: error.status >= 500,
          },
          error.status,
        );
      if (error instanceof HttpException && error.getStatus() < 500)
        throw new HttpException(
          {
            code: "OPERATIONS_TOKEN_INVALID",
            message: "Invalid product query credentials",
            retryable: false,
          },
          401,
        );
      throw new HttpException(
        {
          code: "OPS_UNAVAILABLE",
          message: "Operations query unavailable",
          retryable: true,
        },
        503,
      );
    }
  }

  @Post("usage/query")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  ownUsage(
    @Headers("authorization") authorization: string | undefined,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    return this.queryOwn("usage", authorization, body, req);
  }

  @Post("context")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  ownContext(
    @Headers("authorization") authorization: string | undefined,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    return this.queryOwn("context", authorization, body, req);
  }

  @Post("costs/query")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  ownCosts(
    @Headers("authorization") authorization: string | undefined,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    return this.queryOwn("costs", authorization, body, req);
  }

  @Post("executions/validate")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  async validateExecution(
    @Headers("authorization") authorization: string | undefined,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    const denied = () =>
      new HttpException(
        {
          code: "OPS_AUTH_REQUIRED",
          message: "Invalid reporter or execution token",
          retryable: false,
        },
        401,
      );
    try {
      if (
        !req.is("application/json") ||
        Object.keys(req.query).length ||
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).join() !== "execution_token" ||
        !authorization?.startsWith("Bearer ")
      )
        throw denied();
      const token = (body as { execution_token: unknown }).execution_token;
      if (typeof token !== "string" || token.length > 16384) throw denied();
      const verify = (value: string) => {
        try {
          return this.keys.verify(value);
        } catch {
          throw denied();
        }
      };
      const reporter = verify(authorization.slice(7)),
        actor = reporter.act as { sub?: unknown } | undefined;
      if (
        reporter.aud !== "vxture" ||
        reporter.delegated !== true ||
        reporter.mode !== "service" ||
        reporter.scope !== "tool:vxture" ||
        typeof reporter.exp !== "number" ||
        !Number.isFinite(reporter.exp) ||
        reporter.exp <= Date.now() / 1000 ||
        !actor ||
        !["atlas", "runos"].includes(String(actor.sub)) ||
        ["sub", "workspace_id", "org_id", "tenant_id"].some(
          (k) => reporter[k] !== undefined,
        )
      )
        throw denied();
      const claims = verify(token),
        act = claims.act as { sub?: unknown } | undefined;
      if (
        claims.aud !== actor.sub ||
        claims.scope !== `tool:${actor.sub}` ||
        claims.mode !== "service" ||
        claims.profile !== "cost-subject-v1" ||
        claims.purpose !== "product_operations" ||
        typeof claims.exp !== "number" ||
        !Number.isFinite(claims.exp) ||
        claims.exp <= Date.now() / 1000 ||
        typeof claims.execution_id !== "string" ||
        typeof claims.authz_ref !== "string" ||
        [
          "sub",
          "realm",
          "userType",
          "workspace_id",
          "org_id",
          "tenant_id",
        ].some((k) => claims[k] !== undefined)
      )
        throw denied();
      const result = await this.execution.revalidate(claims.execution_id),
        execution = result.execution;
      if (
        execution.authz_ref !== claims.authz_ref ||
        execution.subject_id !== claims.cost_subject_id ||
        execution.audience !== claims.aud ||
        execution.task_id !== claims.task_id ||
        execution.call_id !== claims.call_id ||
        result.productCode !== act?.sub ||
        result.environment !== claims.environment
      )
        throw denied();
      return {
        id: execution.id,
        subjectId: execution.subject_id,
        clientId: execution.client_id,
        audience: execution.audience,
        authzRef: execution.authz_ref,
        productId: result.productId,
        productCode: result.productCode,
        environment: result.environment,
        callId: execution.call_id,
      };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (error instanceof OperationsError)
        throw new HttpException(
          { code: error.code, message: error.code, retryable: false },
          error.status,
        );
      throw new HttpException(
        {
          code: "OPS_UNAVAILABLE",
          message: "Live execution validation unavailable",
          retryable: true,
        },
        503,
      );
    }
  }

  @Post("task-grants/create")
  @HttpCode(201)
  @Header("Cache-Control", "no-store")
  createTaskGrant(
    @Headers("authorization") authorization: string | undefined,
    @Body() body: unknown,
    @Req() req: Request,
    @Headers("if-match") revision: string | undefined,
    @Headers("idempotency-key") key: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(
      authorization,
      body,
      req,
      ["kind", "task_id", "task_type", "audiences", "expires_at", "reason"],
      async (_productId, actor, fields) => {
        const claims = this.keys.verify(fields.subject_token as string);
        const input = Object.fromEntries(
          Object.entries(fields).filter(([k]) => k !== "subject_token"),
        );
        const result = await this.execution.createTaskGrant(
          actor.console,
          { operatorId: actor.operatorId, sessionId: String(claims.sid) },
          input,
          this.executionPrecondition(revision, key),
        );
        res.setHeader("ETag", `"${result.revision}"`);
        return result;
      },
    );
  }

  @Post("task-grants/read")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  readTaskGrant(
    @Headers("authorization") authorization: string | undefined,
    @Body() body: unknown,
    @Req() req: Request,
  ) {
    return this.run(
      authorization,
      body,
      req,
      ["grant_id"],
      async (_productId, actor, fields) => {
        const claims = this.keys.verify(fields.subject_token as string);
        if (Object.keys(fields).length !== 2)
          throw new OperationsError("OPS_REQUEST_INVALID", 400);
        return this.execution.readTaskGrant(
          actor.console,
          { operatorId: actor.operatorId, sessionId: String(claims.sid) },
          fields.grant_id as string,
        );
      },
    );
  }

  @Post("task-grants/revoke")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  revokeTaskGrant(
    @Headers("authorization") authorization: string | undefined,
    @Body() body: unknown,
    @Req() req: Request,
    @Headers("if-match") revision: string | undefined,
    @Headers("idempotency-key") key: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(
      authorization,
      body,
      req,
      ["grant_id", "reason"],
      async (_productId, actor, fields) => {
        const claims = this.keys.verify(fields.subject_token as string);
        if (Object.keys(fields).length !== 3)
          throw new OperationsError("OPS_REQUEST_INVALID", 400);
        const result = await this.execution.revokeTaskGrant(
          actor.console,
          { operatorId: actor.operatorId, sessionId: String(claims.sid) },
          fields.grant_id as string,
          fields.reason as string,
          this.executionPrecondition(revision, key),
        );
        res.setHeader("ETag", `"${result.revision}"`);
        return result;
      },
    );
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
