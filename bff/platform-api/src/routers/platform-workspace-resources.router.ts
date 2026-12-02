/**
 * Expose user-authorized workspace totals to product backends.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category router
 * @author AI-Generated
 * @date 2026-12-01
 */
import {
  BadRequestException,
  Controller,
  Get,
  Header,
  Inject,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import {
  WorkspaceResourcesGuard,
  type WorkspaceResourceRequest,
} from "../authn/workspace-resources.guard";
import { WorkspaceResourcesService } from "../platform/workspace-resources.service";

@Controller("platform/workspace-resources")
@UseGuards(WorkspaceResourcesGuard)
export class PlatformWorkspaceResourcesRouter {
  constructor(
    @Inject(WorkspaceResourcesService)
    private readonly resources: WorkspaceResourcesService,
  ) {}

  /** Read the ticket's workspace; no identity or filtering overrides are accepted. */
  @Get()
  @Header("Cache-Control", "private, no-store")
  read(
    @Req() req: WorkspaceResourceRequest,
    @Query() query: Record<string, unknown>,
  ) {
    if (Object.keys(query).length)
      throw new BadRequestException("workspace_resources_query_not_allowed");
    if (!req.resourceCaller)
      throw new UnauthorizedException("workspace_resource_token_invalid");
    return this.resources.read(req.resourceCaller);
  }
}
