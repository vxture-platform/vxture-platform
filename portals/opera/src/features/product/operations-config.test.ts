/**
 * Verify operations configuration isolation and deployment handover.
 * @package @vxture/opera
 * @layer Presentation
 * @category Tests
 * @author AI-Generated
 * @date 2026-11-29
 */

import { describe, expect, it } from "vitest";
import { buildOperationsConfig } from "./operations-config";

const productId = "25a51166-5d04-4011-ab91-7d7749464de4";
const client = {
  realm: "workforce" as const,
  clientId: "karda-operations",
  tokenEndpointAuthMethod: "client_secret_basic",
};

describe("operations deployment configuration", () => {
  it("delivers the four Karda values using the product UUID", () => {
    expect(
      buildOperationsConfig("karda", productId, client, "test-secret"),
    ).toEqual([
      "KARDA_OPS_CLIENT_ID=karda-operations",
      "KARDA_OPS_CLIENT_SECRET=test-secret",
      `KARDA_OPS_PRODUCT_ID=${productId}`,
      "KARDA_OPS_ENABLED=on",
    ]);
  });

  it.each([
    { ...client, realm: "customer" as const },
    {
      clientId: client.clientId,
      tokenEndpointAuthMethod: "client_secret_basic",
    },
  ])(
    "never generates operations configuration for customer or legacy clients: %j",
    (otherClient) => {
      expect(buildOperationsConfig("karda", productId, otherClient)).toBeNull();
    },
  );

  it("does not invent a secret for a public workforce client", () => {
    expect(
      buildOperationsConfig("karda", productId, {
        ...client,
        tokenEndpointAuthMethod: "none",
      }),
    ).toBeNull();
  });

  it("uses the selected product and channel instead of hardcoding Karda", () => {
    expect(
      buildOperationsConfig("my-arda", "other-product", {
        ...client,
        clientId: "arda-operations-beta",
      }),
    ).toEqual([
      "MY_ARDA_OPS_CLIENT_ID=arda-operations-beta",
      "MY_ARDA_OPS_CLIENT_SECRET=__SET_CLIENT_SECRET__",
      "MY_ARDA_OPS_PRODUCT_ID=other-product",
      "MY_ARDA_OPS_ENABLED=on",
    ]);
  });

  it("quotes dotenv delimiters in a newly issued secret", () => {
    expect(
      buildOperationsConfig("karda", productId, client, "secret # value")?.[1],
    ).toBe('KARDA_OPS_CLIENT_SECRET="secret # value"');
  });
});
