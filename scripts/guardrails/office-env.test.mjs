/**
 * Exercise both environment audit CLIs with isolated Office deployment files.
 * @package @vxture/repo
 * @layer Infrastructure
 * @category guardrail-test
 * @author AI-Generated
 * @date 2026-12-08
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
// Real audit entrypoints with synthetic, separately owned runtime files
// ============================================================================
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DEPLOY = join(ROOT, "deploy");
const AUDITS = [
  "scripts/guardrails/audit-env.mjs",
  "deploy/guardrails/39-audit-env.mjs",
];
const PLATFORM_ENV = "runtime/.env.platform-api";
const SECRET = "office-provider-fixture-" + "x".repeat(32);
// Synthetic boundary hosts are built from octets, never deployed host settings.
const TAILNET_FIXTURE_LOW = [100, 64, 0, 1].join(".");
const TAILNET_FIXTURE_HIGH = [100, 127, 255, 254].join(".");
const DEFAULTS = {
  OFFICE_SESSION_ENABLED: "false",
  OFFICE_DOCUMENT_SERVER_ORIGIN: "",
  OFFICE_CALLBACK_BASE: "",
  OFFICE_JWT_SECRET: "",
  OFFICE_TRUSTED_FILE_SOURCES: "[]",
};
const ENABLED = {
  OFFICE_SESSION_ENABLED: "true",
  OFFICE_DOCUMENT_SERVER_ORIGIN: "https://office.fixture.invalid",
  OFFICE_CALLBACK_BASE: "https://office.fixture.invalid",
  OFFICE_JWT_SECRET: SECRET,
};

/** Create a complete audit fixture without loading developer or host secrets. */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "vxture-office-env-"));
  t.after(() => {
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true });
  });
  for (const dir of ["deploy/scripts", "deploy/secrets", "runtime/secrets"])
    mkdirSync(join(root, dir), { recursive: true });
  copyFileSync(join(ROOT, ".env.example"), join(root, ".env.example"));
  for (const subdir of ["", "secrets"]) {
    for (const name of readdirSync(join(DEPLOY, subdir))) {
      if (!name.endsWith(".example")) continue;
      const relative = join(subdir, name);
      const example = readFileSync(join(DEPLOY, relative), "utf8");
      writeFileSync(join(root, "deploy", relative), example);
      const runtime = example.replace(
        /^([A-Z][A-Z0-9_]*)=.*$/gmu,
        (_line, key) => {
          const value =
            {
              DATABASE_URL: "postgresql://fixture:fixture-db@db.invalid/db",
              WORKBENCH_INBOX_DATABASE_URL:
                "postgresql://svc_workbench_inbox:fixture-password@db.invalid/db",
              WORKBENCH_ACTIVITY_DATABASE_URL:
                "postgresql://svc_workbench_activity:fixture-password@db.invalid/db",
              REDIS_URL: "redis://:fixture-redis@cache.invalid:6379",
              OIDC_CLIENT_ID: "platform-api",
              OIDC_CLIENT_SECRET: "fixture-platform-api-client-secret",
              WORKBENCH_DESKTOP_ENABLED: "0",
              RUYIN_DESKTOP_OIDC_CLIENT_SECRET: "",
              AUTH_SHARED_RESOURCE_TARGETS:
                '[{"audience":"office","scope":"tool:office","mode":"customer-obo"}]',
              ...DEFAULTS,
            }[key] ?? `fixture-${key.toLowerCase()}`;
          return `${key}=${value}`;
        },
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

/** Replace only selected settings in the synthetic platform-api runtime. */
function configure(root, values) {
  const file = join(root, PLATFORM_ENV);
  let content = readFileSync(file, "utf8");
  for (const [key, value] of Object.entries(values)) {
    const pattern = new RegExp(`^${key}=.*$`, "mu");
    assert.match(content, pattern);
    content = content.replace(pattern, () => `${key}=${value}`);
  }
  writeFileSync(file, content);
}

/** Assert real CLI results and ensure diagnostics never serialize supplied values. */
function auditBoth(root, succeeds, hiddenValues = [SECRET]) {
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
    for (const value of hiddenValues)
      if (value) assert.equal(output.includes(value), false, script);
    assert.equal(result.status, succeeds ? 0 : 1, `${script}: ${output}`);
    if (!succeeds) assert.match(output, /env\/office-configuration/u, script);
  }
}

// ============================================================================
// Disabled defaults, successful enrollment configuration and diagnostic hygiene
// ============================================================================
test("Office template registers disabled settings without provider credentials", () => {
  const template = readFileSync(
    join(DEPLOY, ".env.platform-api.example"),
    "utf8",
  );
  for (const [key, value] of Object.entries(DEFAULTS)) {
    const lines = template
      .split(/\r?\n/u)
      .filter((line) => line.startsWith(`${key}=`));
    assert.deepEqual(lines, [`${key}=${value}`]);
  }
});

test("both audits accept disabled Office with empty addresses and secret", (t) => {
  auditBoth(fixture(t), true);
});

test("both audits accept HTTPS origins and an independently provisioned secret", (t) => {
  const root = fixture(t);
  configure(root, ENABLED);
  auditBoth(root, true);
});

test("both audits accept a quoted HTTPS callback and a 32-byte Unicode secret", (t) => {
  const root = fixture(t);
  const secret = "界".repeat(10) + "ab";
  configure(root, {
    ...ENABLED,
    OFFICE_CALLBACK_BASE: '"https://callback.fixture.invalid:8443/"',
    OFFICE_JWT_SECRET: `'${secret}'`,
  });
  auditBoth(root, true, [SECRET, secret]);
});

test("both audits accept shared exact sources without a per-product Office list", (t) => {
  const root = fixture(t);
  const sources = JSON.stringify([
    { origin: "https://files.fixture.invalid", pathPrefix: "/documents/" },
    { origin: "https://other.fixture.invalid:8443", pathPrefix: "/" },
  ]);
  configure(root, { ...ENABLED, OFFICE_TRUSTED_FILE_SOURCES: `'${sources}'` });
  auditBoth(root, true, [SECRET, sources]);
});

for (const callback of [
  `http://${TAILNET_FIXTURE_LOW}:8080`,
  `http://${TAILNET_FIXTURE_HIGH}:8080/`,
]) {
  test(`both audits accept the numeric tailnet callback ${callback}`, (t) => {
    const root = fixture(t);
    configure(root, { ...ENABLED, OFFICE_CALLBACK_BASE: callback });
    auditBoth(root, true);
  });
}

// ============================================================================
// Enabled configurations must fail closed through both real audit entrypoints
// ============================================================================
for (const [index, [key, value]] of [
  ["OFFICE_DOCUMENT_SERVER_ORIGIN", ""],
  ["OFFICE_DOCUMENT_SERVER_ORIGIN", "http://office.fixture.invalid"],
  ["OFFICE_DOCUMENT_SERVER_ORIGIN", `http://${TAILNET_FIXTURE_LOW}:3130`],
  ["OFFICE_DOCUMENT_SERVER_ORIGIN", "https://office.fixture.invalid/editor"],
  ["OFFICE_DOCUMENT_SERVER_ORIGIN", "https://office.fixture.invalid/?query=1"],
  ["OFFICE_DOCUMENT_SERVER_ORIGIN", "https://office.fixture.invalid/#fragment"],
  [
    "OFFICE_DOCUMENT_SERVER_ORIGIN",
    "https://fixture:password@office.fixture.invalid",
  ],
  ["OFFICE_CALLBACK_BASE", ""],
  ["OFFICE_CALLBACK_BASE", "not-an-origin"],
  ["OFFICE_CALLBACK_BASE", "http://worker-01:8080"],
  ["OFFICE_CALLBACK_BASE", "http://10.0.0.1:8080"],
  ["OFFICE_CALLBACK_BASE", "http://100.63.255.255:8080"],
  ["OFFICE_CALLBACK_BASE", "http://100.128.0.1:8080"],
  ["OFFICE_CALLBACK_BASE", "https://callback.fixture.invalid/platform/office"],
  ["OFFICE_CALLBACK_BASE", "https://callback.fixture.invalid/?query=1"],
  ["OFFICE_CALLBACK_BASE", "https://callback.fixture.invalid/#fragment"],
  ["OFFICE_CALLBACK_BASE", "https://fixture:password@callback.fixture.invalid"],
  ["OFFICE_JWT_SECRET", ""],
  ["OFFICE_JWT_SECRET", "short-office-fixture"],
  ["OFFICE_JWT_SECRET", "x".repeat(31)],
  ["OFFICE_JWT_SECRET", "界".repeat(10)],
  ["OFFICE_JWT_SECRET", "CHANGEME_" + "x".repeat(32)],
].entries()) {
  test(`both audits reject enabled Office ${key} invalid case ${index + 1}`, (t) => {
    const root = fixture(t);
    configure(root, { ...ENABLED, [key]: value });
    auditBoth(root, false, [SECRET, value]);
  });
}

test("both audits reject missing managed Office settings", (t) => {
  const root = fixture(t);
  const file = join(root, PLATFORM_ENV);
  writeFileSync(
    file,
    readFileSync(file, "utf8").replace(/^OFFICE_CALLBACK_BASE=.*\r?\n/mu, ""),
  );
  auditBoth(root, false);
});

test("both audits reject duplicate Office feature flags", (t) => {
  const root = fixture(t);
  const file = join(root, PLATFORM_ENV);
  writeFileSync(
    file,
    readFileSync(file, "utf8") + "\nOFFICE_SESSION_ENABLED=false\n",
  );
  auditBoth(root, false);
});

// ============================================================================
// Shared file sources cannot become wildcard hosts or ambiguous path grants
// ============================================================================
const source = (origin, pathPrefix = "/documents/") =>
  JSON.stringify([{ origin, pathPrefix }]);
for (const [index, value] of [
  "",
  "not-json",
  "{}",
  "[null]",
  JSON.stringify([{ origin: "https://files.fixture.invalid" }]),
  JSON.stringify([
    { origin: "https://files.fixture.invalid", pathPrefix: "/", extra: true },
  ]),
  source("http://files.fixture.invalid"),
  source("https://*.fixture.invalid"),
  source("https://user:password@files.fixture.invalid"),
  source("https://files.fixture.invalid/path"),
  source("https://files.fixture.invalid?query=1"),
  source("https://files.fixture.invalid#fragment"),
  source("https://127.0.0.1"),
  source("https://[::1]"),
  source("https://169.254.169.254"),
  source("https://localhost"),
  source("https://service.internal"),
  source("https://files.fixture.invalid", "documents/"),
  source("https://files.fixture.invalid", "/documents"),
  source("https://files.fixture.invalid", "/../"),
  source("https://files.fixture.invalid", "/documents/./"),
  source("https://files.fixture.invalid", "/documents//"),
  source("https://files.fixture.invalid", "/documents/%2e%2e/"),
  source("https://files.fixture.invalid", "/documents\\private/"),
  source("https://files.fixture.invalid", "/documents/?query=1"),
  source("https://files.fixture.invalid", "/documents/#fragment"),
  JSON.stringify(
    Array.from({ length: 33 }, (_, n) => ({
      origin: `https://files-${n}.fixture.invalid`,
      pathPrefix: "/",
    })),
  ),
  JSON.stringify(
    Array.from({ length: 2 }, () => ({
      origin: "https://files.fixture.invalid",
      pathPrefix: "/documents/",
    })),
  ),
].entries()) {
  test(`both audits reject malformed shared file sources case ${index + 1}`, (t) => {
    const root = fixture(t);
    configure(root, { ...ENABLED, OFFICE_TRUSTED_FILE_SOURCES: value });
    auditBoth(root, false, [SECRET, value]);
  });
}

test("disabled Office still rejects malformed shared file sources", (t) => {
  const root = fixture(t);
  configure(root, { OFFICE_TRUSTED_FILE_SOURCES: "not-json" });
  auditBoth(root, false);
});

test("both audits reject duplicate shared file source settings", (t) => {
  const root = fixture(t);
  const file = join(root, PLATFORM_ENV);
  writeFileSync(
    file,
    readFileSync(file, "utf8") + "\nOFFICE_TRUSTED_FILE_SOURCES=[]\n",
  );
  auditBoth(root, false);
});
