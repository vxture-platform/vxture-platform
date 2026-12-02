/**
 * Resource route accepts no caller-supplied identity or workspace overrides.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { describe, expect, it, vi } from "vitest";
import { PlatformWorkspaceResourcesRouter } from "./platform-workspace-resources.router";
import type { WorkspaceResourceRequest } from "../authn/workspace-resources.guard";
import type { WorkspaceResourcesService } from "../platform/workspace-resources.service";
describe("workspace resource route", () => {
  it.each(["workspace_id", "org_id", "sub", "product", "user_id", "cursor"])(
    "rejects query parameter %s",
    (key) => {
      const read = vi.fn();
      const router = new PlatformWorkspaceResourcesRouter({
        read,
      } as unknown as WorkspaceResourcesService);
      expect(() =>
        router.read({} as WorkspaceResourceRequest, { [key]: "other" }),
      ).toThrow("workspace_resources_query_not_allowed");
      expect(read).not.toHaveBeenCalled();
    },
  );
  it("rejects a missing verified binding", () => {
    const router = new PlatformWorkspaceResourcesRouter(
      {} as WorkspaceResourcesService,
    );
    expect(() => router.read({} as WorkspaceResourceRequest, {})).toThrow(
      "workspace_resource_token_invalid",
    );
  });
});
