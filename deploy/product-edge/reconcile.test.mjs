/**
 * Last-good persistence, removal, superseded generations and bounded failures.
 * @package @vxture/product-edge
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import {
  reconcileOnce,
  atomicJson,
  verifyAppliedRoutes,
} from "./reconcile.mjs";
import { compileSnapshot } from "./route-snapshot.mjs";
// ============================================================================
// Edge contract and behavior
// ============================================================================
// Synthetic test-only addresses from the public CGNAT allocation; no host inventory.
const TEST_EDGE_IP_1 = [100, 64, 1, 1].join(".");

const fixture = () => ({
  revision: "2",
  enabled: true,
  networks: [`${TEST_EDGE_IP_1}/32`],
  ports: [[3300, 3300]],
  routes: [
    {
      product_id: "11111111-1111-4111-8111-111111111111",
      domain: "one.ruyin.work",
      upstream: `${TEST_EDGE_IP_1}:3300`,
    },
  ],
});
async function harness(run) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "p6-edge-"));
  const reports = [];
  let snapshot = fixture(),
    rawOverride = null,
    readNumber = 0,
    sourceDown = false,
    probeDelay = 0,
    probes = 0;
  const gateway = createServer(async (req, res) => {
    if (req.url === "/api/rawdata") {
      if (rawOverride) {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify(rawOverride));
      }
      const loaded = JSON.parse(
        await readFile(path.join(stateDir, "dynamic", "routes.yml"), "utf8"),
      );
      const routers = Object.fromEntries(
        Object.entries(loaded.http.routers).map(([k, v]) => [
          k + "@file",
          {
            ...v,
            middlewares: (v.middlewares ?? []).map((n) => n + "@file"),
            service: v.service.includes("@") ? v.service : v.service + "@file",
            status: "enabled",
          },
        ]),
      );
      const services = Object.fromEntries(
        Object.entries(loaded.http.services ?? {}).map(([k, v]) => [
          k + "@file",
          { ...v, status: "enabled" },
        ]),
      );
      res.end(
        JSON.stringify({
          routers,
          services,
          middlewares: {
            "edge-https@file": {
              redirectScheme: { scheme: "https", permanent: true },
              status: "enabled",
            },
          },
        }),
      );
    } else {
      probes++;
      if (probeDelay)
        await new Promise((resolve) => setTimeout(resolve, probeDelay));
      res.end("ready");
    }
  });
  await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + gateway.address().port;
  const options = {
    nodeId: "test-node",
    stateDir,
    testProbeBase: url,
    controlUrl: url,
    confirmAttempts: 1,
  };
  const client = {
    query: async (sql, params) => {
      if (sourceDown) throw new Error("offline");
      if (sql.includes("read_edge_snapshot")) {
        readNumber++;
        return { rows: [{ snapshot }] };
      }
      if (sql.includes("UPDATE")) {
        reports.push(params);
        return { rows: [{ node_id: "test-node" }] };
      }
      return { rows: [{ enabled: true }] };
    },
  };
  try {
    await run({
      stateDir,
      client,
      options,
      reports,
      setSnapshot: (value) => {
        snapshot = value;
      },
      setRaw: (value) => {
        rawOverride = value;
      },
      down: () => {
        sourceDown = true;
      },
      reads: () => readNumber,
      probes: () => probes,
      slowProbes: (delay) => {
        probeDelay = delay;
      },
    });
  } finally {
    await new Promise((resolve) => gateway.close(resolve));
    await rm(stateDir, { recursive: true, force: true });
  }
}
test("applies full snapshot, confirms provider and reports independent probe", async () =>
  harness(async (h) => {
    const r = await reconcileOnce(h.client, h.options);
    assert.equal(r.probeOk, true);
    assert.equal(h.reports.length, 2);
    const good = JSON.parse(
      await readFile(path.join(h.stateDir, "last-good.json"), "utf8"),
    );
    assert.equal(good.revision, "2");
  }));

// ============================================================================
// Release verification reads the route evidence and never contacts the origin.
// ============================================================================
function verifierClient({ heartbeatAt = new Date(), digest, disabled } = {}) {
  const snapshot = { ...fixture(), enabled: !disabled };
  const compiled = compileSnapshot(snapshot);
  return {
    connect: async () => {},
    query: async (statement) => {
      assert.match(statement, /^SELECT /);
      if (statement.includes("read_edge_snapshot"))
        return { rows: [{ snapshot }] };
      return {
        rows: [
          {
            applied_revision: compiled.revision,
            applied_digest: digest ?? compiled.digest,
            status: "applied",
            heartbeat_at: heartbeatAt,
          },
        ],
      };
    },
  };
}

test("release verification confirms the provider and reports timings without an upstream probe", async () =>
  harness(async (h) => {
    await reconcileOnce(h.client, h.options);
    const probes = h.probes();
    const result = await verifyAppliedRoutes(verifierClient(), h.options);
    assert.equal(result.ok, true);
    assert.equal(result.scope, "local_node_provider");
    assert.equal(result.revision, "2");
    assert.deepEqual(Object.keys(result.stagesMs), [
      "database_connect",
      "snapshot_read",
      "snapshot_compile",
      "node_heartbeat",
      "provider_configuration",
    ]);
    assert.equal(h.probes(), probes);
  }));

test("release verification rejects stale or mismatched database evidence before contacting the provider", async () => {
  const options = { nodeId: "test-node", controlUrl: "http://127.0.0.1:0" };
  for (const evidence of [
    { heartbeatAt: new Date(Date.now() - 31000) },
    { digest: "wrong" },
  ]) {
    const result = await verifyAppliedRoutes(verifierClient(evidence), options);
    assert.equal(result.ok, false);
    assert.equal(result.code, "EDGE_NODE_NOT_CURRENT");
    assert.equal(result.stage, "node_heartbeat");
    assert.equal("provider_configuration" in result.stagesMs, false);
  }
  const disabled = await verifyAppliedRoutes(
    verifierClient({ disabled: true }),
    options,
  );
  assert.equal(disabled.code, "EDGE_RECONCILIATION_DISABLED");
  assert.equal(disabled.stage, "snapshot_read");
});

test("release verification distinguishes provider mismatch, timeout, and connection failure", async () =>
  harness(async (h) => {
    h.setRaw({ routers: {}, services: {} });
    const result = await verifyAppliedRoutes(verifierClient(), h.options);
    assert.equal(result.stage, "provider_configuration");
    assert.equal(result.code, "EDGE_PROVIDER_NOT_APPLIED");
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write("{");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const slow = await verifyAppliedRoutes(verifierClient(), {
        ...h.options,
        controlUrl: "http://127.0.0.1:" + server.address().port,
      });
      assert.equal(slow.stage, "provider_configuration");
      assert.equal(slow.code, "EDGE_PROVIDER_TIMEOUT");
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    const unreachable = await verifyAppliedRoutes(verifierClient(), {
      ...h.options,
      controlUrl: "http://127.0.0.1:0",
    });
    assert.equal(unreachable.code, "EDGE_PROVIDER_UNAVAILABLE");
  }));

test("release verification omits sensitive driver error details", async () => {
  const result = await verifyAppliedRoutes(
    {
      async connect() {
        throw new Error("driver error with private endpoint and credentials");
      },
    },
    { nodeId: "test-node", controlUrl: "http://127.0.0.1:0" },
  );
  assert.equal(result.code, "EDGE_SOURCE_UNAVAILABLE");
  assert.equal(result.stage, "database_connect");
  assert.doesNotMatch(JSON.stringify(result), /private|credentials/);
});
test("source outage leaves the last loaded file unchanged", async () =>
  harness(async (h) => {
    await reconcileOnce(h.client, h.options);
    const before = await readFile(
      path.join(h.stateDir, "dynamic", "routes.yml"),
      "utf8",
    );
    h.down();
    await assert.rejects(reconcileOnce(h.client, h.options));
    assert.equal(
      await readFile(path.join(h.stateDir, "dynamic", "routes.yml"), "utf8"),
      before,
    );
  }));
test("provider mismatch rolls back to durable last-good and does not report applied", async () =>
  harness(async (h) => {
    await reconcileOnce(h.client, h.options);
    const before = await readFile(
      path.join(h.stateDir, "dynamic", "routes.yml"),
      "utf8",
    );
    h.setSnapshot({ ...fixture(), revision: "3", routes: [] });
    h.setRaw({ routers: {} });
    await assert.rejects(
      reconcileOnce(h.client, h.options),
      /EDGE_PROVIDER_NOT_APPLIED/,
    );
    assert.equal(
      await readFile(path.join(h.stateDir, "dynamic", "routes.yml"), "utf8"),
      before,
    );
    assert.equal(h.reports.length, 2);
  }));
test("a lower generation after restart cannot overwrite newer configuration", async () =>
  harness(async (h) => {
    await reconcileOnce(h.client, h.options);
    h.setSnapshot({ ...fixture(), revision: "1" });
    await assert.rejects(reconcileOnce(h.client, h.options), /REGRESSION/);
  }));

test("provider transport failure restores the durable snapshot without acknowledging the candidate", async () =>
  harness(async (h) => {
    await reconcileOnce(h.client, h.options);
    const file = path.join(h.stateDir, "dynamic", "routes.yml");
    const before = await readFile(file, "utf8");
    h.setSnapshot({ ...fixture(), revision: "3", routes: [] });
    await assert.rejects(
      reconcileOnce(h.client, {
        ...h.options,
        controlUrl: "http://127.0.0.1:0",
      }),
      /EDGE_PROVIDER_NOT_APPLIED/,
    );
    assert.equal(await readFile(file, "utf8"), before);
    assert.equal(h.reports.length, 2);
  }));
test("same generation with different facts is rejected", async () =>
  harness(async (h) => {
    await reconcileOnce(h.client, h.options);
    const s = fixture();
    s.routes[0].domain = "different.ruyin.work";
    h.setSnapshot(s);
    await assert.rejects(reconcileOnce(h.client, h.options), /CONFLICT/);
  }));
test("explicit removal applies an empty registry instead of retaining a revoked route", async () =>
  harness(async (h) => {
    await reconcileOnce(h.client, h.options);
    h.setSnapshot({ ...fixture(), revision: "3", routes: [] });
    await reconcileOnce(h.client, h.options);
    const config = JSON.parse(
      await readFile(path.join(h.stateDir, "dynamic", "routes.yml"), "utf8"),
    );
    assert.deepEqual(config.http.services ?? {}, {});
    assert.equal(h.reports.length, 4);
  }));
test("disabled snapshots never apply", async () =>
  harness(async (h) => {
    h.setSnapshot({ ...fixture(), enabled: false });
    await assert.rejects(reconcileOnce(h.client, h.options), /DISABLED/);
    assert.equal(h.reports.length, 0);
  }));
test("slow products have a shared probe budget and cannot delay application reports indefinitely", async () =>
  harness(async (h) => {
    const s = fixture();
    s.routes = Array.from({ length: 20 }, (_, index) => ({
      ...s.routes[0],
      product_id: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`,
      domain: `agent${index}.ruyin.work`,
    }));
    h.setSnapshot(s);
    h.slowProbes(200);
    const started = Date.now();
    const result = await reconcileOnce(h.client, {
      ...h.options,
      probeBudgetMs: 50,
    });
    assert.equal(result.probeOk, false);
    assert.ok(Date.now() - started < 1000);
    assert.ok(h.probes() <= 2);
    assert.equal(h.reports[0].length, 3);
    assert.equal(h.reports[1][3], false);
  }));
