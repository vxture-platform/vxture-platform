/**
 * Exercise both real audit CLIs with isolated shared-resource identity settings.
 * @package @vxture/repo
 * @layer Infrastructure
 * @category guardrail-test
 * @author AI-Generated
 * @date 2026-12-10
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// ============================================================================
// The actual audit programs run with synthetic files, never developer secrets.
// ============================================================================
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DEPLOY = join(ROOT, "deploy");
const KEY = "AUTH_SHARED_RESOURCE_TARGETS";
const DEFAULT =
  '[{"audience":"office","scope":"tool:office","mode":"customer-obo"}]';
const AUDITS = [
  "scripts/guardrails/audit-env.mjs",
  "deploy/guardrails/39-audit-env.mjs",
];

/** Build a bounded copy of deployment templates with fake credentials. */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "vxture-resource-identity-env-"));
  t.after(() => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true });
  });
  for (const path of ["deploy/scripts", "deploy/secrets", "runtime/secrets"])
    mkdirSync(join(root, path), { recursive: true });
  copyFileSync(join(ROOT, ".env.example"), join(root, ".env.example"));
  const values = {
    DATABASE_URL: "postgresql://fixture:fixture-db@db.invalid/db",
    WORKBENCH_INBOX_DATABASE_URL:
      "postgresql://svc_workbench_inbox:fixture-password@db.invalid/db",
    WORKBENCH_ACTIVITY_DATABASE_URL:
      "postgresql://svc_workbench_activity:fixture-password@db.invalid/db",
    REDIS_URL: "redis://:fixture-redis@cache.invalid:6379",
    OIDC_CLIENT_ID: "platform-api",
    OIDC_CLIENT_SECRET: "fixture-platform-api-client-secret",
    OFFICE_SESSION_ENABLED: "false",
    OFFICE_DOCUMENT_SERVER_ORIGIN: "",
    OFFICE_CALLBACK_BASE: "",
    OFFICE_JWT_SECRET: "",
    OFFICE_TRUSTED_FILE_SOURCES: "[]",
    WORKBENCH_DESKTOP_ENABLED: "0",
    RUYIN_DESKTOP_OIDC_CLIENT_SECRET: "",
    [KEY]: DEFAULT,
  };
  for (const subdir of ["", "secrets"]) {
    for (const name of readdirSync(join(DEPLOY, subdir))) {
      if (!name.endsWith(".example")) continue;
      const relative = join(subdir, name);
      const example = readFileSync(join(DEPLOY, relative), "utf8");
      writeFileSync(join(root, "deploy", relative), example);
      const runtime = example.replace(
        /^([A-Z][A-Z0-9_]*)=.*$/gmu,
        (_line, key) =>
          `${key}=${values[key] ?? `fixture-${key.toLowerCase()}`}`,
      );
      writeFileSync(
        join(root, "runtime", relative.slice(0, -".example".length)),
        runtime,
      );
    }
  }
  for (const [name, value] of Object.entries({
    "rds-owner.env": "DATABASE_URL=postgresql://fixture@db.invalid/db\n",
    "rds-pw-platform_svc": "fixture-db\n",
    "rds-pw-reporting_ro": "fixture-reporting\n",
    "tair-pw-default": "fixture-redis\n",
  }))
    writeFileSync(join(root, "runtime/secrets", name), value);
  for (const name of [
    "compose.platform.yml",
    "scripts/12-generate-env-files.sh",
  ])
    copyFileSync(join(DEPLOY, name), join(root, "deploy", name));
  return root;
}

/** Replace only the synthetic Auth setting and retain real audit entrypoints. */
function setConfig(root, value, duplicate = false) {
  const path = join(root, "runtime/.env.auth-bff");
  const source = readFileSync(path, "utf8");
  const line = value === undefined ? "" : `${KEY}='${value}'\n`;
  writeFileSync(
    path,
    source.replace(new RegExp(`^${KEY}=.*\\r?\\n`, "mu"), line) +
      (duplicate ? `${KEY}='${DEFAULT}'\n` : ""),
  );
  if (value === undefined) {
    // Model the previous deployment bundle, not drift against a new required template.
    const examplePath = join(root, "deploy/.env.auth-bff.example");
    writeFileSync(
      examplePath,
      readFileSync(examplePath, "utf8").replace(
        new RegExp(`^${KEY}=.*\\r?\\n`, "mu"),
        "",
      ),
    );
  }
}

/** Check full CLI success/failure and diagnostic values remain private. */
function auditBoth(root, succeeds, hidden) {
  for (const script of AUDITS) {
    const result = spawnSync(process.execPath, [join(ROOT, script)], {
      cwd: root,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        VX_WORKER_DIR: "deploy",
        VX_RUNTIME_DIR: "runtime",
        VX_ENV_AUDIT_STRICT_RUNTIME: "1",
        VX_ENV_AUDIT_FAIL_WARNINGS: "1",
        VX_ENV_AUDIT_SHOW_OK: "0",
      },
    });
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    assert.equal(result.status, succeeds ? 0 : 1, `${script}: ${output}`);
    if (!succeeds) assert.match(output, /env\/shared-resource-targets/u);
    if (hidden) assert.equal(output.includes(hidden), false, script);
  }
}

// ============================================================================
// Compatibility, explicit policy and rejection of ambiguous authority
// ============================================================================
for (const value of [
  undefined,
  DEFAULT,
  "[]",
  '[{"audience":"spatial","scope":"tool:spatial","mode":"customer-obo"}]',
]) {
  test(`both audits accept the bounded resource configuration ${String(value)}`, (t) => {
    const root = fixture(t);
    setConfig(root, value);
    auditBoth(root, true);
  });
}
for (const value of [
  "private-invalid-json",
  "{}",
  "null",
  "",
  '[{"audience":"*","scope":"tool:*","mode":"customer-obo"}]',
  '[{"audience":"office","scope":"tool:spatial","mode":"customer-obo"}]',
  '[{"audience":"office","scope":"tool:office","mode":"service"}]',
  '[{"audience":"vxture","scope":"tool:vxture","mode":"customer-obo"}]',
  '[{"audience":"office","scope":"tool:office","mode":"customer-obo","products":["arda"]}]',
  `[${DEFAULT.slice(1, -1)},${DEFAULT.slice(1, -1)}]`,
]) {
  test(`both audits reject expanded resource authority ${value}`, (t) => {
    const root = fixture(t);
    setConfig(root, value);
    auditBoth(root, false, value);
  });
}
test("duplicate resource configuration lines fail closed even when both values are valid", (t) => {
  const root = fixture(t);
  setConfig(root, DEFAULT, true);
  auditBoth(root, false, DEFAULT);
});
