/**
 * Provision one disposable CI database for serial product contract regressions.
 * @package vxture-platform
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-13
 */
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { readdir, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

// ============================================================================
// Explicit CI administration URL; never fall back to DATABASE_URL or production.
// ============================================================================
const raw = process.env.PRODUCT_CONTRACT_TEST_ADMIN_URL;
if (process.env.GITHUB_ACTIONS !== "true" || process.env.CI !== "true" || !raw)
  throw new Error("Product contract acceptance requires explicit GitHub CI");
const url = new URL(raw);
if (
  !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
  url.pathname !== "/postgres" ||
  url.search
)
  throw new Error("A loopback postgres administration database is required");
const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(resolve(root, "bff/platform-api/package.json"));
const { Pool } = require("pg");
const database = `product_contract_${randomUUID().replaceAll("-", "")}`;
const owner = new Pool({
  connectionString: url.href,
  max: 1,
  connectionTimeoutMillis: 5000,
});
let fixture;
let created = false;
try {
  await owner.query(`CREATE DATABASE ${database}`);
  created = true;
  url.pathname = `/${database}`;
  fixture = new Pool({
    connectionString: url.href,
    max: 1,
    connectionTimeoutMillis: 5000,
  });
  await fixture.query(`DO $$ BEGIN
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='svc_opera_bff') THEN CREATE ROLE svc_opera_bff NOLOGIN; END IF;
  END $$;`);
  const directory = resolve(root, "deploy/database/ddl");
  const ddl = (await readdir(directory))
    .filter((name) => /^\d+_[^/]+\.sql$/.test(name))
    .sort();
  if (ddl.length < 30) throw new Error("Current DDL baseline is incomplete");
  for (const name of ddl)
    await fixture.query(await readFile(resolve(directory, name), "utf8"));
  await fixture.end();
  fixture = undefined;
  for (const [directory, file] of [
    [
      "services/commerce/subscription",
      "src/repository/product-contracts.itest.spec.ts",
    ],
    ["bff/platform-api", "src/platform/product-contracts.itest.spec.ts"],
  ]) {
    const result = spawnSync(
      "pnpm",
      [
        "exec",
        "vitest",
        "run",
        file,
        "--maxWorkers=1",
        "--no-file-parallelism",
      ],
      {
        cwd: resolve(root, directory),
        stdio: "inherit",
        timeout: 180000,
        env: {
          ...process.env,
          PRODUCT_CONTRACT_TEST_DATABASE_URL: url.href,
          NODE_OPTIONS: "--max-old-space-size=512",
        },
      },
    );
    if (result.error || result.status !== 0)
      throw new Error(`Product contract suite failed: ${directory}`);
  }
} finally {
  await fixture?.end();
  try {
    if (created) {
      await owner.query(`DROP DATABASE ${database} WITH (FORCE)`);
      const residue = await owner.query(
        "SELECT 1 FROM pg_database WHERE datname=$1",
        [database],
      );
      if (residue.rowCount)
        throw new Error("Disposable product contract database was not removed");
      console.log("Product contract database removed and verified");
    }
  } finally {
    await owner.end();
  }
}
