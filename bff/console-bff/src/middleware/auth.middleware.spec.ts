import { describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
// ⚠️ 跨层引用: Use the shared RP cookie contract rather than duplicating its name.
import { rpSessionCookieName } from "@vxture/core-oidc-rp";
import type { RequestContext } from "../types/console.types";
import { AuthMiddleware, isDeletionAllowedRoute } from "./auth.middleware";

/**
 * During account deletion only session restoration reads remain available.
 * Account recovery requires the proof flow owned by accounts.
 */
describe("isDeletionAllowedRoute", () => {
  const req = (method: string, url: string) => ({
    method,
    originalUrl: url,
    url,
  });

  it("allows the session-restore reads (GET only)", () => {
    for (const path of [
      "/api/me",
      "/api/tenant-context",
      "/api/tenant-context/options",
      "/api/capabilities",
    ]) {
      expect(isDeletionAllowedRoute(req("GET", path))).toBe(true);
      expect(isDeletionAllowedRoute(req("POST", path))).toBe(false);
    }
  });

  it("blocks retired account deletion endpoints", () => {
    expect(isDeletionAllowedRoute(req("GET", "/api/me/deletion"))).toBe(false);
    expect(isDeletionAllowedRoute(req("POST", "/api/me/deletion"))).toBe(false);
    expect(isDeletionAllowedRoute(req("POST", "/api/me/deletion/cancel"))).toBe(
      false,
    );
  });

  it("ignores query strings and trailing slashes", () => {
    expect(isDeletionAllowedRoute(req("GET", "/api/me?x=1"))).toBe(true);
    expect(isDeletionAllowedRoute(req("POST", "/api/me/deletion/?y=2"))).toBe(
      false,
    );
  });

  it("blocks everything else the workspace exposes", () => {
    for (const path of [
      "/api/me/profile",
      "/api/me/sessions",
      "/api/me/avatar",
      "/api/billing/bills",
      "/api/subscription/orders",
      "/api/iam/members",
      "/api/me/deletion/other",
    ]) {
      expect(isDeletionAllowedRoute(req("GET", path))).toBe(false);
      expect(isDeletionAllowedRoute(req("DELETE", path))).toBe(false);
    }
  });
});

// ============================================================================
// Verified RP scope propagation
// ============================================================================

describe("AuthMiddleware workspace claims", () => {
  it.each(["workspace-2", null])(
    "uses verified active_workspace %s instead of query hints",
    async (workspace) => {
      const resolve = vi.fn(async () => ({
        status: "ok",
        claims: {
          sub: "user",
          active_org: "tenant",
          active_workspace: workspace,
          roles: ["org:member"],
        },
      }));
      const middleware = new AuthMiddleware(
        {
          getCurrentUser: vi.fn(async () => ({ id: "user", timezone: null })),
        } as never,
        { resolve } as never,
        { cookieSecure: false, config: { clientId: "console" } } as never,
      );
      const req = {
        headers: { "x-vxture-session": "native" },
        cookies: { [rpSessionCookieName(false, "console")]: "browser" },
        query: { workspaceId: "attacker-workspace" },
        activeWorkspaceId: "stale",
        method: "GET",
        url: "/api/tenant-context",
      } as unknown as Request & RequestContext;
      const next = vi.fn();
      await middleware.use(req, {} as Response, next);
      expect(req.auth?.tenantId).toBe("tenant");
      expect(req.activeWorkspaceId).toBe(workspace ?? undefined);
      expect(resolve).toHaveBeenCalledWith("browser");
      expect(next).toHaveBeenCalledOnce();
    },
  );

  it("does not resolve a retired session header without the Console cookie", async () => {
    const resolve = vi.fn();
    const middleware = new AuthMiddleware(
      {} as never,
      { resolve } as never,
      { cookieSecure: false, config: { clientId: "console" } } as never,
    );
    const req = {
      headers: { "x-vxture-session": "native" },
      cookies: {},
    } as unknown as Request;
    const json = vi.fn();
    const status = vi.fn(() => ({ json }));
    const next = vi.fn();
    await middleware.use(req, { status } as unknown as Response, next);
    expect(status).toHaveBeenCalledWith(401);
    expect(resolve).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });
});
