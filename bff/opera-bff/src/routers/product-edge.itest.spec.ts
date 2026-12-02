/**
 * Full-schema edge revision, rollback, target policy and node-role integration.
 * @package @vxture/bff-opera
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { Pool } from "pg";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { Request } from "express";
import { ProductEdgeRouter } from "./product-edge.router";
import type { RequestContext } from "../types/request-context";

// ============================================================================
// Isolated database and isolated non-login roles; no production URL fallback.
// ============================================================================
// Synthetic test-only addresses from the public CGNAT allocation; no host inventory.
const TEST_EDGE_IP_1 = [100, 64, 1, 1].join(".");
const TEST_EDGE_IP_2 = [100, 64, 1, 2].join(".");

const url = process.env.PRODUCT_EDGE_PG_ITEST_URL;
const root = new URL("../../../../", import.meta.url);
const suffix = "_p6_" + randomUUID().replaceAll("-", "").slice(0, 12);
const originals = [
  "svc_product_edge",
  "platform_svc",
  "reporting_ro",
  "svc_opera_bff",
  "svc_admin_bff",
  "svc_console_bff",
  "svc_platform_api",
  "svc_auth_bff",
];
const roles = [
    ...originals.map((name) => name + suffix),
    "p6_edge_second" + suffix,
  ],
  agent = roles[0]!,
  opera = roles[3]!;
const sql = (name: string) =>
  originals.reduce(
    (value, role) => value.replaceAll(role, role + suffix),
    readFileSync(new URL(name, root), "utf8"),
  );
const product = randomUUID(),
  other = randomUUID();
describe.skipIf(!url)("P6 edge registry PostgreSQL", () => {
  let admin: Pool, worker: Pool, reader: Pool, second: Pool;
  beforeAll(async () => {
    if (!url || !/^\/p6_edge_[a-z0-9]+$/.test(new URL(url).pathname))
      throw new Error("Disposable p6_edge database required");
    admin = new Pool({ connectionString: url });
    for (const role of roles.filter((role) => role !== opera))
      await admin.query(`CREATE ROLE ${role} NOLOGIN`);
    expect(
      (await admin.query("SELECT oid FROM pg_roles WHERE rolname=$1", [opera]))
        .rows,
    ).toEqual([]);
    await admin.query(`GRANT ${agent} TO ${roles.at(-1)!}`);
    await admin.query(sql("deploy/database/ddl/00_schemas.sql"));
    await admin.query(sql("deploy/database/ddl/40_product.sql"));
    await admin.query(
      sql(
        "deploy/database/migrations/2027-01-08-product-edge-reconciliation.sql",
      ),
    );
    const createdRole = await admin.query(
      "SELECT oid,rolcanlogin,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1",
      [opera],
    );
    expect(createdRole.rows[0]).toMatchObject({
      rolcanlogin: false,
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolbypassrls: false,
    });
    await admin.query(
      sql(
        "deploy/database/migrations/2027-01-08-product-edge-reconciliation.sql",
      ),
    );
    expect(
      (await admin.query("SELECT oid FROM pg_roles WHERE rolname=$1", [opera]))
        .rows[0].oid,
    ).toBe(createdRole.rows[0].oid);
    await admin.query(
      `GRANT USAGE ON SCHEMA product TO ${opera}; GRANT SELECT(id,product_code,deleted_at) ON product.products TO ${opera}; GRANT SELECT(product_id,edge_domain,edge_upstream) ON product.product_webhooks TO ${opera}; GRANT INSERT(product_id,edge_domain,edge_upstream),UPDATE(edge_domain,edge_upstream) ON product.product_webhooks TO ${opera}`,
    );
    await admin.query(
      `INSERT INTO product.products(id,product_code,product_name,product_type) VALUES($1,'edge-one','Edge One','agent'),($2,'edge-two','Edge Two','agent')`,
      [product, other],
    );
    await admin.query(
      `INSERT INTO product.edge_route_nodes(node_id,database_role,enabled) VALUES('one',$1,true),('two',$2,true)`,
      [agent, roles.at(-1)!],
    );
    worker = new Pool({ connectionString: url, options: `-c role=${agent}` });
    second = new Pool({
      connectionString: url,
      options: `-c role=${roles.at(-1)!}`,
    });
    reader = new Pool({ connectionString: url, options: `-c role=${opera}` });
  }, 60000);
  afterAll(async () => {
    await worker?.end();
    await reader?.end();
    await second?.end();
    if (admin) {
      for (const role of [...roles].reverse()) {
        await admin.query(`DROP OWNED BY ${role}`);
        await admin.query(`DROP ROLE ${role}`);
      }
      await admin.end();
    }
  });
  const revision = async () =>
    String(
      (
        await admin.query(
          "SELECT revision::text FROM product.edge_route_control",
        )
      ).rows[0].revision,
    );

  // ============================================================================
  // Commit/rollback, serialization and non-spoofable node observations
  // ============================================================================
  it("starts disabled with an empty deny policy and least-privilege snapshot reads", async () => {
    const row = (
      await worker.query("SELECT product.read_edge_snapshot() snapshot")
    ).rows[0].snapshot;
    expect(row).toMatchObject({ enabled: false, networks: [], ports: [] });
    await expect(
      worker.query("SELECT webhook_secret_enc FROM product.product_webhooks"),
    ).rejects.toThrow("permission denied");
    await expect(
      worker.query("UPDATE product.edge_route_control SET enabled=true"),
    ).rejects.toThrow("permission denied");
  });
  it("advances the desired revision only with the registry transaction", async () => {
    const before = await revision(),
      client = await admin.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO product.product_webhooks(product_id,edge_domain,edge_upstream) VALUES($1,'one.ruyin.work','${TEST_EDGE_IP_1}:3300')`,
        [product],
      );
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(await revision()).toBe(before);
    await admin.query(
      `INSERT INTO product.product_webhooks(product_id,edge_domain,edge_upstream) VALUES($1,'one.ruyin.work','${TEST_EDGE_IP_1}:3300')`,
      [product],
    );
    expect(BigInt(await revision())).toBe(BigInt(before) + 1n);
  });
  it("rejects duplicate and reserved domains without partial registration", async () => {
    const before = await revision();
    await expect(
      admin.query(
        `INSERT INTO product.product_webhooks(product_id,edge_domain,edge_upstream) VALUES($1,'one.ruyin.work','${TEST_EDGE_IP_1}:3300')`,
        [other],
      ),
    ).rejects.toThrow("EDGE_DOMAIN_CONFLICT");
    await expect(
      admin.query(
        `INSERT INTO product.product_webhooks(product_id,edge_domain,edge_upstream) VALUES($1,'accounts.vxture.com','${TEST_EDGE_IP_1}:3300')`,
        [other],
      ),
    ).rejects.toThrow("EDGE_RESERVED_DOMAIN");
    expect(await revision()).toBe(before);
  });
  it("requires explicit target policy before activation and rejects subsequent unsafe saves", async () => {
    await expect(
      admin.query("UPDATE product.edge_route_control SET enabled=true"),
    ).rejects.toThrow("EDGE_UPSTREAM_POLICY_DENIED");
    await admin.query(
      `UPDATE product.edge_route_control SET allowed_networks=ARRAY['100.64.1.1/32']::cidr[],allowed_ports=ARRAY[int4range(3300,3400)],enabled=true`,
    );
    const before = await revision();
    for (const value of [
      "127.0.0.1:3300",
      `${TEST_EDGE_IP_1}:5432`,
      `${TEST_EDGE_IP_2}:3300`,
      "localhost:3300",
    ])
      await expect(
        admin.query(
          "UPDATE product.product_webhooks SET edge_upstream=$2 WHERE product_id=$1",
          [product, value],
        ),
      ).rejects.toThrow("EDGE_UPSTREAM_POLICY_DENIED");
    expect(await revision()).toBe(before);
  });
  it("returns pending until every enrolled required node has a fresh applied generation", async () => {
    const req = {
      operator: { id: "operator" },
      capabilities: ["integration:product.read"],
    } as unknown as Request & RequestContext;
    const result = await new ProductEdgeRouter(reader).status(req, product, {});
    expect(result.state).toBe("stale");
    expect(result.nodes).toHaveLength(2);
    expect(result.publicVerification).toBe("not_performed");
  });
  it("fences reports to the enrolled database role and immutable node identity", async () => {
    const rev = await revision();
    expect(
      (await worker.query("SELECT node_id FROM product.edge_route_nodes")).rows,
    ).toEqual([{ node_id: "one" }]);
    expect(
      (
        await worker.query(
          `UPDATE product.edge_route_nodes SET applied_revision=$1,applied_digest=$2,status='applied',heartbeat_at=now() WHERE node_id='two'`,
          [rev, "a".repeat(64)],
        )
      ).rowCount,
    ).toBe(0);
    await worker.query(
      `UPDATE product.edge_route_nodes SET applied_revision=$1,applied_digest=$2,status='applied',heartbeat_at=now() WHERE node_id='one'`,
      [rev, "a".repeat(64)],
    );
    await expect(
      worker.query("UPDATE product.edge_route_nodes SET node_id='different'"),
    ).rejects.toThrow("permission denied");
    await expect(
      worker.query(
        "UPDATE product.edge_route_nodes SET applied_revision=1 WHERE node_id='one'",
      ),
    ).rejects.toThrow("EDGE_GENERATION_REGRESSION");
    await expect(
      worker.query(
        "UPDATE product.edge_route_nodes SET applied_digest=$1 WHERE node_id='one'",
        ["b".repeat(64)],
      ),
    ).rejects.toThrow("EDGE_GENERATION_CONFLICT");
  });
  it("keeps disabled commercial products reachable while explicit withdrawal removes the route", async () => {
    await admin.query(
      "UPDATE product.products SET status='inactive' WHERE id=$1",
      [product],
    );
    expect(
      (await worker.query("SELECT product.read_edge_snapshot() snapshot"))
        .rows[0].snapshot.routes,
    ).toHaveLength(1);
    await admin.query(
      "UPDATE product.product_webhooks SET edge_upstream=NULL WHERE product_id=$1",
      [product],
    );
    expect(
      (await worker.query("SELECT product.read_edge_snapshot() snapshot"))
        .rows[0].snapshot.routes,
    ).toHaveLength(0);
  });
  it("does not churn generation for a no-op route save", async () => {
    const before = await revision();
    await admin.query(
      "UPDATE product.product_webhooks SET edge_domain=edge_domain,edge_upstream=edge_upstream WHERE product_id=$1",
      [product],
    );
    expect(await revision()).toBe(before);
  });
  it("serializes competing domain registration and rolls back the loser", async () => {
    const a = randomUUID(),
      b = randomUUID();
    await admin.query(
      `INSERT INTO product.products(id,product_code,product_name,product_type) VALUES($1,'race-a','Race A','agent'),($2,'race-b','Race B','agent')`,
      [a, b],
    );
    const results = await Promise.allSettled(
      [a, b].map((id) =>
        admin.query(
          `INSERT INTO product.product_webhooks(product_id,edge_domain,edge_upstream) VALUES($1,'race.ruyin.work','${TEST_EDGE_IP_1}:3300')`,
          [id],
        ),
      ),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    await admin.query(
      "DELETE FROM product.product_webhooks WHERE product_id=ANY($1::uuid[])",
      [[a, b]],
    );
  });
  it("lets the actual product writer advance derived state without control-table write permission", async () => {
    const before = await revision();
    await reader.query(
      `INSERT INTO product.product_webhooks(product_id,edge_domain,edge_upstream) VALUES($1,'two.ruyin.work','${TEST_EDGE_IP_1}:3300')`,
      [other],
    );
    expect(BigInt(await revision())).toBe(BigInt(before) + 1n);
    await expect(
      reader.query("UPDATE product.edge_route_control SET enabled=false"),
    ).rejects.toThrow("permission denied");
    await expect(
      reader.query(
        "UPDATE product.product_webhooks SET edge_domain='accounts.vxture.com' WHERE product_id=$1",
        [other],
      ),
    ).rejects.toThrow("EDGE_RESERVED_DOMAIN");
  });
  it("requires both independently enrolled nodes to apply the current revision", async () => {
    const rev = await revision();
    for (const [pool, nodeId] of [
      [worker, "one"],
      [second, "two"],
    ] as const) {
      await pool.query(
        `UPDATE product.edge_route_nodes SET applied_revision=$2,applied_digest=$3,status='applied',heartbeat_at=now(),probe_ok=false,probe_at=now() WHERE node_id=$1`,
        [nodeId, rev, "c".repeat(64)],
      );
    }
    const req = {
      operator: { id: "operator" },
      capabilities: ["integration:product.read"],
    } as unknown as Request & RequestContext;
    const result = await new ProductEdgeRouter(reader).status(req, other, {});
    expect(result.state).toBe("applied");
    expect(result.nodes).toHaveLength(2);
    expect(result.nodes.every((node) => node.probe.ok === false)).toBe(true);
    expect(result.publicVerification).toBe("not_performed");
  });
  it("revoked node enrollment cannot continue reporting", async () => {
    await admin.query(
      "UPDATE product.edge_route_nodes SET enabled=false WHERE node_id='one'",
    );
    expect(
      (
        await worker.query(
          "UPDATE product.edge_route_nodes SET heartbeat_at=now() WHERE node_id='one'",
        )
      ).rowCount,
    ).toBe(0);
  });
});
