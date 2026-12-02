import { describe, expect, it, vi, beforeEach } from "vitest";
import { BadRequestException } from "@nestjs/common";
import {
  TokenExchangeService,
  TOKEN_EXCHANGE_TTL_SECONDS,
  PLATFORM_S2S_AUDIENCE,
  PROVISIONING_READ_SCOPE,
} from "./token-exchange.service";
import type { OidcKeyService } from "./oidc-key.service";

// Unit tests (product_310 D... / product_210 T1): pool + signer are mocked;
// the subject is the grant's request-shape validation, OBO context
// extraction, D2 coverage gate, and the exact claim shape signed.

interface Mocks {
  pool: { query: ReturnType<typeof vi.fn> };
  keys: { sign: ReturnType<typeof vi.fn>; verify: ReturnType<typeof vi.fn> };
  service: TokenExchangeService;
}

const build = (): Mocks => {
  const pool = { query: vi.fn() };
  const keys = {
    sign: vi.fn().mockReturnValue("signed.jwt.token"),
    verify: vi.fn(),
  };
  const service = new TokenExchangeService(
    pool as unknown as import("pg").Pool,
    keys as unknown as OidcKeyService,
  );
  return { pool, keys, service };
};

const CALLER_ARDA = { clientId: "arda", productCode: "arda" };
const CALLER_PLATFORM = { clientId: "console", productCode: null };
// The L1 reporter (decision 3 PR C): allowlisted with the "delegated-reporter"
// grant — the ONLY platform-level caller that may mint aud=vxture.
const CALLER_ATLAS = { clientId: "atlas", productCode: null };
const CALLER_RUNOS = { clientId: "runos", productCode: null };
// A platform-level client NOT in PLATFORM_LEVEL_S2S_CALLERS — still hits the
// original invalid_client rejection (unlike CALLER_PLATFORM/"console", which
// is allowlisted, see the "platform-caller mode" describe block below).
const CALLER_PLATFORM_UNLISTED = { clientId: "website", productCode: null };

/**
 * Pick the audit INSERT out of the recorded queries by **what it is**, not by
 * where it landed in the sequence. The positional form (`calls[3]`) broke the
 * day resolveTargetProductCode gained a second lookup (2026-11-04) — and it
 * broke in three places at once while testing nothing about ordering.
 */
function auditCall(pool: { mock: { calls: unknown[][] } }): unknown[] {
  const call = pool.mock.calls.find((c) =>
    String(c[0]).includes("insert into support.audit_logs"),
  );
  if (!call) throw new Error("no audit insert was recorded");
  return call;
}

describe("Runos delegated usage reporter", () => {
  const req = {
    audience: "vxture",
    subjectToken: undefined,
    workspaceId: undefined,
    orgId: undefined,
  };
  it("mints a short-lived machine identity without a catalog product or workspace", async () => {
    const m = build();
    m.pool.query
      .mockResolvedValueOnce({ rows: [{ client_id: "runos" }] })
      .mockResolvedValue({ rows: [] });
    await m.service.exchange(CALLER_RUNOS, req);
    expect(m.keys.sign.mock.calls[0]?.[0]).toEqual({
      act: { sub: "runos" },
      mode: "service",
      delegated: true,
      scope: "tool:vxture",
    });
    expect(m.keys.sign.mock.calls[0]?.[1]).toMatchObject({
      audience: "vxture",
      expiresInSec: 300,
    });
  });
  it.each([
    { workspaceId: "" },
    { orgId: "" },
    { scope: "tool:vxture" },
    { audience: "atlas" },
  ])("refuses context or expanded authority %j", async (change) => {
    const m = build();
    await expect(
      m.service.exchange(CALLER_RUNOS, { ...req, ...change }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(m.keys.sign).not.toHaveBeenCalled();
  });
  it("rejects a disabled or non-platform client", async () => {
    const m = build();
    m.pool.query.mockResolvedValue({ rows: [] });
    await expect(m.service.exchange(CALLER_RUNOS, req)).rejects.toMatchObject({
      message: "invalid_client",
    });
  });
});

describe("TokenExchangeService — provisioning discovery grant", () => {
  const req = {
    audience: PLATFORM_S2S_AUDIENCE,
    scope: PROVISIONING_READ_SCOPE,
    subjectToken: undefined,
    workspaceId: undefined,
    orgId: undefined,
  };

  it("mints a 300-second non-refreshable product read ticket without context", async () => {
    const m = build();
    m.pool.query.mockResolvedValueOnce({
      rows: [{ product_code: "arda", release_channel: "beta" }],
    });
    m.pool.query.mockResolvedValue({ rows: [] });
    expect(
      await m.service.exchange({ ...CALLER_ARDA, clientId: "arda-beta" }, req),
    ).toEqual({
      accessToken: "signed.jwt.token",
      expiresIn: 300,
    });
    expect(m.keys.sign).toHaveBeenCalledWith(
      {
        act: { sub: "arda" },
        client_id: "arda-beta",
        release_channel: "beta",
        mode: "service",
        scope: PROVISIONING_READ_SCOPE,
      },
      { audience: "vxture", expiresInSec: 300, jwtid: expect.any(String) },
    );
    expect(m.keys.verify).not.toHaveBeenCalled();
    expect(m.pool.query.mock.calls[0]?.[1]).toEqual(["arda-beta", "arda"]);
    const sql = String(m.pool.query.mock.calls[0]?.[0]);
    for (const predicate of [
      "c.status = 'active'",
      "c.client_kind = 'product'",
      "c.token_endpoint_auth_method <> 'none'",
      "p.status = 'active'",
      "p.deleted_at is null",
    ])
      expect(sql).toContain(predicate);
    expect(sql).not.toContain("subscriptions");
    expect(auditCall(m.pool.query)).toBeDefined();
  });

  it.each([CALLER_PLATFORM, CALLER_ATLAS, CALLER_PLATFORM_UNLISTED])(
    "denies platform and delegated callers %j",
    async (caller) => {
      const m = build();
      await expect(m.service.exchange(caller, req)).rejects.toThrow(
        "invalid_client",
      );
      expect(m.keys.sign).not.toHaveBeenCalled();
      expect(m.pool.query).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "arda"])(
    "requires the platform audience %j",
    async (audience) => {
      const m = build();
      await expect(
        m.service.exchange(CALLER_ARDA, { ...req, audience }),
      ).rejects.toThrow("invalid_target");
      expect(m.keys.sign).not.toHaveBeenCalled();
    },
  );

  it.each(["subjectToken", "workspaceId", "orgId"] as const)(
    "rejects %s including an explicit empty value",
    async (field) => {
      for (const value of ["", "context"]) {
        const m = build();
        await expect(
          m.service.exchange(CALLER_ARDA, { ...req, [field]: value }),
        ).rejects.toThrow("invalid_request");
        expect(m.keys.sign).not.toHaveBeenCalled();
      }
    },
  );

  it.each([{ rows: [] }, { rows: [{ product_code: "another-product" }] }])(
    "denies missing or changed active binding %j",
    async ({ rows }) => {
      const m = build();
      m.pool.query.mockResolvedValue({ rows });
      await expect(m.service.exchange(CALLER_ARDA, req)).rejects.toThrow(
        "invalid_client",
      );
      expect(m.keys.sign).not.toHaveBeenCalled();
    },
  );
});

describe("TokenExchangeService.exchange — request validation", () => {
  let m: Mocks;
  beforeEach(() => (m = build()));

  it("rejects a caller with no product identity and not on the platform-caller allowlist", async () => {
    await expect(
      m.service.exchange(CALLER_PLATFORM_UNLISTED, {
        audience: "arda",
        subjectToken: undefined,
        workspaceId: "ws-1",
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(m.pool.query).not.toHaveBeenCalled();
  });

  it("rejects a missing audience", async () => {
    await expect(
      m.service.exchange(CALLER_ARDA, {
        audience: undefined,
        subjectToken: undefined,
        workspaceId: "ws-1",
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it("rejects an audience that doesn't resolve to an active product (invalid_target)", async () => {
    m.pool.query.mockResolvedValueOnce({ rows: [] }); // resolveTargetProductCode: no match
    await expect(
      m.service.exchange(CALLER_ARDA, {
        audience: "not-a-product",
        subjectToken: undefined,
        workspaceId: "ws-1",
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
    // An audience outside PLATFORM_LEVEL_S2S_TARGETS must not even reach the
    // client table — the allowlist gates the second lookup, it doesn't merely
    // filter its result.
    expect(m.pool.query).toHaveBeenCalledTimes(1);
  });

  /* atlas/runos left the catalog on 2026-11-04 and are reachable as audiences
     only through PLATFORM_LEVEL_S2S_TARGETS. Membership there is NECESSARY,
     not SUFFICIENT: the client row must also exist and be an active
     platform-level one. Without this test the allowlist would be the whole
     criterion, and disabling atlas in the client table would silently keep
     minting tokens for it. */
  it("rejects a listed platform target whose client row is gone or inactive", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [] }) // not a catalog product
      .mockResolvedValueOnce({ rows: [] }); // no active platform client either
    await expect(
      m.service.exchange(CALLER_ARDA, {
        audience: "atlas",
        subjectToken: undefined,
        workspaceId: "ws-1",
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(m.pool.query).toHaveBeenCalledTimes(2);
  });
});

describe("TokenExchangeService.exchange — service mode (D2 coverage gate)", () => {
  let m: Mocks;
  beforeEach(() => (m = build()));

  it("mints with no sub claim when the caller holds coverage of the workspace", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [{ product_code: "karda" }] }) // target resolves
      .mockResolvedValueOnce({ rows: [{ covered: true }] }) // D2 covered
      .mockResolvedValueOnce({ rows: [{ tenant_id: "tenant-1" }] }); // resolveTenantId

    const result = await m.service.exchange(CALLER_ARDA, {
      audience: "karda",
      subjectToken: undefined,
      workspaceId: "ws-1",
      orgId: "org-1",
    });

    expect(result).toEqual({
      accessToken: "signed.jwt.token",
      expiresIn: TOKEN_EXCHANGE_TTL_SECONDS,
    });
    expect(m.keys.sign).toHaveBeenCalledWith(
      {
        act: { sub: "arda" },
        org_id: "org-1",
        tenant_id: "tenant-1",
        workspace_id: "ws-1",
        mode: "service",
        scope: "tool:karda",
      },
      {
        audience: "karda",
        expiresInSec: TOKEN_EXCHANGE_TTL_SECONDS,
        jwtid: expect.any(String),
      },
    );
    // no `subject` key at all — service-mode tokens have no user behind them
    const signOpts = m.keys.sign.mock.calls[0]![1];
    expect(signOpts).not.toHaveProperty("subject");
  });

  it("rejects service mode with no workspace_id", async () => {
    m.pool.query.mockResolvedValueOnce({ rows: [{ product_code: "karda" }] });
    await expect(
      m.service.exchange(CALLER_ARDA, {
        audience: "karda",
        subjectToken: undefined,
        workspaceId: undefined,
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it("rejects (invalid_target) when the caller has no coverage of the declared workspace", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [{ product_code: "karda" }] })
      .mockResolvedValueOnce({ rows: [{ covered: false }] });
    await expect(
      m.service.exchange(CALLER_ARDA, {
        audience: "karda",
        subjectToken: undefined,
        workspaceId: "ws-not-mine",
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(m.keys.sign).not.toHaveBeenCalled();
  });

  it("defaults org_id to null when omitted", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [{ product_code: "karda" }] })
      .mockResolvedValueOnce({ rows: [{ covered: true }] })
      .mockResolvedValueOnce({ rows: [{ tenant_id: "tenant-1" }] });
    await m.service.exchange(CALLER_ARDA, {
      audience: "karda",
      subjectToken: undefined,
      workspaceId: "ws-1",
      orgId: undefined,
    });
    expect(m.keys.sign).toHaveBeenCalledWith(
      expect.objectContaining({ org_id: null }),
      expect.anything(),
    );
  });
});

describe("TokenExchangeService.exchange — OBO mode", () => {
  it("runtime grant preserves single-audience product OBO and signs only enrolled actor", async () => {
    const m = build(),
      sub = "usr_12345678-1234-4234-8234-123456789abc",
      org = "22345678-1234-4234-8234-123456789abc",
      workspace = "32345678-1234-4234-8234-123456789abc";
    m.keys.verify.mockReturnValue({
      aud: "ruyin-desktop",
      sub,
      sid: "central-fixture",
      active_org: org,
      active_workspace: workspace,
      exp: Date.now() / 1000 + 60,
    });
    m.pool.query
      .mockResolvedValueOnce({
        rows: [
          {
            product_code: "bidproposal",
            client_id: "bidproposal-client",
            release_channel: "stable",
          },
        ],
      })
      .mockResolvedValue({ rows: [] });
    const req = {
      audience: "atlas",
      scope: "runtime:atlas:bidproposal:draft",
      subjectToken: "desktop-server-held-token",
      workspaceId: undefined,
      orgId: undefined,
    };
    await m.service.exchange(
      { clientId: "runtime-gateway", productCode: null },
      req,
    );
    expect(m.keys.sign).toHaveBeenCalledWith(
      expect.objectContaining({
        act: { sub: "bidproposal" },
        client_id: "bidproposal-client",
        workspace_id: workspace,
        mode: "obo",
        scope: "tool:atlas",
        azp: "runtime-gateway",
      }),
      expect.objectContaining({
        audience: "atlas",
        subject: sub,
        expiresInSec: 60,
      }),
    );
    await expect(m.service.exchange(CALLER_ARDA, req)).rejects.toMatchObject({
      message: "invalid_request",
    });
  });
  for (const fault of [
    "expired",
    "workforce",
    "no-profile",
    "override",
    "wrong-audience",
    "no-session",
  ])
    it(`runtime grant refuses ${fault}`, async () => {
      const m = build();
      m.keys.verify.mockReturnValue({
        aud: fault === "wrong-audience" ? "arda" : "ruyin-desktop",
        sub: "usr_12345678-1234-4234-8234-123456789abc",
        sid: fault === "no-session" ? undefined : "central",
        active_org: "22345678-1234-4234-8234-123456789abc",
        active_workspace: "32345678-1234-4234-8234-123456789abc",
        realm: fault === "workforce" ? "workforce" : "customer",
        exp: fault === "expired" ? 0 : Date.now() / 1000 + 60,
      });
      m.pool.query.mockResolvedValue({ rows: [] });
      await expect(
        m.service.exchange(
          { clientId: "runtime-gateway", productCode: null },
          {
            audience: "atlas",
            scope: "runtime:atlas:bidproposal:draft",
            subjectToken: "server-token",
            workspaceId: fault === "override" ? "override" : undefined,
            orgId: undefined,
          },
        ),
      ).rejects.toThrow();
      expect(m.keys.sign).not.toHaveBeenCalled();
    });
  it("Office requires an active platform target and signs trusted client/channel binding", async () => {
    const m = build();
    m.keys.verify.mockReturnValue({
      aud: CALLER_ARDA.clientId,
      sub: "usr_123",
      active_org: "org-9",
      active_workspace: "ws-9",
    });
    m.pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ client_id: "office" }] })
      .mockResolvedValueOnce({ rows: [{ tenant_id: "tenant-9" }] })
      .mockResolvedValueOnce({ rows: [{ release_channel: "stable" }] })
      .mockResolvedValue({ rows: [] });
    await m.service.exchange(CALLER_ARDA, {
      audience: "office",
      subjectToken: "raw.user.token",
      workspaceId: undefined,
      orgId: undefined,
    });
    expect(m.keys.sign).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "tool:office",
        mode: "obo",
        client_id: "arda",
        release_channel: "stable",
      }),
      expect.objectContaining({ audience: "office", subject: "usr_123" }),
    );
  });
  it("Office absent from the platform registration is not a valid target", async () => {
    const m = build();
    m.pool.query.mockResolvedValue({ rows: [] });
    await expect(
      m.service.exchange(CALLER_ARDA, {
        audience: "office",
        subjectToken: "raw.user.token",
        workspaceId: undefined,
        orgId: undefined,
      }),
    ).rejects.toMatchObject({ message: "invalid_target" });
    expect(m.keys.sign).not.toHaveBeenCalled();
  });
  let m: Mocks;
  beforeEach(() => (m = build()));

  it("derives sub/org/workspace from the presented (self-verified) subject_token", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [{ product_code: "karda" }] }) // target
      .mockResolvedValueOnce({ rows: [{ tenant_id: "tenant-9" }] }); // resolveTenantId
    m.keys.verify.mockReturnValue({
      aud: CALLER_ARDA.clientId,
      sub: "usr_123",
      active_org: "org-9",
      active_workspace: "ws-9",
    });

    const result = await m.service.exchange(CALLER_ARDA, {
      audience: "karda",
      subjectToken: "raw.user.token",
      workspaceId: undefined,
      orgId: undefined,
    });

    expect(m.keys.verify).toHaveBeenCalledWith("raw.user.token");
    expect(result.accessToken).toBe("signed.jwt.token");
    expect(m.keys.sign).toHaveBeenCalledWith(
      {
        act: { sub: "arda" },
        org_id: "org-9",
        tenant_id: "tenant-9",
        workspace_id: "ws-9",
        mode: "obo",
        scope: "tool:karda",
      },
      {
        audience: "karda",
        subject: "usr_123",
        expiresInSec: TOKEN_EXCHANGE_TTL_SECONDS,
        jwtid: expect.any(String),
      },
    );
    // OBO never touches the D2 coverage query — target lookup + tenantId lookup + audit insert
    expect(m.pool.query).toHaveBeenCalledTimes(3);
  });

  it("rejects an invalid/expired subject_token", async () => {
    m.pool.query.mockResolvedValueOnce({ rows: [{ product_code: "karda" }] });
    m.keys.verify.mockImplementation(() => {
      throw new Error("jwt expired");
    });
    await expect(
      m.service.exchange(CALLER_ARDA, {
        audience: "karda",
        subjectToken: "bad.token",
        workspaceId: undefined,
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it("rejects a subject_token with no active_workspace (e.g. a service-mode S2S token)", async () => {
    m.pool.query.mockResolvedValueOnce({ rows: [{ product_code: "karda" }] });
    m.keys.verify.mockReturnValue({
      aud: CALLER_ARDA.clientId,
      sub: "arda",
      mode: "service",
    }); // no active_workspace
    await expect(
      m.service.exchange(CALLER_ARDA, {
        audience: "karda",
        subjectToken: "s2s.token",
        workspaceId: undefined,
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it("rejects a subject_token with no sub claim", async () => {
    m.pool.query.mockResolvedValueOnce({ rows: [{ product_code: "karda" }] });
    m.keys.verify.mockReturnValue({
      aud: CALLER_ARDA.clientId,
      active_workspace: "ws-9",
    });
    await expect(
      m.service.exchange(CALLER_ARDA, {
        audience: "karda",
        subjectToken: "weird.token",
        workspaceId: undefined,
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it("rejects a subject_token minted for a DIFFERENT client (cross-product OBO replay)", async () => {
    m.pool.query.mockResolvedValueOnce({ rows: [{ product_code: "karda" }] });
    // a real user token, validly signed, but aud='runos' — CALLER_ARDA (clientId
    // 'arda') presenting it must be rejected: this is exactly the single-
    // audience discipline product_210 §3.1 states ("A 的 token 到 B 必拒").
    m.keys.verify.mockReturnValue({
      aud: "runos",
      sub: "usr_1",
      active_workspace: "ws-9",
    });
    await expect(
      m.service.exchange(CALLER_ARDA, {
        audience: "karda",
        subjectToken: "runos-audienced.user.token",
        workspaceId: undefined,
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(m.keys.sign).not.toHaveBeenCalled();
  });
});

describe("TokenExchangeService.exchange — platform-face target (T2, aud=vxture)", () => {
  let m: Mocks;
  beforeEach(() => (m = build()));

  it("resolves the vxture sentinel via a DB-first lookup that falls back when no real row matches", async () => {
    // target lookup runs FIRST now (DB stays authoritative — post-review
    // hardening) and returns no row for the literal 'vxture' string (no such
    // product exists), THEN the D2 coverage query runs.
    m.pool.query
      .mockResolvedValueOnce({ rows: [] }) // target lookup: no product named 'vxture'
      .mockResolvedValueOnce({ rows: [{ covered: true }] }) // D2
      .mockResolvedValueOnce({ rows: [{ tenant_id: "tenant-1" }] })
      .mockResolvedValueOnce({ rows: [{ release_channel: "stable" }] }); // resolveTenantId

    const result = await m.service.exchange(CALLER_ARDA, {
      audience: PLATFORM_S2S_AUDIENCE,
      subjectToken: undefined,
      workspaceId: "ws-1",
      orgId: undefined,
    });

    expect(result.accessToken).toBe("signed.jwt.token");
    expect(m.pool.query).toHaveBeenCalledTimes(5); // target lookup + D2 + tenantId lookup + audit insert
    expect(m.keys.sign).toHaveBeenCalledWith(
      expect.objectContaining({
        act: { sub: "arda" },
        scope: `tool:${PLATFORM_S2S_AUDIENCE}`,
      }),
      expect.objectContaining({ audience: PLATFORM_S2S_AUDIENCE }),
    );
  });

  it("still enforces D2 coverage for platform-face self-service calls", async () => {
    m.pool.query.mockResolvedValueOnce({ rows: [{ covered: false }] });
    await expect(
      m.service.exchange(CALLER_ARDA, {
        audience: PLATFORM_S2S_AUDIENCE,
        subjectToken: undefined,
        workspaceId: "ws-not-mine",
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(m.keys.sign).not.toHaveBeenCalled();
  });

  it("OBO mode works against the vxture target too (target lookup only, no D2 query)", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [] }) // target lookup: no product named 'vxture'
      .mockResolvedValueOnce({ rows: [{ tenant_id: "tenant-1" }] })
      .mockResolvedValueOnce({ rows: [{ release_channel: "stable" }] }); // resolveTenantId
    m.keys.verify.mockReturnValue({
      aud: CALLER_ARDA.clientId,
      sub: "usr_1",
      active_org: "org-1",
      active_workspace: "ws-1",
    });
    const result = await m.service.exchange(CALLER_ARDA, {
      audience: PLATFORM_S2S_AUDIENCE,
      subjectToken: "user.access.token",
      workspaceId: undefined,
      orgId: undefined,
    });
    expect(result.accessToken).toBe("signed.jwt.token");
    // target lookup + tenantId lookup + audit insert — OBO skips D2
    expect(m.pool.query).toHaveBeenCalledTimes(4);
  });

  it("prefers a real product.products row over the sentinel when both could match (DB-first collision safety)", async () => {
    // Simulates the hypothetical future collision the sentinel-fallback
    // design guards against: a real active row happens to have
    // product_code='vxture'. The target lookup must be consulted (and its
    // result used) rather than short-circuited by the literal string check.
    m.pool.query
      .mockResolvedValueOnce({ rows: [{ product_code: "vxture" }] }) // a REAL row
      .mockResolvedValueOnce({ rows: [{ covered: true }] }) // D2
      .mockResolvedValueOnce({ rows: [{ tenant_id: "tenant-1" }] })
      .mockResolvedValueOnce({ rows: [{ release_channel: "stable" }] }); // resolveTenantId

    await m.service.exchange(CALLER_ARDA, {
      audience: PLATFORM_S2S_AUDIENCE,
      subjectToken: undefined,
      workspaceId: "ws-1",
      orgId: undefined,
    });

    // proves the DB was actually consulted for the target (not skipped via
    // an early sentinel return) — the defense this test guards. (+1 each for
    // the tenantId lookup and the audit insert that follow a successful mint.)
    expect(m.pool.query).toHaveBeenCalledTimes(5);
  });
});

describe("TokenExchangeService.exchange — audit trail (TD-034)", () => {
  let m: Mocks;
  beforeEach(() => (m = build()));

  it("appends a support.audit_logs row citing the exact jti the issued token carries", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [{ product_code: "karda" }] }) // target
      .mockResolvedValueOnce({ rows: [{ covered: true }] }) // D2
      .mockResolvedValueOnce({ rows: [{ tenant_id: "tenant-1" }] }) // resolveTenantId
      .mockResolvedValueOnce({ rows: [] }); // audit insert

    await m.service.exchange(CALLER_ARDA, {
      audience: "karda",
      subjectToken: undefined,
      workspaceId: "ws-1",
      orgId: "org-1",
    });

    const signedJti = (m.keys.sign.mock.calls[0]![1] as { jwtid: string })
      .jwtid;
    const [sql, params] = auditCall(m.pool.query) as [
      string,
      [string, string, string],
    ];
    expect(sql).toContain("insert into support.audit_logs");
    expect(sql).toContain("'system'");
    expect(sql).toContain("'oidc.token_exchange.issued'");
    expect(params[0]).toBe("00000000-0000-0000-0000-000000000000");
    expect(params[1]).toBe(signedJti);
    expect(JSON.parse(params[2])).toEqual({
      caller_product: "arda",
      target_product: "karda",
      mode: "service",
      workspace_id: "ws-1",
      org_id: "org-1",
      tenant_id: "tenant-1",
    });
  });

  it("does not fail the exchange when the audit write itself throws (best-effort)", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [{ product_code: "karda" }] })
      .mockResolvedValueOnce({ rows: [{ covered: true }] })
      .mockResolvedValueOnce({ rows: [{ tenant_id: "tenant-1" }] })
      .mockRejectedValueOnce(new Error("db unavailable"));

    const result = await m.service.exchange(CALLER_ARDA, {
      audience: "karda",
      subjectToken: undefined,
      workspaceId: "ws-1",
      orgId: undefined,
    });

    expect(result.accessToken).toBe("signed.jwt.token");
  });
});

describe("TokenExchangeService.exchange — platform-caller mode (console→atlas wiring)", () => {
  let m: Mocks;
  beforeEach(() => (m = build()));

  it("mints a service-mode token for an allowlisted platform-level caller, act.sub = caller clientId", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ client_id: "atlas" }] }) // target lookup (platform client) — no D2 query
      .mockResolvedValueOnce({ rows: [{ tenant_id: "tenant-1" }] }); // resolveTenantId

    const result = await m.service.exchange(CALLER_PLATFORM, {
      audience: "atlas",
      subjectToken: undefined,
      workspaceId: "ws-1",
      orgId: "org-1",
    });

    expect(result).toEqual({
      accessToken: "signed.jwt.token",
      expiresIn: TOKEN_EXCHANGE_TTL_SECONDS,
    });
    expect(m.keys.sign).toHaveBeenCalledWith(
      {
        act: { sub: "console" },
        org_id: "org-1",
        tenant_id: "tenant-1",
        workspace_id: "ws-1",
        mode: "service",
        scope: "tool:atlas",
      },
      {
        audience: "atlas",
        expiresInSec: TOKEN_EXCHANGE_TTL_SECONDS,
        jwtid: expect.any(String),
      },
    );
    /* The point of this assertion is "no D2 coverage query" (a platform caller
       has no caller product to check), so say that directly instead of pinning
       a total — the total moved on 2026-11-04 when target resolution gained the
       platform-client lookup, and a bare count doesn't tell you which query
       appeared. */
    const sqls = m.pool.query.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((q) => q.includes("as covered"))).toBe(false);
    // product lookup → platform-client lookup → tenantId → audit insert
    expect(sqls).toHaveLength(4);
  });

  it("rejects a non-allowlisted platform-level caller (unchanged invalid_client behavior)", async () => {
    await expect(
      m.service.exchange(CALLER_PLATFORM_UNLISTED, {
        audience: "atlas",
        subjectToken: undefined,
        workspaceId: "ws-1",
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(m.keys.sign).not.toHaveBeenCalled();
  });

  it("rejects an allowlisted caller with no workspace_id declared", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ client_id: "atlas" }] });
    await expect(
      m.service.exchange(CALLER_PLATFORM, {
        audience: "atlas",
        subjectToken: undefined,
        workspaceId: undefined,
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(m.keys.sign).not.toHaveBeenCalled();
  });

  it("rejects an allowlisted caller with a missing audience", async () => {
    await expect(
      m.service.exchange(CALLER_PLATFORM, {
        audience: undefined,
        subjectToken: undefined,
        workspaceId: "ws-1",
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(m.pool.query).not.toHaveBeenCalled();
  });

  it("writes the audit row with the caller clientId (not a product code) and mode=service", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ client_id: "atlas" }] })
      .mockResolvedValueOnce({ rows: [{ tenant_id: "tenant-1" }] }) // resolveTenantId
      .mockResolvedValueOnce({ rows: [] }); // audit insert

    await m.service.exchange(CALLER_PLATFORM, {
      audience: "atlas",
      subjectToken: undefined,
      workspaceId: "ws-1",
      orgId: undefined,
    });

    const audit = auditCall(m.pool.query) as [string, [string, string, string]];
    expect(String(audit[0])).toContain("insert into support.audit_logs");
    expect(JSON.parse(audit[1][2])).toEqual({
      caller_product: "console",
      target_product: "atlas",
      mode: "service",
      workspace_id: "ws-1",
      org_id: null,
      tenant_id: "tenant-1",
    });
  });
});

describe("TokenExchangeService.exchange — delegated-reporter mode (atlas→vxture, decision 3 PR C)", () => {
  let m: Mocks;
  beforeEach(() => (m = build()));

  const mintRequest = {
    audience: PLATFORM_S2S_AUDIENCE,
    subjectToken: undefined,
    workspaceId: undefined,
    orgId: undefined,
  };

  it("atlas → aud=vxture: mints act.sub=atlas, mode=service, delegated=true, NO workspace/org/tenant claims", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [{ client_id: "atlas" }] }) // reporter client row: active + platform
      .mockResolvedValueOnce({ rows: [] }); // audit insert

    const result = await m.service.exchange(CALLER_ATLAS, mintRequest);

    expect(result).toEqual({
      accessToken: "signed.jwt.token",
      expiresIn: TOKEN_EXCHANGE_TTL_SECONDS,
    });
    // Exact claim set: a stray workspace_id/org_id key (even null) would let a
    // provider read "bound to nothing" as "bound to null".
    expect(m.keys.sign).toHaveBeenCalledWith(
      {
        act: { sub: "atlas" },
        mode: "service",
        delegated: true,
        scope: `tool:${PLATFORM_S2S_AUDIENCE}`,
      },
      {
        audience: PLATFORM_S2S_AUDIENCE,
        expiresInSec: TOKEN_EXCHANGE_TTL_SECONDS,
        jwtid: expect.any(String),
      },
    );
    expect(m.keys.sign.mock.calls[0]![1]).not.toHaveProperty("subject");
    // No product lookup, no D2 coverage query: the only SQL before the audit
    // row is the reporter's own client-row check.
    const sqls = m.pool.query.mock.calls.map((c) => String(c[0]));
    expect(sqls).toHaveLength(2);
    expect(sqls[0]).toContain("appoidc.oidc_clients");
    expect(sqls[0]).toContain("client_kind = 'platform'");
    expect(m.pool.query.mock.calls[0]![1]).toEqual(["atlas"]);
    expect(sqls.some((q) => q.includes("as covered"))).toBe(false);
    expect(sqls.some((q) => q.includes("product.products"))).toBe(false);
  });

  it("audit row: caller_product=atlas, target_product=vxture, mode=service, delegated=true, empty workspace", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [{ client_id: "atlas" }] })
      .mockResolvedValueOnce({ rows: [] });
    await m.service.exchange(CALLER_ATLAS, mintRequest);
    const audit = auditCall(m.pool.query) as [string, [string, string, string]];
    expect(JSON.parse(audit[1][2])).toEqual({
      caller_product: "atlas",
      target_product: PLATFORM_S2S_AUDIENCE,
      mode: "service",
      workspace_id: "",
      org_id: null,
      tenant_id: null,
      delegated: true,
    });
  });

  it("atlas → any audience other than vxture: invalid_target (a reporter mints nothing else — not even a product or runos)", async () => {
    for (const audience of ["karda", "runos", "atlas"]) {
      await expect(
        m.service.exchange(CALLER_ATLAS, { ...mintRequest, audience }),
      ).rejects.toMatchObject({ message: "invalid_target" });
    }
    expect(m.keys.sign).not.toHaveBeenCalled();
    expect(m.pool.query).not.toHaveBeenCalled();
  });

  it("atlas with a declared workspace_id or org_id: invalid_request (the ticket has no workspace by design; silently dropping it is worse than refusing)", async () => {
    await expect(
      m.service.exchange(CALLER_ATLAS, { ...mintRequest, workspaceId: "ws-1" }),
    ).rejects.toMatchObject({ message: "invalid_request" });
    await expect(
      m.service.exchange(CALLER_ATLAS, { ...mintRequest, orgId: "org-1" }),
    ).rejects.toMatchObject({ message: "invalid_request" });
    expect(m.keys.sign).not.toHaveBeenCalled();
  });

  it("atlas with a missing audience: invalid_request", async () => {
    await expect(
      m.service.exchange(CALLER_ATLAS, { ...mintRequest, audience: undefined }),
    ).rejects.toMatchObject({ message: "invalid_request" });
  });

  it("atlas whose client row is not active / not client_kind=platform: invalid_client, nothing minted", async () => {
    m.pool.query.mockResolvedValueOnce({ rows: [] }); // no matching row
    await expect(
      m.service.exchange(CALLER_ATLAS, mintRequest),
    ).rejects.toMatchObject({ message: "invalid_client" });
    expect(m.keys.sign).not.toHaveBeenCalled();
    expect(
      m.pool.query.mock.calls.some((c) => String(c[0]).includes("audit_logs")),
    ).toBe(false);
  });

  it("console → aud=vxture: still invalid_target (workspace-service grant never mints a delegated ticket)", async () => {
    // One SQL only: the product lookup finds no row named "vxture", and
    // "vxture" is not a platform-level target, so resolveTargetProductCode
    // returns the L0 sentinel without a second query — which the
    // workspace-service grant then refuses as invalid_target.
    m.pool.query.mockResolvedValueOnce({ rows: [] });
    await expect(
      m.service.exchange(CALLER_PLATFORM, {
        audience: PLATFORM_S2S_AUDIENCE,
        subjectToken: undefined,
        workspaceId: "ws-1",
        orgId: undefined,
      }),
    ).rejects.toMatchObject({ message: "invalid_target" });
    expect(m.pool.query).toHaveBeenCalledTimes(1);
    expect(m.keys.sign).not.toHaveBeenCalled();
  });

  it("a platform-level client outside the allowlist (website) → aud=vxture: invalid_client, unchanged", async () => {
    await expect(
      m.service.exchange(CALLER_PLATFORM_UNLISTED, mintRequest),
    ).rejects.toMatchObject({ message: "invalid_client" });
    expect(m.pool.query).not.toHaveBeenCalled();
  });

  it("a product caller (arda) → aud=vxture: a normal T1 ticket — act.sub=arda, bound workspace, and NO delegated claim", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [] }) // product lookup: no row named vxture → sentinel (no platform-target query for "vxture")
      .mockResolvedValueOnce({ rows: [{ covered: true }] }) // D2
      .mockResolvedValueOnce({ rows: [{ tenant_id: "tenant-1" }] })
      .mockResolvedValueOnce({ rows: [{ release_channel: "stable" }] }); // resolveTenantId
    await m.service.exchange(CALLER_ARDA, {
      audience: PLATFORM_S2S_AUDIENCE,
      subjectToken: undefined,
      workspaceId: "ws-1",
      orgId: undefined,
    });
    const claims = m.keys.sign.mock.calls[0]![0] as Record<string, unknown>;
    expect(claims).toMatchObject({
      act: { sub: "arda" },
      workspace_id: "ws-1",
    });
    expect(claims).not.toHaveProperty("delegated");
  });

  it("atlas presenting a subject_token (OBO shape) does not reach the reporter branch: invalid_client", async () => {
    // A verified non-operator subject token on a platform-level client falls
    // through to the pre-existing T1 "no productCode" refusal (invalid_client)
    // — the reporter grant is service-shaped only, so OBO must not become a
    // second way in. Pin the exact code: a bare toThrow(BadRequestException)
    // would also pass if the reporter branch leaked its own invalid_request /
    // invalid_target.
    m.keys.verify.mockReturnValue({
      sub: "usr_1",
      aud: "atlas",
      active_workspace: "ws-1",
    });
    await expect(
      m.service.exchange(CALLER_ATLAS, {
        ...mintRequest,
        subjectToken: "user.jwt",
      }),
    ).rejects.toMatchObject({ message: "invalid_client" });
    expect(m.keys.sign).not.toHaveBeenCalled();
  });
});

describe("TokenExchangeService.exchange — operator-OBO mode (product_250 M-1)", () => {
  let m: Mocks;
  beforeEach(() => (m = build()));

  const CALLER_ADMIN = { clientId: "admin", productCode: null };
  const operatorClaims = (over: Record<string, unknown> = {}) => ({
    sub: "opr_11111111-1111-1111-1111-111111111111",
    aud: "admin",
    userType: "operator",
    operator_role: "superadmin",
    amr: ["pwd", "otp"],
    ...over,
  });

  it("mints an operator management token for a platform-level workforce client", async () => {
    m.keys.verify.mockReturnValue(operatorClaims());
    m.pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ client_id: "atlas" }] }) // resolveTargetProductCode → platform branch
      .mockResolvedValueOnce({ rows: [] }); // audit insert

    const result = await m.service.exchange(CALLER_ADMIN, {
      audience: "atlas",
      subjectToken: "operator.subject.jwt",
      workspaceId: undefined,
      orgId: undefined,
    });

    expect(result.accessToken).toBe("signed.jwt.token");
    expect(result.expiresIn).toBe(TOKEN_EXCHANGE_TTL_SECONDS);
    const [claims, opts] = m.keys.sign.mock.calls[0]!;
    expect(claims).toMatchObject({
      act: { sub: "admin" },
      mode: "operator",
      userType: "operator",
      realm: "workforce",
      scope: "mgmt:atlas",
    });
    expect(claims.org_id).toBeUndefined();
    expect(claims.workspace_id).toBeUndefined();
    expect(opts).toMatchObject({
      audience: "atlas",
      subject: "opr_11111111-1111-1111-1111-111111111111",
      expiresInSec: TOKEN_EXCHANGE_TTL_SECONDS,
    });
  });

  /* Note the subject token DOES carry both claims here — that is the point.
     They used to be mirrored into the OBO token so a provider could gate on
     step-up freshness; owner withdrew that clause 2026-08-13 (product_250 v0.4
     §M-2 补注) after atlas removed the only guard that read `amr`
     (vxture-atlas#167/#169) and runos never read either. A claim with no
     reject branch left anywhere should not sit in the token implying a check
     that no longer happens. */
  it("does not mirror amr/operator_role into the OBO token even when the subject has them", async () => {
    m.keys.verify.mockReturnValue(operatorClaims());
    m.pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ client_id: "atlas" }] })
      .mockResolvedValueOnce({ rows: [] });

    await m.service.exchange(CALLER_ADMIN, {
      audience: "atlas",
      subjectToken: "operator.subject.jwt",
      workspaceId: undefined,
      orgId: undefined,
    });

    const [claims] = m.keys.sign.mock.calls[0]!;
    expect("amr" in claims).toBe(false);
    expect("operator_role" in claims).toBe(false);
  });

  it("enforces single-audience discipline: subject token minted for another client is refused", async () => {
    m.keys.verify.mockReturnValue(operatorClaims({ aud: "some-other-rp" }));
    await expect(
      m.service.exchange(CALLER_ADMIN, {
        audience: "atlas",
        subjectToken: "operator.subject.jwt",
        workspaceId: undefined,
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(m.keys.sign).not.toHaveBeenCalled();
  });

  it("refuses the platform sentinel audience for operator tokens", async () => {
    m.keys.verify.mockReturnValue(operatorClaims());
    await expect(
      m.service.exchange(CALLER_ADMIN, {
        audience: PLATFORM_S2S_AUDIENCE,
        subjectToken: "operator.subject.jwt",
        workspaceId: undefined,
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(m.keys.sign).not.toHaveBeenCalled();
  });

  it("a customer user token via a platform-level client still fails invalid_client (T1 unchanged)", async () => {
    m.keys.verify.mockReturnValue({
      sub: "usr_2",
      aud: "console",
      userType: "tenant_user",
      active_workspace: "ws-1",
    });
    await expect(
      m.service.exchange(CALLER_PLATFORM, {
        audience: "arda",
        subjectToken: "customer.subject.jwt",
        workspaceId: undefined,
        orgId: undefined,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(m.keys.sign).not.toHaveBeenCalled();
  });

  it("writes the audit row with the workforce client as caller and mode=operator", async () => {
    m.keys.verify.mockReturnValue(operatorClaims());
    m.keys.sign.mockImplementation(
      (_claims: Record<string, unknown>, opts: { jwtid: string }) => {
        void opts.jwtid;
        return "signed.jwt.token";
      },
    );
    m.pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ client_id: "atlas" }] })
      .mockResolvedValueOnce({ rows: [] });

    await m.service.exchange(CALLER_ADMIN, {
      audience: "atlas",
      subjectToken: "operator.subject.jwt",
      workspaceId: undefined,
      orgId: undefined,
    });

    const audit = auditCall(m.pool.query) as [string, [string, string, string]];
    expect(String(audit[0])).toContain("insert into support.audit_logs");
    expect(JSON.parse(audit[1][2])).toMatchObject({
      caller_product: "admin",
      target_product: "atlas",
      mode: "operator",
    });
  });
});

/**
 * `scope` 是**跨仓契约**，不是本仓的内部细节（vxture-atlas TD-036）。
 *
 * Atlas 的 `S2sAuthGuard` 此前只把 `scope` 读进上下文、从不比对——真正撑住数据面与
 * 管理面隔离的是 `mode` 检查（operator 票不带 `obo|service`）。Atlas 要把 `scope`
 * 也断言上去补齐纵深，而那件事**卡在一个只有本仓能回答的事实**上：平台是不是给每
 * 一张在飞的 S2S 票都签了 `scope`。答案是「是」，依据就是下面这几条路径。
 *
 * 这一组的职责与上面各 describe 里那些顺带的 scope 断言不同：那些验的是"这个场景
 * 签出的票长什么样"，这一组验的是**"没有任何一条签发路径可以不带 scope"**。谁把
 * `scope` 改成条件式、或加了第四条不带它的签发路径，红的是这里——而不是 atlas 在
 * 生产上 401 掉 karda 的活流量。
 *
 * 删这一组之前请先确认 atlas 已经撤掉那两行断言，否则等于单方面解除了一个它正在
 * 依赖的保证。
 */
describe("TokenExchangeService.exchange — scope 是跨仓契约（atlas TD-036）", () => {
  let m: Mocks;
  beforeEach(() => (m = build()));

  const scopeOf = (): unknown =>
    (m.keys.sign.mock.calls[0]![0] as Record<string, unknown>)["scope"];

  it("service 模式签出的 S2S 票带 tool:{target}", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ client_id: "atlas" }] })
      .mockResolvedValueOnce({ rows: [{ covered: true }] })
      .mockResolvedValueOnce({ rows: [{ tenant_id: "tenant-1" }] });

    await m.service.exchange(CALLER_ARDA, {
      audience: "atlas",
      subjectToken: undefined,
      workspaceId: "ws-1",
      orgId: "org-1",
    });

    expect(scopeOf()).toBe("tool:atlas");
  });

  it("OBO 模式签出的 S2S 票带 tool:{target}", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ client_id: "atlas" }] })
      .mockResolvedValueOnce({ rows: [{ tenant_id: "tenant-9" }] });
    m.keys.verify.mockReturnValue({
      aud: CALLER_ARDA.clientId,
      sub: "usr_123",
      active_org: "org-9",
      active_workspace: "ws-9",
    });

    await m.service.exchange(CALLER_ARDA, {
      audience: "atlas",
      subjectToken: "raw.user.token",
      workspaceId: undefined,
      orgId: undefined,
    });

    expect(scopeOf()).toBe("tool:atlas");
  });

  it("平台级调用方（console→atlas）签出的 S2S 票带 tool:{target}", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ client_id: "atlas" }] })
      .mockResolvedValueOnce({ rows: [{ tenant_id: "tenant-1" }] });

    await m.service.exchange(CALLER_PLATFORM, {
      audience: "atlas",
      subjectToken: undefined,
      workspaceId: "ws-1",
      orgId: "org-1",
    });

    expect(scopeOf()).toBe("tool:atlas");
  });

  it("operator 模式签的是 mgmt:{target}——与 S2S 面结构性不同，这是隔离的另一半", async () => {
    m.keys.verify.mockReturnValue({
      sub: "opr_11111111-1111-1111-1111-111111111111",
      aud: "admin",
      userType: "operator",
      operator_role: "superadmin",
      amr: ["pwd", "otp"],
    });
    m.pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ client_id: "atlas" }] })
      .mockResolvedValueOnce({ rows: [] });

    await m.service.exchange(
      { clientId: "admin", productCode: null },
      {
        audience: "atlas",
        subjectToken: "operator.subject.jwt",
        workspaceId: undefined,
        orgId: undefined,
      },
    );

    /* 两个面的 scope 前缀必须不同：atlas 两侧各断言各的，前缀一旦相同，
       "任一面的票在另一面必然 401" 这句话就不再成立。 */
    expect(scopeOf()).toBe("mgmt:atlas");
    expect(String(scopeOf()).startsWith("tool:")).toBe(false);
  });

  it("scope 由 target 派生，调用方给不进来", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ client_id: "atlas" }] })
      .mockResolvedValueOnce({ rows: [{ covered: true }] })
      .mockResolvedValueOnce({ rows: [{ tenant_id: "tenant-1" }] });

    await m.service.exchange(CALLER_ARDA, {
      audience: "atlas",
      subjectToken: undefined,
      workspaceId: "ws-1",
      orgId: "org-1",
      /* 请求体里塞一个 scope：它不在 grant 的入参形状里，必须被完全忽略，而不是
         覆盖签出的值——否则调用方可以自签任意 scope，纵深当场失效。 */
      ...({ scope: "mgmt:atlas" } as Record<string, unknown>),
    } as Parameters<typeof m.service.exchange>[1]);

    expect(scopeOf()).toBe("tool:atlas");
  });
});

describe("TokenExchangeService.exchange — health-reader mode (platform-api→atlas, #562)", () => {
  let m: Mocks;
  beforeEach(() => (m = build()));

  const CALLER_PLATFORM_API = { clientId: "platform-api", productCode: null };
  const req = {
    audience: "atlas",
    subjectToken: undefined,
    workspaceId: undefined,
    orgId: undefined,
  };

  it("platform-api → aud=atlas: mints act.sub=platform-api, mode=service, scope=health:atlas, NO workspace/org", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [{ client_id: "atlas" }] }) // resolveTargetProductCode: atlas oidc_clients row
      .mockResolvedValueOnce({ rows: [{ client_id: "platform-api" }] }) // caller client row: active + platform
      .mockResolvedValueOnce({ rows: [] }); // audit insert

    const result = await m.service.exchange(CALLER_PLATFORM_API, req);

    expect(result).toEqual({
      accessToken: "signed.jwt.token",
      expiresIn: TOKEN_EXCHANGE_TTL_SECONDS,
    });
    expect(m.keys.sign).toHaveBeenCalledWith(
      { act: { sub: "platform-api" }, mode: "service", scope: "health:atlas" },
      {
        audience: "atlas",
        expiresInSec: TOKEN_EXCHANGE_TTL_SECONDS,
        jwtid: expect.any(String),
      },
    );
    // No tool:/mgmt: scope, no workspace binding.
    const signed = m.keys.sign.mock.calls[0]![0] as Record<string, unknown>;
    expect(signed.scope).toBe("health:atlas");
    expect(signed).not.toHaveProperty("workspace_id");
    expect(signed).not.toHaveProperty("delegated");
  });

  it("platform-api with a declared workspace_id: invalid_request (health ticket has no tenant context)", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ client_id: "atlas" }] });
    await expect(
      m.service.exchange(CALLER_PLATFORM_API, { ...req, workspaceId: "ws-1" }),
    ).rejects.toMatchObject({ message: "invalid_request" });
    expect(m.keys.sign).not.toHaveBeenCalled();
  });

  it("platform-api → aud=vxture: invalid_target (health-reader never mints the delegated-reporter audience)", async () => {
    // Health readers may only target Atlas, regardless of catalog state.
    m.pool.query.mockResolvedValue({ rows: [] });
    await expect(
      m.service.exchange(CALLER_PLATFORM_API, {
        ...req,
        audience: PLATFORM_S2S_AUDIENCE,
      }),
    ).rejects.toMatchObject({ message: "invalid_target" });
    expect(m.keys.sign).not.toHaveBeenCalled();
  });
  it.each(["runos", "arda", "ATLAS", "vxture"])(
    "refuses other target %s without looking up catalog products",
    async (audience) => {
      await expect(
        m.service.exchange(CALLER_PLATFORM_API, { ...req, audience }),
      ).rejects.toMatchObject({ message: "invalid_target" });
      expect(m.pool.query).not.toHaveBeenCalled();
      expect(m.keys.sign).not.toHaveBeenCalled();
    },
  );

  it.each(["workspaceId", "orgId"] as const)(
    "refuses declared %s before any lookup",
    async (field) => {
      await expect(
        m.service.exchange(CALLER_PLATFORM_API, { ...req, [field]: "context" }),
      ).rejects.toMatchObject({ message: "invalid_request" });
      expect(m.pool.query).not.toHaveBeenCalled();
    },
  );

  it("requires an active platform Atlas client, without product-catalog fallback", async () => {
    m.pool.query.mockResolvedValue({ rows: [] });
    await expect(
      m.service.exchange(CALLER_PLATFORM_API, req),
    ).rejects.toMatchObject({ message: "invalid_target" });
    expect(m.pool.query).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(
        /oidc_clients[\s\S]*status = 'active'[\s\S]*client_kind = 'platform'/,
      ),
      ["atlas"],
    );
    expect(m.keys.sign).not.toHaveBeenCalled();
  });

  it("requires the caller to remain an active platform client", async () => {
    m.pool.query
      .mockResolvedValueOnce({ rows: [{ client_id: "atlas" }] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(
      m.service.exchange(CALLER_PLATFORM_API, req),
    ).rejects.toMatchObject({ message: "invalid_client" });
    expect(m.pool.query).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(/status = 'active'[\s\S]*client_kind = 'platform'/),
      ["platform-api"],
    );
    expect(m.keys.sign).not.toHaveBeenCalled();
  });

  it("rejects a missing audience", async () => {
    await expect(
      m.service.exchange(CALLER_PLATFORM_API, { ...req, audience: undefined }),
    ).rejects.toMatchObject({ message: "invalid_request" });
    expect(m.keys.sign).not.toHaveBeenCalled();
  });
});

// ============================================================================
// Trusted lifecycle channel registration
// ============================================================================
describe("registered lifecycle channel authority", () => {
  it.each(["stable", "beta", "canary"])(
    "keeps product identity and binds %s from the registry",
    async (channel) => {
      const m = build();
      m.pool.query.mockImplementation(async (sql: string) => {
        if (sql.includes("select c.release_channel"))
          return { rows: [{ release_channel: channel }] };
        if (sql.includes("select p.product_code, c.release_channel"))
          return { rows: [{ product_code: "arda", release_channel: channel }] };
        if (sql.includes(" as covered")) return { rows: [{ covered: true }] };
        if (sql.includes("tenant_id"))
          return { rows: [{ tenant_id: "tenant" }] };
        return { rows: [] };
      });
      const caller = {
        clientId: "unexpected-client-name",
        productCode: "arda",
      };
      await m.service.exchange(caller, {
        audience: "vxture",
        scope: PROVISIONING_READ_SCOPE,
        subjectToken: undefined,
        workspaceId: undefined,
        orgId: undefined,
      });
      expect(m.keys.sign.mock.calls[0]?.[0]).toMatchObject({
        act: { sub: "arda" },
        client_id: caller.clientId,
        release_channel: channel,
      });
      expect(m.pool.query.mock.calls[0]?.[1]).toEqual([
        caller.clientId,
        "arda",
      ]);
    },
  );
  it.each([undefined, "invalid"])(
    "refuses an unregistered discovery channel %j",
    async (release_channel) => {
      const m = build();
      m.pool.query.mockResolvedValue({
        rows: [{ product_code: "arda", release_channel }],
      });
      await expect(
        m.service.exchange(CALLER_ARDA, {
          audience: "vxture",
          scope: PROVISIONING_READ_SCOPE,
          subjectToken: undefined,
          workspaceId: undefined,
          orgId: undefined,
        }),
      ).rejects.toThrow("invalid_client");
      expect(m.keys.sign).not.toHaveBeenCalled();
    },
  );
});

// ============================================================================
// Isolated PostgreSQL enrollment, live context and least-privilege verification.
// ============================================================================
it.runIf(Boolean(process.env.RUNTIME_TEST_DATABASE_URL))(
  "runtime migration replay and live admission reject revocation and stale context",
  async () => {
    const { default: pg } = await import("pg");
    const { readFile } = await import("node:fs/promises");
    const { randomUUID } = await import("node:crypto");
    const pool = new pg.Pool({
      connectionString: process.env.RUNTIME_TEST_DATABASE_URL,
    });
    try {
      await pool.query(`CREATE SCHEMA product;CREATE SCHEMA account;CREATE SCHEMA tenancy;CREATE SCHEMA appoidc;CREATE SCHEMA metering;CREATE SCHEMA session;
 CREATE TABLE product.products(id uuid PRIMARY KEY,product_code text,status text,deleted_at timestamptz);
 CREATE TABLE product.plan_versions(id uuid PRIMARY KEY,is_locked boolean);
 CREATE TABLE product.plan_components(plan_version_id uuid,product_id uuid);
 CREATE TABLE account.users(id uuid PRIMARY KEY,status text,deleted_at timestamptz);
 CREATE TABLE tenancy.tenants(id uuid PRIMARY KEY,status text,deleted_at timestamptz);
 CREATE TABLE tenancy.tenant_memberships(user_id uuid,tenant_id uuid,status text);
 CREATE TABLE tenancy.workspaces(id uuid PRIMARY KEY,tenant_id uuid,status text,deleted_at timestamptz);
 CREATE TABLE tenancy.workspace_memberships(user_id uuid,workspace_id uuid,tenant_id uuid,status text);
 CREATE TABLE appoidc.oidc_clients(client_id text,product_id uuid,status text,realm text,client_kind text,release_channel text,token_endpoint_auth_method text);
 CREATE TABLE metering.subscriptions(id uuid PRIMARY KEY,plan_version_id uuid,workspace_id uuid,tenant_id uuid,deleted_at timestamptz,status text,start_at timestamptz,end_at timestamptz,trial_end_at timestamptz);
 CREATE TABLE metering.product_seats(subscription_id uuid,workspace_id uuid,product_id uuid,user_id uuid,revoked_at timestamptz);
 CREATE TABLE session.auth_sessions(sid text,user_id uuid,realm text,status text,revoked_at timestamptz,expires_at timestamptz,active_org_id uuid,active_workspace_id uuid);
 CREATE TABLE session.oidc_session_clients(sid text,client_id text);`);
      let sql = await readFile(
        new URL(
          "../../../../deploy/database/migrations/2027-01-10-runtime-gateway.sql",
          import.meta.url,
        ),
        "utf8",
      );
      const prefix = process.env.RUNTIME_TEST_ROLE_PREFIX!;
      for (const role of [
        "svc_runtime_gateway",
        "svc_auth_bff",
        "svc_console_bff",
        "svc_platform_api",
        "platform_svc",
      ])
        sql = sql.replaceAll(role, prefix + "_" + role);
      await pool.query(sql);
      await pool.query(sql);
      const product = randomUUID(),
        user = randomUUID(),
        tenant = randomUUID(),
        workspace = randomUUID(),
        plan = randomUUID(),
        subscription = randomUUID();
      await pool.query(
        "INSERT INTO product.products VALUES($1,'jadera','active',null)",
        [product],
      );
      await pool.query("INSERT INTO account.users VALUES($1,'active',null)", [
        user,
      ]);
      await pool.query("INSERT INTO tenancy.tenants VALUES($1,'active',null)", [
        tenant,
      ]);
      await pool.query(
        "INSERT INTO tenancy.tenant_memberships VALUES($1,$2,'active')",
        [user, tenant],
      );
      await pool.query(
        "INSERT INTO tenancy.workspaces VALUES($1,$2,'active',null)",
        [workspace, tenant],
      );
      await pool.query(
        "INSERT INTO tenancy.workspace_memberships VALUES($1,$2,$3,'active')",
        [user, workspace, tenant],
      );
      await pool.query(
        "INSERT INTO appoidc.oidc_clients VALUES('jadera-client',$1,'active','customer','product','stable','client_secret_basic'),('atlas',null,'active','customer','platform','stable','client_secret_basic'),('runtime-gateway',null,'active','customer','platform','stable','client_secret_basic'),('ruyin-desktop',null,'active','customer','platform','stable','client_secret_basic')",
        [product],
      );
      await pool.query("INSERT INTO product.plan_versions VALUES($1,true)", [
        plan,
      ]);
      await pool.query("INSERT INTO product.plan_components VALUES($1,$2)", [
        plan,
        product,
      ]);
      await pool.query(
        "INSERT INTO metering.subscriptions VALUES($1,$2,$3,$4,null,'active',now()-interval '1 day',null,null)",
        [subscription, plan, workspace, tenant],
      );
      await pool.query(
        "INSERT INTO metering.product_seats VALUES($1,$2,$3,$4,null)",
        [subscription, workspace, product, user],
      );
      await pool.query(
        "INSERT INTO session.auth_sessions VALUES('session',$1,'customer','active',null,now()+interval '1 hour',$2,$3)",
        [user, tenant, workspace],
      );
      await pool.query(
        "INSERT INTO session.oidc_session_clients VALUES('session','ruyin-desktop')",
      );
      const keys = {
        verify: vi.fn().mockReturnValue({
          aud: "ruyin-desktop",
          sub: "usr_" + user,
          sid: "session",
          active_org: tenant,
          active_workspace: workspace,
          realm: "customer",
          exp: Date.now() / 1000 + 300,
        }),
        sign: vi.fn().mockReturnValue("fixture-ticket"),
      };
      // Audit persistence is independent of admission; do not create a misleading audit schema fixture.
      const admissionPool = {
        query: (query: string, params: unknown[]) =>
          query.includes("insert into support.audit_logs")
            ? Promise.resolve({ rows: [] })
            : pool.query(query, params),
      };
      const service = new TokenExchangeService(
        admissionPool as unknown as import("pg").Pool,
        keys as unknown as OidcKeyService,
      );
      const caller = { clientId: "runtime-gateway", productCode: null },
        request = {
          audience: "atlas",
          scope: "runtime:atlas:jadera:draft",
          subjectToken: "fixture",
          workspaceId: undefined,
          orgId: undefined,
        };
      await expect(service.exchange(caller, request)).rejects.toThrow(
        "runtime_admission_denied",
      );
      await pool.query(
        "INSERT INTO product.runtime_gateway_profiles VALUES($1,'stable','draft','jadera-client','registered-chat',true)",
        [product],
      );
      expect(await service.exchange(caller, request)).toMatchObject({
        accessToken: "fixture-ticket",
        expiresIn: 60,
      });
      for (const mutation of [
        "UPDATE session.auth_sessions SET revoked_at=now()",
        "UPDATE session.auth_sessions SET active_workspace_id=null",
        "UPDATE metering.product_seats SET revoked_at=now()",
        "UPDATE tenancy.workspace_memberships SET status='inactive'",
        "UPDATE appoidc.oidc_clients SET status='disabled' WHERE client_id='jadera-client'",
        "UPDATE appoidc.oidc_clients SET status='disabled' WHERE client_id='ruyin-desktop'",
      ]) {
        await pool.query("BEGIN");
        await pool.query(mutation);
        try {
          await expect(service.exchange(caller, request)).rejects.toThrow(
            "runtime_admission_denied",
          );
        } finally {
          await pool.query("ROLLBACK");
        }
      }
      const client = await pool.connect();
      try {
        await client.query("SET ROLE " + prefix + "_svc_runtime_gateway");
        expect(
          (
            await client.query(
              "SELECT endpoint_code FROM product.runtime_gateway_profiles",
            )
          ).rowCount,
        ).toBe(1);
        await expect(
          client.query(
            "UPDATE product.runtime_gateway_profiles SET enabled=false",
          ),
        ).rejects.toThrow(/permission denied/);
        await expect(
          client.query("SELECT * FROM account.users"),
        ).rejects.toThrow(/permission denied/);
      } finally {
        await client.query("RESET ROLE");
        client.release();
      }
    } finally {
      await pool.end();
    }
  },
  60000,
);
