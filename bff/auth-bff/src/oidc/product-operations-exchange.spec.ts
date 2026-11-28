/**
 * Product workforce identities never acquire platform governance/supply tickets.
 * @package @vxture/bff-auth
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-11-29
 */
import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { OidcService } from "./oidc.service";
import type { OidcKeyService } from "./oidc-key.service";
import { TokenExchangeService } from "./token-exchange.service";

// ============================================================================
// Exercise both the protocol entry and the lower-level operator dispatch.
// ============================================================================
describe("operations token-exchange isolation", () => {
  it("rejects product-bound operator dispatch before signing any management ticket", async () => {
    const keys = {
      verify: vi.fn(() => ({
        userType: "operator",
        aud: "karda-operations",
        sub: "opr_employee",
      })),
      sign: vi.fn(),
    };
    const pool = { query: vi.fn() };
    const exchange = new TokenExchangeService(
      pool as unknown as Pool,
      keys as unknown as OidcKeyService,
    );
    await expect(
      exchange.exchange(
        { clientId: "karda-operations", productCode: "karda" },
        {
          subjectToken: "employee-access",
          audience: "arda",
          workspaceId: undefined,
          orgId: undefined,
        },
      ),
    ).rejects.toThrow("invalid_request");
    expect(keys.sign).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
  });
  it.each([undefined, "employee-access"])(
    "rejects workforce product exchange with subject=%s",
    async (subjectToken) => {
      const exchange = vi.fn();
      const service = Object.create(OidcService.prototype) as OidcService;
      Object.assign(service, {
        keys: { isReady: () => true },
        authClient: async () => ({
          clientId: "karda-operations",
          productCode: "karda",
          realm: "workforce",
          tokenEndpointAuthMethod: "client_secret_basic",
        }),
        tokenExchangeSvc: { exchange },
      });
      await expect(
        service.tokenExchange({} as never, {
          subjectToken,
          audience: "atlas",
          workspaceId: undefined,
          orgId: undefined,
        }),
      ).rejects.toThrow("invalid_scope");
      expect(exchange).not.toHaveBeenCalled();
    },
  );
});
