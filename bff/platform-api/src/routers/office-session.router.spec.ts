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
import { createHmac, randomBytes } from "node:crypto";
import {
  OfficeError,
  OfficeSessionService,
  type OfficeSession,
  type OfficeSessionInput,
  type OfficeStore,
} from "@vxture/service-office";
import { expect, it, vi } from "vitest";
import { OfficeSessionRouter } from "./office-session.router";
import { OfficeSessionGuard } from "../authn/office-session.guard";
import { S2sTokenVerifier } from "../authn/s2s-token-verifier.service";

// ============================================================================
// Router admission and retired route boundaries.
// ============================================================================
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

// ============================================================================
// Real HTTP parsing and domain verification of native Document Server callbacks.
// ============================================================================
it("HTTP verifies native double signatures before durable delivery and ACKs only confirmed saves", async () => {
  const secret = randomBytes(48).toString("base64url"),
    now = Date.now(),
    seconds = Math.floor(now / 1000),
    rows = new Map<string, OfficeSession>(),
    deliver = vi.fn().mockResolvedValue(undefined);
  const store: OfficeStore = {
    async productBinding() {
      return {
        productId: "42345678-1234-4234-8234-123456789abc",
        origins: ["https://product.fixture.invalid"],
      };
    },
    async insert(row) {
      rows.set(row.id, structuredClone(row));
    },
    async read(id) {
      return rows.get(id) ?? null;
    },
    async append(id, event) {
      rows.get(id)!.callbackEvents.push(event);
    },
  };
  const office = new OfficeSessionService(store, {
    enabled: true,
    documentServerOrigin: "https://office.fixture.invalid",
    callbackBase: "https://office.fixture.invalid",
    jwtSecret: secret,
    trustedFileSources: "[]",
    saveTransport: { deliver },
    now: () => now,
  });
  const sign = (value: Record<string, unknown>, key = secret) => {
    const header = Buffer.from(
        JSON.stringify({ alg: "HS256", typ: "JWT" }),
      ).toString("base64url"),
      payload = Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${header}.${payload}.${createHmac("sha256", key).update(`${header}.${payload}`).digest("base64url")}`;
  };
  const native = (payload: Record<string, unknown>, issued = seconds) => ({
    header: `Bearer ${sign({ payload, operation: "callback", iat: issued, exp: issued + 300 })}`,
    body: {
      ...payload,
      token: sign({
        ...payload,
        operation: "callback",
        iat: issued,
        exp: issued + 300,
      }),
    },
  });
  @Module({
    controllers: [OfficeSessionRouter],
    providers: [
      OfficeSessionGuard,
      { provide: OfficeSessionService, useValue: office },
      {
        provide: S2sTokenVerifier,
        useValue: {
          verify: vi.fn().mockResolvedValue({
            aud: "office",
            scope: "tool:office",
            mode: "obo",
            act: { sub: "jadera" },
            client_id: "jadera",
            release_channel: "stable",
            sub: "usr_12345678-1234-4234-8234-123456789abc",
            tenant_id: "22345678-1234-4234-8234-123456789abc",
            workspace_id: "32345678-1234-4234-8234-123456789abc",
            exp: seconds + 300,
          }),
        },
      },
    ],
  })
  class NativeCallbackModule {}
  const app = await NestFactory.create(NativeCallbackModule, { logger: false });
  try {
    await app.listen(0, "127.0.0.1");
    const base = `${await app.getUrl()}/platform/office/sessions`,
      input: OfficeSessionInput = {
        resourceId: "native-http-sample",
        version: "1",
        title: "Sample.docx",
        fileType: "docx",
        mode: "edit",
        downloadUrl: "https://product.fixture.invalid/download?ticket=fixture",
        saveCallbackUrl: "https://product.fixture.invalid/save?ticket=fixture",
      };
    const created = await fetch(base, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer product-obo",
      },
      body: JSON.stringify(input),
    });
    expect(created.status).toBe(200);
    const config = (await created.json()) as { sessionId: string },
      row = rows.get(config.sessionId)!;
    const callback = (body: unknown, header?: string) =>
      fetch(`${base}/${row.id}/callback`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(header === undefined ? {} : { authorization: header }),
        },
        body: JSON.stringify(body),
      });
    const notice = {
        key: row.documentKey,
        status: 1,
        users: ["fixture-user"],
        actions: [{ type: 1, userid: "fixture-user" }],
      },
      signedNotice = native(notice);
    signedNotice.header = `Bearer ${sign({
      payload: notice,
      operation: "callback",
      iat: seconds - 2,
      exp: seconds + 200,
    })}`;
    expect(signedNotice.header.slice(7)).not.toBe(signedNotice.body.token);
    const admitted = await callback(signedNotice.body, signedNotice.header);
    expect(admitted.status).toBe(200);
    expect(await admitted.json()).toEqual({ error: 0 });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(row.callbackEvents).toHaveLength(1);

    // Reissued native JWTs must not create a second receipt for one business event.
    const reissued = native(notice, seconds - 1);
    expect((await callback(reissued.body, reissued.header)).status).toBe(200);
    expect((await callback(reissued.body)).status).toBe(200);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(row.callbackEvents).toHaveLength(1);
    for (const [body, header] of [
      [{ ...signedNotice.body, users: ["tampered-user"] }, signedNotice.header],
      [{ ...signedNotice.body, token: "invalid" }, signedNotice.header],
      [signedNotice.body, "Bearer invalid"],
      [
        signedNotice.body,
        `Bearer ${sign({ payload: notice, operation: "download", iat: seconds, exp: seconds + 300 })}`,
      ],
      [
        signedNotice.body,
        `Bearer ${sign({ payload: notice, operation: "callback", iat: seconds - 600, exp: seconds - 1 })}`,
      ],
      [{ ...signedNotice.body, unsigned: true }, signedNotice.header],
      [
        {
          ...notice,
          token: sign({
            ...notice,
            operation: "download",
            iat: seconds,
            exp: seconds + 300,
          }),
        },
        undefined,
      ],
    ] as const) {
      expect((await callback(body, header)).status).toBe(401);
    }
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(row.callbackEvents).toHaveLength(1);

    const checkpoint = native({
      key: row.documentKey,
      status: 6,
      url: "https://office.fixture.invalid/cache/checkpoint.docx",
      forcesavetype: 2,
      lastsave: seconds,
    });
    deliver.mockRejectedValueOnce(
      new OfficeError(503, "office_product_save_unconfirmed"),
    );
    const failed = await callback(checkpoint.body, checkpoint.header);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({
      code: "office_product_save_unconfirmed",
      retryable: true,
    });
    expect(row.callbackEvents).toHaveLength(1);
    expect((await callback(checkpoint.body, checkpoint.header)).status).toBe(
      200,
    );
    expect(row.callbackEvents).toHaveLength(2);
    expect(row.callbackEvents[1]).toMatchObject({ status: 6, saveUrl: null });
    const final = native({
      key: row.documentKey,
      status: 2,
      url: "https://office.fixture.invalid/cache/final.docx",
      lastsave: seconds + 1,
    });
    expect((await callback(final.body, final.header)).status).toBe(200);
    expect(row.callbackEvents).toHaveLength(3);
    expect(row.callbackEvents[2]).toMatchObject({ status: 2, saveUrl: null });
  } finally {
    await app.close();
  }
});
