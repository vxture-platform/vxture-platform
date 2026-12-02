/**
 * Verify proof-bound identity ordering through the PostgreSQL repository boundary.
 * @package @vxture/service-account
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-12-02
 */
import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { CustomerSecurityMutation } from "../types/account.types";
import { PgUserRepository } from "./pg-user.repository";

// ============================================================================
// Controlled transaction responses; no database or background process.
// ============================================================================
function fixture(subjects: string[]) {
  const query = vi.fn(async (sql: string) => {
    if (sql.startsWith("select u.phone"))
      return {
        rows: [
          {
            phone: "+8613800138000",
            email: null,
            account: "account",
            phone_verified: true,
            email_verified: false,
            account_login_disabled: false,
            email_login_disabled: false,
            password_hash: null,
            account_changed_at: null,
            mfa_version: null,
          },
        ],
      };
    if (sql.startsWith("select provider, provider_subject"))
      return {
        rows: [
          ...subjects.map((provider_subject) => ({
            provider: "google",
            provider_subject,
          })),
          { provider: "github", provider_subject: "unrelated-subject" },
        ],
      };
    if (
      ["begin", "commit", "rollback"].includes(sql) ||
      sql.startsWith("delete from identity.identities") ||
      sql.startsWith("update session.auth_sessions") ||
      sql.startsWith("update session.refresh_tokens")
    )
      return { rows: [] };
    throw new Error(`Unexpected transaction query: ${sql}`);
  });
  const release = vi.fn();
  const pool = { connect: vi.fn(async () => ({ query, release })) };
  return {
    repo: new PgUserRepository(pool as unknown as Pool),
    query,
    release,
  };
}
function mutation(identitySubjects: string[]): CustomerSecurityMutation {
  return {
    operation: "identity-unlink",
    target: "google",
    expectedPasswordHash: null,
    snapshot: {
      phone: "+8613800138000",
      email: null,
      account: "account",
      phoneVerified: true,
      emailVerified: false,
      accountLoginDisabled: false,
      hasPassword: false,
      identitySubjects,
    },
  };
}

// ============================================================================
// Proof compatibility and atomic rejection of changed provider bindings.
// ============================================================================
describe("PostgreSQL identity unlink proof ordering", () => {
  it("accepts shuffled case-sensitive and Unicode subjects in issuer order", async () => {
    const f = fixture(["ä", "z", "\uE000", "a", "😀", "Z", "A", "a"]);
    await f.repo.applySelfSecurity(
      "user",
      mutation(["A", "Z", "a", "a", "z", "ä", "😀", "\uE000"]),
    );
    expect(f.query).toHaveBeenCalledWith(
      "delete from identity.identities where user_id=$1 and provider=$2",
      ["user", "google"],
    );
    expect(f.query).toHaveBeenCalledWith("commit");
    expect(f.query).not.toHaveBeenCalledWith("rollback");
    expect(f.release).toHaveBeenCalledOnce();
  });
  it.each([
    ["A", "a", "ä", "Z"],
    ["A", "Z", "changed", "ä"],
    ["A", "Z", "a"],
  ])(
    "rejects an incompatible proof %j without deleting bindings",
    async (...proof) => {
      const f = fixture(["ä", "a", "Z", "A"]);
      await expect(
        f.repo.applySelfSecurity("user", mutation(proof)),
      ).rejects.toThrow("security_proof_stale");
      expect(
        f.query.mock.calls.some(([sql]) => sql.startsWith("delete ")),
      ).toBe(false);
      expect(f.query).toHaveBeenCalledWith("rollback");
      expect(f.query).not.toHaveBeenCalledWith("commit");
      expect(f.release).toHaveBeenCalledOnce();
    },
  );
});
