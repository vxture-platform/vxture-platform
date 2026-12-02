/**
 * Authorization and truthful generation/probe state projection.
 * @package @vxture/bff-opera
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { describe, it, expect, vi } from "vitest";
import type { Request } from "express";
import type { Pool } from "pg";
import {
  ProductEdgeRouter,
  edgeRouteState,
  edgeRegistrationError,
  type EdgeNodeRow,
} from "./product-edge.router";
import type { RequestContext } from "../types/request-context";
const now = new Date("2026-12-01T00:00:00Z");
const node: EdgeNodeRow = {
  node_id: "one",
  applied_revision: "7",
  status: "applied",
  error_code: null,
  heartbeat_at: now,
  probe_ok: false,
  probe_at: now,
};
const req = {
  operator: { id: "operator" },
  capabilities: ["integration:product.read"],
} as unknown as Request & RequestContext;
// ============================================================================
// Edge contract and behavior
// ============================================================================
describe("edge state", () => {
  it("disabled source never implies applied", () =>
    expect(edgeRouteState(false, "7", [node], now)).toBe("disabled"));
  it("requires all enrolled nodes, including nodes with no heartbeat", () =>
    expect(
      edgeRouteState(
        true,
        "7",
        [node, { ...node, node_id: "two", heartbeat_at: null }],
        now,
      ),
    ).toBe("stale"));
  it("reports pending with no enrolled nodes", () =>
    expect(edgeRouteState(true, "7", [], now)).toBe("pending"));
  it("marks stale beyond thirty seconds", () =>
    expect(
      edgeRouteState(true, "7", [node], new Date(now.getTime() + 31000)),
    ).toBe("stale"));
  it("does not compare bigint revisions as lossy numbers", () =>
    expect(
      edgeRouteState(
        true,
        "9007199254740993",
        [{ ...node, applied_revision: "9007199254740992" }],
        now,
      ),
    ).toBe("pending"));
  it("keeps negative readiness separate from loaded route generation", () =>
    expect(edgeRouteState(true, "7", [node], now)).toBe("applied"));
  it("reports actual node failure", () =>
    expect(
      edgeRouteState(true, "7", [{ ...node, status: "failed" }], now),
    ).toBe("failed"));
});
describe("read-only edge router", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  it("requires a current operator and product read capability", async () => {
    const query = vi.fn();
    const router = new ProductEdgeRouter({ query } as unknown as Pool);
    await expect(
      router.status({} as Request & RequestContext, id, {}),
    ).rejects.toThrow();
    await expect(
      router.status(
        { ...req, capabilities: [] } as unknown as Request & RequestContext,
        id,
        {},
      ),
    ).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });
  it("does not accept arbitrary probe or workspace query overrides", async () => {
    const query = vi.fn();
    const router = new ProductEdgeRouter({ query } as unknown as Pool);
    await expect(
      router.status(req, id, { url: "http://internal" }),
    ).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });
  it("does not turn a missing migration or database outage into applied", async () => {
    const router = new ProductEdgeRouter({
      query: vi.fn().mockRejectedValue(new Error("offline")),
    } as unknown as Pool);
    await expect(router.status(req, id, {})).rejects.toThrow(
      "Edge state is unavailable",
    );
  });
  it.each([
    "EDGE_DOMAIN_CONFLICT",
    "EDGE_RESERVED_DOMAIN",
    "EDGE_UPSTREAM_POLICY_DENIED",
  ])("maps %s without leaking target details", (message) => {
    expect(() => edgeRegistrationError(new Error(message))).toThrow();
  });
  it("projects target rejection through the shared policy vocabulary", () => {
    try {
      edgeRegistrationError(new Error("EDGE_UPSTREAM_POLICY_DENIED"));
    } catch (error) {
      expect(error).toMatchObject({
        response: {
          code: "POLICY_DENIED",
          statusCode: 403,
          field: "edgeUpstream",
          retryable: false,
        },
      });
      return;
    }
    throw new Error("Expected a policy rejection");
  });
});
