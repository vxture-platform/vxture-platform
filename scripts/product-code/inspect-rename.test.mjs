/**
 * Bounded discovery, non-FK references and semantic code-match assessment.
 * @package @vxture/product-code-tools
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-12-13
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  inspectRename,
  readUuidReferences,
  UUID_REFERENCES_SQL,
  CODE_REFERENCES_SQL,
} from "./inspect-rename.mjs";
const input = {
  productId: "12345678-1234-4234-8234-123456789abc",
  expectedCode: "bidproposal",
  targetCode: "jadera",
};

// ============================================================================
// Deliberately small metadata fixture; actual catalog discovery is tested in PG.
// ============================================================================
function fixture({
  code = "bidproposal",
  collision = "0",
  failure = false,
  rows = "1",
  columns,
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
              as_of: "2026-12-13T00:00:00.000Z",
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
              constraint_names: ["fk"],
            },
            {
              schema_name: "metering",
              table_name: "usage_idempotencies",
              column_name: "product_id",
              constraint_names: [],
            },
          ],
        };
      if (sql === CODE_REFERENCES_SQL)
        return {
          rows: columns ?? [
            {
              schema_name: "product",
              table_name: "products",
              column_name: "product_code",
            },
            {
              schema_name: "provisioning",
              table_name: "webhook_deliveries",
              column_name: "payload",
            },
            {
              schema_name: "appoidc",
              table_name: "oidc_clients",
              column_name: "redirect_uris",
            },
          ],
        };
      if (sql.includes("fingerprint")) {
        if (failure) throw new Error("permission denied");
        return {
          rows: [{ count: rows, fingerprint: "content-change-detector" }],
        };
      }
      if (sql.includes("old_count"))
        return {
          rows: [{ scanned_count: rows, old_count: "1", target_count: "0" }],
        };
      return { rows: [] };
    },
  };
}

test("keeps read-only status and includes references without a foreign key", async () => {
  const db = fixture(),
    report = await inspectRename(db, input);
  assert.equal(report.canApply, false);
  assert.equal(report.version, 2);
  assert.equal(report.uuidReferences[1].constraint_names.length, 0);
  assert.equal(
    report.codeReferences[1].classification,
    "delivery_state_and_history",
  );
  assert.equal(
    report.codeReferences[2].classification,
    "registered_client_metadata",
  );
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
test("occupied target remains an explicit blocker", async () => {
  const result = await inspectRename(fixture({ collision: "1" }), input);
  assert.equal(result.targetCodeAvailable, false);
  assert(result.blockers.includes("TARGET_CODE_EXISTS"));
});
test("never returns partial evidence after inaccessible data", async () => {
  const db = fixture({ failure: true });
  await assert.rejects(() => inspectRename(db, input), /permission denied/);
  assert.equal(db.calls.at(-1).sql, "ROLLBACK");
});
test("a bounded row read refuses truncation rather than reporting a healthy subset", async () => {
  const db = fixture({ rows: "3" });
  await assert.rejects(
    () => inspectRename(db, input, { rows: 2 }),
    /row scan limit/,
  );
  assert.equal(db.calls.at(-1).sql, "ROLLBACK");
});
test("candidate column limit is also fail-closed", async () => {
  const db = fixture();
  await assert.rejects(
    () => inspectRename(db, input, { codeColumns: 2 }),
    /column scan limit/,
  );
  assert.equal(db.calls.at(-1).sql, "ROLLBACK");
});
test("source identity mismatch rolls back", async () => {
  const db = fixture({ code: "other" });
  await assert.rejects(() => inspectRename(db, input), /identity changed/);
  assert.equal(db.calls.at(-1).sql, "ROLLBACK");
});
for (const change of [
  { productId: "not-a-uuid" },
  { targetCode: "jadera'; DROP TABLE product.products" },
  { targetCode: "bidproposal" },
])
  test("invalid scope cannot open a transaction", async () => {
    const db = fixture();
    await assert.rejects(() => inspectRename(db, { ...input, ...change }));
    assert.equal(db.calls.length, 0);
  });
test("caller-owned snapshot rejects invalid scan bounds", async () => {
  const db = fixture();
  await assert.rejects(
    () => readUuidReferences(db, input, { rows: -1 }),
    /bounds/,
  );
  assert.equal(db.calls.length, 0);
});
