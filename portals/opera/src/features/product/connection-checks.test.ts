/**
 * Verify sign-in evidence never crosses environment or identity boundaries.
 * @package @vxture/opera
 * @layer Presentation
 * @category Tests
 * @author AI-Generated
 * @date 2026-11-29
 */
import { describe, expect, it } from "vitest";
import { connectionLogin } from "./connection-checks";
import { RELEASE_CHANNELS } from "./onboarding-model";

const connection = {
  clientId: "karda-operations",
  realm: "workforce",
  releaseChannel: "stable",
};
const observation = { ...connection, lastLoginAt: "2026-11-29T01:00:00Z" };

describe("optional product connections", () => {
  it("offers exactly stable and beta", () => {
    expect(RELEASE_CHANNELS).toEqual(["stable", "beta"]);
  });
  it("matches an exact registered connection", () => {
    expect(connectionLogin(connection, [observation])).toBe(
      observation.lastLoginAt,
    );
  });
  it.each([
    { ...observation, clientId: "karda" },
    { ...observation, realm: "customer" },
    { ...observation, releaseChannel: "beta" },
    { ...observation, lastLoginAt: null },
  ])("does not accept mismatched or missing evidence: %j", (evidence) => {
    expect(connectionLogin(connection, [evidence])).toBeNull();
  });
});
