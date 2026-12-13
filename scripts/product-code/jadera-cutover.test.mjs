/**
 * Approval binding, stale evidence, transactional failure and exact retry checks.
 * @package @vxture/product-code-tools
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-12-13
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  JADERA_SCOPE,
  prepareCutover,
  applyCutover,
  planDigest,
} from "./jadera-cutover.mjs";
import { UUID_REFERENCES_SQL } from "./inspect-rename.mjs";
const now = Date.parse("2026-12-13T01:00:00.000Z");
const actorId = "12345678-1234-4234-8234-123456789abc";
const clone = (value) => JSON.parse(JSON.stringify(value));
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
          {
            reference: `https://github.com/vxture-platform/vxture-platform/issues/750#${area}`,
            sha256: "c".repeat(64),
          },
        ],
      ),
    ),
  };
}

// ============================================================================
// Behavior fixture; real row locking, rollback and catalog grain run in the PG suite.
// ============================================================================
function database() {
  const data = {
    product: {
      id: JADERA_SCOPE.productId,
      product_code: "bidproposal",
      status: "active",
      deleted_at: null,
      updated_at: "2026-12-01T00:00:00.000Z",
      unchanged_fingerprint: "original-product",
    },
    clients: [
      {
        client_id: "bidproposal",
        client_kind: "product",
        realm: "customer",
        release_channel: "stable",
        status: "active",
        logo_url:
          "https://app.ruyin.work/api/applications/bidproposal/icon?v=old",
        unchanged_fingerprint: "original-client",
      },
    ],
    facts: "original-facts",
    pending: 0,
    collision: false,
    activeOperator: true,
    deletedOperator: false,
    audit: [],
    failAudit: false,
  };
  const relations = [
    "product.plan_components",
    "metering.subscriptions",
    "billing.orders",
    "metering.quota_pools",
    "metering.product_seats",
    "metering.usage_events",
    "metering.token_usage_events",
    "metering.usage_idempotencies",
    "metering.token_usage_idempotencies",
    "appoidc.oidc_clients",
  ];
  const calls = [];
  let transaction;
  return {
    data,
    calls,
    async query(sql, params = []) {
      calls.push(sql);
      if (sql.startsWith("BEGIN")) {
        transaction = clone(data);
        return { rows: [] };
      }
      if (sql === "ROLLBACK") {
        Object.assign(data, transaction);
        return { rows: [] };
      }
      if (sql.includes("current_database()"))
        return {
          rows: [{ database: "platform", address: "local", port: 5432 }],
        };
      if (sql.includes("FROM admin.operator_account"))
        return {
          rows:
            data.activeOperator && !data.deletedOperator
              ? [{ id: actorId }]
              : [],
        };
      if (sql.includes('SELECT id,"after"')) return { rows: clone(data.audit) };
      if (sql === UUID_REFERENCES_SQL)
        return {
          rows: relations.map((relation) => {
            const [schema_name, table_name] = relation.split(".");
            return {
              schema_name,
              table_name,
              column_name: "product_id",
              constraint_names: [],
            };
          }),
        };
      if (sql.includes("FROM product.products p"))
        return { rows: [clone(data.product)] };
      if (sql.includes("product_code=$1 AND id<>$2"))
        return { rows: data.collision ? [{ id: "occupied" }] : [] };
      if (sql.includes("FROM appoidc.oidc_clients c"))
        return { rows: clone(data.clients) };
      if (sql.includes("pending FROM provisioning"))
        return { rows: [{ pending: data.pending }] };
      if (sql.includes("SELECT DISTINCT p.id"))
        return { rows: [{ id: "plan", fingerprint: "original-plan" }] };
      if (sql.includes("SELECT DISTINCT pv.id"))
        return { rows: [{ id: "version", fingerprint: "original-version" }] };
      if (sql.includes("AS fingerprint"))
        return { rows: [{ count: "1", fingerprint: data.facts }] };
      if (sql.startsWith("UPDATE product.products")) {
        data.product.product_code = params[1];
        return { rows: [{ id: params[0] }] };
      }
      if (sql.startsWith("UPDATE appoidc.oidc_clients")) {
        data.clients[0].logo_url = params[2];
        return { rows: [] };
      }
      if (sql.startsWith("INSERT INTO support.audit_logs")) {
        if (data.failAudit) throw new Error("audit unavailable");
        const audit = { id: "audit-1", after: JSON.parse(params[4]) };
        data.audit.push(audit);
        return { rows: [{ id: audit.id }] };
      }
      if (sql.startsWith("SELECT product_code FROM"))
        return { rows: [{ product_code: data.product.product_code }] };
      if (
        sql.startsWith("SET ") ||
        sql === "COMMIT" ||
        sql.includes("pg_advisory_xact_lock")
      )
        return { rows: [] };
      throw Error("Unexpected fixture query");
    },
  };
}

test("plan is read-only, binds source facts and targets only the logo path", async () => {
  const db = database(),
    result = await prepareCutover(db, readiness(), { now });
  assert.equal(result.sha256, planDigest(result.plan));
  assert.equal(
    result.plan.targetLogoUrl,
    "https://app.ruyin.work/api/applications/jadera/icon?v=old",
  );
  assert.equal(db.data.product.product_code, "bidproposal");
  assert(db.calls.every((sql) => !/^(UPDATE|INSERT|DELETE)/.test(sql)));
});
test("apply commits one audit and preserves commercial facts and client identity", async () => {
  const db = database(),
    { plan, sha256 } = await prepareCutover(db, readiness(), { now });
  const receipt = await applyCutover(db, plan, {
    now,
    actorId,
    approvedSha256: sha256,
  });
  assert.equal(db.data.product.product_code, "jadera");
  assert.equal(db.data.clients[0].client_id, "bidproposal");
  assert.equal(db.data.facts, "original-facts");
  assert.equal(receipt.auditId, "audit-1");
  assert.equal(db.data.audit.length, 1);
  const replay = await applyCutover(db, plan, {
    now: now + 86400000,
    actorId,
    approvedSha256: sha256,
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.auditId, receipt.auditId);
  assert.equal(db.data.audit.length, 1);
});
test("unapproved or tampered plans fail before beginning a transaction", async () => {
  const db = database(),
    { plan, sha256 } = await prepareCutover(db, readiness(), { now });
  db.calls.length = 0;
  await assert.rejects(
    () => applyCutover(db, plan, { now, actorId }),
    /APPROVAL_REQUIRED/,
  );
  plan.targetLogoUrl = "https://attacker.example/icon";
  await assert.rejects(
    () => applyCutover(db, plan, { now, actorId, approvedSha256: sha256 }),
    /PLAN_CHANGED/,
  );
  assert.equal(db.calls.length, 0);
});
for (const [label, mutate, code] of [
  [
    "target collision",
    (d) => {
      d.collision = true;
    },
    /TARGET_EXISTS/,
  ],
  [
    "source changed",
    (d) => {
      d.product.product_code = "other";
    },
    /SNAPSHOT_CHANGED/,
  ],
  [
    "new commercial fact",
    (d) => {
      d.facts = "changed-facts";
    },
    /SNAPSHOT_CHANGED/,
  ],
  [
    "pending webhook",
    (d) => {
      d.pending = 1;
    },
    /WEBHOOKS_PENDING/,
  ],
  [
    "inactive operator",
    (d) => {
      d.activeOperator = false;
    },
    /OPERATOR_INACTIVE/,
  ],
  [
    "deleted operator",
    (d) => {
      d.deletedOperator = true;
    },
    /OPERATOR_INACTIVE/,
  ],
  [
    "audit unavailable",
    (d) => {
      d.failAudit = true;
    },
    /audit unavailable/,
  ],
])
  test(label + " prevents a committed cutover", async () => {
    const db = database(),
      { plan, sha256 } = await prepareCutover(db, readiness(), { now });
    mutate(db.data);
    const original = clone(db.data);
    await assert.rejects(
      () => applyCutover(db, plan, { now, actorId, approvedSha256: sha256 }),
      code,
    );
    assert.deepEqual(db.data, original);
    assert.equal(db.calls.at(-1), "ROLLBACK");
  });
for (const [label, mutate, code] of [
  [
    "active document save",
    (e) => {
      e.outstanding.documentSaves = 1;
    },
    /NOT_DRAINED/,
  ],
  [
    "unexpired old ticket",
    (e) => {
      e.oldTicketNotAfter = new Date(now + 1).toISOString();
    },
    /OLD_TICKETS_ACTIVE/,
  ],
  [
    "missing reviewed artifact",
    (e) => {
      delete e.artifacts.atlas;
    },
    /ARTIFACT_REQUIRED/,
  ],
  [
    "stale inspection",
    (e) => {
      e.observedAt = new Date(now - 900001).toISOString();
    },
    /EVIDENCE_STALE/,
  ],
  [
    "foreign product",
    (e) => {
      e.scope.productId = actorId;
    },
    /SCOPE_INVALID/,
  ],
])
  test(label + " refuses plan preparation", async () => {
    const db = database(),
      value = readiness();
    mutate(value);
    await assert.rejects(() => prepareCutover(db, value, { now }), code);
    assert.equal(db.calls.length, 0);
  });
test("stale readiness cannot be carried into a newly approved plan execution", async () => {
  const db = database(),
    { plan, sha256 } = await prepareCutover(db, readiness(), { now });
  await assert.rejects(
    () =>
      applyCutover(db, plan, {
        now: now + 900001,
        actorId,
        approvedSha256: sha256,
      }),
    /EVIDENCE_STALE/,
  );
  assert.equal(db.data.product.product_code, "bidproposal");
});
test("even a recomputed digest cannot change the fixed product scope", async () => {
  const db = database(),
    { plan } = await prepareCutover(db, readiness(), { now });
  plan.scope.productId = actorId;
  db.calls.length = 0;
  await assert.rejects(
    () =>
      applyCutover(db, plan, {
        now,
        actorId,
        approvedSha256: planDigest(plan),
      }),
    /SCOPE_INVALID/,
  );
  assert.equal(db.calls.length, 0);
});
