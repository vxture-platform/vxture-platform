/**
 * Bundle and run isolated Auth-to-metering protocol acceptance.
 * @package @vxture/repo
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "bff/auth-bff/package.json"));
const { build } = require("esbuild");
const connection = process.env.OPERATIONS_PROTOCOL_TEST_URL;
if (!connection)
  throw new Error(
    "Set OPERATIONS_PROTOCOL_TEST_URL to an already bootstrapped isolated p2_cost_ database",
  );
const url = new URL(connection);
if (
  !["127.0.0.1", "localhost"].includes(url.hostname) ||
  !url.pathname.startsWith("/p2_cost_")
)
  throw new Error("An explicit isolated loopback database is required");
const output = join(root, "output/operations-acceptance", randomUUID());
await mkdir(output, { recursive: true });
const bundle = join(output, "protocol.cjs");
await build({
  entryPoints: [join(root, "scripts/tests/fixtures/operations-protocol.ts")],
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  tsconfig: join(root, "bff/auth-bff/tsconfig.json"),
  nodePaths: ["bff/auth-bff", "bff/platform-api", "services/identity/iam"].map(
    (path) => join(root, path, "node_modules"),
  ),
  external: [
    "@nestjs/websockets/socket-module",
    "@nestjs/microservices",
    "@nestjs/microservices/microservices-module",
    "class-transformer/storage",
  ],
});
const runtimeRoot = process.env.OPERATIONS_RUNOS_ROOT;
const atlasRoot = process.env.OPERATIONS_ATLAS_ROOT;
let atlasBundle;
if (atlasRoot) {
  atlasBundle = join(output, "atlas.cjs");
  await build({
    entryPoints: [
      join(
        atlasRoot,
        "service/src/operations/operations-acceptance.fixture.ts",
      ),
    ],
    outfile: atlasBundle,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    tsconfig: join(atlasRoot, "service/tsconfig.json"),
    nodePaths: [join(atlasRoot, "service/node_modules")],
    external: [
      "@nestjs/websockets/socket-module",
      "@nestjs/microservices",
      "@nestjs/microservices/microservices-module",
      "class-transformer",
      "class-validator",
    ],
  });
}
let runosBundle;
if (runtimeRoot) {
  runosBundle = join(output, "runos.cjs");
  await build({
    entryPoints: [
      join(
        runtimeRoot,
        "service/src/metering/operations-acceptance.fixture.ts",
      ),
    ],
    outfile: runosBundle,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    tsconfig: join(runtimeRoot, "service/tsconfig.json"),
    nodePaths: [join(runtimeRoot, "service/node_modules")],
    external: [
      "@nestjs/websockets/socket-module",
      "@nestjs/microservices",
      "@nestjs/microservices/microservices-module",
      "class-transformer",
      "class-validator",
    ],
  });
}
const child = spawn(process.execPath, [bundle], {
  windowsHide: true,
  stdio: "inherit",
  env: {
    ...process.env,
    ...(runosBundle ? { OPERATIONS_RUNOS_BUNDLE: runosBundle } : {}),
    ...(atlasBundle ? { OPERATIONS_ATLAS_BUNDLE: atlasBundle } : {}),
    OPERATIONS_PROTOCOL_REPORT_PATH: join(output, "report.json"),
  },
});
const timeout = setTimeout(() => child.kill(), 180000);
try {
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
  process.exitCode = code;
  if (code === 0)
    console.log(`Acceptance report: ${join(output, "report.json")}`);
} finally {
  clearTimeout(timeout);
}
