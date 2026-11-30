/**
 * Inventory reporter surface with explicit purpose and live maintenance authority.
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
  HttpException,
  Inject,
  Logger,
  Optional,
  Put,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import type { Pool } from "pg";
// ⚠️ 跨层引用: commerce owns ordered inventory and current authority checks.
import {
  OperationsInventoryService,
  OperationsCostError,
  inventoryIdentity,
} from "@vxture/service-subscription";
import { S2sTokenVerifier } from "../authn/s2s-token-verifier.service";
import { OPERATIONS_PG_POOL } from "../operations.pool";

// ============================================================================
// Legacy shared-secret and provider reporter credentials are never accepted.
// ============================================================================
@Controller("usage/operations")
export class OperationsInventoryRouter {
  private readonly logger = new Logger(OperationsInventoryRouter.name);
  private readonly service: OperationsInventoryService;
  constructor(
    @Inject("COMMERCE_PG_POOL") pool: Pool,
    @Inject(S2sTokenVerifier) private readonly verifier: S2sTokenVerifier,
    @Optional() @Inject(OPERATIONS_PG_POOL) operations?: Pool,
  ) {
    this.service = new OperationsInventoryService(operations ?? pool);
  }
  private async run(req: Request, body?: unknown) {
    try {
      if (Object.keys(req.query).length)
        throw new OperationsCostError("INVALID_REQUEST", 400);
      const authorization = req.header("authorization");
      if (!authorization?.startsWith("Bearer ") || authorization.length > 16400)
        throw new OperationsCostError("INVALID_TOKEN", 401);
      let claims: Record<string, unknown>;
      try {
        claims = await this.verifier.verify(authorization.slice(7));
      } catch {
        throw new OperationsCostError("INVALID_TOKEN", 401);
      }
      const identity = inventoryIdentity(claims);
      if (req.method === "GET") return await this.service.own(identity);
      if (!req.is("application/json"))
        throw new OperationsCostError("INVALID_REQUEST", 400);
      const result = await this.service.write(identity, body);
      this.logger.log(
        JSON.stringify({
          event: "operations_inventory_receipt",
          client_id: identity.client_id,
          product_id: identity.product_id,
          environment: identity.environment,
          cost_subject_id: identity.cost_subject_id,
          metric: result.metric,
          status: result.status,
          submitted: result.submitted,
          current: result.current,
          request_id: req.header("x-request-id")?.slice(0, 128) ?? null,
        }),
      );
      return result;
    } catch (error) {
      if (error instanceof OperationsCostError)
        throw new HttpException(
          {
            code: error.code,
            message: error.code,
            retryable: error.status >= 500,
          },
          error.status,
        );
      throw new HttpException(
        {
          code: "METERING_UNAVAILABLE",
          message: "Inventory unavailable",
          retryable: true,
        },
        503,
      );
    }
  }
  @Put("gauge")
  @Header("Cache-Control", "no-store")
  write(@Req() req: Request, @Body() body: unknown) {
    return this.run(req, body);
  }
  @Get("gauges")
  @Header("Cache-Control", "no-store")
  read(@Req() req: Request) {
    return this.run(req);
  }
}
