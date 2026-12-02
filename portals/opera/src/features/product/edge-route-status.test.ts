/**
 * Avoid misleading saved/applied/unavailable route labels.
 * @package @vxture/opera
 * @layer Presentation
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { describe, it, expect } from "vitest";
import { edgeRouteLabel, type EdgeRouteStatusView } from "./edge-route-status";
describe("product edge status labels", () => {
  it.each([
    "disabled",
    "pending",
    "stale",
    "failed",
    "external",
    "applied",
  ] as const)(
    "does not claim public verification for %s",
    (state: EdgeRouteStatusView["state"]) => {
      const label = edgeRouteLabel({ state } as EdgeRouteStatusView);
      expect(label).toBeTruthy();
      expect(label).not.toContain("公网已通过");
    },
  );
  it("retains explicit read failure instead of showing applied", () =>
    expect(edgeRouteLabel(null)).toBe("路由状态读取失败"));
  it("keeps provider application separate from public acceptance", () =>
    expect(
      edgeRouteLabel({ state: "applied" } as EdgeRouteStatusView),
    ).toContain("公网仍待验收"));
});
