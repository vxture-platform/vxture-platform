/**
 * Reject tickets without an exact customer OBO binding.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@nestjs/common";
import { WorkspaceResourcesGuard } from "./workspace-resources.guard";
import type { S2sTokenVerifier } from "./s2s-token-verifier.service";
const id = "11111111-1111-4111-8111-111111111111";
const claims = () => ({
  aud: "vxture",
  mode: "obo",
  scope: "tool:vxture",
  sub: `usr_${id}`,
  tenant_id: id,
  workspace_id: id,
  org_id: null,
  client_id: "jadera",
  release_channel: "stable",
  act: { sub: "jadera" },
  exp: Date.now() / 1000 + 60,
});
function run(over: Record<string, unknown> = {}, header = "Bearer token") {
  const req = { header: vi.fn(() => header) };
  const verifier = { verify: vi.fn(async () => ({ ...claims(), ...over })) };
  const guard = new WorkspaceResourcesGuard(
    verifier as unknown as S2sTokenVerifier,
  );
  return {
    req,
    verifier,
    result: guard.canActivate({
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext),
  };
}
describe("workspace resource OBO guard", () => {
  it("binds a verified personal-tenant user without requiring org_id", async () => {
    const { result, req } = run();
    await expect(result).resolves.toBe(true);
    expect(req).toHaveProperty("resourceCaller.userId", id);
  });
  it.each([
    { mode: "service" },
    { scope: "provisioning:read" },
    { aud: "atlas" },
    { sub: `opr_${id}` },
    { sub: id },
    { delegated: true },
    { delegated: "false" },
    { realm: "workforce" },
    { tenant_id: null },
    { workspace_id: "bad" },
    { org_id: "different" },
    { client_id: undefined },
    { release_channel: undefined },
    { exp: undefined },
    { exp: 0 },
    { exp: Number.POSITIVE_INFINITY },
  ])("rejects incompatible claims %j", async (over) => {
    await expect(run(over).result).rejects.toThrow(
      "workspace_resource_token_invalid",
    );
  });
  it("never falls back to a shared header", async () => {
    const { result, verifier } = run({}, "");
    await expect(result).rejects.toThrow();
    expect(verifier.verify).not.toHaveBeenCalled();
  });
});
