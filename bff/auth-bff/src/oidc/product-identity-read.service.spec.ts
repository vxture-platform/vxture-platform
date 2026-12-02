/**
 * Display-only membership and KYC query boundaries.
 * @package @vxture/bff-auth
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { ProductIdentityReadService } from "./product-identity-read.service";

// ============================================================================
// Identity presentation cannot imply product eligibility.
// ============================================================================
const build = () => {
  const query = vi.fn(async (_sql: string, _params?: unknown[]) => ({
    rows: [] as Record<string, unknown>[],
  }));
  return {
    query,
    reads: new ProductIdentityReadService({ query } as unknown as Pool),
  };
};
const user = "00000000-0000-0000-0000-000000000001";
const row = {
  tenant_id: "00000000-0000-0000-0000-000000000002",
  tenant_name: "Legal name",
  display_name: " Short ",
  tenant_type: "organization",
  tenant_default: true,
  workspace_id: "00000000-0000-0000-0000-000000000003",
  workspace_name: "Team",
  workspace_default: true,
};
describe("personal KYC presentation", () => {
  it.each([
    { status: "verified", expected: true },
    { status: "unverified", expected: false },
    { status: "pending", expected: false },
    { status: "rejected", expected: false },
    { status: "unexpected", expected: null },
  ])(
    "represents $status without inferring from phone",
    async ({ status, expected }) => {
      const t = build();
      t.query.mockResolvedValue({ rows: [{ status }] });
      expect(await t.reads.realNameVerified(user)).toBe(expected);
      expect(t.query).toHaveBeenCalledWith(
        "select status from kyc.user_kycs where user_id=$1",
        [user],
      );
    },
  );
  it("keeps missing KYC unknown and outages distinct", async () => {
    const t = build();
    expect(await t.reads.realNameVerified(user)).toBeNull();
    t.query.mockRejectedValue(new Error("unavailable"));
    await expect(t.reads.realNameVerified(user)).rejects.toMatchObject({
      status: 503,
    });
  });
});
describe("current-subject scope options", () => {
  it("returns display names and defaults without roles, seats or authorization", async () => {
    const t = build();
    t.query.mockResolvedValue({ rows: [row] });
    const page = await t.reads.options(user, {});
    expect(page).toEqual({
      items: [
        {
          tenant_id: row.tenant_id,
          name: row.tenant_name,
          display_name: "Short",
          type: "organization",
          is_default: true,
          workspace: { id: row.workspace_id, name: "Team", is_default: true },
        },
      ],
      nextCursor: null,
      authorization: "membership_only",
    });
    expect(t.query.mock.calls[0]?.[1]).toEqual([user, null, null, 101]);
  });
  it.each([
    { userId: "other" },
    { tenantId: "other" },
    { workspace_id: "other" },
    { limit: "0" },
    { limit: "201" },
    { limit: 100 },
    { cursor: "garbage" },
  ])("rejects ambiguous or forged input %j", async (query) => {
    const t = build();
    await expect(t.reads.options(user, query)).rejects.toThrow();
    expect(t.query).not.toHaveBeenCalled();
  });
  it("binds a navigation cursor to the authenticated subject", async () => {
    const t = build();
    t.query.mockResolvedValue({ rows: [row, row] });
    const first = await t.reads.options(user, { limit: "1" });
    expect(first.nextCursor).toBeTruthy();
    t.query.mockClear();
    await expect(
      t.reads.options("another", { cursor: first.nextCursor }),
    ).rejects.toThrow("invalid_identity_options_cursor");
    expect(t.query).not.toHaveBeenCalled();
    await t.reads.options(user, { cursor: first.nextCursor });
    expect(t.query.mock.calls[0]?.[1]).toEqual([
      user,
      row.tenant_id,
      row.workspace_id,
      101,
    ]);
  });
});
// ============================================================================
// Workforce lookup is exact and intentionally excludes platform permissions.
// ============================================================================
describe("exact workforce lookup", () => {
  it("returns only display identity and account state", async () => {
    const t = build();
    t.query.mockResolvedValue({
      rows: [
        { display_name: "Ops", username: "private-login", status: "inactive" },
      ],
    });
    expect(await t.reads.workforceSubject("opr_" + user)).toEqual({
      sub: "opr_" + user,
      display_name: "Ops",
      active: false,
    });
  });
  it.each([undefined, "usr_" + user, "opr_unknown", "*", user])(
    "rejects non-workforce or unbounded lookup %j",
    async (subject) => {
      const t = build();
      await expect(t.reads.workforceSubject(subject)).rejects.toThrow(
        "invalid_workforce_subject",
      );
      expect(t.query).not.toHaveBeenCalled();
    },
  );
  it("returns not found instead of an invented employee", async () => {
    const t = build();
    await expect(t.reads.workforceSubject("opr_" + user)).rejects.toThrow(
      "workforce_subject_not_found",
    );
  });
});
