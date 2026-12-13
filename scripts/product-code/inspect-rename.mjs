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
const DEFAULT_BOUNDS = { references: 256, codeColumns: 512, rows: 100000 };

// ============================================================================
// Catalog-driven references, including composite foreign-key column positions.
// ============================================================================
export const UUID_REFERENCES_SQL = `SELECT n.nspname schema_name,t.relname table_name,a.attname column_name,
 ARRAY(SELECT f.conname::text FROM pg_constraint f
   CROSS JOIN LATERAL unnest(f.conkey,f.confkey) k(local_att,target_att)
   JOIN pg_attribute target ON target.attrelid=f.confrelid AND target.attnum=k.target_att
   WHERE f.contype='f' AND f.conrelid=t.oid AND f.confrelid='product.products'::regclass
     AND k.local_att=a.attnum AND target.attname='id' ORDER BY f.conname) constraint_names
 FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
 JOIN pg_attribute a ON a.attrelid=t.oid
 WHERE t.relkind IN ('r','p') AND NOT t.relispartition AND a.attnum>0 AND NOT a.attisdropped
 AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_%'
 AND a.atttypid='uuid'::regtype AND (a.attname='product_id' OR EXISTS (
   SELECT 1 FROM pg_constraint f CROSS JOIN LATERAL unnest(f.conkey,f.confkey) k(local_att,target_att)
   JOIN pg_attribute target ON target.attrelid=f.confrelid AND target.attnum=k.target_att
   WHERE f.contype='f' AND f.conrelid=t.oid AND f.confrelid='product.products'::regclass
     AND k.local_att=a.attnum AND target.attname='id'))
 ORDER BY n.nspname,t.relname,a.attname`;
export const CODE_REFERENCES_SQL = `SELECT n.nspname schema_name,c.relname table_name,a.attname column_name
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
 WHERE c.relkind IN ('r','p') AND NOT c.relispartition AND a.attnum>0 AND NOT a.attisdropped
 AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_%'
 AND ((a.attname IN ('product_code','product','audience','caller_product','actor_product',
   'client_id','metric_key','plan_code','scope','resource','logo_url','redirect_uri')
   AND a.atttypid IN ('text'::regtype,'varchar'::regtype,'bpchar'::regtype))
   OR a.atttypid IN ('json'::regtype,'jsonb'::regtype,'text[]'::regtype,'varchar[]'::regtype))
 ORDER BY n.nspname,c.relname,a.attname`;

function validateInput({ productId, expectedCode, targetCode }) {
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
}

function classifyReference(reference) {
  const table = `${reference.schema_name}.${reference.table_name}`;
  if (table === "product.products") return "commercial_identity";
  if (table === "appoidc.oidc_clients") return "registered_client_metadata";
  if (table === "product.plans") return "stable_sku";
  if (["session", "support"].includes(reference.schema_name))
    return "session_or_audit_history";
  if (table === "provisioning.webhook_deliveries")
    return "delivery_state_and_history";
  return "review_required";
}

/**
 * Read product UUID references inside a caller-owned transaction.
 * @param client Dedicated database connection.
 * @param input Explicit source and target identity.
 * @param bounds Maximum relations, candidate columns and rows per read.
 * @returns Complete bounded reference fingerprints, including non-FK columns.
 * @throws {Error} When identity, access or scan limits cannot be confirmed.
 */
export async function readUuidReferences(
  client,
  input,
  bounds = DEFAULT_BOUNDS,
) {
  validateInput(input);
  const limit = { ...DEFAULT_BOUNDS, ...bounds };
  for (const key of Object.keys(DEFAULT_BOUNDS))
    if (
      !Number.isSafeInteger(limit[key]) ||
      limit[key] < 1 ||
      limit[key] > DEFAULT_BOUNDS[key]
    )
      throw new Error("Invalid assessment bounds");
  const found = (await client.query(UUID_REFERENCES_SQL)).rows;
  if (found.length > limit.references)
    throw new Error("Reference scan limit exceeded");
  const references = [];
  for (const reference of found) {
    const table =
      quote(reference.schema_name) + "." + quote(reference.table_name);
    const column = quote(reference.column_name);
    // This is a change detector, not an authorization hash. Rows never leave PG.
    const result = (
      await client.query(
        `SELECT count(*)::text AS count,md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY md5(to_jsonb(t)::text)),'')) AS fingerprint
       FROM (SELECT * FROM ${table} WHERE ${column}=$1 LIMIT $2) t`,
        [input.productId, limit.rows + 1],
      )
    ).rows[0];
    if (!result || Number(result.count) > limit.rows)
      throw new Error("UUID row scan limit exceeded");
    references.push({
      ...reference,
      count: result.count,
      fingerprint: result.fingerprint,
    });
  }
  return references;
}

/**
 * Use one repeatable read-only snapshot; a partial scan is never a clean result.
 * @param client Dedicated database connection.
 * @param input Explicit product UUID and source/target codes.
 * @param bounds Optional smaller scan limits.
 * @returns Assessment only, with code matches classified for human review.
 * @throws {Error} When source, permissions or bounded completeness cannot be confirmed.
 */
export async function inspectRename(client, input, bounds = DEFAULT_BOUNDS) {
  validateInput(input);
  const { productId, expectedCode, targetCode } = input;
  const limit = { ...DEFAULT_BOUNDS, ...bounds };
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
    const uuidReferences = await readUuidReferences(client, input, limit);
    const codeReferences = [];
    const columns = (await client.query(CODE_REFERENCES_SQL)).rows;
    if (columns.length > limit.codeColumns)
      throw new Error("Code column scan limit exceeded");
    for (const reference of columns) {
      const table =
          quote(reference.schema_name) + "." + quote(reference.table_name),
        column = quote(reference.column_name);
      const result = (
        await client.query(
          `SELECT count(*)::text AS scanned_count,
           count(*) FILTER(WHERE strpos(value,$1)>0)::text AS old_count,
           count(*) FILTER(WHERE strpos(value,$2)>0)::text AS target_count
           FROM (SELECT ${column}::text AS value FROM ${table} LIMIT $3) bounded`,
          [expectedCode, targetCode, limit.rows + 1],
        )
      ).rows[0];
      if (!result || Number(result.scanned_count) > limit.rows)
        throw new Error("Code row scan limit exceeded");
      codeReferences.push({
        ...reference,
        classification: classifyReference(reference),
        scannedCount: result.scanned_count,
        oldCount: result.old_count,
        targetCount: result.target_count,
      });
    }
    await client.query("COMMIT");
    return {
      version: 2,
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
        "Code scans include JSON/arrays and named identity columns but not arbitrary text/binary fields, caches, signed tokens, external databases or repositories. Substring matches require semantic review.",
        "Counts and fingerprints are snapshot evidence, not a migration plan or authorization. The current non-draft code lock remains in force.",
      ],
      blockers: [
        ...(collision.count !== "0" ? ["TARGET_CODE_EXISTS"] : []),
        "EXTERNAL_CALLER_COMPATIBILITY_UNVERIFIED",
        "ISSUED_TOKEN_AND_HISTORICAL_CODE_POLICY_UNAPPROVED",
        "CODE_MATCH_SEMANTICS_REQUIRE_REVIEW",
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
