/**
 * One CI-owned PostgreSQL database proves cutover continuity and rollback.
 * @package @vxture/product-code-tools
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-12-13
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { inspectRename } from "./inspect-rename.mjs";
import {
  JADERA_SCOPE,
  prepareCutover,
  applyCutover,
  planDigest,
} from "./jadera-cutover.mjs";

// ============================================================================
// No inherited DATABASE_URL, existing database, Docker container or service role.
// ============================================================================
const connection = process.env.JADERA_CUTOVER_TEST_ADMIN_URL;
if (
  process.env.GITHUB_ACTIONS !== "true" ||
  process.env.CI !== "true" ||
  !connection
)
  throw new Error(
    "Explicit GitHub CI database is required; this suite never runs implicitly",
  );
const url = new URL(connection);
if (
  !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
  url.pathname !== "/postgres" ||
  url.search
)
  throw new Error(
    "An explicit loopback postgres administration database is required",
  );
const require = createRequire(
  new URL("../../bff/auth-bff/package.json", import.meta.url),
);
const { Client } = require("pg");
const database = `jadera750_${randomUUID().replaceAll("-", "")}`;
const actorId = "12345678-1234-4234-8234-123456789abc";
const now = Date.parse("2026-12-13T01:00:00.000Z");
const fixturePlan = "11111111-1111-4111-8111-111111111111";
const fixtureVersion = "22222222-2222-4222-8222-222222222222";
// Synthetic CGNAT fixture only; never copy a deployed host's private address.
const fixtureUpstream = [100, 64, 0, 1].join(".") + ":4070";

function readiness() {
  return {
    schema: "jadera-readiness/1",
    scope: { ...JADERA_SCOPE },
    platformSource: "a".repeat(40),
    productSource: "b".repeat(40),
    observedAt: new Date(now).toISOString(),
    oldTicketNotAfter: new Date(now - 1).toISOString(),
    atlasGrantCount: 12,
    outstanding: {
      tasks: 0,
      usageReports: 0,
      documentSaves: 0,
      nativeEdits: 0,
      nativeViews: 0,
    },
    artifacts: Object.fromEntries(
      ["product", "atlas", "documents", "drain", "cache", "rollback"].map(
        (area) => [
          area,
          { reference: `/srv/review/${area}.json`, sha256: "c".repeat(64) },
        ],
      ),
    ),
  };
}

// ============================================================================
// Targeted schema fixture: actual PG/FKs/partitions/immutable facts, not a claim
// that this subset replaces the repository's separate full-DDL replay suite.
// ============================================================================
const schema = `
CREATE SCHEMA product; CREATE SCHEMA appoidc; CREATE SCHEMA metering;
CREATE SCHEMA billing; CREATE SCHEMA provisioning; CREATE SCHEMA support; CREATE SCHEMA admin;
CREATE TABLE product.products(id uuid PRIMARY KEY,product_code text NOT NULL UNIQUE,
 status text NOT NULL,product_name text,deleted_at timestamptz,updated_at timestamptz NOT NULL DEFAULT now(),
 config jsonb NOT NULL DEFAULT '{}',capability_keys text[] NOT NULL DEFAULT '{}');
CREATE TABLE appoidc.oidc_clients(client_id text PRIMARY KEY,product_id uuid REFERENCES product.products(id),
 client_kind text,realm text,release_channel text,status text,logo_url text,client_secret_hash text,
 redirect_uris text[],updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE product.product_webhooks(product_id uuid PRIMARY KEY REFERENCES product.products(id),edge_domain text,edge_upstream text);
CREATE TABLE product.plans(id uuid PRIMARY KEY,plan_code text UNIQUE,current_version_id uuid);
CREATE TABLE product.plan_versions(id uuid PRIMARY KEY,plan_id uuid REFERENCES product.plans(id),is_locked boolean,version int);
CREATE TABLE product.plan_components(id uuid PRIMARY KEY,product_id uuid REFERENCES product.products(id),
 plan_version_id uuid REFERENCES product.plan_versions(id),quota jsonb);
CREATE TABLE metering.subscriptions(id uuid PRIMARY KEY,product_id uuid REFERENCES product.products(id),
 plan_version_id uuid REFERENCES product.plan_versions(id),status text);
CREATE TABLE billing.orders(id uuid PRIMARY KEY,product_id uuid REFERENCES product.products(id),
 subscription_id uuid REFERENCES metering.subscriptions(id),paid_amount numeric(12,2));
CREATE TABLE metering.quota_pools(id uuid PRIMARY KEY,product_id uuid REFERENCES product.products(id),
 subscription_id uuid REFERENCES metering.subscriptions(id),quota_limit bigint,quota_used bigint);
CREATE TABLE metering.product_seats(id uuid PRIMARY KEY,product_id uuid REFERENCES product.products(id),user_id uuid);
CREATE TABLE metering.usage_events(id uuid,product_id uuid REFERENCES product.products(id),
 total_amount bigint,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(id,created_at)) PARTITION BY RANGE(created_at);
CREATE TABLE metering.usage_events_default PARTITION OF metering.usage_events DEFAULT;
CREATE TABLE metering.token_usage_events(id uuid PRIMARY KEY,product_id uuid REFERENCES product.products(id),input_tokens bigint);
CREATE TABLE metering.usage_idempotencies(product_id uuid,idempotency_key text,consumed bigint,PRIMARY KEY(product_id,idempotency_key));
CREATE TABLE metering.token_usage_idempotencies(product_id uuid,request_id text,PRIMARY KEY(product_id,request_id));
CREATE TABLE provisioning.webhook_deliveries(id uuid PRIMARY KEY,product_id uuid REFERENCES product.products(id),status text,payload jsonb);
CREATE TABLE admin.operator_account(id uuid PRIMARY KEY,status text,deleted_at timestamptz);
CREATE TABLE support.audit_logs(id uuid NOT NULL DEFAULT gen_random_uuid(),actor_type text,actor_id uuid,action text,
 result text,resource_type text,resource_id text,"before" jsonb,"after" jsonb,request_id text,
 created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(id,created_at));
CREATE FUNCTION support.reject_history() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'IMMUTABLE_FACT'; END;$$;
CREATE TRIGGER usage_immutable BEFORE UPDATE OR DELETE ON metering.usage_events FOR EACH ROW EXECUTE FUNCTION support.reject_history();
CREATE TRIGGER token_immutable BEFORE UPDATE OR DELETE ON metering.token_usage_events FOR EACH ROW EXECUTE FUNCTION support.reject_history();
CREATE TRIGGER audit_immutable BEFORE UPDATE OR DELETE ON support.audit_logs FOR EACH ROW EXECUTE FUNCTION support.reject_history();
`;
async function installEdgeTriggers(client) {
  const ddl = await readFile(
    new URL("../../deploy/database/ddl/40_product.sql", import.meta.url),
    "utf8",
  );
  // Exercise the repository's actual code-change trigger and route validator.
  // The fixture still does not claim full-DDL or production-role equivalence.
  for (const [start, end] of [
    [
      "CREATE TABLE product.edge_route_control (",
      "CREATE TABLE product.edge_route_nodes (",
    ],
    [
      "CREATE OR REPLACE FUNCTION product.edge_target_allowed(",
      "-- The function reads both generation",
    ],
  ]) {
    const first = ddl.indexOf(start);
    const last = ddl.indexOf(end, first);
    assert(first >= 0 && last > first, "Exact edge DDL markers must exist");
    await client.query(ddl.slice(first, last));
  }
}
async function seed(client) {
  const current = (await client.query("SELECT current_database() name")).rows[0]
    .name;
  assert.equal(
    current,
    database,
    "Fixture reset must stay inside this CI-owned database",
  );
  await client.query(`TRUNCATE product.products,product.plans,admin.operator_account,support.audit_logs,
    metering.usage_idempotencies,metering.token_usage_idempotencies CASCADE`);
  const product = JADERA_SCOPE.productId;
  await client.query(`UPDATE product.edge_route_control SET enabled=true,
    allowed_networks=ARRAY['100.64.0.0/10'::cidr],allowed_ports=ARRAY[int4range(1024,65536,'[)')]`);
  await client.query(
    "INSERT INTO product.products(id,product_code,status,product_name,config,capability_keys) VALUES($1,'bidproposal','active','Jadera',$2,ARRAY['bidproposal:reference'])",
    [product, JSON.stringify({ nested: { source: "bidproposal" } })],
  );
  await client.query(
    "INSERT INTO product.product_webhooks VALUES($1,'jadera.ruyin.work',$2)",
    [product, fixtureUpstream],
  );
  await client.query("UPDATE product.edge_route_control SET revision=100");
  await client.query(
    `INSERT INTO appoidc.oidc_clients(client_id,product_id,client_kind,realm,release_channel,status,logo_url,client_secret_hash,redirect_uris)
    VALUES('bidproposal',$1,'product','customer','stable','active','https://app.ruyin.work/api/applications/bidproposal/icon?v=fixed',
    'synthetic-client-hash',ARRAY['https://jadera.ruyin.work/auth/callback'])`,
    [product],
  );
  await client.query(
    "INSERT INTO admin.operator_account(id,status) VALUES($1,'active')",
    [actorId],
  );
  await client.query(
    "INSERT INTO product.plans VALUES($1,'bidproposal-business',$2)",
    [fixturePlan, fixtureVersion],
  );
  await client.query("INSERT INTO product.plan_versions VALUES($1,$2,true,1)", [
    fixtureVersion,
    fixturePlan,
  ]);
  await client.query(
    'INSERT INTO product.plan_components VALUES(gen_random_uuid(),$1,$2,\'{"seat.max":5,"ai.credit":4000}\')',
    [product, fixtureVersion],
  );
  const subscription = randomUUID();
  await client.query(
    "INSERT INTO metering.subscriptions VALUES($1,$2,$3,'active')",
    [subscription, product, fixtureVersion],
  );
  await client.query(
    "INSERT INTO billing.orders VALUES(gen_random_uuid(),$1,$2,1499.00)",
    [product, subscription],
  );
  await client.query(
    "INSERT INTO metering.quota_pools VALUES(gen_random_uuid(),$1,$2,4000,37)",
    [product, subscription],
  );
  await client.query(
    "INSERT INTO metering.product_seats VALUES(gen_random_uuid(),$1,gen_random_uuid())",
    [product],
  );
  await client.query(
    "INSERT INTO metering.usage_events(id,product_id,total_amount) VALUES(gen_random_uuid(),$1,7),(gen_random_uuid(),$1,30)",
    [product],
  );
  await client.query(
    "INSERT INTO metering.token_usage_events VALUES(gen_random_uuid(),$1,1234)",
    [product],
  );
  await client.query(
    "INSERT INTO metering.usage_idempotencies VALUES($1,'old-reported-event',37)",
    [product],
  );
  await client.query(
    "INSERT INTO metering.token_usage_idempotencies VALUES($1,'old-provider-request')",
    [product],
  );
  await client.query(
    "INSERT INTO provisioning.webhook_deliveries VALUES(gen_random_uuid(),$1,'delivered','{\"application\":\"bidproposal\"}')",
    [product],
  );
}

// ============================================================================
// All subtests share one bounded database and execute serially.
// ============================================================================
test(
  "Jadera commercial cutover on isolated PostgreSQL",
  { timeout: 120000 },
  async (t) => {
    const admin = new Client({
      connectionString: url.href,
      connectionTimeoutMillis: 5000,
      query_timeout: 10000,
    });
    let client,
      contender,
      created = false;
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE "${database}"`);
      created = true;
      const testUrl = new URL(url);
      testUrl.pathname = `/${database}`;
      client = new Client({
        connectionString: testUrl.href,
        connectionTimeoutMillis: 5000,
        query_timeout: 10000,
      });
      await client.connect();
      await client.query(schema);
      await installEdgeTriggers(client);
      await seed(client);
      await t.test(
        "discovery includes non-FK columns and one parent count for partitioned facts",
        async () => {
          const report = await inspectRename(client, JADERA_SCOPE);
          const idempotency = report.uuidReferences.find(
            (row) => row.table_name === "usage_idempotencies",
          );
          assert.deepEqual(idempotency.constraint_names, []);
          assert.equal(idempotency.count, "1");
          const subscription = report.uuidReferences.find(
            (row) => row.table_name === "subscriptions",
          );
          assert(Array.isArray(subscription.constraint_names));
          assert.equal(subscription.constraint_names.length, 1);
          assert.equal(typeof subscription.constraint_names[0], "string");
          assert.equal(
            report.uuidReferences.filter((row) =>
              row.table_name.startsWith("usage_events"),
            ).length,
            1,
          );
          assert.equal(
            report.uuidReferences.find(
              (row) => row.table_name === "usage_events",
            ).count,
            "2",
          );
          assert.equal(
            report.codeReferences.find(
              (row) =>
                row.table_name === "products" && row.column_name === "config",
            ).oldCount,
            "1",
          );
          assert.equal(
            report.codeReferences.find(
              (row) => row.column_name === "capability_keys",
            ).oldCount,
            "1",
          );
        },
      );
      await t.test(
        "one transaction retains original versions, money, quotas, seats, ledgers and client credential",
        async () => {
          const { plan, sha256 } = await prepareCutover(client, readiness(), {
            now,
          });
          const receipt = await applyCutover(client, plan, {
            now,
            actorId,
            approvedSha256: sha256,
          });
          assert.equal(receipt.replayed, false);
          const row = (
            await client.query(`SELECT p.id,p.product_code,c.client_id,c.client_secret_hash,c.logo_url,
        c.redirect_uris,(SELECT quota_used::int FROM metering.quota_pools) quota_used,
        (SELECT sum(total_amount)::int FROM metering.usage_events) usage,
        (SELECT paid_amount::text FROM billing.orders) paid,
        (SELECT is_locked FROM product.plan_versions) locked,
        (SELECT plan_version_id FROM metering.subscriptions) version,
        (SELECT count(*)::int FROM metering.product_seats) seats,
        (SELECT revision::int FROM product.edge_route_control) edge_revision,
        (SELECT edge_domain FROM product.product_webhooks) edge_domain,
        (SELECT edge_upstream FROM product.product_webhooks) edge_upstream,
        (SELECT consumed::int FROM metering.usage_idempotencies) old_receipt,
        (SELECT payload->>'application' FROM provisioning.webhook_deliveries) historical_product
        FROM product.products p JOIN appoidc.oidc_clients c ON c.product_id=p.id`)
          ).rows[0];
          assert.equal(row.id, JADERA_SCOPE.productId);
          assert.equal(row.product_code, "jadera");
          assert.equal(row.client_id, "bidproposal");
          assert.equal(row.client_secret_hash, "synthetic-client-hash");
          assert.equal(
            row.logo_url,
            "https://app.ruyin.work/api/applications/jadera/icon?v=fixed",
          );
          assert.deepEqual(row.redirect_uris, [
            "https://jadera.ruyin.work/auth/callback",
          ]);
          assert.equal(row.quota_used, 37);
          assert.equal(row.usage, 37);
          assert.equal(row.paid, "1499.00");
          assert.equal(row.locked, true);
          assert.equal(row.version, fixtureVersion);
          assert.equal(row.seats, 1);
          assert.equal(row.edge_revision, 101);
          assert.equal(row.edge_domain, "jadera.ruyin.work");
          assert.equal(row.edge_upstream, fixtureUpstream);
          assert.equal(row.old_receipt, 37);
          assert.equal(row.historical_product, "bidproposal");
          const replay = await applyCutover(client, plan, {
            now: now + 86400000,
            actorId,
            approvedSha256: sha256,
          });
          assert.equal(replay.replayed, true);
          assert.equal(replay.auditId, receipt.auditId);
          assert.equal(
            (
              await client.query(
                "SELECT count(*)::int n FROM support.audit_logs",
              )
            ).rows[0].n,
            1,
          );
        },
      );
      await t.test(
        "new target or source drift refuses execution without changing business records",
        async () => {
          await seed(client);
          const { plan, sha256 } = await prepareCutover(client, readiness(), {
            now,
          });
          await client.query(
            "INSERT INTO product.products(id,product_code,status) VALUES(gen_random_uuid(),'jadera','active')",
          );
          await assert.rejects(
            () =>
              applyCutover(client, plan, {
                now,
                actorId,
                approvedSha256: sha256,
              }),
            /TARGET_EXISTS/,
          );
          assert.equal(
            (
              await client.query(
                "SELECT product_code FROM product.products WHERE id=$1",
                [JADERA_SCOPE.productId],
              )
            ).rows[0].product_code,
            "bidproposal",
          );
          await seed(client);
          const candidate = await prepareCutover(client, readiness(), { now });
          await client.query("UPDATE metering.quota_pools SET quota_used=38");
          await assert.rejects(
            () =>
              applyCutover(client, candidate.plan, {
                now,
                actorId,
                approvedSha256: candidate.sha256,
              }),
            /SNAPSHOT_CHANGED/,
          );
        },
      );
      await t.test(
        "late audit failure rolls both product code and login logo back",
        async () => {
          await seed(client);
          const { plan, sha256 } = await prepareCutover(client, readiness(), {
            now,
          });
          await client.query(
            "CREATE TRIGGER refuse_audit BEFORE INSERT ON support.audit_logs FOR EACH ROW EXECUTE FUNCTION support.reject_history()",
          );
          try {
            await assert.rejects(
              () =>
                applyCutover(client, plan, {
                  now,
                  actorId,
                  approvedSha256: sha256,
                }),
              /IMMUTABLE_FACT/,
            );
            const row = (
              await client.query(
                "SELECT product_code,logo_url FROM product.products JOIN appoidc.oidc_clients ON product_id=id",
              )
            ).rows[0];
            assert.equal(row.product_code, "bidproposal");
            assert(row.logo_url.includes("/bidproposal/icon"));
            assert.equal(
              (
                await client.query(
                  "SELECT revision::int FROM product.edge_route_control",
                )
              ).rows[0].revision,
              100,
            );
            assert.equal(
              (
                await client.query(
                  "SELECT count(*)::int n FROM support.audit_logs",
                )
              ).rows[0].n,
              0,
            );
          } finally {
            await client.query(
              "DROP TRIGGER refuse_audit ON support.audit_logs",
            );
          }
        },
      );
      await t.test(
        "existing product row contention refuses promptly instead of racing another writer",
        async () => {
          await seed(client);
          const { plan, sha256 } = await prepareCutover(client, readiness(), {
            now,
          });
          contender = new Client({
            connectionString: testUrl.href,
            connectionTimeoutMillis: 5000,
            query_timeout: 5000,
          });
          await contender.connect();
          await contender.query("BEGIN");
          await contender.query(
            "SELECT id FROM product.products WHERE id=$1 FOR UPDATE",
            [JADERA_SCOPE.productId],
          );
          try {
            await assert.rejects(
              () =>
                applyCutover(client, plan, {
                  now,
                  actorId,
                  approvedSha256: sha256,
                }),
              (error) => error.code === "55P03",
            );
          } finally {
            await contender.query("ROLLBACK");
            await contender.end();
            contender = undefined;
          }
        },
      );
      await t.test(
        "pending delivery and exhausted scan bounds cannot become a successful plan",
        async () => {
          await seed(client);
          await client.query(
            "UPDATE provisioning.webhook_deliveries SET status='pending'",
          );
          await assert.rejects(
            () => prepareCutover(client, readiness(), { now }),
            /WEBHOOKS_PENDING/,
          );
          await client.query(
            "UPDATE provisioning.webhook_deliveries SET status='delivered'",
          );
          await assert.rejects(
            () => inspectRename(client, JADERA_SCOPE, { rows: 1 }),
            /row scan limit/,
          );
        },
      );
      await t.test(
        "database binding and plan tampering are enforced on the real connection",
        async () => {
          await seed(client);
          const { plan, sha256 } = await prepareCutover(client, readiness(), {
            now,
          });
          const altered = structuredClone(plan);
          altered.databaseIdentity = "f".repeat(64);
          await assert.rejects(
            () =>
              applyCutover(client, altered, {
                now,
                actorId,
                approvedSha256: sha256,
              }),
            /PLAN_CHANGED/,
          );
          await assert.rejects(
            () =>
              applyCutover(client, altered, {
                now,
                actorId,
                approvedSha256: planDigest(altered),
              }),
            /DATABASE_CHANGED/,
          );
        },
      );
    } finally {
      await contender?.end();
      await client?.end();
      try {
        if (created) {
          assert.match(database, /^jadera750_[a-f0-9]{32}$/);
          await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
          assert.equal(
            (
              await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [
                database,
              ])
            ).rowCount,
            0,
          );
          console.log("JADERA_CUTOVER_TEST_DATABASE_CLEANED");
        }
      } finally {
        await admin.end();
      }
    }
  },
);
