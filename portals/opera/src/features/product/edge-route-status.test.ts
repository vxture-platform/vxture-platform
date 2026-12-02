/**
 * Avoid misleading saved/applied/unavailable route labels.
 * @package @vxture/opera
 * @layer Presentation
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { describe, it, expect } from "vitest";
import zh from "../../../messages/zh-CN.json";
import en from "../../../messages/en-US.json";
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
      expect(label).toBe(state);
      expect(zh.productEdgeStatus[label]).toBeTruthy();
      expect(en.productEdgeStatus[label]).toBeTruthy();
    },
  );
  it("retains explicit read failure instead of showing applied", () =>
    expect(edgeRouteLabel(null)).toBe("unavailable"));
  it("keeps provider application separate from public acceptance", () =>
    expect(
      zh.productEdgeStatus[
        edgeRouteLabel({ state: "applied" } as EdgeRouteStatusView)
      ],
    ).toContain("公网仍待验收"));
});
