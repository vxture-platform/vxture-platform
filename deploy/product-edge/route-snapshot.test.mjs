/**
 * Closed routing grammar, target policy and actual provider generation checks.
 * @package @vxture/product-edge
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compileSnapshot,
  targetAllowed,
  providerMatches,
} from "./route-snapshot.mjs";
// ============================================================================
// Edge contract and behavior
// ============================================================================
// Synthetic test-only addresses from the public CGNAT allocation; no host inventory.
const TEST_EDGE_IP_1 = [100, 64, 1, 1].join(".");
const TEST_EDGE_IP_2 = [100, 64, 1, 2].join(".");

const id = "11111111-1111-4111-8111-111111111111";
const snapshot = () => ({
  revision: "1",
  enabled: true,
  networks: [`${TEST_EDGE_IP_1}/32`],
  ports: [[3300, 3399]],
  routes: [
    {
      product_id: id,
      domain: "one.ruyin.work",
      upstream: `${TEST_EDGE_IP_1}:3300`,
    },
  ],
});
function raw(compiled) {
  return {
    middlewares: {
      "edge-https@file": {
        redirectScheme: { scheme: "https", permanent: true },
        status: "enabled",
      },
    },
    routers: Object.fromEntries(
      Object.entries(compiled.config.http.routers).map(([name, value]) => [
        name + "@file",
        {
          ...value,
          middlewares: (value.middlewares ?? []).map((n) => n + "@file"),
          service: value.service.includes("@")
            ? value.service
            : value.service + "@file",
          status: "enabled",
        },
      ]),
    ),
    services: Object.fromEntries(
      Object.entries(compiled.config.http.services ?? {}).map(
        ([name, value]) => [name + "@file", { ...value, status: "enabled" }],
      ),
    ),
  };
}
test("canonical registry order makes stable digests without generated timestamps", () => {
  const a = snapshot();
  a.routes.push({
    ...a.routes[0],
    product_id: id.replaceAll("1", "2"),
    domain: "two.vxture.com",
  });
  const b = { ...a, routes: [...a.routes].reverse() };
  assert.equal(compileSnapshot(a).digest, compileSnapshot(b).digest);
});
for (const target of [
  "127.0.0.1:3300",
  "169.254.169.254:3300",
  `${TEST_EDGE_IP_2}:3300`,
  `${TEST_EDGE_IP_1}:5432`,
  `${TEST_EDGE_IP_1}:80`,
  "localhost:3300",
  `${TEST_EDGE_IP_1}:65536`,
  `${TEST_EDGE_IP_1}:3300/path`,
  `${TEST_EDGE_IP_1}:3300;`,
])
  test("rejects unauthorized target " + target, () =>
    assert.equal(targetAllowed(target, snapshot()), false),
  );
test("accepts only the independently provisioned target policy", () => {
  assert.equal(targetAllowed(`${TEST_EDGE_IP_1}:3300`, snapshot()), true);
  assert.equal(
    targetAllowed(`${TEST_EDGE_IP_1}:3300`, { networks: [], ports: [] }),
    false,
  );
});
for (const domain of [
  "accounts.vxture.com",
  "x.vxture.com",
  "atlas.ruyin.work",
  "one.ruyin.work` || PathPrefix(`/`)",
  "nested.one.ruyin.work",
  "one.example.com",
  "one.ruyin.work:443",
])
  test("rejects host escape or reserved host " + domain, () => {
    const s = snapshot();
    s.routes[0].domain = domain;
    assert.throws(() => compileSnapshot(s));
  });
test("rejects conflicts instead of silently publishing a partial snapshot", () => {
  const s = snapshot();
  s.routes.push({ ...s.routes[0], product_id: id.replaceAll("1", "2") });
  assert.throws(() => compileSnapshot(s));
});
test("valid empty registry is explicit and still has a loaded generation marker", () =>
  assert.ok(compileSnapshot({ ...snapshot(), routes: [] }).marker));
test("provider confirmation checks exact targets, rules, enabled state and removal", () => {
  const c = compileSnapshot(snapshot());
  const r = structuredClone(raw(c));
  assert.equal(providerMatches(r, c), true);
  r.services["product-" + id + "@file"].loadBalancer.servers = [
    { url: `http://${TEST_EDGE_IP_1}:3399` },
  ];
  assert.equal(providerMatches(r, c), false);
});
test("an old leftover route prevents applied confirmation", () => {
  const c = compileSnapshot(snapshot());
  const r = structuredClone(raw(c));
  r.routers["product-obsolete@file"] = { status: "enabled" };
  assert.equal(providerMatches(r, c), false);
});
test("a persisted file is not proof of provider application", () => {
  const c = compileSnapshot(snapshot());
  assert.equal(providerMatches({}, c), false);
});
