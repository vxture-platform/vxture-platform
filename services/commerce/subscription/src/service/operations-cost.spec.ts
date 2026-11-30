/**
 * Exact decimal and UTC calendar acceptance tests.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-11-29
 */
import { describe, expect, it } from "vitest";
import {
  costEffectiveTime,
  costPrecondition,
  nextOperationsBoundary,
  operationsQuantity,
} from "./operations-cost.validation";

describe("operations cost exact configuration", () => {
  it("preserves microcredits and the signed bigint boundary", () => {
    expect(operationsQuantity("0.000001", "ai.credit")).toBe(1n);
    expect(operationsQuantity("9223372036854.775807", "ai.credit")).toBe(
      9223372036854775807n,
    );
    expect(operationsQuantity("0", "ai.calls")).toBe(0n);
    expect(() =>
      operationsQuantity("9223372036854.775808", "ai.credit"),
    ).toThrow();
  });
  it.each(["-1", "+1", "1e6", "1.0000001", "01", "1.", "NaN", " 1"])(
    "rejects ambiguous or unbounded credit input %s",
    (value) => {
      expect(() => operationsQuantity(value, "ai.credit")).toThrow();
    },
  );
  it("does not silently round count metrics", () => {
    expect(() => operationsQuantity("1.0", "ai.calls")).toThrow();
    expect(() => operationsQuantity(1, "ai.credit")).toThrow();
  });
  it("uses UTC calendar boundaries including year and leap-day transitions", () => {
    expect(
      nextOperationsBoundary(
        new Date("2026-12-31T23:59:59Z"),
        "month",
      ).toISOString(),
    ).toBe("2027-01-01T00:00:00.000Z");
    expect(
      nextOperationsBoundary(
        new Date("2028-02-28T20:00:00Z"),
        "day",
      ).toISOString(),
    ).toBe("2028-02-29T00:00:00.000Z");
  });
  it("rejects missing and invalid preconditions", () => {
    expect(() => costPrecondition(undefined, "key")).toThrow();
    expect(() => costPrecondition('"01"', "key")).toThrow();
    expect(() => costPrecondition('"0"', "bad\nkey")).toThrow();
  });
  it("rejects normalized invalid dates and backdated transfers", () => {
    const now = new Date("2026-11-29T00:00:00Z");
    expect(costEffectiveTime("immediate", now)).toBe(now);
    expect(() => costEffectiveTime("2027-02-30T00:00:00Z", now)).toThrow();
    expect(() => costEffectiveTime("2026-11-28T00:00:00Z", now)).toThrow();
  });
});
