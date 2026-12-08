/**
 * Office editor session and authenticated callback receipt endpoints.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category router
 * @author AI-Generated
 * @date 2026-12-01
 */
import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpException,
  Inject,
  Param,
  Post,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from "@nestjs/common";
import {
  OfficeError,
  OfficeSessionService,
  type OfficeSessionInput,
} from "@vxture/service-office";
import {
  OfficeSessionGuard,
  type OfficeRequest,
} from "../authn/office-session.guard";
@Controller("platform/office/sessions")
export class OfficeSessionRouter {
  constructor(
    @Inject(OfficeSessionService) private readonly office: OfficeSessionService,
  ) {}
  private async invoke<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof OfficeError)
        throw new HttpException(
          {
            code: error.code,
            message: error.code,
            retryable: error.status === 503,
          },
          error.status,
        );
      throw new ServiceUnavailableException("office_unavailable");
    }
  }
  @Post()
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  @UseGuards(OfficeSessionGuard)
  create(@Req() req: OfficeRequest, @Body() body: OfficeSessionInput) {
    return this.invoke(() => this.office.create(req.officeCaller!, body));
  }
  @Get(":id")
  @Header("Cache-Control", "private, no-store")
  @UseGuards(OfficeSessionGuard)
  read(@Req() req: OfficeRequest, @Param("id") id: string) {
    return this.invoke(() => this.office.read(req.officeCaller!, id));
  }
  @Post(":id/renew")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  @UseGuards(OfficeSessionGuard)
  renew(
    @Req() req: OfficeRequest,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    return this.invoke(() => this.office.renew(req.officeCaller!, id, body));
  }
  @Post(":id/callback")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  callback(@Param("id") id: string, @Body() body: { token?: unknown }) {
    return this.invoke(() => this.office.callback(id, body?.token));
  }
}
