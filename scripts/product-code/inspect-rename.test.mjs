/**
 * Read-only snapshot, identifier quoting and partial-failure assessment tests.
 * @package @vxture/product-code-tools
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  inspectRename,
  UUID_REFERENCES_SQL,
  CODE_REFERENCES_SQL,
} from "./inspect-rename.mjs";
const input = {
  productId: "12345678-1234-4234-8234-123456789abc",
  expectedCode: "bidproposal",
  targetCode: "jadera",
};
function fixture({
  code = "bidproposal",
  collision = "0",
  failure = false,
} = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("statement_timestamp"))
        return {
          rows: [
            {
              id: input.productId,
              product_code: code,
              status: "active",
              deleted_at: null,
              as_of: "2026-12-01T00:00:00Z",
            },
          ],
        };
      if (sql.includes("id<>$2")) return { rows: [{ count: collision }] };
      if (sql === UUID_REFERENCES_SQL)
        return {
          rows: [
            {
              schema_name: 'odd"schema',
              table_name: "subscriptions",
              column_name: "product_id",
              constraint_name: "fk",
              column_count: 1,
            },
          ],
        };
      if (sql === CODE_REFERENCES_SQL)
        return {
          rows: [
            {
              schema_name: "usage",
              table_name: "events",
              column_name: "product",
            },
          ],
        };
      if (sql.includes("fingerprint")) {
        if (failure) throw new Error("permission denied");
        return { rows: [{ count: "1", fingerprint: "test-change-detector" }] };
      }
      if (sql.includes("old_count"))
        return { rows: [{ old_count: "4", target_count: "0" }] };
      return { rows: [] };
    },
  };
}
test("retains UUID evidence and conservative blockers, never claims a migration", async () => {
  const db = fixture(),
    report = await inspectRename(db, input);
  assert.equal(report.canApply, false);
  assert.equal(report.status, "assessment_only");
  assert.equal(report.targetCodeAvailable, true);
  assert.equal(report.uuidReferences[0].count, "1");
  assert.equal(report.codeReferences[0].oldCount, "4");
  assert(report.blockers.length >= 5);
  assert.equal(
    db.calls[0].sql,
    "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
  );
  assert.equal(db.calls.at(-1).sql, "COMMIT");
  assert(
    db.calls.some(({ sql }) => sql.includes('"odd""schema"."subscriptions"')),
  );
  assert(
    db.calls.every(
      ({ sql }) =>
        !/^\s*(UPDATE|DELETE|INSERT|ALTER|DROP|CREATE|GRANT|REVOKE)\b/i.test(
          sql,
        ),
    ),
  );
  assert(
    db.calls
      .filter(({ params }) => params)
      .every(
        ({ sql }) =>
          !sql.includes(input.expectedCode) && !sql.includes(input.productId),
      ),
  );
});
test("occupied target code remains blocked", async () => {
  const report = await inspectRename(fixture({ collision: "1" }), input);
  assert.equal(report.targetCodeAvailable, false);
  assert(report.blockers.includes("TARGET_CODE_EXISTS"));
});
test("mismatched source identity rolls back without returning partial evidence", async () => {
  const db = fixture({ code: "other" });
  await assert.rejects(() => inspectRename(db, input));
  assert.equal(db.calls.at(-1).sql, "ROLLBACK");
});
test("inaccessible reference rolls back rather than reporting a healthy zero", async () => {
  const db = fixture({ failure: true });
  await assert.rejects(() => inspectRename(db, input));
  assert.equal(db.calls.at(-1).sql, "ROLLBACK");
});
for (const change of [
  { productId: "not-a-uuid" },
  { targetCode: "jadera'; DROP TABLE product.products" },
  { targetCode: "bidproposal" },
])
  test("rejects invalid scope before opening a transaction", async () => {
    const db = fixture();
    await assert.rejects(() => inspectRename(db, { ...input, ...change }));
    assert.equal(db.calls.length, 0);
  });
