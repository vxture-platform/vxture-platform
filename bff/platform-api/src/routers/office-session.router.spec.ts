/**
 * Verify customer admission, native signature transport and retired route removal.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-09
 */
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { OfficeError, OfficeSessionService } from "@vxture/service-office";
import { expect, it, vi } from "vitest";
import { OfficeSessionRouter } from "./office-session.router";
import { OfficeSessionGuard } from "../authn/office-session.guard";
import { S2sTokenVerifier } from "../authn/s2s-token-verifier.service";

it("HTTP requires product OBO for creation and passes native header plus body to callback verification", async () => {
  const office = {
    create: vi.fn().mockResolvedValue({ sessionId: "session" }),
    callback: vi.fn().mockResolvedValue({ error: 0 }),
  };
  const claims = {
    aud: "office",
    scope: "tool:office",
    mode: "obo",
    act: { sub: "jadera" },
    client_id: "jadera",
    release_channel: "stable",
    sub: "usr_12345678-1234-4234-8234-123456789abc",
    tenant_id: "22345678-1234-4234-8234-123456789abc",
    workspace_id: "32345678-1234-4234-8234-123456789abc",
    exp: Date.now() / 1000 + 300,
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
    const base = await app.getUrl(),
      path = `${base}/platform/office/sessions`;
    expect(
      (
        await fetch(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(path, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer customer-obo",
          },
          body: "{}",
        })
      ).status,
    ).toBe(200);
    const body = { key: "native-key", status: 2 };
    expect(
      (
        await fetch(`${path}/session/callback`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer native-jwt",
          },
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(200);
    expect(office.callback).toHaveBeenCalledWith(
      "session",
      "Bearer native-jwt",
      body,
    );
    office.callback.mockRejectedValueOnce(
      new OfficeError(503, "office_product_save_unconfirmed"),
    );
    expect(
      (
        await fetch(`${path}/session/callback`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(503);
    expect((await fetch(`${path}/session`)).status).toBe(404);
    expect(
      (await fetch(`${path}/session/renew`, { method: "POST" })).status,
    ).toBe(404);
  } finally {
    await app.close();
  }
});
