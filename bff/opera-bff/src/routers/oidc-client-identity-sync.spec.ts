/**
 * Explicit product RP identity registration and isolated workforce boundaries.
 * @package @vxture/bff-opera
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { Request } from "express";
import type { RequestContext } from "../types/request-context";
import type { RpRuntime } from "../oidc/oidc-rp.tokens";
import {
  OidcClientRouter,
  validateClientInput,
  insertProductClientTx,
} from "./oidc-client.router";

// ============================================================================
// Workforce is a product-owned, confidential identity RP, never a platform client.
// ============================================================================
const redirect = "https://karda.ruyin.work/operations/auth/callback",
  logout = "https://karda.ruyin.work/operations/auth/backchannel-logout",
  receiver = "https://karda.ruyin.work/operations/auth/identity-events";
const req = {
  operator: { id: "op" },
  capabilities: ["integration:product.manage"],
} as unknown as Request & RequestContext;
const rt = {
  config: { issuer: "https://accounts.test" },
} as unknown as RpRuntime;
function build(overrides: Record<string, unknown> = {}, registered = receiver) {
  const client = {
    realm: "workforce",
    release_channel: "stable",
    back_channel_logout_uri: logout,
    redirect_uris: [redirect],
    status: "active",
    slo_participation: "back_channel",
    token_endpoint_auth_method: "client_secret_basic",
    pkce_required: true,
    product_status: "active",
    ...overrides,
  };
  const query = vi.fn(async (sql: string, _args?: unknown[]) => {
    if (sql.includes("select c.*,p.status")) return { rows: [client] };
    if (sql.includes("select * from session.identity_recovery_streams"))
      return {
        rows: [
          {
            stream_id: "stream",
            issuer: "https://accounts.test",
            realm: client.realm,
            environment: "prod",
            release_channel: client.release_channel,
            logout_uri: client.back_channel_logout_uri,
          },
        ],
      };
    if (sql.includes("select receiver_uri"))
      return { rows: [{ receiver_uri: registered }] };
    return { rows: [] };
  });
  const release = vi.fn();
  return {
    query,
    release,
    router: new OidcClientRouter(
      { connect: async () => ({ query, release }) } as unknown as Pool,
      rt,
    ),
  };
}
describe("workforce product client", () => {
  it("allows an independent confidential RP", () => {
    expect(() =>
      validateClientInput(
        {
          clientId: "karda-operations",
          realm: "workforce",
          redirectUris: [redirect],
          allowedScopes: ["openid", "profile", "email", "phone"],
          pkceRequired: true,
        },
        { creating: true },
      ),
    ).not.toThrow();
  });
  it.each([
    { tokenEndpointAuthMethod: "none" as const },
    { pkceRequired: false },
    { allowedScopes: ["openid", "tool:vxture"] },
  ])("rejects expanded or public operations identity %j", (change) => {
    expect(() =>
      validateClientInput(
        {
          clientId: "karda-operations",
          realm: "workforce",
          redirectUris: [redirect],
          ...change,
        },
        { creating: true },
      ),
    ).toThrow();
  });
  it("persists workforce realm with product ownership and identity-only defaults", async () => {
    const query = vi.fn(async (_sql: string, _args?: unknown[]) => ({
      rows: [{ client_id: "karda-operations", realm: "workforce" }],
      rowCount: 1,
    }));
    await insertProductClientTx({ query } as never, "product", "karda", {
      clientId: "karda-operations",
      realm: "workforce",
      redirectUris: [redirect],
    });
    const [sql, args] = query.mock.calls.find(([sql]) =>
      sql.includes("INSERT INTO appoidc.oidc_clients"),
    )!;
    expect(sql).toContain("$15");
    expect(args?.[2]).toBe("product");
    expect(args?.[14]).toBe("workforce");
    expect(args?.[9]).toEqual(["openid", "profile", "email"]);
  });
});
// ============================================================================
// Receiver registration is atomic and bound to the saved OIDC realm/channel.
// ============================================================================
describe("product identity receiver registration", () => {
  it("registers and enables only the exact immutable operations scope", async () => {
    const t = build();
    expect(
      await t.router.registerIdentitySync(req, "karda-operations", {
        receiverUri: receiver,
        enabled: true,
      }),
    ).toEqual({
      client_id: "karda-operations",
      realm: "workforce",
      release_channel: "stable",
      environment: "prod",
      receiver_uri: receiver,
      enabled: true,
    });
    expect(t.query.mock.calls.at(-1)?.[0]).toBe("commit");
    expect(t.release).toHaveBeenCalled();
    expect(
      t.query.mock.calls.filter(([sql]) => sql.startsWith("update session.")),
    ).toHaveLength(3);
  });
  it.each([
    "https://other.test/events",
    logout,
    "http://karda.ruyin.work/events",
    receiver + "?token=secret",
    receiver + "#fragment",
  ])("rejects an unsafe or mismatched receiver %s", async (uri) => {
    const t = build();
    await expect(
      t.router.registerIdentitySync(req, "client", {
        receiverUri: uri,
        enabled: true,
      }),
    ).rejects.toThrow();
    expect(t.query.mock.calls.at(-1)?.[0]).toBe("rollback");
    expect(
      t.query.mock.calls.some(([sql]) => sql.startsWith("update session.")),
    ).toBe(false);
  });
  it("does not overwrite an already registered endpoint", async () => {
    const t = build({}, receiver + "-old");
    await expect(
      t.router.registerIdentitySync(req, "client", {
        receiverUri: receiver,
        enabled: true,
      }),
    ).rejects.toThrow();
    expect(t.query.mock.calls.at(-1)?.[0]).toBe("rollback");
  });
  it.each([
    { status: "inactive" },
    { token_endpoint_auth_method: "none" },
    { pkce_required: false },
    { slo_participation: "none" },
    { product_status: "inactive" },
  ])("rejects an inactive or unready client %j", async (change) => {
    const t = build(change);
    await expect(
      t.router.registerIdentitySync(req, "client", {
        receiverUri: receiver,
        enabled: true,
      }),
    ).rejects.toThrow();
    expect(t.query.mock.calls.at(-1)?.[0]).toBe("rollback");
  });
  it("requires product manage before touching storage", async () => {
    const t = build();
    await expect(
      t.router.registerIdentitySync(
        { operator: { id: "op" }, capabilities: [] } as unknown as Request &
          RequestContext,
        "client",
        { receiverUri: receiver, enabled: true },
      ),
    ).rejects.toThrow();
    expect(t.query).not.toHaveBeenCalled();
  });
});
