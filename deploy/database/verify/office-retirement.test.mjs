/**
 * Exercise real retirement guards inside the existing serial CI PostgreSQL job.
 * @package @vxture/repo
 * @layer Infrastructure
 * @category database-regression
 * @author AI-Generated
 * @date 2026-12-12
 */
import assert from "node:assert/strict";

// ============================================================================
// The parent owns the disposable container; never accept an external connection.
// ============================================================================
/**
 * Verify no-loss retirement and strict refusal using private database fixtures.
 * @param {import('node:test').TestContext} t Parent serial test context.
 * @param {{read:(path:string)=>string,sql:Function,ok:Function}} ports Existing private-container SQL helpers.
 * @returns {Promise<void>} Resolves after all guards and repeated final state pass.
 */
export async function officeRetirementRegression(t, { read, sql, ok }) {
  const db = "office_retirement";
  const legacy = read(
    "deploy/database/migrations/2027-01-13-office-product-module.sql",
  );
  const retirement = read(
    "deploy/database/migrations/2027-01-15-retire-platform-office.sql",
  );
  ok(sql("postgres", `CREATE DATABASE ${db};`));
  ok(
    sql(
      db,
      `CREATE SCHEMA product; CREATE SCHEMA appoidc;
       CREATE TABLE product.products(id uuid PRIMARY KEY);
       CREATE TABLE appoidc.oidc_clients(client_id text,redirect_uris text[]);
       CREATE TABLE product.office_sessions(id uuid PRIMARY KEY);
       INSERT INTO product.products VALUES ('00000000-0000-4000-8000-000000000001');`,
    ),
  );
  // Jan13 transforms its original empty legacy shape without changing history.
  ok(sql(db, legacy));
  const ownerFacts = () =>
    ok(sql(db, "SELECT id FROM product.products ORDER BY id;"));
  const initialFacts = ownerFacts();
  const rowDigest = () =>
    ok(
      sql(
        db,
        `SELECT encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(s) ORDER BY id),'[]'::jsonb)::text,'UTF8')),'hex')
         FROM product.office_sessions s;`,
      ),
    );
  const evidence = (digest = rowDigest(), backup = "a".repeat(64)) =>
    `SELECT set_config('vxture.office_retirement_rows_sha256','${digest}',false);
     SELECT set_config('vxture.office_retirement_backup_sha256','${backup}',false);`;
  const fail = (expected, prefix = "") => {
    const result = sql(db, prefix + retirement);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(expected));
    assert.equal(ownerFacts(), initialFacts);
  };
  const present = () =>
    assert.equal(
      ok(sql(db, "SELECT to_regclass('product.office_sessions') IS NOT NULL;")),
      "t",
    );
  const insert = (number, events) =>
    ok(
      sql(
        db,
        `INSERT INTO product.office_sessions
         (id,product_id,context,resource_id,resource_version,document_key,mode,save_callback_url,callback_events)
         VALUES ('00000000-0000-4000-8000-${String(number).padStart(12, "0")}',
         '00000000-0000-4000-8000-000000000001','{}','sample','1','fixed-key','edit',
         'https://product.example.invalid/save','${JSON.stringify(events)}');`,
      ),
    );

  // ========================================================================
  // Structural drift and active evidence refuse deletion before backup gates.
  // ========================================================================
  for (const [name, setup, undo, expected] of [
    [
      "new column",
      "ALTER TABLE product.office_sessions ADD COLUMN future_binding text;",
      "ALTER TABLE product.office_sessions DROP COLUMN future_binding;",
      "OFFICE_RETIRE_COLUMN_DRIFT",
    ],
    [
      "changed guard",
      "ALTER FUNCTION product.guard_office_session() SECURITY DEFINER;",
      "ALTER FUNCTION product.guard_office_session() SECURITY INVOKER;",
      "OFFICE_RETIRE_GUARD_DRIFT",
    ],
    [
      "RLS policy",
      "ALTER TABLE product.office_sessions ENABLE ROW LEVEL SECURITY;",
      "ALTER TABLE product.office_sessions DISABLE ROW LEVEL SECURITY;",
      "OFFICE_RETIRE_TABLE_DRIFT",
    ],
    [
      "new reader grant",
      "GRANT SELECT ON product.office_sessions TO PUBLIC;",
      "REVOKE SELECT ON product.office_sessions FROM PUBLIC;",
      "OFFICE_RETIRE_ACL_DRIFT",
    ],
    [
      "dependent view",
      "CREATE VIEW product.office_future_use AS SELECT id FROM product.office_sessions;",
      "DROP VIEW product.office_future_use;",
      "depend",
    ],
  ]) {
    await t.test(`refuses ${name} and preserves the table`, () => {
      ok(sql(db, setup));
      fail(expected);
      present();
      ok(sql(db, undo));
      if (name === "new column") {
        ok(
          sql(
            db,
            "DROP TABLE product.office_sessions; CREATE TABLE product.office_sessions(id uuid PRIMARY KEY);",
          ),
        );
        ok(sql(db, legacy));
      }
    });
  }
  insert(10, [{ status: 1, receivedAt: "2026-12-01T00:00:00.000Z" }]);
  await t.test(
    "populated history without backup evidence remains unchanged",
    () => {
      const before = rowDigest();
      fail("OFFICE_RETIRE_BACKUP_REQUIRED");
      assert.equal(rowDigest(), before);
    },
  );
  await t.test(
    "matching backup evidence does not retire an unclosed key",
    () => {
      fail("OFFICE_RETIRE_NOT_FINALIZED", evidence());
      present();
    },
  );
  insert(11, [{ status: 2, receivedAt: "2026-12-01T01:00:00.000Z" }]);
  await t.test("wrong data digest refuses deletion", () => {
    fail("OFFICE_RETIRE_ROWS_CHANGED", evidence("b".repeat(64)));
    present();
  });
  await t.test("invalid backup digest refuses deletion", () => {
    fail("OFFICE_RETIRE_BACKUP_REQUIRED", evidence(rowDigest(), "invalid"));
  });
  await t.test("new callback after evidence capture refuses deletion", () => {
    const oldDigest = rowDigest();
    insert(12, [{ status: 4, receivedAt: "2026-12-01T02:00:00.000Z" }]);
    fail("OFFICE_RETIRE_ROWS_CHANGED", evidence(oldDigest));
    present();
  });
  await t.test(
    "exact backed-up finalized collaboration history retires",
    () => {
      const before = rowDigest();
      ok(sql(db, evidence(before) + retirement));
      assert.equal(
        ok(
          sql(
            db,
            "SELECT to_regclass('product.office_sessions') IS NULL AND to_regprocedure('product.guard_office_session()') IS NULL;",
          ),
        ),
        "t",
      );
      assert.equal(ownerFacts(), initialFacts);
    },
  );
  await t.test("final state is idempotent without old table or secrets", () => {
    ok(sql(db, retirement));
    ok(sql(db, retirement));
    assert.equal(ownerFacts(), initialFacts);
  });
  await t.test(
    "fresh DDL no longer creates the retired document transport",
    () => {
      assert.doesNotMatch(
        read("deploy/database/ddl/97_service_roles.sql"),
        /product\.office_sessions|token_endpoint_auth_method,redirect_uris/,
      );
      assert.doesNotMatch(
        read("deploy/database/ddl/98_column_locks.sql"),
        /product\.office_sessions/,
      );
    },
  );
  ok(sql("postgres", `DROP DATABASE ${db};`));
}
