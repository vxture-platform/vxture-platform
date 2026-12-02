/**
 * Read-only product code rename assessment; never authorizes or applies a rename.
 * @package @vxture/product-code-tools
 * @layer Infrastructure
 * @category operations
 * @author AI-Generated
 * @date 2026-12-01
 */
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[a-z][a-z0-9_-]{0,63}$/;
const quote = (value) => '"' + value.replaceAll('"', '""') + '"';

// ============================================================================
// Catalog-driven references, including composite foreign-key column positions.
// ============================================================================
export const UUID_REFERENCES_SQL = `SELECT n.nspname schema_name,t.relname table_name,a.attname column_name,
 c.conname constraint_name,cardinality(c.conkey) column_count
 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
 CROSS JOIN LATERAL unnest(c.conkey,c.confkey) k(local_att,target_att)
 JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.local_att
 JOIN pg_attribute target ON target.attrelid=c.confrelid AND target.attnum=k.target_att
 WHERE c.contype='f' AND c.confrelid='product.products'::regclass AND target.attname='id'
 ORDER BY n.nspname,t.relname,a.attname,c.conname`;
export const CODE_REFERENCES_SQL = `SELECT n.nspname schema_name,c.relname table_name,a.attname column_name
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
 WHERE c.relkind IN ('r','p') AND NOT c.relispartition AND a.attnum>0 AND NOT a.attisdropped
 AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_%'
 AND a.attname IN ('product_code','product','audience','caller_product','actor_product')
 AND a.atttypid IN ('text'::regtype,'varchar'::regtype,'bpchar'::regtype)
 ORDER BY n.nspname,c.relname,a.attname`;

/** Use a caller-owned connection. Every read belongs to one repeatable snapshot. */
export async function inspectRename(
  client,
  { productId, expectedCode, targetCode },
) {
  if (
    typeof productId !== "string" ||
    typeof expectedCode !== "string" ||
    typeof targetCode !== "string" ||
    !UUID.test(productId) ||
    !CODE.test(expectedCode) ||
    !CODE.test(targetCode) ||
    expectedCode === targetCode
  )
    throw new Error("Invalid product identity or codes");
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '2s'");
    // RLS must raise instead of silently filtering a commercial continuity audit.
    await client.query("SET LOCAL row_security = off");
    const row = (
      await client.query(
        "SELECT id,product_code,status,deleted_at,statement_timestamp() AS as_of FROM product.products WHERE id=$1",
        [productId],
      )
    ).rows[0];
    if (!row || row.deleted_at || row.product_code !== expectedCode)
      throw new Error("Product identity changed or unavailable");
    const collision = (
      await client.query(
        "SELECT count(*)::text AS count FROM product.products WHERE product_code=$1 AND id<>$2",
        [targetCode, productId],
      )
    ).rows[0];
    const uuidReferences = [],
      codeReferences = [];
    for (const reference of (await client.query(UUID_REFERENCES_SQL)).rows) {
      const table =
          quote(reference.schema_name) + "." + quote(reference.table_name),
        column = quote(reference.column_name);
      // Hash rows inside PostgreSQL: no commercial data or personal fields leave
      // the database. MD5 is only a change detector, never a security signature.
      const result = (
        await client.query(
          `SELECT count(*)::text AS count,md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY md5(to_jsonb(t)::text)),'')) AS fingerprint FROM ${table} t WHERE ${column}=$1`,
          [productId],
        )
      ).rows[0];
      uuidReferences.push({
        ...reference,
        count: result.count,
        fingerprint: result.fingerprint,
      });
    }
    for (const reference of (await client.query(CODE_REFERENCES_SQL)).rows) {
      const table =
          quote(reference.schema_name) + "." + quote(reference.table_name),
        column = quote(reference.column_name);
      const result = (
        await client.query(
          `SELECT count(*) FILTER(WHERE ${column}=$1)::text AS old_count,count(*) FILTER(WHERE ${column}=$2)::text AS target_count FROM ${table} WHERE ${column} IN ($1,$2)`,
          [expectedCode, targetCode],
        )
      ).rows[0];
      codeReferences.push({
        ...reference,
        oldCount: result.old_count,
        targetCount: result.target_count,
      });
    }
    await client.query("COMMIT");
    return {
      version: 1,
      status: "assessment_only",
      canApply: false,
      productId,
      expectedCode,
      targetCode,
      productStatus: row.status,
      asOf: row.as_of,
      targetCodeAvailable: collision.count === "0",
      uuidReferences,
      codeReferences,
      limitations: [
        "Catalog discovery does not cover JSON/arrays, dynamic SQL, caches, signed tokens, external providers or product repositories.",
        "Counts and fingerprints are snapshot evidence, not a migration plan or authorization. The current non-draft code lock remains in force.",
      ],
      blockers: [
        ...(collision.count !== "0" ? ["TARGET_CODE_EXISTS"] : []),
        "EXTERNAL_CALLER_COMPATIBILITY_UNVERIFIED",
        "ISSUED_TOKEN_AND_HISTORICAL_CODE_POLICY_UNAPPROVED",
        "JSON_ARRAY_AND_NON_FK_REFERENCES_UNVERIFIED",
        "CACHE_AND_IN_FLIGHT_JOB_CUTOVER_UNVERIFIED",
        "ROLLBACK_AND_FIXED_VERSION_ACCEPTANCE_REQUIRED",
      ],
      requiredSequence: [
        "Pin product UUID and source/target code; retain source evidence.",
        "Inventory unmapped references and get fixed-version compatibility evidence from each caller/provider.",
        "Approve explicit cutover and rollback semantics without rewriting historical monetary or usage facts.",
        "Review and test a separate migration on restored isolated data; compare UUID reference counts/fingerprints.",
        "Obtain production approval, then validate original subscriptions, allocations, orders, identity and real business data. Never create a second product or subscription.",
      ],
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// ============================================================================
// Explicit connection only: never falls back to the production DATABASE_URL.
// ============================================================================
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  let client;
  try {
    const { values } = parseArgs({
      options: Object.fromEntries(
        ["product-id", "expected-code", "target-code"].map((name) => [
          name,
          { type: "string" },
        ]),
      ),
    });
    if (!process.env.PRODUCT_RENAME_DATABASE_URL)
      throw new Error("Explicit assessment connection required");
    const require = createRequire(import.meta.url);
    const pg = require(
      require.resolve("pg", {
        paths: [fileURLToPath(new URL("../../bff/auth-bff/", import.meta.url))],
      }),
    );
    client = new pg.Client({
      connectionString: process.env.PRODUCT_RENAME_DATABASE_URL,
      connectionTimeoutMillis: 5000,
      application_name: "product-code-read-only-assessment",
    });
    await client.connect();
    console.log(
      JSON.stringify(
        await inspectRename(client, {
          productId: values["product-id"],
          expectedCode: values["expected-code"],
          targetCode: values["target-code"],
        }),
        null,
        2,
      ),
    );
  } catch {
    console.error(
      "product_rename_assessment_failed: no rename was applied; verify scope and read permissions",
    );
    process.exitCode = 1;
  } finally {
    await client?.end();
  }
}
