/**
 * Atomic session status against real Redis, including expiry and logout races.
 * @package @vxture/bff-auth
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-10-21
 */
import "reflect-metadata";
import Redis from "ioredis";
import { Module, type INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { VxConfigService } from "@vxture/core-config";
import type { AddressInfo } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RedisService } from "./redis.service";
import { OidcService } from "../oidc/oidc.service";
import { OidcRouter } from "../routers/oidc.router";

// ── Isolated synthetic sessions; no production identifiers or data ──

const run = process.env.AUTH_ITEST === "1" && !!process.env.REDIS_ITEST_URL;
describe.runIf(run)("central session status (live Redis)", () => {
  const prefix = `vxtest-status-${randomUUID()}:`;
  const url = process.env.REDIS_ITEST_URL ?? "";
  const service = new RedisService({
    redis: { REDIS_URL: url, REDIS_KEY_PREFIX: prefix },
  } as unknown as ConstructorParameters<typeof RedisService>[0]);
  const raw = new Redis(url);
  const durable = new Map<string, { realm: string; userId: string }>();
  const config = {
    auth: { OIDC_ISSUER: "", OIDC_INTERACTIVE_LOGIN_TTL: 1200 },
    platform: { LOGIN_UI_BASE_URL: "" },
  };
  const redirectUri = "https://product.invalid/auth/callback";
  const authorizationClient = (clientId: string) => ({
    clientId,
    realm: "customer",
    tokenEndpointAuthMethod: "client_secret_basic",
    allowedScopes: ["openid", "profile", "email", "phone"],
    redirectUris: [redirectUri],
    accessTokenTtl: 900,
  });
  const oidc = Object.create(OidcService.prototype) as OidcService;
  Object.assign(oidc, {
    config,
    redis: service,
    keys: { isReady: () => true },
    durableSession: {
      get: async (sid: string) => durable.get(sid) ?? null,
      isRevoked: async () => false,
      bindClient: async () => {},
    },
    customerMfa: { enabled: async () => false },
    resolveActiveOrg: async () => null,
    rememberActiveWorkspace: async () => {},
    requireTokenSession: async () => {},
    issueAccessAndId: async () => ({
      accessToken: "fixture-access",
      idToken: "fixture-id",
    }),
    token: { issueRefreshToken: async () => "fixture-refresh" },
    clients: {
      findEnabledByClientId: async (clientId: string) =>
        authorizationClient(clientId),
      authenticateClient: async (clientId: string, secret: string) =>
        secret === "synthetic-secret" ? authorizationClient(clientId) : null,
    },
  });
  @Module({
    controllers: [OidcRouter],
    providers: [
      { provide: OidcService, useValue: oidc },
      { provide: VxConfigService, useValue: config },
    ],
  })
  class LiveStatusModule {}
  let app: INestApplication;
  let base: string;
  const key = (sid: string) => `${prefix}sess:${sid}`;
  const current = async () => Number((await raw.time())[0]);
  const seed = async (
    overrides: {
      realm?: string;
      absExpiresAt?: number;
      ttl?: number;
      client?: string;
    } = {},
  ) => {
    const sid = randomUUID();
    const now = await current();
    await service.createOidcSession(
      sid,
      {
        sub: "usr_synthetic-user",
        realm: overrides.realm ?? "customer",
        authMethod: "password",
        createdAt: now - 60,
        lastActiveAt: now - 60,
        absExpiresAt: overrides.absExpiresAt ?? now + 3600,
      },
      overrides.ttl ?? 3600,
    );
    durable.set(sid, {
      realm: overrides.realm ?? "customer",
      userId: "synthetic-user",
    });
    await service.addOidcSessionClient(sid, overrides.client ?? "yucer");
    return sid;
  };
  const check = (
    sid: string,
    active = false,
    client = "yucer",
    realm = "customer",
  ) => service.checkOidcSessionStatus(sid, client, realm, active);

  beforeAll(async () => {
    await service.onModuleInit();
    app = await NestFactory.create(LiveStatusModule, { logger: false });
    await app.listen(0, "127.0.0.1");
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    config.auth.OIDC_ISSUER = base;
    config.platform.LOGIN_UI_BASE_URL = base;
  });
  afterAll(async () => {
    await app?.close();
    const keys = await raw.keys(`${prefix}*`);
    if (keys.length) await raw.del(...keys);
    await service.onModuleDestroy();
    await raw.quit();
  });

  // ── Prepared interactive authorization and the separate code window ──

  const authorization = `Basic ${Buffer.from("yucer:synthetic-secret").toString("base64")}`;
  const verifier = "v".repeat(43);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  function prepare(
    overrides: Record<string, string> = {},
    credentials = authorization,
  ) {
    return fetch(base + "/oidc/authorize/prepare", {
      method: "POST",
      headers: {
        authorization: credentials,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: "yucer",
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "openid",
        state: "rp-state",
        nonce: "rp-nonce",
        code_challenge_method: "S256",
        code_challenge: challenge,
        ui_locales: "en-US",
        ...overrides,
      }),
    });
  }

  it("uses the current policy on each request and preserves an in-flight Auth deadline", async () => {
    const first = await prepare();
    expect(first.status).toBe(201);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const initial = (await first.json()) as Awaited<
      ReturnType<OidcService["prepareAuthorization"]>
    >;
    const browser = new URL(initial.authorization_url);
    const id = browser.searchParams.get("request_id");
    const originalKey = `${prefix}oidc:authorize:yucer:${id}`;
    const saved = JSON.parse((await raw.get(originalKey))!);
    expect(initial.callback_ttl_seconds).toBe(1500);
    expect(browser.searchParams.has("state")).toBe(false);

    config.auth.OIDC_INTERACTIVE_LOGIN_TTL = 1800;
    try {
      const updated = (await (await prepare()).json()) as Awaited<
        ReturnType<OidcService["prepareAuthorization"]>
      >;
      expect(updated.callback_ttl_seconds).toBe(2100);
      expect(JSON.parse((await raw.get(originalKey))!).deadline).toBe(
        saved.deadline,
      );
      const other = new URL(browser);
      other.searchParams.set("client_id", "other");
      expect((await fetch(other, { redirect: "manual" })).status).toBe(400);
      const altered = new URL(browser);
      altered.searchParams.set("redirect_uri", "https://other.invalid/");
      expect((await fetch(altered, { redirect: "manual" })).status).toBe(400);

      const response = await fetch(browser, { redirect: "manual" });
      expect(response.status).toBe(302);
      const login = new URL(response.headers.get("location")!);
      const loginChallenge = login.searchParams.get("login_challenge")!;
      const context = await service.oidcLoginContext(loginChallenge);
      expect(context?.payload.loginDeadlineMs).toBe(saved.deadline);
      expect(context?.expiresInMs).toBeLessThanOrEqual(1_200_000);
      expect((await fetch(browser, { redirect: "manual" })).status).toBe(400);

      const sid = await seed();
      const clock = vi.spyOn(Date, "now").mockReturnValue(saved.deadline - 1);
      try {
        const callback = await oidc.resumeWithExistingSession(loginChallenge, {
          tenant: sid,
          operator: undefined,
        });
        const code = new URL(callback!).searchParams.get("code")!;
        clock.mockReturnValue(saved.deadline + 1_000);
        const token = () =>
          fetch(base + "/oidc/token", {
            method: "POST",
            headers: {
              authorization,
              "content-type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              code,
              code_verifier: verifier,
              redirect_uri: redirectUri,
            }),
          });
        expect((await token()).status).toBe(200);
        expect((await token()).status).toBe(400);
      } finally {
        clock.mockRestore();
      }
    } finally {
      config.auth.OIDC_INTERACTIVE_LOGIN_TTL = 1200;
    }
  });

  it("rejects expired, unregistered, or unauthenticated authorization starts", async () => {
    expect(
      (
        await prepare(
          {},
          "Basic " + Buffer.from("yucer:wrong").toString("base64"),
        )
      ).status,
    ).toBe(401);
    expect(
      (await prepare({ redirect_uri: "https://other.invalid/" })).status,
    ).toBe(400);
    const started = (await (await prepare()).json()) as Awaited<
      ReturnType<OidcService["prepareAuthorization"]>
    >;
    const id = new URL(started.authorization_url).searchParams.get(
      "request_id",
    );
    await raw.pexpireat(`${prefix}oidc:authorize:yucer:${id}`, Date.now() - 1);
    expect(
      (await fetch(started.authorization_url, { redirect: "manual" })).status,
    ).toBe(400);
  });

  // ── Client/realm binding and deadline semantics ──

  it("returns no identity and a server deadline within five minutes", async () => {
    const sid = await seed();
    const before = await current();
    const result = await check(sid);
    expect(result).toEqual({ valid: true, next_check_at: expect.any(Number) });
    if (!result.valid) throw new Error("Expected live session");
    expect(result.next_check_at).toBeGreaterThan(before);
    expect(result.next_check_at).toBeLessThanOrEqual((await current()) + 300);
  });

  it("rejects another client, cross-realm use and missing binding without writing activity", async () => {
    const sid = await seed();
    const before = await raw.hgetall(key(sid));
    expect(await check(sid, true, "another")).toEqual({ valid: false });
    expect(await check(sid, true, "yucer", "workforce")).toEqual({
      valid: false,
    });
    await raw.del(`${key(sid)}:clients`);
    expect(await check(sid, true)).toEqual({ valid: false });
    expect(await raw.hgetall(key(sid))).toEqual(before);
  });

  it("supports a bound workforce client without customer-context maps", async () => {
    const sid = await seed({ realm: "workforce", client: "admin" });
    expect((await check(sid, false, "admin", "workforce")).valid).toBe(true);
    expect(await raw.exists(`${key(sid)}:org`)).toBe(0);
  });

  it("caps the deadline at absolute expiry or the shorter existing TTL", async () => {
    const expiry = (await current()) + 50;
    const absolute = await seed({ absExpiresAt: expiry });
    expect(await check(absolute)).toEqual({
      valid: true,
      next_check_at: expiry,
    });
    const short = await seed({ ttl: 20 });
    const result = await check(short);
    if (!result.valid) throw new Error("Expected live session");
    expect(result.next_check_at).toBeLessThanOrEqual((await current()) + 20);
  });

  it("leaves both activity and TTL unchanged on background reads", async () => {
    const sid = await seed();
    const before = await raw.hgetall(key(sid));
    const expires = await raw.pexpiretime(key(sid));
    await check(sid, false);
    expect(await raw.hgetall(key(sid))).toEqual(before);
    expect(await raw.pexpiretime(key(sid))).toBe(expires);
  });

  it("records activity monotonically without extending either expiry", async () => {
    const sid = await seed();
    const absolute = await raw.hget(key(sid), "absExpiresAt");
    const expires = await raw.pexpiretime(key(sid));
    const before = await current();
    await check(sid, true);
    expect(
      Number(await raw.hget(key(sid), "lastActiveAt")),
    ).toBeGreaterThanOrEqual(before);
    expect(await raw.pexpiretime(key(sid))).toBe(expires);
    expect(await raw.hget(key(sid), "absExpiresAt")).toBe(absolute);
    await raw.hset(key(sid), "lastActiveAt", before + 10);
    await check(sid, true);
    expect(Number(await raw.hget(key(sid), "lastActiveAt"))).toBe(before + 10);
  });

  // ── Expiry, corruption and concurrent logout ──

  it("does not resurrect unknown, revoked, physically expired or absolutely expired sessions", async () => {
    expect(await check(randomUUID(), true)).toEqual({ valid: false });
    const revoked = await seed();
    await service.deleteOidcSession(revoked);
    expect(await check(revoked, true)).toEqual({ valid: false });
    expect(await raw.exists(key(revoked))).toBe(0);
    const expired = await seed();
    await raw.pexpireat(key(expired), Date.now() - 1000);
    expect(await check(expired, true)).toEqual({ valid: false });
    const absolute = await seed({ absExpiresAt: (await current()) - 1 });
    const before = await raw.hget(key(absolute), "lastActiveAt");
    expect(await check(absolute, true)).toEqual({ valid: false });
    expect(await raw.hget(key(absolute), "lastActiveAt")).toBe(before);
  });

  it.each(["absExpiresAt", "lastActiveAt", "sub", "realm", "ttl"])(
    "reports corrupt %s as unavailable, not ended",
    async (field) => {
      const sid = await seed();
      if (field === "ttl") await raw.persist(key(sid));
      else if (field === "sub") await raw.hdel(key(sid), field);
      else await raw.hset(key(sid), field, "corrupt");
      await expect(check(sid, true)).rejects.toMatchObject({ status: 503 });
    },
  );

  it("cannot recreate a session when activity checks race logout", async () => {
    const sid = await seed();
    await Promise.all([
      ...Array.from({ length: 15 }, () => check(sid, true)),
      service.deleteOidcSession(sid),
      ...Array.from({ length: 15 }, () => check(sid, true)),
    ]);
    expect(await raw.exists(key(sid))).toBe(0);
    expect(await check(sid, true)).toEqual({ valid: false });
  });

  it("does not infer central-session death from refresh-chain failure", async () => {
    const sid = await seed();
    // No refresh token is required or consulted by the central-session query.
    expect((await check(sid)).valid).toBe(true);
  });

  it("reports a disconnected store as unavailable instead of valid:false", async () => {
    const disconnected = new RedisService({
      redis: { REDIS_URL: url, REDIS_KEY_PREFIX: prefix },
    } as unknown as ConstructorParameters<typeof RedisService>[0]);
    await disconnected.onModuleInit();
    await disconnected.onModuleDestroy();
    await expect(
      disconnected.checkOidcSessionStatus(
        randomUUID(),
        "yucer",
        "customer",
        false,
      ),
    ).rejects.toMatchObject({ status: 503 });
  });

  it("serves the existing product request shape through real HTTP and Redis", async () => {
    const sid = await seed();
    const expires = await raw.pexpiretime(key(sid));
    const query = (client: string) =>
      fetch(`${base}/oidc/session/status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Basic ${Buffer.from(`${client}:synthetic-secret`).toString("base64")}`,
        },
        body: JSON.stringify({ sid, active: true }),
      });
    const first = await query("yucer");
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      valid: true,
      next_check_at: expect.any(Number),
    });
    expect(await raw.pexpiretime(key(sid))).toBe(expires);
    expect(await (await query("other-product")).json()).toEqual({
      valid: false,
    });
    await service.deleteOidcSession(sid);
    expect(await (await query("yucer")).json()).toEqual({ valid: false });
    expect(await raw.exists(key(sid))).toBe(0);
  });
});
