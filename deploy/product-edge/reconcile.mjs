/**
 * Infrastructure-only registry reconciliation with durable last-good snapshots.
 * @package @vxture/product-edge
 * @layer Infrastructure
 * @category controller
 * @author AI-Generated
 * @date 2026-12-01
 */
import { readFile, rename, open, mkdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compileSnapshot, providerMatches } from "./route-snapshot.mjs";

// ============================================================================
// Atomic local persistence and independent provider/probe evidence
// ============================================================================
/**
 * @param {string} file - File on the same filesystem as its replacement.
 * @param {unknown} value - JSON serializable value.
 * @returns {Promise<void>} After durable content replacement.
 */
export async function atomicJson(file, value) {
  const temporary = `${file}.tmp`;
  const handle = await open(temporary, "w", 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, file);
  if (process.platform !== "win32") {
    const directory = await open(path.dirname(file), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}
/**
 * @param {object} client - Dedicated enrolled node database connection.
 * @param {object} options - Local state directory, node identity and gateway URLs.
 * @returns {Promise<object>} Applied generation and separate transport probe evidence.
 * @throws {Error} For disabled, stale, invalid or unconfirmed generations.
 */
export async function reconcileOnce(client, options) {
  const node = await client.query(
    "SELECT node_id,enabled FROM product.edge_route_nodes WHERE node_id=$1",
    [options.nodeId],
  );
  if (!node.rows[0]?.enabled) throw new Error("EDGE_NODE_NOT_ENROLLED");
  const result = await client.query(
    "SELECT product.read_edge_snapshot() AS snapshot",
  );
  const snapshot = result.rows[0]?.snapshot;
  if (!snapshot?.enabled) throw new Error("EDGE_RECONCILIATION_DISABLED");
  const compiled = compileSnapshot(snapshot);
  await mkdir(path.join(options.stateDir, "dynamic"), {
    recursive: true,
    mode: 0o700,
  });
  const configFile = path.join(options.stateDir, "dynamic", "routes.yml");
  const goodFile = path.join(options.stateDir, "last-good.json");
  let previous = null;
  try {
    previous = JSON.parse(await readFile(goodFile, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("EDGE_LOCAL_STATE_INVALID");
  }
  if (previous && BigInt(previous.revision) > BigInt(compiled.revision))
    throw new Error("EDGE_GENERATION_REGRESSION");
  if (
    previous &&
    previous.revision === compiled.revision &&
    previous.digest !== compiled.digest
  )
    throw new Error("EDGE_GENERATION_CONFLICT");
  // The single local writer is fenced by flock. Nodes have separate state volumes.
  let installed = null;
  try {
    installed = JSON.parse(await readFile(configFile, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("EDGE_LOCAL_STATE_INVALID");
  }
  if (JSON.stringify(installed) !== JSON.stringify(compiled.config))
    await atomicJson(configFile, compiled.config);
  let applied = false;
  const confirmDeadline = Date.now() + 8000;
  for (
    let attempt = 0;
    attempt < (options.confirmAttempts ?? 15) && Date.now() < confirmDeadline;
    attempt++
  ) {
    try {
      const response = await fetch(`${options.controlUrl}/api/rawdata`, {
        signal: AbortSignal.timeout(
          Math.max(1, Math.min(2000, confirmDeadline - Date.now())),
        ),
      });
      if (response.ok && providerMatches(await response.json(), compiled)) {
        applied = true;
        break;
      }
      await response.body?.cancel();
    } catch {
      // Transport failures must take the same last-good recovery path as mismatch.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!applied) {
    if (previous) await atomicJson(configFile, previous.config);
    throw new Error("EDGE_PROVIDER_NOT_APPLIED");
  }
  // Re-read before confirmation: a superseded generation cannot report current.
  const current = await client.query(
    "SELECT product.read_edge_snapshot() AS snapshot",
  );
  if (
    current.rows[0]?.snapshot.revision !== compiled.revision ||
    !current.rows[0]?.snapshot.enabled
  )
    throw new Error("EDGE_GENERATION_SUPERSEDED");
  const enabled = await client.query(
    "SELECT enabled FROM product.edge_route_nodes WHERE node_id=$1",
    [options.nodeId],
  );
  if (!enabled.rows[0]?.enabled) throw new Error("EDGE_NODE_NOT_ENROLLED");
  await atomicJson(goodFile, compiled);
  // Route application must remain observable even when product health is slow.
  const report = await client.query(
    `UPDATE product.edge_route_nodes SET applied_revision=$2,applied_digest=$3,status='applied',error_code=NULL,
 heartbeat_at=now(),updated_at=now()
 WHERE node_id=$1 AND enabled AND (applied_revision IS NULL OR applied_revision<=$2) RETURNING node_id`,
    [options.nodeId, compiled.revision, compiled.digest],
  );
  if (!report.rows.length) throw new Error("EDGE_NODE_REPORT_REJECTED");
  // Direct upstream readiness is separate from provider application, public TLS and SSO.
  let probeOk = true;
  const probeDeadline = Date.now() + (options.probeBudgetMs ?? 6000);
  let cursor = 0;
  const probe = async () => {
    while (cursor < snapshot.routes.length) {
      const row = snapshot.routes[cursor++];
      const remaining = probeDeadline - Date.now();
      if (remaining <= 0) {
        probeOk = false;
        return;
      }
      try {
        const response = await fetch(
          `${options.testProbeBase ?? "http://" + row.upstream}/api/ready`,
          {
            headers: { host: row.domain },
            redirect: "manual",
            signal: AbortSignal.timeout(Math.min(3000, remaining)),
          },
        );
        if (!response.ok) probeOk = false;
        await response.body?.cancel();
      } catch {
        probeOk = false;
      }
    }
  };
  // A fixed two requests and a total budget bound memory and reconciliation lag.
  await Promise.all([probe(), probe()]);
  const observation = await client.query(
    `UPDATE product.edge_route_nodes SET heartbeat_at=now(),probe_ok=$4,probe_at=now(),updated_at=now()
 WHERE node_id=$1 AND enabled AND applied_revision=$2 AND applied_digest=$3 RETURNING node_id`,
    [options.nodeId, compiled.revision, compiled.digest, probeOk],
  );
  if (!observation.rows.length) {
    throw new Error("EDGE_NODE_REPORT_REJECTED");
  }
  return { revision: compiled.revision, digest: compiled.digest, probeOk };
}

// ============================================================================
// Read-only release verification with independent evidence for each stage.
// ============================================================================
/** Verify the current registry, node report and applied proxy configuration. */
export async function verifyAppliedRoutes(client, { nodeId, controlUrl }) {
  const stagesMs = {};
  let stage;
  let compiled;
  const timed = async (name, action) => {
    stage = name;
    const started = performance.now();
    try {
      return await action();
    } finally {
      stagesMs[name] = Math.round(performance.now() - started);
    }
  };
  try {
    await timed("database_connect", () => client.connect());
    const source = await timed("snapshot_read", async () => {
      const result = await client.query(
        "SELECT product.read_edge_snapshot() AS snapshot",
      );
      if (!result.rows[0]?.snapshot?.enabled)
        throw new Error("EDGE_RECONCILIATION_DISABLED");
      return result.rows[0].snapshot;
    });
    compiled = await timed("snapshot_compile", () => compileSnapshot(source));
    await timed("node_heartbeat", async () => {
      const { rows } = await client.query(
        "SELECT applied_revision::text,applied_digest,status,heartbeat_at FROM product.edge_route_nodes WHERE node_id=$1 AND enabled",
        [nodeId],
      );
      const node = rows[0];
      if (
        !node ||
        node.status !== "applied" ||
        node.applied_revision !== compiled.revision ||
        node.applied_digest !== compiled.digest ||
        !node.heartbeat_at ||
        Date.now() - node.heartbeat_at.getTime() > 30000
      )
        throw new Error("EDGE_NODE_NOT_CURRENT");
    });
    await timed("provider_configuration", async () => {
      const response = await fetch(controlUrl + "/api/rawdata", {
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("EDGE_PROVIDER_NOT_APPLIED");
      }
      if (!providerMatches(await response.json(), compiled))
        throw new Error("EDGE_PROVIDER_NOT_APPLIED");
    });
  } catch (error) {
    const known = [
      "EDGE_RECONCILIATION_DISABLED",
      "EDGE_SNAPSHOT_INVALID",
      "EDGE_ROUTE_POLICY_DENIED",
      "EDGE_NODE_NOT_CURRENT",
      "EDGE_PROVIDER_NOT_APPLIED",
    ];
    let code = error.message;
    if (!known.includes(code)) {
      code = "EDGE_SOURCE_UNAVAILABLE";
      if (stage === "snapshot_compile") code = "EDGE_SNAPSHOT_INVALID";
      if (stage === "provider_configuration")
        code =
          error.name === "TimeoutError"
            ? "EDGE_PROVIDER_TIMEOUT"
            : "EDGE_PROVIDER_UNAVAILABLE";
    }
    return { ok: false, code, stage, stagesMs };
  }
  return {
    ok: true,
    revision: compiled.revision,
    digest: compiled.digest,
    scope: "local_node_provider",
    stagesMs,
  };
}

// ============================================================================
// Bounded polling; a database outage never rewrites an existing routing file.
// ============================================================================
/** @returns {Promise<void>} Performs a release check or runs until shutdown. */
export async function main() {
  const { Client } = await import("pg");
  if (process.argv.includes("--verify")) {
    const { DATABASE_URL, EDGE_NODE_ID } = process.env;
    let client;
    try {
      if (!DATABASE_URL || !EDGE_NODE_ID)
        throw new Error("Missing configuration");
      client = new Client({
        connectionString: DATABASE_URL,
        connectionTimeoutMillis: 3000,
        query_timeout: 5000,
        options: "-c default_transaction_read_only=on",
        application_name: "product-edge-verify",
      });
    } catch {
      console.error(
        JSON.stringify({
          ok: false,
          code: "EDGE_CONFIG_REQUIRED",
          stage: "database_config",
        }),
      );
      process.exitCode = 1;
      return;
    }
    try {
      const result = await verifyAppliedRoutes(client, {
        nodeId: EDGE_NODE_ID,
        controlUrl:
          process.env.EDGE_CONTROL_URL ?? "http://product-router:8080",
      });
      if (result.ok) console.log(JSON.stringify(result));
      else {
        console.error(JSON.stringify(result));
        process.exitCode = 1;
      }
      return;
    } finally {
      await client.end().catch(() => {});
    }
  }
  const stateDir = process.env.EDGE_STATE_DIR ?? "/state";
  const nodeId = process.env.EDGE_NODE_ID;
  if (!nodeId || !process.env.DATABASE_URL)
    throw new Error("EDGE_CONFIG_REQUIRED");
  const options = {
    nodeId,
    stateDir,
    controlUrl: process.env.EDGE_CONTROL_URL ?? "http://product-router:8080",
    productsUrl: process.env.EDGE_PRODUCTS_URL ?? "http://product-router:80",
  };
  let stopping = false;
  process.on("SIGTERM", () => {
    stopping = true;
  });
  process.on("SIGINT", () => {
    stopping = true;
  });
  while (!stopping) {
    const client = new Client({
      connectionString: process.env.DATABASE_URL,
      connectionTimeoutMillis: 3000,
      query_timeout: 5000,
      application_name: "product-edge",
    });
    try {
      await client.connect();
      await reconcileOnce(client, options);
    } catch (error) {
      const code = /^EDGE_[A-Z_]+$/.test(error.message)
        ? error.message
        : "EDGE_SOURCE_OR_PROVIDER_UNAVAILABLE";
      console.error(code); // Never print a DB URL, upstream or request payload.
      await client
        .query(
          `UPDATE product.edge_route_nodes SET status='failed',error_code=$2,heartbeat_at=now(),updated_at=now() WHERE node_id=$1 AND enabled`,
          [nodeId, code],
        )
        .catch(() => {});
    } finally {
      await client.end().catch(() => {});
    }
    for (let n = 0; n < 50 && !stopping; n++)
      await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
