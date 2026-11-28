/**
 * Workforce client registration and Opera authorization boundary regression.
 * @package @vxture/bff-opera
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-11-29
 */
import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { Request } from "express";
import { ProductOperationsRouter } from "./product-operations.router";
import {
  OidcClientRouter,
  validateClientInput,
  type OidcClientRecord,
} from "./oidc-client.router";
import { planClients } from "./product-onboarding.router";
import type { RequestContext } from "../types/request-context";
import { REQUIRE_STEP_UP } from "../auth/step-up.decorator";

// ============================================================================
// Actual validation and capability gates; database is a test double here.
// ============================================================================
const input = {
  clientId: "acme-operations",
  realm: "workforce" as const,
  redirectUris: ["https://example.test/auth/callback"],
};
const existing = {
  clientId: "acme",
  realm: "customer",
  releaseChannel: "stable",
} as OidcClientRecord;
describe("product operations governance boundaries", () => {
  it("requires capability and session for Opera reads", () => {
    const router = new ProductOperationsRouter({
      query: vi.fn(),
    } as unknown as Pool);
    expect(() =>
      router.list("product", {} as Request & RequestContext),
    ).toThrow();
    expect(() =>
      router.list("product", {
        operator: { id: "employee", displayName: "Employee" },
        capabilities: [],
      } as unknown as Request & RequestContext),
    ).toThrow();
  });
  it("requires step-up for personnel writes and confidential client creation", () => {
    expect(
      Reflect.getMetadata(
        REQUIRE_STEP_UP,
        ProductOperationsRouter.prototype.mutate,
      ),
    ).toBe(true);
    expect(
      Reflect.getMetadata(REQUIRE_STEP_UP, OidcClientRouter.prototype.create),
    ).toBe(true);
  });
  it("registers a workforce client alongside the customer client in the same channel", () => {
    expect(planClients([input], [existing]).creates).toHaveLength(1);
    expect(planClients([input], [existing]).touchesSecurity).toBe(true);
  });
  it("rejects public operations clients and unsupported realms", () => {
    expect(() =>
      validateClientInput(
        { ...input, tokenEndpointAuthMethod: "none" },
        { creating: true },
      ),
    ).toThrow();
    expect(() =>
      validateClientInput(
        { ...input, realm: "other" as "workforce" },
        { creating: true },
      ),
    ).toThrow();
  });
  it("cannot change the realm of an existing customer registration", () => {
    expect(() =>
      planClients([{ ...input, clientId: "acme" }], [existing]),
    ).toThrow();
  });
  it("still rejects duplicate channels within the same realm", () => {
    expect(() =>
      planClients([{ ...input, realm: "customer" }], [existing]),
    ).toThrow();
  });
});
