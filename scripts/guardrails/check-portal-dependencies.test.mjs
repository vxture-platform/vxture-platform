/**
 * Verify portal dependencies from source fixtures without a package build.
 * @package @vxture/repo
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-12-26
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(
  new URL("./check-portal-dependencies.mjs", import.meta.url),
);

function checkFixture(files) {
  const temp = realpathSync(tmpdir());
  const root = mkdtempSync(join(temp, "vx-portal-boundary-"));
  try {
    for (const dir of ["portals", "business"]) mkdirSync(join(root, dir));
    for (const [file, content] of Object.entries(files)) {
      const target = join(root, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    return spawnSync(process.execPath, [script], {
      cwd: root,
      encoding: "utf8",
    });
  } finally {
    const target = realpathSync(root);
    assert.equal(target, root);
    assert.equal(dirname(target), temp);
    rmSync(target, { recursive: true });
  }
}

test("accepts the declared portal entrypoints without node_modules or dist", () => {
  const result = checkFixture({
    "portals/console/src/view.tsx": `
      import { industryLabel } from "@vxture/core-utils/catalog";
      import type { GovernancePermissionCode } from "@vxture/core-utils/governance";
      import { resolveLocale } from "@vxture/core-locale";
      import { startSessionSync } from "@vxture/core-identity-sdk";
      import { createAuthMiddleware } from "@vxture/core-identity-sdk/edge";
      export { formatPhoneForDisplay } from "@vxture/core-utils/phone";
      import "@vxture-platform/shared";
      import "./client";
      const example = 'import "@vxture/core-utils"';
    `,
    "portals/console/.next/generated.js": 'import "@vxture/core-config";',
    "services/example/src/index.ts": 'import "@vxture/core-utils";',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /passed for 1 source files/);
});

test("rejects private dependencies across static, type-only, and dynamic imports", () => {
  const result = checkFixture({
    "portals/admin/src/view.tsx": `
      import type { Type } from "@vxture/core-utils";
      type Hidden = import("@vxture/core-utils/catalog/private").Type;
      export type { Other } from "@vxture/service-subscription";
      const api = import("@vxture/bff-admin");
      import "../../../packages/core/utils/src/catalog";
      import "@vxture/workers";
    `,
    "business/portal.cjs": 'require("@vxture/core-auth");',
    "business/model.cts":
      'import client = require("@vxture/model-runtime-client");',
  });
  assert.equal(result.status, 1);
  assert.deepEqual(
    [...result.stderr.matchAll(/private portal dependency (.+)/g)]
      .map((line) => line[1])
      .sort(),
    [
      "@vxture/core-utils",
      "@vxture/core-utils/catalog/private",
      "@vxture/service-subscription",
      "@vxture/bff-admin",
      "../../../packages/core/utils/src/catalog",
      "@vxture/workers",
      "@vxture/core-auth",
      "@vxture/model-runtime-client",
    ].sort(),
  );
  assert.match(
    result.stderr,
    /view\.tsx:2: private portal dependency @vxture\/core-utils\b/,
  );
});
