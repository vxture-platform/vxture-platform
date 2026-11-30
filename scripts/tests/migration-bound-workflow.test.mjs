/**
 * Verify an additive migration bound survives workflow preview and SSH dispatch.
 * @package @vxture/repo
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { test } from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));
const bash =
  process.platform === "win32"
    ? [
        "D:/Program Files/Git/bin/bash.exe",
        "C:/Program Files/Git/bin/bash.exe",
      ].find(existsSync)
    : "bash";
const workflow = readFileSync(
  resolve(root, ".github/workflows/db-init.yml"),
  "utf8",
);
function plan(from, until) {
  assert.ok(bash, "Bash is required for the real offline migration planner");
  return spawnSync(bash, ["deploy/scripts/28d-apply-migrations.sh", "--plan"], {
    cwd: root,
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, MIGRATE_FROM: from, MIGRATE_UNTIL: until },
  });
}
test("workflow sends the same optional lower bound to local preview and SSH", () => {
  assert.match(workflow, /migrate_from:\s+description:/);
  assert.equal(
    workflow.split("MIGRATE_FROM: ${{ inputs.migrate_from }}").length - 1,
    2,
  );
  assert.match(workflow, /envs: [^\n]*MIGRATE_FROM,MIGRATE_UNTIL,/);
  assert.match(workflow, /inputs\.migrate_from != ''/);
});
test("real planner selects only nine operations increments and binds the exact scope", () => {
  const selected = plan("2026-12-25", "2027-01-02");
  assert.equal(selected.status, 0, selected.stderr);
  assert.match(selected.stdout, /MIGRATION_SELECTED_COUNT=9/);
  assert.match(selected.stdout, /MIGRATION_FULL=0/);
  const runs = selected.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("run "));
  assert.equal(runs.length, 9);
  assert.match(runs[0], /2026-12-25-product-operations-cost/);
  assert.match(runs.at(-1), /2027-01-02-operations-runtime-privileges/);
  const narrower = plan("2026-12-26", "2027-01-02");
  assert.equal(narrower.status, 0, narrower.stderr);
  assert.notEqual(
    selected.stdout.match(/MIGRATION_PLAN_SHA256=(\w+)/)[1],
    narrower.stdout.match(/MIGRATION_PLAN_SHA256=(\w+)/)[1],
  );
});
test("unknown or reversed lower bounds fail closed without executing migrations", () => {
  for (const [from, until] of [
    ["does-not-exist", "2027-01-01"],
    ["2027-01-01", "2026-12-25"],
  ]) {
    const result = plan(from, until);
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /MIGRATION_DONE=/);
  }
});
