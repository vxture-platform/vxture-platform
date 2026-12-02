/**
 * Runtime ingress admission and exact route boundaries.
 * @package @vxture/repo
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-12-02
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderRuntimeGatewayRoute } from "./render-runtime-gateway-route.mjs";

test("disable has no upstream or route even without a registered port", () => {
  assert.doesNotMatch(
    renderRuntimeGatewayRoute({ mode: "disable" }),
    /location|proxy_pass/,
  );
});
for (const port of [
  undefined,
  "",
  "0",
  "01",
  "65536",
  "8000;return 200",
  "host:80",
])
  test(`refuses absent or unsafe port ${String(port)}`, () => {
    assert.throws(() =>
      renderRuntimeGatewayRoute({ mode: "enable", port, desktopEnabled: "1" }),
    );
  });
test("desktop must be explicitly enabled and unknown modes refuse", () => {
  assert.throws(() =>
    renderRuntimeGatewayRoute({
      mode: "enable",
      port: "1",
      desktopEnabled: "0",
    }),
  );
  assert.throws(() =>
    renderRuntimeGatewayRoute({
      mode: "preserve",
      port: "1",
      desktopEnabled: "1",
    }),
  );
});
test("native ingress is exact, bounded, and preserves guard-visible credential headers", () => {
  const fragment = renderRuntimeGatewayRoute({
    mode: "enable",
    port: "1",
    desktopEnabled: "1",
  });
  assert.match(fragment, /location = \/gateway\/v1\/turn/);
  assert.match(fragment, /request_method != POST/);
  assert.match(fragment, /client_max_body_size 1m/);
  assert.match(fragment, /access_log off/);
  assert.match(fragment, /proxy_set_header Cookie ''/);
  assert.doesNotMatch(
    fragment,
    /proxy_set_header (Authorization|X-Vxture-Delegation)/i,
  );
  assert.equal((fragment.match(/location /g) ?? []).length, 1);
});
