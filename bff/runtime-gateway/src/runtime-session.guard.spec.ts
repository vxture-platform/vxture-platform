/**
 * rpsid namespace, revocation and explicit session-only ingress tests.
 * @package @vxture/bff-runtime-gateway
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { it, expect, vi } from "vitest";
import type { ExecutionContext } from "@nestjs/common";
import type { VxConfigService } from "@vxture/core-config";
import type Redis from "ioredis";
import { RuntimeSessionGuard } from "./runtime-session.guard";
const desktopToken = `header.${Buffer.from(JSON.stringify({ aud: "ruyin-desktop", sid: "central", active_org: "org", active_workspace: "workspace" })).toString("base64url")}.signature`;
function fixture(
  headers: Record<string, string> = {
    "x-vxture-session": "fixture-session-1234567890",
  },
) {
  const get = vi
      .fn()
      .mockResolvedValueOnce(
        JSON.stringify({
          sid: "central",
          accessToken: desktopToken,
          desktopScope: { tenantId: "org", workspaceId: "workspace" },
        }),
      )
      .mockResolvedValueOnce(null),
    req = {
      header: (key: string) => headers[key],
      runtimeSubjectToken: undefined,
    };
  return {
    get,
    req,
    guard: new RuntimeSessionGuard(
      { get } as unknown as Redis,
      {
        platform: { RUNTIME_GATEWAY_ENABLED: true },
        redis: { REDIS_KEY_PREFIX: "fixture:" },
      } as VxConfigService,
    ),
    context: {
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext,
  };
}
// ============================================================================
// Behavioral verification
// ============================================================================

it("reads only desktop server token and revocation fence", async () => {
  const f = fixture();
  expect(await f.guard.canActivate(f.context)).toBe(true);
  expect(f.get.mock.calls).toEqual([
    ["fixture:rp:ruyin-desktop:sess:fixture-session-1234567890"],
    ["fixture:rp:ruyin-desktop:revoked:central"],
  ]);
  expect(f.req.runtimeSubjectToken).toBe(desktopToken);
});
for (const headers of [
  { authorization: "Bearer product-token" },
  { "x-vxture-delegation": "unattended" },
  { "x-vxture-session": "short" },
  {},
])
  it("rejects bearer, unattended and malformed ingress", async () => {
    const f = fixture(headers);
    await expect(f.guard.canActivate(f.context)).rejects.toThrow();
    expect(f.get).not.toHaveBeenCalled();
  });
it("rejects revoked session and does not confuse store outage with invalid user", async () => {
  const f = fixture();
  f.get
    .mockReset()
    .mockResolvedValueOnce(
      JSON.stringify({ sid: "central", accessToken: "server-token" }),
    )
    .mockResolvedValueOnce("revoked");
  await expect(f.guard.canActivate(f.context)).rejects.toMatchObject({
    status: 401,
  });
  const outage = fixture();
  outage.get.mockReset().mockRejectedValue(new Error("redis unavailable"));
  await expect(outage.guard.canActivate(outage.context)).rejects.toMatchObject({
    status: 503,
  });
});

it.each([
  {},
  { tenantId: "foreign", workspaceId: "workspace" },
  { tenantId: "org", workspaceId: "foreign" },
])("rejects unbound or changed desktop scope %j", async (desktopScope) => {
  const f = fixture();
  f.get
    .mockReset()
    .mockResolvedValueOnce(
      JSON.stringify({
        sid: "central",
        accessToken: desktopToken,
        desktopScope,
      }),
    )
    .mockResolvedValueOnce(null);
  await expect(f.guard.canActivate(f.context)).rejects.toMatchObject({
    status: 401,
  });
  expect(f.req.runtimeSubjectToken).toBeUndefined();
});
