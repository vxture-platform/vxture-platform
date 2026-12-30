/**
 * native-context.http.spec.ts - Retired desktop entry and browser scope boundaries.
 * @package @vxture/bff-console
 * @layer Application
 * @category Test
 * @author AI-Generated
 * @date 2026-10-12
 */
import "reflect-metadata";
import { sessionTestEval } from "./rp-session-test-eval";
import {
  Controller,
  Get,
  Module,
  Req,
  type INestApplication,
} from "@nestjs/common";
import { APP_GUARD, NestFactory } from "@nestjs/core";
// ⚠️ 跨层引用: Use the real RP store and per-request verification pipeline.
import {
  RpAuthService,
  RpSessionStore,
  rpSessionCookieName,
  type OidcRpClient,
  type RpRedis,
  type RpSession,
} from "@vxture/core-oidc-rp";
import cookieParser from "cookie-parser";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Request } from "express";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { CapabilityGuard, SelfScope } from "../auth/capability";
import { ConsoleAuthService } from "../auth/auth.service";
import { SessionAggregator } from "../aggregators/session.aggregator";
import { AuthMiddleware } from "../middleware/auth.middleware";
import { TenantMiddleware } from "../middleware/tenant.middleware";
import { PermissionMiddleware } from "../middleware/permission.middleware";
import {
  RP_AUTH_SERVICE,
  RP_OIDC_CLIENT,
  RP_REDIS,
  RP_RUNTIME,
  RP_SESSION_STORE,
  type RpRuntime,
} from "../oidc/oidc-rp.tokens";
import type { RequestContext } from "../types/console.types";
import { OidcAuthRouter, consoleAuthReqKey } from "./oidc-auth.router";

// ============================================================================
// Real RP store, verified claims adapter, and HTTP middleware chain
// ============================================================================

const TENANT = "11111111-1111-4111-8111-111111111111";
const WORKSPACE = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const SECRET = "d".repeat(64);
const HANDLE = createHash("sha256").update(SECRET).digest("hex");
const PREFIX = "context-spec:";
const COOKIE = rpSessionCookieName(true, "console");
const values = new Map<string, string>();
const members = new Map<string, Set<string>>();
const redis = {
  eval: sessionTestEval(values, members),
  get: vi.fn(async (key: string) => values.get(key) ?? null),
  setex: vi.fn(async (key: string, _ttl: number, value: string) => {
    values.set(key, value);
    return "OK";
  }),
  getdel: vi.fn(async (key: string) => {
    const value = values.get(key) ?? null;
    values.delete(key);
    return value;
  }),
  del: vi.fn(async (...keys: string[]) => {
    keys.forEach((key) => {
      values.delete(key);
      members.delete(key);
    });
    return keys.length;
  }),
  sadd: vi.fn(async (key: string, ...ids: string[]) => {
    const set = members.get(key) ?? new Set<string>();
    ids.forEach((id) => set.add(id));
    members.set(key, set);
    return ids.length;
  }),
  srem: vi.fn(async (key: string, ...ids: string[]) => {
    ids.forEach((id) => members.get(key)?.delete(id));
    return ids.length;
  }),
  smembers: vi.fn(async (key: string) => [...(members.get(key) ?? [])]),
  expire: vi.fn(async () => 1),
} satisfies RpRedis & { getdel(key: string): Promise<string | null> };
const store = new RpSessionStore(redis, "console", PREFIX);
const rt: RpRuntime = {
  config: {
    clientId: "console",
    clientSecret: "",
    issuer: "https://accounts.spec.local",
    redirectUri: "https://console.spec.local/auth/callback",
    scopes: ["openid"],
    sessionTtlSec: 3600,
  },
  enabled: true,
  cookieSecure: true,
  keyPrefix: PREFIX,
  allowedReturnOrigins: ["https://console.spec.local"],
  defaultReturnTo: "https://console.spec.local/",
  postLogoutRedirectUri: "https://accounts.spec.local/logout",
};
const claims = (workspace = WORKSPACE): Record<string, unknown> => ({
  sub: "user",
  active_org: TENANT,
  active_workspace: workspace,
  roles: ["org:member", "workspace:member"],
});
let issued: Record<string, unknown>;
const tokens = {
  idToken: "id-token",
  accessToken: "new-access",
  refreshToken: "refresh-token",
  accessExpiresAt: Math.floor(Date.now() / 1000) + 3600,
};
const client = {
  buildAuthorizeUrl: vi.fn(
    (input: Parameters<OidcRpClient["buildAuthorizeUrl"]>[0]) => {
      const url = new URL("https://accounts.spec.local/oidc/authorize");
      url.searchParams.set("state", input.state);
      url.searchParams.set("nonce", input.nonce);
      url.searchParams.set("code_challenge", input.codeChallenge);
      if (input.loginDeadlineMs !== undefined)
        url.searchParams.set(
          "vxture_login_deadline",
          String(input.loginDeadlineMs),
        );
      if (input.prompt) url.searchParams.set("prompt", input.prompt);
      if (input.tenantHint)
        url.searchParams.set("tenant_hint", input.tenantHint);
      if (input.workspaceHint)
        url.searchParams.set("workspace_hint", input.workspaceHint);
      return url.toString();
    },
  ),
  exchangeCode: vi.fn(async () => tokens),
  verifyIdToken: vi.fn(async () => ({
    sub: "user",
    sid: "central",
    aud: "console",
    iss: rt.config.issuer,
    exp: tokens.accessExpiresAt,
  })),
  verifyAccessToken: vi.fn(async (token: string) =>
    token === "old-access" ? claims(OTHER) : issued,
  ),
  refresh: vi.fn(async () => tokens),
  verifyLogoutToken: vi.fn(async () => ({ sid: "central" })),
  buildEndSessionUrl: vi.fn(() => "https://accounts.spec.local/logout"),
} satisfies OidcRpClient;
const auth = new RpAuthService(store, client, 3600);
let accessible: boolean;
const getTenantContext = vi.fn(
  async (_user: string, tenantId: string, workspaceId?: string) =>
    accessible
      ? {
          id: tenantId,
          name: "Team",
          mode: "tenant",
          workspace: workspaceId ?? OTHER,
        }
      : {
          id: "platform:user",
          name: "Platform",
          mode: "platform",
          workspace: "PLATFORM",
        },
);
const capabilitiesFor = vi.fn(async () => ["tenant.quota.read"]);

@SelfScope()
@Controller("api/context")
class ContextEndpoint {
  @Get()
  read(@Req() req: Request & RequestContext) {
    return { tenant: req.tenant, capabilities: req.capabilities };
  }
}

@Module({
  controllers: [OidcAuthRouter, ContextEndpoint],
  providers: [
    { provide: RP_SESSION_STORE, useValue: store },
    { provide: RP_REDIS, useValue: redis },
    { provide: RP_RUNTIME, useValue: rt },
    { provide: RP_AUTH_SERVICE, useValue: auth },
    { provide: RP_OIDC_CLIENT, useValue: client },
    {
      provide: ConsoleAuthService,
      useValue: {
        getCurrentUser: async () => ({ id: "user", timezone: null }),
      },
    },
    {
      provide: SessionAggregator,
      useValue: { getTenantContext, capabilitiesFor },
    },
    AuthMiddleware,
    TenantMiddleware,
    PermissionMiddleware,
    { provide: APP_GUARD, useClass: CapabilityGuard },
  ],
})
class ContextSpecModule {}

let app: INestApplication;
let base: string;
const oldSession: RpSession = {
  sid: "central",
  sub: "user",
  idToken: "old-id",
  accessToken: "old-access",
  refreshToken: "old-refresh",
  accessExpiresAt: tokens.accessExpiresAt,
};
beforeAll(async () => {
  app = await NestFactory.create(ContextSpecModule, { logger: false });
  app.use(cookieParser());
  for (const type of [AuthMiddleware, TenantMiddleware, PermissionMiddleware]) {
    const middleware = app.get(type);
    app.use("/api", middleware.use.bind(middleware));
  }
  await app.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});
afterAll(async () => {
  await app?.close();
});
beforeEach(async () => {
  values.clear();
  members.clear();
  vi.clearAllMocks();
  issued = claims();
  accessible = true;
  await store.create("browser", oldSession, 3600);
  await store.create("old-native", oldSession, 3600);
});

async function begin(query = "") {
  const response = await fetch(`${base}/auth/login${query}`, {
    redirect: "manual",
  });
  expect(response.status).toBe(302);
  return new URL(response.headers.get("location")!);
}
async function callback(url: URL, accept = "application/json") {
  return fetch(
    `${base}/auth/callback?code=code&state=${url.searchParams.get("state")}`,
    {
      redirect: "manual",
      headers: { Cookie: `${COOKIE}=browser`, Accept: accept },
    },
  );
}
// ============================================================================
// Browser authentication and retired desktop rejection
// ============================================================================

describe("Console browser scope after desktop retirement", () => {
  it("replaces the browser cookie and propagates only verified workspace claims", async () => {
    const url = await begin();
    const raw = JSON.parse(
      values.get(consoleAuthReqKey(PREFIX, url.searchParams.get("state")!))!,
    );
    expect(redis.setex).toHaveBeenCalledWith(
      consoleAuthReqKey(PREFIX, url.searchParams.get("state")!),
      20 * 60,
      JSON.stringify(raw),
    );
    expect(raw.loginDeadlineMs).toBe(
      Number(url.searchParams.get("vxture_login_deadline")),
    );
    expect(raw).not.toHaveProperty("surface");
    expect(raw).not.toHaveProperty("handle");
    const done = await callback(url);
    expect(done.status).toBe(302);
    expect(done.headers.get("location")).toBe(rt.defaultReturnTo);
    expect(client.verifyIdToken).toHaveBeenCalledWith(
      tokens.idToken,
      raw.nonce,
    );
    const rpsid = done.headers
      .get("set-cookie")
      ?.match(new RegExp(`${COOKIE}=([^;]+)`))?.[1];
    expect(rpsid).toBeTruthy();
    expect(await store.get(rpsid!)).toMatchObject({
      activeOrg: TENANT,
      accessToken: tokens.accessToken,
    });
    const response = await fetch(`${base}/api/context?workspaceId=${OTHER}`, {
      headers: {
        Cookie: `${COOKIE}=${rpsid}`,
        "X-Vxture-Session": "old-native",
      },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      tenant: { id: TENANT, workspace: WORKSPACE },
    });
    expect(getTenantContext).toHaveBeenCalledWith("user", TENANT, WORKSPACE);
    expect(capabilitiesFor).toHaveBeenCalledWith("user", TENANT, WORKSPACE);
    expect((await callback(url)).status).toBe(400);
    expect(await store.get("browser")).toBeNull();
    expect(await store.get("old-native")).toEqual(oldSession);
    expect(client.buildEndSessionUrl).not.toHaveBeenCalled();
  });

  it("rejects revoked scope in the API middleware before permission lookup", async () => {
    accessible = false;
    const response = await fetch(`${base}/api/context`, {
      headers: { Cookie: `${COOKIE}=browser` },
    });
    expect(response.status).toBe(403);
    expect(capabilitiesFor).not.toHaveBeenCalled();
  });

  it("refuses a header-only session before consulting workspace access", async () => {
    const response = await fetch(`${base}/api/context`, {
      headers: { "X-Vxture-Session": "old-native" },
    });
    expect(response.status).toBe(401);
    expect(client.verifyAccessToken).not.toHaveBeenCalled();
    expect(getTenantContext).not.toHaveBeenCalled();
    expect(capabilitiesFor).not.toHaveBeenCalled();
    expect(await store.get("old-native")).toEqual(oldSession);
  });

  it("preserves browser silent-login failure handling", async () => {
    const url = await begin("?prompt=none");
    expect(redis.setex).toHaveBeenCalledWith(
      consoleAuthReqKey(PREFIX, url.searchParams.get("state")!),
      600,
      expect.any(String),
    );
    const response = await fetch(
      `${base}/auth/callback?error=login_required&state=${url.searchParams.get("state")}`,
      { redirect: "manual" },
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain(rt.defaultReturnTo);
    expect(response.headers.get("set-cookie")).toBeTruthy();
  });

  it("offers a fresh sign-in from an expired browser callback without exchanging the old code", async () => {
    const url = await begin();
    const key = consoleAuthReqKey(PREFIX, url.searchParams.get("state")!);
    values.set(
      key,
      JSON.stringify({
        ...JSON.parse(values.get(key)!),
        loginDeadlineMs: Date.now() - 1,
      }),
    );

    const browser = await callback(url, "text/html,application/xhtml+xml,*/*");
    expect(browser.status).toBe(303);
    expect(browser.headers.get("location")).toBe(
      "/signin?reason=authorization_expired",
    );
    expect(browser.headers.get("set-cookie")).toBeNull();

    const api = await callback(url);
    expect(api.status).toBe(400);
    expect(await api.json()).toEqual({ code: "INVALID_STATE" });
    expect(client.exchangeCode).not.toHaveBeenCalled();
    expect(await store.get("browser")).toEqual(oldSession);
  });

  it.each([{ surface: "native" }, { handle: HANDLE }])(
    "rejects a pre-retirement pending request %j before code exchange",
    async (legacy) => {
      const state = "legacy-state";
      values.set(
        consoleAuthReqKey(PREFIX, state),
        JSON.stringify({
          codeVerifier: "legacy-verifier",
          nonce: "legacy-nonce",
          returnTo: rt.defaultReturnTo,
          ...legacy,
        }),
      );
      const response = await callback(
        new URL(`https://idp.test/?state=${state}`),
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "INVALID_STATE" });
      expect(client.exchangeCode).not.toHaveBeenCalled();
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(await store.get("browser")).toEqual(oldSession);
      expect(await store.get("old-native")).toEqual(oldSession);
    },
  );

  it.each([
    `surface=native`,
    `surface=native&handle=${HANDLE}&tenantId=${TENANT}&workspaceId=${WORKSPACE}`,
    `surface=unknown`,
    `surface=native&handle=bad`,
    `handle=${HANDLE}`,
    `handle[]=${HANDLE}`,
    `surface=portal&userId=${OTHER}&tenantId=${TENANT}&workspaceId=${WORKSPACE}&handle=${HANDLE}`,
    `tenantId=${TENANT}`,
    `surface=native&handle=${HANDLE}&tenantId=`,
    `surface=native&handle=${HANDLE}&workspaceId=bad`,
    `surface=native&handle=${HANDLE}&workspaceId[]=${WORKSPACE}`,
    `surface=native&handle=${HANDLE}&tenantId=${TENANT}&tenantId=${TENANT}`,
    `surface=native&surface=native&handle=${HANDLE}`,
    `surface=native&handle=${HANDLE}&handle=${HANDLE}`,
  ])("rejects retired or ambiguous entry input: %s", async (query) => {
    const before = [...values.entries()];
    const response = await fetch(`${base}/auth/login?${query}`, {
      redirect: "manual",
    });
    expect(response.status).toBe(400);
    expect(client.buildAuthorizeUrl).not.toHaveBeenCalled();
    expect(client.exchangeCode).not.toHaveBeenCalled();
    expect([...values.entries()]).toEqual(before);
  });
});
