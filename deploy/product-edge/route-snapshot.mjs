/**
 * Validate registered product routes and compile a complete Traefik snapshot.
 * @package @vxture/product-edge
 * @layer Infrastructure
 * @category routing
 * @author AI-Generated
 * @date 2026-12-01
 */
import { createHash } from "node:crypto";
import { isIP } from "node:net";

// ============================================================================
// Closed host grammar and explicitly provisioned tailnet target policy
// ============================================================================
const host = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.(?:vxture\.com|ruyin\.work)$/;
const reserved =
  /^(?:www|accounts|api|console|admin|opera|arche|office|atlas|runos|x|y|g)\./;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ipv4 = (value) =>
  value.split(".").reduce((n, part) => (n * 256 + Number(part)) >>> 0, 0);
function contained(address, network) {
  const [ip, bits] = network.split("/");
  const prefix = bits === undefined ? 32 : Number(bits);
  if (isIP(ip) !== 4 || !Number.isInteger(prefix) || prefix < 0 || prefix > 32)
    return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipv4(address) & mask) === (ipv4(ip) & mask);
}
/**
 * Check a numeric tailnet target against a separately provisioned worker/port policy.
 * @param {string} target - Numeric IPv4:port, never a DNS name or URL.
 * @param {object} policy - Allowed networks and inclusive port ranges.
 * @returns {boolean} Whether both policy dimensions permit the target.
 */
export function targetAllowed(target, policy) {
  if (typeof target !== "string") return false;
  const parts = target.split(":");
  if (parts.length !== 2) return false;
  const [ip, raw] = parts;
  const port = Number(raw);
  return (
    isIP(ip) === 4 &&
    /^\d{1,5}$/.test(raw) &&
    port >= 1024 &&
    port <= 65535 &&
    contained(ip, "100.64.0.0/10") &&
    Array.isArray(policy.networks) &&
    Array.isArray(policy.ports) &&
    policy.networks.some(
      (network) => typeof network === "string" && contained(ip, network),
    ) &&
    policy.ports.some(
      (range) =>
        Array.isArray(range) &&
        range.length === 2 &&
        range.every(Number.isInteger) &&
        range[0] >= 1024 &&
        range[1] <= 65535 &&
        range[0] <= port &&
        port <= range[1],
    )
  );
}

// ============================================================================
// Deterministic complete snapshots; no skipped invalid rows or partial publishing
// ============================================================================
/**
 * @param {object} snapshot - One committed registry snapshot from PostgreSQL.
 * @returns {object} Digest, revision and complete dynamic configuration.
 * @throws {Error} If a route, generation or target policy is invalid.
 */
export function compileSnapshot(snapshot) {
  if (
    !snapshot ||
    !/^[1-9]\d*$/.test(snapshot.revision) ||
    typeof snapshot.enabled !== "boolean" ||
    !Array.isArray(snapshot.routes)
  )
    throw new Error("EDGE_SNAPSHOT_INVALID");
  const domains = new Set(),
    products = new Set();
  const routes = [...snapshot.routes].sort((a, b) =>
    a.product_id.localeCompare(b.product_id),
  );
  for (const row of routes) {
    if (
      !uuid.test(row.product_id) ||
      products.has(row.product_id) ||
      typeof row.domain !== "string" ||
      row.domain.length > 253 ||
      !host.test(row.domain) ||
      reserved.test(row.domain) ||
      domains.has(row.domain) ||
      !targetAllowed(row.upstream, snapshot)
    )
      throw new Error("EDGE_ROUTE_POLICY_DENIED");
    domains.add(row.domain);
    products.add(row.product_id);
  }
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        revision: snapshot.revision,
        routes,
        networks: snapshot.networks,
        ports: snapshot.ports,
      }),
    )
    .digest("hex");
  const marker = `edge-revision-${snapshot.revision}-${digest}`;
  const routers = {
    "edge-control-api": {
      entryPoints: ["control"],
      rule: "PathPrefix(`/api`)",
      service: "api@internal",
    },
    [marker]: {
      entryPoints: ["control"],
      rule: "Path(`/__edge_revision`)",
      service: "noop@internal",
    },
  };
  const services = {};
  for (const row of routes) {
    const key = `product-${row.product_id}`;
    routers[key] = {
      entryPoints: ["products"],
      rule: `Host(\`${row.domain}\`)`,
      service: key,
      middlewares: ["edge-https"],
    };
    services[key] = {
      loadBalancer: {
        passHostHeader: true,
        servers: [{ url: `http://${row.upstream}` }],
      },
    };
  }
  return {
    revision: snapshot.revision,
    digest,
    marker,
    config: {
      http: {
        routers,
        ...(Object.keys(services).length ? { services } : {}),
        middlewares: {
          "edge-https": {
            redirectScheme: { scheme: "https", permanent: true },
          },
        },
      },
    },
  };
}
/**
 * Confirm the provider's actual loaded routers AND targets, not file installation.
 * @param {object} raw - Traefik rawdata API response.
 * @param {object} compiled - The complete expected generation.
 * @returns {boolean} True only when the exact expected configuration is loaded.
 */
export function providerMatches(raw, compiled) {
  const expected = compiled.config.http;
  const wanted = Object.keys(expected.routers).sort();
  const actual = Object.keys(raw?.routers ?? {})
    .filter(
      (key) =>
        key.endsWith("@file") &&
        (key.startsWith("product-") ||
          key.startsWith("edge-revision-") ||
          key === "edge-control-api@file"),
    )
    .map((key) => key.slice(0, -5))
    .sort();
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) return false;
  for (const [name, route] of Object.entries(expected.routers)) {
    const seen = raw.routers[`${name}@file`];
    if (
      seen?.status !== "enabled" ||
      seen.error?.length ||
      seen.rule !== route.rule ||
      JSON.stringify(seen.middlewares ?? []) !==
        JSON.stringify(
          (route.middlewares ?? []).map((name) => name + "@file"),
        ) ||
      !(
        seen.service === route.service ||
        (!route.service.includes("@") &&
          seen.service === `${route.service}@file`)
      ) ||
      JSON.stringify(seen.entryPoints) !== JSON.stringify(route.entryPoints)
    )
      return false;
  }
  for (const [name, service] of Object.entries(expected.services ?? {})) {
    const seen = raw.services?.[`${name}@file`];
    if (
      seen?.status !== "enabled" ||
      seen.error?.length ||
      seen.loadBalancer?.passHostHeader !== true ||
      JSON.stringify(seen.loadBalancer?.servers) !==
        JSON.stringify(service.loadBalancer.servers)
    )
      return false;
  }
  const redirect = raw.middlewares?.["edge-https@file"];
  if (
    redirect?.status !== "enabled" ||
    redirect.redirectScheme?.scheme !== "https" ||
    redirect.redirectScheme?.permanent !== true
  )
    return false;
  return true;
}
