/**
 * Opera governance API for operations cost configuration.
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
  HttpCode,
  HttpException,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import type { Request, Response } from "express";
import type { Pool } from "pg";
// ⚠️ 跨层引用: subscription owns cost governance transactions and validation.
import {
  OperationsCostService,
  OperationsInventoryService,
  OperationsEvidenceService,
  OperationsCostError,
  costPrecondition,
} from "@vxture/service-subscription";
import { RequireStepUp } from "../auth/step-up.decorator";
import { ApiError } from "../errors/api-error";
import { OPERA_BFF_RW_POOL } from "../tokens";
import type { RequestContext } from "../types/request-context";
import { assertCanManage, assertCanRead } from "./product-authz";

type OperatorRequest = Request & RequestContext;
const ROOT = "products/:productId/operations/environments/:environment";

// ============================================================================
// Global middleware supplies live session/capabilities; writes require step-up.
// ============================================================================
@Controller("api")
export class ProductOperationsCostRouter {
  private readonly inventory: OperationsInventoryService;
  private readonly costs: OperationsCostService;
  private readonly evidence: OperationsEvidenceService;
  constructor(@Inject(OPERA_BFF_RW_POOL) pool: Pool) {
    this.inventory = new OperationsInventoryService(pool);
    this.costs = new OperationsCostService(pool);
    this.evidence = new OperationsEvidenceService(pool);
  }
  @Get(`${ROOT}/gauges`)
  @Header("Cache-Control", "no-store")
  gauges(
    @Req() req: OperatorRequest,
    @Param("productId") productId: string,
    @Param("environment") environment: string,
  ) {
    this.read(req);
    return this.run(() => {
      if (Object.keys(req.query).length)
        throw new OperationsCostError("INVALID_REQUEST", 400);
      return this.inventory.read(productId, environment);
    });
  }
  @Post(`${ROOT}/cost-evidence`)
  @Header("Cache-Control", "no-store")
  @RequireStepUp()
  verifyEvidence(
    @Req() req: OperatorRequest,
    @Param("productId") productId: string,
    @Param("environment") environment: string,
    @Body() body: unknown,
  ) {
    const actor = this.manage(req);
    return this.run(() =>
      this.evidence.verify(actor, productId, environment, body),
    );
  }

  private async run<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (error instanceof OperationsCostError)
        throw new ApiError(error.status, error.code, error.message, {
          retryable: false,
          ...(error.field ? { field: error.field } : {}),
        });
      throw new ApiError(
        503,
        "OPS_UNAVAILABLE",
        "Operations cost configuration is unavailable",
        { retryable: true },
      );
    }
  }
  private query(value: Record<string, unknown>): Record<string, string> {
    if (Object.values(value).some((v) => typeof v !== "string"))
      throw new OperationsCostError("OPS_REQUEST_INVALID", 400, "query");
    return value as Record<string, string>;
  }
  private read(req: OperatorRequest) {
    assertCanRead(req);
    return req.operator!.id;
  }
  private manage(req: OperatorRequest) {
    assertCanManage(req);
    if (Object.keys(req.query ?? {}).length)
      throw new ApiError(
        400,
        "OPS_REQUEST_INVALID",
        "Unknown query parameter",
        { field: "query" },
      );
    return req.operator!.id;
  }

  @Get("operations/cost-accounts")
  @Header("Cache-Control", "no-store")
  listAccounts(
    @Req() req: OperatorRequest,
    @Query() query: Record<string, unknown>,
  ) {
    const actor = this.read(req);
    return this.run(() => this.costs.listAccounts(actor, this.query(query)));
  }

  @Post("operations/cost-accounts")
  @Header("Cache-Control", "no-store")
  @RequireStepUp()
  createAccount(
    @Req() req: OperatorRequest,
    @Body() body: unknown,
    @Headers("if-match") revision: string | undefined,
    @Headers("idempotency-key") key: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const actor = this.manage(req);
    return this.run(async () => {
      const result = await this.costs.createAccount(
        actor,
        body,
        costPrecondition(revision, key),
      );
      response
        .status(result.status)
        .setHeader("ETag", `"${result.value.revision}"`);
      return result.value;
    });
  }

  @Get(`${ROOT}/cost-subject`)
  @Header("Cache-Control", "no-store")
  getSubject(
    @Req() req: OperatorRequest,
    @Param("productId") productId: string,
    @Param("environment") environment: string,
    @Query() query: Record<string, unknown>,
    @Res({ passthrough: true }) response: Response,
  ) {
    this.read(req);
    return this.run(async () => {
      if (Object.keys(query).length)
        throw new OperationsCostError("OPS_REQUEST_INVALID", 400, "query");
      const value = await this.costs.getSubject(productId, environment);
      response.setHeader("ETag", `"${value.revision}"`);
      return value;
    });
  }

  @Put(`${ROOT}/cost-subject`)
  @Header("Cache-Control", "no-store")
  @RequireStepUp()
  putSubject(
    @Req() req: OperatorRequest,
    @Param("productId") productId: string,
    @Param("environment") environment: string,
    @Body() body: unknown,
    @Headers("if-match") revision: string | undefined,
    @Headers("idempotency-key") key: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const actor = this.manage(req);
    return this.run(async () => {
      const result = await this.costs.putSubject(
        actor,
        productId,
        environment,
        body,
        costPrecondition(revision, key),
      );
      response
        .status(result.status)
        .setHeader("ETag", `"${result.value.revision}"`);
      return result.value;
    });
  }

  @Get(`${ROOT}/quotas`)
  @Header("Cache-Control", "no-store")
  listQuotas(
    @Req() req: OperatorRequest,
    @Param("productId") productId: string,
    @Param("environment") environment: string,
    @Query() query: Record<string, unknown>,
  ) {
    const actor = this.read(req);
    return this.run(() =>
      this.costs.listQuotas(actor, productId, environment, this.query(query)),
    );
  }

  @Put(`${ROOT}/quotas/:metric`)
  @Header("Cache-Control", "no-store")
  @RequireStepUp()
  putQuota(
    @Req() req: OperatorRequest,
    @Param("productId") productId: string,
    @Param("environment") environment: string,
    @Param("metric") metric: string,
    @Body() body: unknown,
    @Headers("if-match") revision: string | undefined,
    @Headers("idempotency-key") key: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const actor = this.manage(req);
    return this.run(async () => {
      const result = await this.costs.putQuota(
        actor,
        productId,
        environment,
        metric,
        body,
        costPrecondition(revision, key),
      );
      response
        .status(result.status)
        .setHeader("ETag", `"${result.value.revision}"`);
      return result.value;
    });
  }

  @Get(`${ROOT}/resources`)
  @Header("Cache-Control", "no-store")
  resources(
    @Req() req: OperatorRequest,
    @Param("productId") productId: string,
    @Param("environment") environment: string,
  ) {
    this.read(req);
    return this.run(() => {
      if (Object.keys(req.query).length)
        throw new OperationsCostError("OPS_REQUEST_INVALID", 400, "query");
      return this.costs.resourceAvailability(productId, environment);
    });
  }

  @Post(`${ROOT}/quota-batch/preview`)
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  previewQuotaBatch(
    @Req() req: OperatorRequest,
    @Param("productId") productId: string,
    @Param("environment") environment: string,
    @Body() body: unknown,
  ) {
    this.manage(req);
    return this.run(() => {
      if (Object.keys(req.query).length)
        throw new OperationsCostError("OPS_REQUEST_INVALID", 400, "query");
      return this.costs.previewQuotaBatch(productId, environment, body);
    });
  }

  @Put(`${ROOT}/quota-batch`)
  @Header("Cache-Control", "no-store")
  @RequireStepUp()
  putQuotaBatch(
    @Req() req: OperatorRequest,
    @Param("productId") productId: string,
    @Param("environment") environment: string,
    @Body() body: unknown,
    @Headers("if-match") revision: string | undefined,
    @Headers("idempotency-key") key: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const actor = this.manage(req);
    return this.run(async () => {
      if (Object.keys(req.query).length)
        throw new OperationsCostError("OPS_REQUEST_INVALID", 400, "query");
      const result = await this.costs.putQuotaBatch(
        actor,
        productId,
        environment,
        body,
        costPrecondition(revision, key),
      );
      response.setHeader("ETag", `"${result.value.subject_revision}"`);
      return result.value;
    });
  }

  @Get(`${ROOT}/usage/summary`)
  @Header("Cache-Control", "no-store")
  usage(
    @Req() req: OperatorRequest,
    @Param("productId") productId: string,
    @Param("environment") environment: string,
    @Query() query: Record<string, unknown>,
  ) {
    const actor = this.read(req);
    return this.run(() =>
      this.costs.report(
        actor,
        productId,
        environment,
        "usage",
        this.query(query),
      ),
    );
  }

  @Get(`${ROOT}/costs`)
  @Header("Cache-Control", "no-store")
  costsReport(
    @Req() req: OperatorRequest,
    @Param("productId") productId: string,
    @Param("environment") environment: string,
    @Query() query: Record<string, unknown>,
  ) {
    const actor = this.read(req);
    return this.run(() =>
      this.costs.costSummary(actor, productId, environment, this.query(query)),
    );
  }

  @Get(`${ROOT}/usage`)
  @Header("Cache-Control", "no-store")
  usageDetails(
    @Req() req: OperatorRequest,
    @Param("productId") productId: string,
    @Param("environment") environment: string,
    @Query() query: Record<string, unknown>,
  ) {
    const actor = this.read(req);
    return this.run(() =>
      this.costs.usageDetails(actor, productId, environment, this.query(query)),
    );
  }

  @Get("operations/cost-accounts/:accountId/costs")
  @Header("Cache-Control", "no-store")
  accountCosts(
    @Req() req: OperatorRequest,
    @Param("accountId") accountId: string,
    @Query() query: Record<string, unknown>,
  ) {
    const actor = this.read(req);
    return this.run(() =>
      this.costs.accountCostSummary(actor, accountId, this.query(query)),
    );
  }
}
