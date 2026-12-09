/**
 * Exercise SQL references against authoritative DDL declarations.
 * @package @vxture/scripts
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-11-25
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const guard = fileURLToPath(
  new URL("./check-schema-residue.mjs", import.meta.url),
);

function check(ddl, query, relativePath = "bff/query.ts") {
  const root = mkdtempSync(join(tmpdir(), "schema-residue-"));
  try {
    mkdirSync(join(root, "deploy/database/ddl"), { recursive: true });
    const queryFile = join(root, relativePath);
    mkdirSync(dirname(queryFile), { recursive: true });
    writeFileSync(join(root, "deploy/database/ddl/10_session.sql"), ddl);
    writeFileSync(queryFile, query);
    return spawnSync(process.execPath, [guard], {
      cwd: root,
      encoding: "utf8",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("accepts ordinary and idempotent DDL tables", () => {
  const result = check(
    "CREATE TABLE session.auth_sessions (id text);\n  create table if not exists session.identity_events2 (id text);",
    "SELECT * FROM session.auth_sessions JOIN session.identity_events2 USING (id)",
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("rejects missing tables in a schema introduced by idempotent DDL", () => {
  const result = check(
    "CREATE TABLE IF NOT EXISTS session.identity_events (id text);",
    "SELECT * FROM session.identity_missing",
  );
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /session\.identity_missing/);
});

test("rejects retired schema references even with valid declarations", () => {
  const result = check(
    "CREATE TABLE IF NOT EXISTS session.identity_events (id text);",
    "SELECT * FROM iam.roles",
  );
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /iam\.roles/);
});

test("does not allow verification tables in application code", () => {
  const result = check(
    "CREATE TABLE IF NOT EXISTS public.vx_principal_no_backup_v3 (id text);",
    "SELECT * FROM public.s05_write_probe",
  );
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /public\.s05_write_probe/);
});

// ============================================================================
// Historical Office references stay limited to their exact file and table pair.
// ============================================================================
const officeDdl = "CREATE TABLE product.office_sessions (id text);";
const officeVerification =
  "bff/opera-bff/src/routers/product-office.itest.spec.ts";
const officeMigration =
  "deploy/database/migrations/2027-01-13-office-product-module.sql";

test("allows the owning Office verification fixture to preserve legacy profile evidence", () => {
  const result = check(
    officeDdl,
    "INSERT INTO product.office_profiles VALUES ('fixture');\nSELECT * FROM product.office_profiles;",
    officeVerification,
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("allows only the Office retirement migration's legacy emptiness check", () => {
  const result = check(
    officeDdl,
    "IF EXISTS(SELECT 1 FROM product.office_profiles) THEN RAISE EXCEPTION 'OFFICE_LEGACY_PROFILES_NOT_EMPTY'; END IF;",
    officeMigration,
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

for (const relativePath of [
  "services/infrastructure/office/src/office-session.repository.ts",
  "deploy/database/migrations/2027-01-14-office-other.sql",
  "bff/opera-bff/src/routers/product-office-other.itest.spec.ts",
]) {
  test(`rejects legacy Office table references outside the approved paths: ${relativePath}`, () => {
    const result = check(
      officeDdl,
      "SELECT * FROM product.office_profiles;",
      relativePath,
    );
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /product\.office_profiles/);
  });
}

for (const relativePath of [officeVerification, officeMigration]) {
  test(`rejects another missing table inside the approved Office path: ${relativePath}`, () => {
    const result = check(
      officeDdl,
      "SELECT * FROM product.office_profiles_typo;",
      relativePath,
    );
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /product\.office_profiles_typo/);
  });

  test(`preserves retired schema checks inside the approved Office path: ${relativePath}`, () => {
    const result = check(officeDdl, "SELECT * FROM iam.roles;", relativePath);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /iam\.roles/);
  });
}
