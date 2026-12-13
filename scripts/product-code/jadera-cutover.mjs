/**
 * One approved commercial-code cutover; never a general catalog rename API.
 * @package @vxture/product-code-tools
 * @layer Infrastructure
 * @category operations
 * @author AI-Generated
 * @date 2026-12-13
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile, lstat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readUuidReferences } from "./inspect-rename.mjs";

// ============================================================================
// Fixed identity and explicitly reviewed cross-repository readiness evidence.
// ============================================================================
export const JADERA_SCOPE = Object.freeze({
  productId: "0b08ade1-a81b-4a82-b70f-99ca90df077f",
  expectedCode: "bidproposal",
  targetCode: "jadera",
  clientId: "bidproposal",
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SHA1 = /^[0-9a-f]{40}$/;
const ACTION = "catalog.product.code_cutover";
const PLAN_LIFETIME_MS = 60 * 60 * 1000;
const EVIDENCE_MAX_AGE_MS = 15 * 60 * 1000;
const copy = (value) => JSON.parse(JSON.stringify(value));

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  return value;
}

/**
 * Hash the exact semantic plan, independent of whitespace and object key order.
 * @param plan Explicit plan or evidence object.
 * @returns Lowercase SHA256 for out-of-band approval.
 */
export function planDigest(plan) {
  return createHash("sha256")
    .update(JSON.stringify(canonical(plan)))
    .digest("hex");
}

function requireValue(condition, code) {
  if (!condition) throw new Error(code);
}
function timestamp(value) {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  requireValue(
    Number.isFinite(parsed) && new Date(parsed).toISOString() === value,
    "CUTOVER_TIME_INVALID",
  );
  return parsed;
}
function exactScope(value) {
  requireValue(
    planDigest(value) === planDigest(JADERA_SCOPE),
    "CUTOVER_SCOPE_INVALID",
  );
}
function evidenceCheck(value, now) {
  requireValue(
    value?.schema === "jadera-readiness/1",
    "CUTOVER_EVIDENCE_REQUIRED",
  );
  exactScope(value.scope);
  requireValue(
    SHA1.test(value.platformSource) && SHA1.test(value.productSource),
    "CUTOVER_SOURCE_REQUIRED",
  );
  const observed = timestamp(value.observedAt);
  requireValue(
    observed <= now && now - observed <= EVIDENCE_MAX_AGE_MS,
    "CUTOVER_EVIDENCE_STALE",
  );
  requireValue(
    timestamp(value.oldTicketNotAfter) <= observed,
    "CUTOVER_OLD_TICKETS_ACTIVE",
  );
  requireValue(value.atlasGrantCount === 12, "CUTOVER_ATLAS_SCOPE_CHANGED");
  for (const key of [
    "tasks",
    "usageReports",
    "documentSaves",
    "nativeEdits",
    "nativeViews",
  ])
    requireValue(value.outstanding?.[key] === 0, "CUTOVER_NOT_DRAINED");
  // These artifacts are reviewed by the operator; this tool cannot inspect other
  // databases or infer that a remote service is drained from an asserted zero.
  for (const area of [
    "product",
    "atlas",
    "documents",
    "drain",
    "cache",
    "rollback",
  ]) {
    const artifact = value.artifacts?.[area];
    requireValue(
      SHA256.test(artifact?.sha256 ?? "") &&
        typeof artifact?.reference === "string" &&
        /^(https:\/\/github\.com\/|\/srv\/)[\x21-\x7e]{1,480}$/.test(
          artifact.reference,
        ),
      "CUTOVER_ARTIFACT_REQUIRED",
    );
  }
}

function targetLogo(value) {
  if (value === null) return null;
  const url = new URL(value);
  requireValue(
    url.origin === "https://app.ruyin.work" &&
      !url.hash &&
      !url.username &&
      !url.password &&
      url.pathname === `/api/applications/${JADERA_SCOPE.expectedCode}/icon`,
    "CUTOVER_LOGO_SCOPE_CHANGED",
  );
  url.pathname = `/api/applications/${JADERA_SCOPE.targetCode}/icon`;
  return url.href;
}

// ============================================================================
// Read snapshots contain fingerprints and public metadata, never credentials.
// ============================================================================
async function databaseIdentity(client) {
  const row = (
    await client.query(`SELECT current_database() database,
    coalesce(inet_server_addr()::text,'local') address,coalesce(inet_server_port(),0) port`)
  ).rows[0];
  return planDigest(row);
}
async function state(client, lock = false) {
  const product = (
    await client.query(
      `SELECT id,product_code,status,deleted_at,updated_at,
    md5((to_jsonb(p)-'product_code'-'updated_at')::text) unchanged_fingerprint
    FROM product.products p WHERE id=$1${lock ? " FOR UPDATE NOWAIT" : ""}`,
      [JADERA_SCOPE.productId],
    )
  ).rows[0];
  requireValue(
    product && !product.deleted_at && product.status === "active",
    "CUTOVER_PRODUCT_CHANGED",
  );
  const collision = (
    await client.query(
      "SELECT id FROM product.products WHERE product_code=$1 AND id<>$2",
      [JADERA_SCOPE.targetCode, JADERA_SCOPE.productId],
    )
  ).rows;
  requireValue(collision.length === 0, "CUTOVER_TARGET_EXISTS");
  const clients = (
    await client.query(
      `SELECT client_id,client_kind,realm,release_channel,status,logo_url,
    md5((to_jsonb(c)-'logo_url'-'updated_at')::text) unchanged_fingerprint
    FROM appoidc.oidc_clients c WHERE product_id=$1 ORDER BY client_id${lock ? " FOR UPDATE NOWAIT" : ""}`,
      [JADERA_SCOPE.productId],
    )
  ).rows;
  requireValue(
    clients.length === 1 &&
      clients[0].client_id === JADERA_SCOPE.clientId &&
      clients[0].client_kind === "product" &&
      clients[0].realm === "customer" &&
      clients[0].release_channel === "stable" &&
      clients[0].status === "active",
    "CUTOVER_CLIENT_CHANGED",
  );
  const pending = (
    await client.query(
      `SELECT count(*)::int pending FROM provisioning.webhook_deliveries
    WHERE product_id=$1 AND status<>'delivered'`,
      [JADERA_SCOPE.productId],
    )
  ).rows[0];
  requireValue(pending?.pending === 0, "CUTOVER_WEBHOOKS_PENDING");
  const references = await readUuidReferences(client, JADERA_SCOPE);
  for (const table of [
    "product.plan_components",
    "metering.subscriptions",
    "billing.orders",
    "metering.quota_pools",
    "metering.product_seats",
    "metering.usage_events",
    "metering.token_usage_events",
    "metering.usage_idempotencies",
    "metering.token_usage_idempotencies",
  ])
    requireValue(
      references.some(
        (row) => `${row.schema_name}.${row.table_name}` === table,
      ),
      "CUTOVER_SCHEMA_INCOMPLETE",
    );
  const plans = (
    await client.query(
      `SELECT DISTINCT p.id,md5(to_jsonb(p)::text) fingerprint
    FROM product.plans p JOIN product.plan_versions pv ON pv.plan_id=p.id
    JOIN product.plan_components pc ON pc.plan_version_id=pv.id WHERE pc.product_id=$1 ORDER BY p.id`,
      [JADERA_SCOPE.productId],
    )
  ).rows;
  const versions = (
    await client.query(
      `SELECT DISTINCT pv.id,md5(to_jsonb(pv)::text) fingerprint
    FROM product.plan_versions pv JOIN product.plan_components pc ON pc.plan_version_id=pv.id
    WHERE pc.product_id=$1 ORDER BY pv.id`,
      [JADERA_SCOPE.productId],
    )
  ).rows;
  return copy({ product, clients, references, plans, versions });
}
function commercialReferences(snapshot) {
  return snapshot.references.filter(
    (row) =>
      !(row.schema_name === "appoidc" && row.table_name === "oidc_clients"),
  );
}
async function begin(client, readonly) {
  await client.query(
    readonly
      ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
      : "BEGIN ISOLATION LEVEL SERIALIZABLE",
  );
  try {
    await client.query("SET LOCAL statement_timeout='5s'");
    await client.query("SET LOCAL lock_timeout='1s'");
    await client.query("SET LOCAL row_security=off");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/**
 * Prepare a one-hour, database-bound plan after reviewing external evidence.
 * @param client Dedicated platform connection with full read visibility.
 * @param readiness Fresh product, provider and drainage evidence.
 * @param options Optional deterministic clock for isolated verification.
 * @returns Immutable candidate plus its approval digest; never applies a write.
 * @throws {Error} When scope, readiness or current platform state is not confirmed.
 */
export async function prepareCutover(
  client,
  readiness,
  { now = Date.now() } = {},
) {
  evidenceCheck(readiness, now);
  await begin(client, true);
  try {
    const snapshot = await state(client);
    requireValue(
      snapshot.product.product_code === JADERA_SCOPE.expectedCode,
      "CUTOVER_SOURCE_CHANGED",
    );
    const plan = {
      schema: "jadera-cutover/1",
      scope: { ...JADERA_SCOPE },
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + PLAN_LIFETIME_MS).toISOString(),
      databaseIdentity: await databaseIdentity(client),
      readiness: copy(readiness),
      readinessSha256: planDigest(readiness),
      snapshot,
      targetLogoUrl: targetLogo(snapshot.clients[0].logo_url),
      externalSteps: [
        {
          owner: "Jadera #101",
          tables: ["vx_provision.app_instance", "vx_provision.provision_seq"],
          operation:
            "Migrate the two existing workspace bindings per table; preserve state, sequence, client ID and stored business namespaces.",
        },
        {
          owner: "Atlas configuration",
          table: "model.product_endpoint_grants",
          expectedCount: 12,
          operation:
            "Move only the existing product-code bindings in the same window; preserve grants and request history.",
        },
        {
          owner: "Documents",
          operation:
            "Drain native connections and pending saves; retain immutable old session snapshots, then verify a new jadera session save.",
        },
        {
          owner: "Platform operations",
          operation:
            "Use the approved product-only pause, old-ticket expiry, exact cache list and limited rollback artifacts; do not rewrite historical ledgers or SKUs.",
        },
      ],
    };
    await client.query("COMMIT");
    return { plan, sha256: planDigest(plan) };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

function validatePlan(plan, approvedSha256) {
  requireValue(SHA256.test(approvedSha256 ?? ""), "CUTOVER_APPROVAL_REQUIRED");
  requireValue(
    timingSafeEqual(Buffer.from(planDigest(plan)), Buffer.from(approvedSha256)),
    "CUTOVER_PLAN_CHANGED",
  );
  requireValue(plan?.schema === "jadera-cutover/1", "CUTOVER_PLAN_INVALID");
  exactScope(plan.scope);
  requireValue(
    SHA256.test(plan.databaseIdentity ?? "") &&
      plan.readinessSha256 === planDigest(plan.readiness),
    "CUTOVER_PLAN_INVALID",
  );
  requireValue(
    timestamp(plan.expiresAt) - timestamp(plan.createdAt) === PLAN_LIFETIME_MS,
    "CUTOVER_PLAN_INVALID",
  );
}
function continuity(before, after, logo) {
  requireValue(
    after.product.product_code === JADERA_SCOPE.targetCode &&
      before.product.unchanged_fingerprint ===
        after.product.unchanged_fingerprint,
    "CUTOVER_PRODUCT_CONTINUITY_FAILED",
  );
  requireValue(
    before.clients[0].unchanged_fingerprint ===
      after.clients[0].unchanged_fingerprint &&
      after.clients[0].logo_url === logo,
    "CUTOVER_CLIENT_CONTINUITY_FAILED",
  );
  requireValue(
    planDigest(commercialReferences(before)) ===
      planDigest(commercialReferences(after)),
    "CUTOVER_COMMERCIAL_CONTINUITY_FAILED",
  );
  requireValue(
    planDigest(before.plans) === planDigest(after.plans) &&
      planDigest(before.versions) === planDigest(after.versions),
    "CUTOVER_PLAN_VERSION_CHANGED",
  );
}

/**
 * Apply only the exact approved plan, after the separately authorized maintenance drain.
 * @param client Dedicated privileged platform connection; no remote fallback.
 * @param plan Previously reviewed candidate, including external evidence hashes.
 * @param options Approved digest, actual active operator UUID and optional test clock.
 * @returns Durable audit receipt; an exact replay returns the original receipt.
 * @throws {Error} When approval, evidence, platform state or transactional continuity fails.
 */
export async function applyCutover(
  client,
  plan,
  { approvedSha256, actorId, now = Date.now() } = {},
) {
  validatePlan(plan, approvedSha256);
  requireValue(UUID.test(actorId ?? ""), "CUTOVER_OPERATOR_REQUIRED");
  await begin(client, false);
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `jadera-cutover/${JADERA_SCOPE.productId}`,
    ]);
    requireValue(
      (await databaseIdentity(client)) === plan.databaseIdentity,
      "CUTOVER_DATABASE_CHANGED",
    );
    const operator = await client.query(
      "SELECT id FROM admin.operator_account WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR SHARE",
      [actorId],
    );
    requireValue(operator.rows.length === 1, "CUTOVER_OPERATOR_INACTIVE");
    const requestId = `jadera-cutover:${approvedSha256}`;
    const previous = (
      await client.query(
        `SELECT id,"after" FROM support.audit_logs
      WHERE request_id=$1 AND action=$2 AND resource_id=$3 ORDER BY created_at LIMIT 2`,
        [requestId, ACTION, JADERA_SCOPE.productId],
      )
    ).rows;
    if (previous.length) {
      const current = (
        await client.query(
          "SELECT product_code FROM product.products WHERE id=$1 FOR UPDATE NOWAIT",
          [JADERA_SCOPE.productId],
        )
      ).rows[0];
      requireValue(
        previous.length === 1 &&
          previous[0].after?.receipt?.planSha256 === approvedSha256 &&
          current?.product_code === JADERA_SCOPE.targetCode,
        "CUTOVER_REPLAY_CONFLICT",
      );
      await client.query("COMMIT");
      return {
        ...previous[0].after.receipt,
        auditId: previous[0].id,
        replayed: true,
      };
    }
    requireValue(
      timestamp(plan.createdAt) <= now && timestamp(plan.expiresAt) > now,
      "CUTOVER_PLAN_EXPIRED",
    );
    evidenceCheck(plan.readiness, now);
    const before = await state(client, true);
    requireValue(
      planDigest(before) === planDigest(plan.snapshot),
      "CUTOVER_SNAPSHOT_CHANGED",
    );
    requireValue(
      before.product.product_code === JADERA_SCOPE.expectedCode &&
        targetLogo(before.clients[0].logo_url) === plan.targetLogoUrl,
      "CUTOVER_SOURCE_CHANGED",
    );
    // The row lock also blocks new product-FK inserts during this short transaction.
    // Non-FK/external writers must already be stopped by the approved maintenance
    // procedure. This transaction is not a distributed cross-database cutover.
    const changed = await client.query(
      `UPDATE product.products SET product_code=$2,updated_at=clock_timestamp()
      WHERE id=$1 AND product_code=$3 RETURNING id`,
      [
        JADERA_SCOPE.productId,
        JADERA_SCOPE.targetCode,
        JADERA_SCOPE.expectedCode,
      ],
    );
    requireValue(changed.rows.length === 1, "CUTOVER_SOURCE_CHANGED");
    await client.query(
      `UPDATE appoidc.oidc_clients SET logo_url=$3,updated_at=clock_timestamp()
      WHERE product_id=$1 AND client_id=$2`,
      [JADERA_SCOPE.productId, JADERA_SCOPE.clientId, plan.targetLogoUrl],
    );
    const after = await state(client);
    continuity(before, after, plan.targetLogoUrl);
    const receipt = {
      productId: JADERA_SCOPE.productId,
      productCode: JADERA_SCOPE.targetCode,
      clientId: JADERA_SCOPE.clientId,
      planSha256: approvedSha256,
      readinessSha256: plan.readinessSha256,
      recordedAt: new Date(now).toISOString(),
      replayed: false,
    };
    const audit = await client.query(
      `INSERT INTO support.audit_logs
      (actor_type,actor_id,action,result,resource_type,resource_id,"before","after",request_id)
      VALUES('operator',$1,$2,'success','product',$3,$4::jsonb,$5::jsonb,$6) RETURNING id`,
      [
        actorId,
        ACTION,
        JADERA_SCOPE.productId,
        JSON.stringify(before),
        JSON.stringify({ ...after, receipt }),
        requestId,
      ],
    );
    requireValue(audit.rows.length === 1, "CUTOVER_AUDIT_REQUIRED");
    await client.query("COMMIT");
    return { ...receipt, auditId: audit.rows[0].id };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// ============================================================================
// Explicit one-shot CLI. Creating a plan never constitutes production approval.
// ============================================================================
async function jsonFile(path) {
  const info = await lstat(path);
  requireValue(
    info.isFile() && !info.isSymbolicLink() && info.size <= 1024 * 1024,
    "CUTOVER_FILE_INVALID",
  );
  return JSON.parse(await readFile(path, "utf8"));
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  let client;
  try {
    const { values } = parseArgs({
      options: Object.fromEntries(
        ["mode", "readiness", "plan", "approved-sha256", "actor", "out"].map(
          (key) => [key, { type: "string" }],
        ),
      ),
    });
    requireValue(
      ["plan", "apply"].includes(values.mode),
      "CUTOVER_MODE_REQUIRED",
    );
    requireValue(
      Boolean(process.env.JADERA_CUTOVER_DATABASE_URL),
      "CUTOVER_CONNECTION_REQUIRED",
    );
    const require = createRequire(import.meta.url);
    const { Client } = require(
      require.resolve("pg", {
        paths: [fileURLToPath(new URL("../../bff/auth-bff/", import.meta.url))],
      }),
    );
    client = new Client({
      connectionString: process.env.JADERA_CUTOVER_DATABASE_URL,
      connectionTimeoutMillis: 5000,
      query_timeout: 6000,
      application_name: "jadera-commercial-cutover",
    });
    await client.connect();
    if (values.mode === "plan") {
      requireValue(
        Boolean(values.readiness && values.out) &&
          !values.plan &&
          !values.actor &&
          !values["approved-sha256"],
        "CUTOVER_ARGUMENTS_INVALID",
      );
      const candidate = await prepareCutover(
        client,
        await jsonFile(values.readiness),
      );
      await writeFile(
        values.out,
        JSON.stringify(candidate.plan, null, 2) + "\n",
        { flag: "wx", mode: 0o600 },
      );
      console.log(
        JSON.stringify({
          mode: "plan",
          sha256: candidate.sha256,
          applied: false,
        }),
      );
    } else {
      requireValue(
        Boolean(values.plan) && !values.readiness && !values.out,
        "CUTOVER_ARGUMENTS_INVALID",
      );
      console.log(
        JSON.stringify(
          await applyCutover(client, await jsonFile(values.plan), {
            approvedSha256: values["approved-sha256"],
            actorId: values.actor,
          }),
        ),
      );
    }
  } catch (error) {
    const code =
      error instanceof Error && /^CUTOVER_[A-Z_]+$/.test(error.message)
        ? error.message
        : "CUTOVER_FAILED";
    console.error(
      code + ": no successful receipt; inspect the audit before any retry",
    );
    process.exitCode = 1;
  } finally {
    await client?.end();
  }
}
