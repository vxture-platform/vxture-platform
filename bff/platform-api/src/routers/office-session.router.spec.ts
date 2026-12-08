/**
 * Office routing preserves signed callback boundary and explicit errors.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { it, expect, vi } from "vitest";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { OfficeError, OfficeSessionService } from "@vxture/service-office";
import { OfficeSessionRouter } from "./office-session.router";
import { OfficeSessionGuard } from "../authn/office-session.guard";
import { S2sTokenVerifier } from "../authn/s2s-token-verifier.service";
it("passes only the signed callback token, never unsigned override fields", async () => {
  const callback = vi.fn().mockResolvedValue({ error: 0 }),
    router = new OfficeSessionRouter({
      callback,
    } as unknown as OfficeSessionService);
  expect(await router.callback("id", { token: "signed" })).toEqual({
    error: 0,
  });
  expect(callback).toHaveBeenCalledWith("id", "signed");
});

// ============================================================================
// Actual HTTP routing checks guards, status codes and signed-callback boundary.
// ============================================================================
it("HTTP refuses missing auth and maps scoped create/callback failures", async () => {
  const office = {
    create: vi.fn().mockResolvedValue({ sessionId: "fixture" }),
    renew: vi
      .fn()
      .mockResolvedValue({ sessionId: "fixture", leaseExpiresAt: "bounded" }),
    read: vi.fn().mockResolvedValue({ events: [] }),
    callback: vi
      .fn()
      .mockRejectedValue(new OfficeError(401, "office_callback_invalid")),
  };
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
  @Module({
    controllers: [OfficeSessionRouter],
    providers: [
      OfficeSessionGuard,
      { provide: OfficeSessionService, useValue: office },
      {
        provide: S2sTokenVerifier,
        useValue: { verify: vi.fn().mockResolvedValue(claims) },
      },
    ],
  })
  class FixtureModule {}
  const app = await NestFactory.create(FixtureModule, { logger: false });
  try {
    await app.listen(0, "127.0.0.1");
    const base = await app.getUrl();
    expect(
      (
        await fetch(`${base}/platform/office/sessions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(401);
    expect(office.create).not.toHaveBeenCalled();
    expect(
      (
        await fetch(`${base}/platform/office/sessions/fixture/renew`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(401);
    expect(office.renew).not.toHaveBeenCalled();
    expect(
      (
        await fetch(`${base}/platform/office/sessions/fixture/renew`, {
          method: "POST",
          headers: {
            authorization: "Bearer fixture",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            resourceId: "doc",
            version: "v1",
            aclRevision: "acl1",
          }),
        })
      ).status,
    ).toBe(200);
    expect(office.renew.mock.calls[0]?.[0]).toMatchObject({
      productCode: "jadera",
      clientId: "jadera-client",
    });
    const response = await fetch(`${base}/platform/office/sessions`, {
      method: "POST",
      headers: {
        authorization: "Bearer fixture",
        "content-type": "application/json",
      },
      body: JSON.stringify({ resourceId: "doc", version: "v1" }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(office.create.mock.calls[0]?.[0]).toMatchObject({
      productCode: "jadera",
      userId: "12345678-1234-4234-8234-123456789abc",
    });
    const callback = await fetch(
      `${base}/platform/office/sessions/fixture/callback`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: "forged",
          key: "unsigned-key",
          url: "https://evil.test/file",
        }),
      },
    );
    expect(callback.status).toBe(401);
    expect(office.callback).toHaveBeenCalledWith("fixture", "forged");
  } finally {
    await app.close();
  }
}, 60000);
it("maps domain errors without leaking database or provider details", async () => {
  const callback = vi
      .fn()
      .mockRejectedValue(new OfficeError(401, "office_callback_invalid")),
    router = new OfficeSessionRouter({
      callback,
    } as unknown as OfficeSessionService);
  await expect(router.callback("id", {})).rejects.toMatchObject({
    status: 401,
  });
  callback.mockRejectedValue(new Error("secret-bearing database details"));
  await expect(router.callback("id", {})).rejects.toMatchObject({
    message: "office_unavailable",
  });
});
