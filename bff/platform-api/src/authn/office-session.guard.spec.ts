/**
 * Office consumer token-plane isolation tests.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { it, expect, vi } from "vitest";
import type { ExecutionContext } from "@nestjs/common";
import { OfficeSessionGuard } from "./office-session.guard";
import type { S2sTokenVerifier } from "./s2s-token-verifier.service";
const claims = {
  aud: "office",
  scope: "tool:office",
  mode: "obo",
  sub: "usr_12345678-1234-4234-8234-123456789abc",
  tenant_id: "22345678-1234-4234-8234-123456789abc",
  workspace_id: "32345678-1234-4234-8234-123456789abc",
  act: { sub: "jadera" },
  client_id: "jadera-client",
  release_channel: "stable",
  exp: Date.now() / 1000 + 60,
};
function fixture(value: unknown) {
  const req = { header: () => "Bearer fixture", officeCaller: undefined };
  return {
    req,
    guard: new OfficeSessionGuard({
      verify: vi.fn().mockResolvedValue(value),
    } as unknown as S2sTokenVerifier),
    context: {
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext,
  };
}
it("binds Office customer OBO only", async () => {
  const f = fixture(claims);
  expect(await f.guard.canActivate(f.context)).toBe(true);
  expect(f.req.officeCaller).toMatchObject({
    productCode: "jadera",
    releaseChannel: "stable",
  });
});
for (const patch of [
  { aud: "vxture" },
  { scope: "mgmt:office" },
  { mode: "service" },
  { realm: "workforce" },
  { delegated: true },
  { sub: "opr_123" },
  { exp: 0 },
  { client_id: null },
  { release_channel: "other" },
  { workspace_id: "other" },
  { act: { sub: "" } },
])
  it("rejects wrong ticket plane or scope", async () => {
    const f = fixture({ ...claims, ...patch });
    await expect(f.guard.canActivate(f.context)).rejects.toThrow(
      "office_token_invalid",
    );
    expect(f.req.officeCaller).toBeUndefined();
  });
