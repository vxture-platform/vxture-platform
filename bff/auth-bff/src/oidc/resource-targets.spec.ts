/**
 * Verify exact origins and bounded shared-resource identity configuration.
 * @package @vxture/bff-auth
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-10
 */
import { describe, expect, it } from "vitest";
import {
  defaultResourceTargets,
  trustedProductOrigins,
} from "./resource-targets";

describe("shared resource identity metadata", () => {
  it("preserves the already deployed customer OBO target as the default", () => {
    expect(defaultResourceTargets()).toEqual([
      { audience: "office", scope: "tool:office", mode: "customer-obo" },
    ]);
  });
  it("deduplicates exact HTTPS origins without confusing path with authority", () => {
    expect(
      trustedProductOrigins([
        "https://beta.product.example:8443/callback",
        "https://product.example/oauth?flow=customer",
        "https://product.example/another",
      ]),
    ).toEqual(["https://beta.product.example:8443", "https://product.example"]);
  });
  it("keeps trusted HTTPS sources on mixed native and local-development registrations", () => {
    expect(
      trustedProductOrigins([
        "https://product.example/callback",
        "http://localhost:4070/callback",
        "product-desktop://oauth/callback",
        "https://product.example/another",
      ]),
    ).toEqual(["https://product.example"]);
    expect(
      trustedProductOrigins([
        "http://localhost:4070/callback",
        "product-desktop://oauth/callback",
      ]),
    ).toBeNull();
  });
  it.each([
    undefined,
    [],
    "https://product.example/callback",
    ["https://user:password@product.example/callback"],
    ["http://product.example/callback"],
    ["https://127.0.0.1/callback"],
    ["https://product.internal/callback"],
    ["https://-invalid.example/callback"],
    ["https://product.example/callback#fragment"],
    ["https://product.example/callback", "not-a-url"],
    ["https://product.example/callback", 1],
    Array.from(
      { length: 17 },
      (_, i) => `https://product${i}.example/callback`,
    ),
  ])(
    "does not turn invalid registration metadata into trusted origins %j",
    (input) => {
      expect(trustedProductOrigins(input)).toBeNull();
    },
  );
});
