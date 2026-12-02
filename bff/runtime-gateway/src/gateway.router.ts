/**
 * RY-104 transitional turn endpoint, separate from Console UI contracts.
 * @package @vxture/bff-runtime-gateway
 * @layer Application
 * @category router
 * @author AI-Generated
 * @date 2026-12-01
 */
import {
  Body,
  Controller,
  Header,
  HttpCode,
  HttpException,
  Inject,
  Post,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { RuntimeError } from "@vxture/service-runtime-gateway";
import {
  RuntimeSessionGuard,
  type RuntimeRequest,
} from "./runtime-session.guard";
import { GatewayService } from "./gateway.service";
import { randomUUID } from "node:crypto";
import type { Response } from "express";
@Controller("gateway/v1")
@UseGuards(RuntimeSessionGuard)
export class GatewayRouter {
  constructor(
    @Inject(GatewayService) private readonly gateway: GatewayService,
  ) {}
  @Post("turn")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  async turn(
    @Req() req: RuntimeRequest,
    @Body() input: unknown,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const requestId = randomUUID();
    res?.setHeader("x-request-id", requestId);
    try {
      return await this.gateway.turn(
        req.runtimeSubjectToken!,
        input,
        requestId,
      );
    } catch (error) {
      if (error instanceof RuntimeError)
        throw new HttpException(
          {
            code: error.code,
            requestId,
            retryable: error.retryable,
            ...(error.resumeHint
              ? { scope: "aiCredit", resumeHint: error.resumeHint }
              : {}),
            ...(error.status === 429 ? { retryAfter: 30 } : {}),
          },
          error.status,
        );
      throw new HttpException(
        {
          code: "GATEWAY_UNAVAILABLE",
          message: "gateway_unavailable",
          retryable: false,
          requestId,
        },
        503,
      );
    }
  }
}
