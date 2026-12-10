/**
 * native-logout.http.spec.ts - Retired desktop routes and browser logout contracts.
 * @package @vxture/bff-console
 * @layer Application
 * @category Test
 * @description
 *   Exercises Nest routing, the global capability guard, and the real RP store
 *   against an in-memory Redis adapter. No IdP or external Redis is contacted.
 * @author AI-Generated
 * @date 2026-10-12
 */
import "reflect-metadata";
import { sessionTestEval } from "./rp-session-test-eval";
import { Module, type INestApplication } from "@nestjs/common";
import { APP_GUARD, NestFactory } from "@nestjs/core";
// ⚠️ 跨层引用: Exercise the infrastructure session store used by the BFF.
import {
  randomToken,
  rpSessionCookieName,
  RpSessionStore,
  type RpRedis,
  type RpSession,
} from "@vxture/core-oidc-rp";
import cookieParser from "cookie-parser";
import type { AddressInfo } from "node:net";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { CapabilityGuard } from "../auth/capability";
import {
  RP_AUTH_SERVICE,
  RP_OIDC_CLIENT,
  RP_REDIS,
  RP_RUNTIME,
  RP_SESSION_STORE,
  type RpRuntime,
} from "../oidc/oidc-rp.tokens";
import { OidcAuthRouter } from "./oidc-auth.router";

// ============================================================================
// Session storage and HTTP application
// ============================================================================

const PREFIX = "logout-spec:";
const SID = "central-session";
const NATIVE = randomToken();
const BROWSER = randomToken();
const OTHER_NATIVE = randomToken();
const COOKIE = rpSessionCookieName(true, "console");
const PATHS = ["/auth/native/logout", "/auth/logout"] as const;
const values = new Map<string, string>();
const members = new Map<string, Set<string>>();

const redis = {
  eval: sessionTestEval(values, members),
  get: vi.fn(async (key: string) => values.get(key) ?? null),
  setex: vi.fn(async (key: string, _ttl: number, value: string) => {
    values.set(key, value);
    return "OK";
  }),
  del: vi.fn(async (...keys: string[]) => {
    for (const key of keys) {
      values.delete(key);
      members.delete(key);
    }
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
  getdel: vi.fn(async (key: string) => {
    const value = values.get(key) ?? null;
    values.delete(key);
    return value;
  }),
} satisfies RpRedis & { getdel(key: string): Promise<string | null> };

const store = new RpSessionStore(redis, "console", PREFIX);
const websiteStore = new RpSessionStore(redis, "website", PREFIX);
const session: RpSession = {
  sid: SID,
  sub: "usr_logout-spec",
  idToken: "test-id-token",
  accessToken: "test-access-token",
  refreshToken: "test-refresh-token",
  // An expired access token must not prevent local logout or trigger refresh.
  accessExpiresAt: 1,
};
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
const resolve = vi.fn(async () => {
  throw new Error("Logout must not resolve or refresh session tokens");
});
const buildEndSessionUrl = vi.fn(
  (_input: { postLogoutRedirectUri: string; state: string }) =>
    "https://accounts.spec.local/end-session",
);
const verifyLogoutToken = vi.fn(async () => ({ sid: SID }));

@Module({
  controllers: [OidcAuthRouter],
  providers: [
    { provide: RP_SESSION_STORE, useValue: store },
    { provide: RP_REDIS, useValue: redis },
    { provide: RP_RUNTIME, useValue: rt },
    { provide: RP_AUTH_SERVICE, useValue: { resolve } },
    {
      provide: RP_OIDC_CLIENT,
      useValue: { buildEndSessionUrl, verifyLogoutToken },
    },
    { provide: APP_GUARD, useClass: CapabilityGuard },
  ],
})
class LogoutSpecModule {}

let app: INestApplication;
let base: string;

beforeAll(async () => {
  app = await NestFactory.create(LogoutSpecModule, { logger: false });
  app.use(cookieParser());
  await app.listen(0, "127.0.0.1");
  const address = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await app?.close();
});

beforeEach(async () => {
  values.clear();
  members.clear();
  vi.clearAllMocks();
  await store.create(NATIVE, session, 3600);
  await store.create(BROWSER, session, 3600);
  await store.create(OTHER_NATIVE, session, 3600);
  await websiteStore.create(NATIVE, session, 3600);
});

// ============================================================================
// Retired routes never read or mutate a session
// ============================================================================

describe.each(PATHS)("retired POST %s", (path) => {
  it.each([undefined, "", NATIVE, `${NATIVE},${BROWSER}`])(
    "returns 404 for session header %s without accessing storage",
    async (header) => {
      const before = [...values.entries()];
      const response = await fetch(`${base}${path}?rpsid=${NATIVE}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `${COOKIE}=${BROWSER}`,
          ...(header === undefined ? {} : { "X-Vxture-Session": header }),
        },
        body: JSON.stringify({ rpsid: NATIVE }),
      });
      expect(response.status).toBe(404);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(redis.get).not.toHaveBeenCalled();
      expect(redis.del).not.toHaveBeenCalled();
      expect(redis.getdel).not.toHaveBeenCalled();
      expect([...values.entries()]).toEqual(before);
      expect(resolve).not.toHaveBeenCalled();
      expect(buildEndSessionUrl).not.toHaveBeenCalled();
    },
  );
});

// ============================================================================
// Browser logout and signed back-channel logout remain active
// ============================================================================

describe("Console browser route boundaries", () => {
  it("keeps verified back-channel logout limited to this RP's central session", async () => {
    const response = await fetch(`${base}/auth/backchannel-logout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ logout_token: "signed-logout" }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(verifyLogoutToken).toHaveBeenCalledWith("signed-logout");
    expect(await store.get(BROWSER)).toBeNull();
    expect(await store.get(NATIVE)).toBeNull();
    expect(await store.get(OTHER_NATIVE)).toBeNull();
    expect(await websiteStore.get(NATIVE)).toEqual(session);
    expect(buildEndSessionUrl).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("rejects an invalid back-channel signature without ending a session", async () => {
    verifyLogoutToken.mockRejectedValueOnce(new Error("Invalid signature"));
    const before = [...values.entries()];
    const response = await fetch(`${base}/auth/backchannel-logout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ logout_token: "invalid-logout" }),
    });
    expect(response.status).toBe(400);
    expect([...values.entries()]).toEqual(before);
    expect(redis.del).not.toHaveBeenCalled();
  });

  it.each(["logout", "switch"])(
    "keeps GET /auth/%s on the cookie-based central logout flow",
    async (path) => {
      const response = await fetch(`${base}/auth/${path}`, {
        redirect: "manual",
        headers: { Cookie: `${COOKIE}=${BROWSER}`, "X-Vxture-Session": NATIVE },
      });
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(
        "https://accounts.spec.local/end-session",
      );
      expect(response.headers.get("set-cookie")).toContain(`${COOKIE}=;`);
      expect(await store.get(BROWSER)).toBeNull();
      expect(await store.get(NATIVE)).toEqual(session);
      expect(await store.get(OTHER_NATIVE)).toEqual(session);
      expect(await websiteStore.get(NATIVE)).toEqual(session);
      expect(resolve).not.toHaveBeenCalled();
      expect(buildEndSessionUrl).toHaveBeenCalledTimes(1);
      const target = new URL(
        buildEndSessionUrl.mock.calls[0]?.[0]?.postLogoutRedirectUri ?? "",
      );
      expect(target.searchParams.get("mode")).toBe(
        path === "logout" ? "signout" : "switch",
      );
    },
  );

  it.each(["logout", "switch"])(
    "never uses a retired header to select a session for GET /auth/%s",
    async (path) => {
      const response = await fetch(`${base}/auth/${path}`, {
        redirect: "manual",
        headers: { "X-Vxture-Session": NATIVE },
      });
      expect(response.status).toBe(302);
      expect(await store.get(NATIVE)).toEqual(session);
      expect(await store.get(BROWSER)).toEqual(session);
      expect(resolve).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["GET", "/auth/native/logout"],
    ["POST", "/auth/claim"],
    ["POST", "/auth/native/claim"],
  ])("does not expose %s %s", async (method, path) => {
    const before = [...values.entries()];
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(method === "POST"
        ? { body: JSON.stringify({ deviceSecret: "a".repeat(64) }) }
        : {}),
    });
    expect(response.status).toBe(404);
    expect(await response.json()).not.toHaveProperty(
      "code",
      "NATIVE_NOT_READY",
    );
    expect(redis.getdel).not.toHaveBeenCalled();
    expect(redis.del).not.toHaveBeenCalled();
    expect([...values.entries()]).toEqual(before);
  });
});
