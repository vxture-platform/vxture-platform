/**
 * Opera governance entry for product operations admission and owner recovery.
 * @package @vxture/bff-opera
 * @layer Application
 * @category router
 * @author AI-Generated
 * @date 2026-11-29
 */
import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpException,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import type { Pool } from "pg";
// ⚠️ 跨层引用: IAM owns the product workforce admission rules.
import {
  ProductOperationsService,
  OperationsError,
  OperationsProfileService,
  InventoryProfileService,
  parseOperationsCommand,
  type OperationsCommand,
} from "@vxture/service-iam";
import { RequireStepUp } from "../auth/step-up.decorator";
import { ApiError } from "../errors/api-error";
import { OPERA_BFF_RW_POOL } from "../tokens";
import type { RequestContext } from "../types/request-context";
import { assertCanManage, assertCanRead } from "./product-authz";

// ============================================================================
// Governance never implies product admission; mutations always require step-up.
// ============================================================================
@Controller("api")
export class ProductOperationsRouter {
  private readonly inventory: InventoryProfileService;
  private readonly operations: ProductOperationsService;
  private readonly profiles: OperationsProfileService;
  constructor(@Inject(OPERA_BFF_RW_POOL) pool: Pool) {
    this.inventory = new InventoryProfileService(pool);
    this.operations = new ProductOperationsService(pool);
    this.profiles = new OperationsProfileService(pool);
  }
  @Get("products/:id/operations/environments/:environment/metering-profile")
  @Header("Cache-Control", "no-store")
  inventoryProfile(
    @Param("id") id: string,
    @Param("environment") environment: string,
    @Req() req: Request & RequestContext,
  ) {
    assertCanRead(req);
    return this.run(() => {
      if (Object.keys(req.query).length)
        throw new OperationsError("INVALID_REQUEST", 400);
      return this.inventory.read(id, environment);
    });
  }
  @Put("products/:id/operations/environments/:environment/metering-profile")
  @Header("Cache-Control", "no-store")
  @RequireStepUp()
  saveInventoryProfile(
    @Param("id") id: string,
    @Param("environment") environment: string,
    @Req() req: Request & RequestContext,
    @Body() body: unknown,
    @Headers("if-match") revision: string | undefined,
    @Headers("idempotency-key") key: string | undefined,
  ) {
    assertCanManage(req);
    return this.run(() => {
      if (Object.keys(req.query).length)
        throw new OperationsError("INVALID_REQUEST", 400);
      if (!revision || !/^"(0|[1-9][0-9]{0,18})"$/.test(revision) || !key)
        throw new OperationsError("OPS_PRECONDITION_REQUIRED", 428);
      return this.inventory.save(req.operator!.id, id, environment, body, {
        revision: revision.slice(1, -1),
        idempotencyKey: key,
      });
    });
  }
  @Get("products/:id/operations/environments/:environment/task-grants")
  @Header("Cache-Control", "no-store")
  taskGrants(
    @Param("id") id: string,
    @Param("environment") environment: string,
    @Req() req: Request & RequestContext,
  ) {
    assertCanRead(req);
    return this.run(() => {
      if (
        Object.keys(req.query).some((k) => k !== "cursor") ||
        (req.query.cursor !== undefined && typeof req.query.cursor !== "string")
      )
        throw new OperationsError("OPS_REQUEST_INVALID", 400);
      return this.profiles.taskGrants(
        id,
        environment,
        req.query.cursor as string | undefined,
      );
    });
  }
  @Post(
    "products/:id/operations/environments/:environment/task-grants/:grantId/revoke",
  )
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @RequireStepUp()
  revokeTask(
    @Param("id") id: string,
    @Param("environment") environment: string,
    @Param("grantId") grantId: string,
    @Body() body: unknown,
    @Headers("if-match") revision: string | undefined,
    @Headers("idempotency-key") key: string | undefined,
    @Req() req: Request & RequestContext,
  ) {
    assertCanManage(req);
    return this.run(() => {
      if (Object.keys(req.query).length)
        throw new OperationsError("OPS_REQUEST_INVALID", 400);
      if (!revision || !/^"([1-9][0-9]{0,18})"$/.test(revision) || !key)
        throw new OperationsError("OPS_PRECONDITION_REQUIRED", 428);
      return this.profiles.revokeTask(
        req.operator!.id,
        id,
        environment,
        grantId,
        body,
        { revision: revision.slice(1, -1), idempotencyKey: key },
      );
    });
  }

  @Get("products/:id/operations/environments/:environment/execution-profile")
  @Header("Cache-Control", "no-store")
  profile(
    @Param("id") id: string,
    @Param("environment") environment: string,
    @Req() req: Request & RequestContext,
  ) {
    assertCanRead(req);
    return this.run(() => {
      if (Object.keys(req.query).length)
        throw new OperationsError("OPS_REQUEST_INVALID", 400);
      return this.profiles.read(id, environment);
    });
  }
  @Put("products/:id/operations/environments/:environment/execution-profile")
  @Header("Cache-Control", "no-store")
  @RequireStepUp()
  configureProfile(
    @Param("id") id: string,
    @Param("environment") environment: string,
    @Body() body: unknown,
    @Headers("if-match") revision: string | undefined,
    @Headers("idempotency-key") key: string | undefined,
    @Req() req: Request & RequestContext,
  ) {
    assertCanManage(req);
    return this.run(async () => {
      if (Object.keys(req.query).length)
        throw new OperationsError("OPS_REQUEST_INVALID", 400);
      if (!revision || !/^"(0|[1-9][0-9]{0,18})"$/.test(revision) || !key)
        throw new OperationsError("OPS_PRECONDITION_REQUIRED", 428);
      return this.profiles.save(
        req.operator!.id,
        id,
        environment,
        body,
        { revision: revision.slice(1, -1), idempotencyKey: key },
        process.env.WORKFORCE_IDENTITY_SYNC_ENABLED === "true",
      );
    });
  }

  private async run<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (error instanceof OperationsError)
        throw new ApiError(error.status, error.code, error.code, {
          retryable: false,
          ...(error.field ? { field: error.field } : {}),
        });
      throw new ApiError(
        503,
        "OPERATIONS_UNAVAILABLE",
        "Operations authorization is unavailable",
        { retryable: true },
      );
    }
  }

  @Get("products/:id/operations")
  @Header("Cache-Control", "no-store")
  list(@Param("id") id: string, @Req() req: Request & RequestContext) {
    assertCanRead(req);
    return this.run(() =>
      this.operations.list(id, {
        operatorId: req.operator!.id,
        console: "opera",
        governance: true,
      }),
    );
  }

  @Post("workforce/resolve")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  resolve(@Body() body: unknown, @Req() req: Request & RequestContext) {
    assertCanManage(req);
    return this.run(async () => {
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).join() !== "identifier"
      )
        throw new OperationsError("OPERATIONS_REQUEST_INVALID", 400);
      return this.operations.resolve(
        (body as Record<string, unknown>).identifier,
      );
    });
  }

  @Post("products/:id/operations/:action")
  @HttpCode(200)
  @RequireStepUp()
  @Header("Cache-Control", "no-store")
  mutate(
    @Param("id") id: string,
    @Param("action") action: string,
    @Body() body: unknown,
    @Headers("if-match") revision: string | undefined,
    @Headers("idempotency-key") key: string | undefined,
    @Req() req: Request & RequestContext,
  ) {
    assertCanManage(req);
    return this.run(async () => {
      if (
        !["grant", "revoke", "transfer", "recover", "configure"].includes(
          action,
        )
      )
        throw new OperationsError("OPERATIONS_REQUEST_INVALID", 400);
      if (!revision || !/^"(0|[1-9][0-9]*)"$/.test(revision) || !key)
        throw new OperationsError("OPERATIONS_PRECONDITION_REQUIRED", 428);
      const command = parseOperationsCommand(
        body,
        action as OperationsCommand["action"],
      );
      return this.operations.mutate(
        id,
        { operatorId: req.operator!.id, console: "opera", governance: true },
        command,
        { revision: revision.slice(1, -1), idempotencyKey: key },
      );
    });
  }
}
