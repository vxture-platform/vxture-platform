/**
 * RP identity and workforce directory authentication regressions.
 * @package @vxture/bff-auth
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { describe, expect, it, vi } from "vitest";
import type { OidcService } from "../oidc/oidc.service";
import type { ProductIdentityReadService } from "../oidc/product-identity-read.service";
import type { PgOidcClientRepository } from "@vxture/service-iam";
import { ProductIdentityReadRouter } from "./product-identity-read.router";

// ============================================================================
// Request bodies never select the current customer identity.
// ============================================================================
function build() {
  const userinfo = vi.fn(async () => ({ sub: "usr_current" }));
  const options = vi.fn(async () => ({ items: [] }));
  const workforceSubject = vi.fn(async () => ({ sub: "opr_known" }));
  const authenticateClient = vi.fn(async () => ({
    realm: "workforce",
    productCode: "karda",
    tokenEndpointAuthMethod: "client_secret_basic",
  }));
  return {
    userinfo,
    options,
    workforceSubject,
    authenticateClient,
    router: new ProductIdentityReadRouter(
      { userinfo } as unknown as OidcService,
      { options, workforceSubject } as unknown as ProductIdentityReadService,
      { authenticateClient } as unknown as PgOidcClientRepository,
    ),
  };
}
const basic =
  "Basic " + Buffer.from("karda-operations:secret").toString("base64");
describe("product identity reads", () => {
  it("uses UserInfo's verified subject, never a request user ID", async () => {
    const t = build();
    await t.router.options("Bearer session-token", {});
    expect(t.userinfo).toHaveBeenCalledWith("session-token", false);
    expect(t.options).toHaveBeenCalledWith("current", {});
  });
  it.each([undefined, "", "Basic credentials", "Bearer "])(
    "rejects absent RP bearer %j",
    async (authorization) => {
      const t = build();
      await expect(t.router.options(authorization, {})).rejects.toThrow(
        "invalid_token",
      );
      expect(t.options).not.toHaveBeenCalled();
    },
  );
  it("rejects workforce from customer options", async () => {
    const t = build();
    t.userinfo.mockResolvedValue({ sub: "opr_employee" });
    await expect(t.router.options("Bearer valid", {})).rejects.toThrow(
      "invalid_token",
    );
    expect(t.options).not.toHaveBeenCalled();
  });
  it("does not downgrade revoked or unavailable sessions to empty options", async () => {
    const t = build();
    t.userinfo.mockRejectedValue(new Error("revoked"));
    await expect(t.router.options("Bearer token", {})).rejects.toThrow(
      "revoked",
    );
    expect(t.options).not.toHaveBeenCalled();
  });
});
// ============================================================================
// Product workforce credentials grant exact lookup, not account writes.
// ============================================================================
describe("workforce lookup authentication", () => {
  it("authenticates the registered operations RP before lookup", async () => {
    const t = build();
    await t.router.workforceSubject(basic, { sub: "opr_known" });
    expect(t.authenticateClient).toHaveBeenCalledWith(
      "karda-operations",
      "secret",
    );
    expect(t.workforceSubject).toHaveBeenCalledWith("opr_known");
  });
  it.each([
    {
      realm: "customer",
      productCode: "karda",
      tokenEndpointAuthMethod: "client_secret_basic",
    },
    {
      realm: "workforce",
      productCode: "",
      tokenEndpointAuthMethod: "client_secret_basic",
    },
    {
      realm: "workforce",
      productCode: "karda",
      tokenEndpointAuthMethod: "none",
    },
  ])(
    "rejects a credential outside product workforce authority %j",
    async (client) => {
      const t = build();
      t.authenticateClient.mockResolvedValue(client);
      await expect(
        t.router.workforceSubject(basic, { sub: "opr_known" }),
      ).rejects.toThrow("invalid_client");
      expect(t.workforceSubject).not.toHaveBeenCalled();
    },
  );
  it.each([null, {}, [], { sub: "opr_known", role: "admin" }])(
    "rejects extra fields %j",
    async (body) => {
      const t = build();
      await expect(t.router.workforceSubject(basic, body)).rejects.toThrow(
        "invalid_request",
      );
      expect(t.workforceSubject).not.toHaveBeenCalled();
    },
  );
});
