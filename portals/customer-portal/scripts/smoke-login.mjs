/**
 * Check the published login page through the production Next.js server.
 * @package @vxture/customer-portal
 * @layer Presentation
 * @category smoke-test
 * @author AI-Generated
 * @date 2026-12-31
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { fileURLToPath } from "node:url";

// ============================================================================
// Private BFF fixture
// ============================================================================
const registeredHost = "demo.ruyin.work";
const proxyToken = "customer-portal-smoke-fixture";
const authorizeUrl = "https://accounts.example.test/oidc/authorize";
const brand = {
  name: "Smoke Portal",
  title: "Registered portal smoke test",
  subtitle: "Customer Portal release verification",
  brandColor: "var(--vx-color-brand-700)",
  appearance: "light",
  density: "comfortable",
  logo: null,
  favicon: null,
  background: null,
};

const upstream = createServer((req, res) => {
  if (req.headers["x-customer-portal-token"] !== proxyToken) {
    res.writeHead(403).end();
    return;
  }
  if (req.headers["x-customer-portal-host"] !== registeredHost) {
    res.writeHead(404).end();
    return;
  }
  if (req.url === "/api/portal") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(brand));
    return;
  }
  if (req.url === "/auth/login") {
    res.writeHead(302, { Location: authorizeUrl }).end();
    return;
  }
  res.writeHead(404).end();
});

// ============================================================================
// Production server startup and HTTP probes
// ============================================================================
/** Read the address Next.js reports for its OS-assigned port. */
function readPortalPort(portal) {
  return new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(
      () => finish(new Error("Portal startup timed out")),
      30_000,
    );
    function finish(error, port) {
      clearTimeout(timeout);
      portal.stdout.off("data", onData);
      portal.off("exit", onExit);
      portal.off("error", finish);
      if (error) reject(error);
      else resolve(port);
    }
    function onData(chunk) {
      output += chunk;
      const address = output.match(/Local:\s+http:\/\/127\.0\.0\.1:(\d+)/);
      if (address) finish(null, Number(address[1]));
    }
    function onExit(code) {
      finish(new Error("Portal exited during startup with code " + code));
    }
    portal.stdout.on("data", onData);
    portal.once("exit", onExit);
    portal.once("error", finish);
  });
}

function get(port, host, path) {
  return new Promise((resolve, reject) => {
    // Preserve the virtual host while connecting only to the local server.
    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        headers: { Host: host, Accept: "text/html" },
        signal: AbortSignal.timeout(20_000),
      },
      async (res) => {
        try {
          res.setEncoding("utf8");
          let body = "";
          for await (const chunk of res) body += chunk;
          resolve({
            status: res.statusCode,
            location: res.headers.location,
            body,
          });
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const nextBin = fileURLToPath(import.meta.resolve("next/dist/bin/next"));
upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
const portal = spawn(
  process.execPath,
  [nextBin, "start", "--hostname", "127.0.0.1", "--port", "0"],
  {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: {
      ...process.env,
      NODE_ENV: "production",
      TENANT_BFF_URL: "http://127.0.0.1:" + upstream.address().port,
      TENANT_BFF_TOKEN: proxyToken,
    },
    stdio: ["ignore", "pipe", "inherit"],
  },
);

try {
  const port = await readPortalPort(portal);
  const home = await get(port, registeredHost, "/");
  assert.equal(home.status, 200, "Registered homepage must render");
  assert.match(home.body, /<h1\b[^>]*>Registered portal smoke test<\/h1>/);
  assert.match(home.body, /<a\b[^>]*\bhref="\/auth\/login"/);

  const login = await get(port, registeredHost, "/auth/login");
  assert.equal(login.status, 302, "Login must forward the BFF redirect");
  assert.equal(login.location, authorizeUrl);

  const unregistered = await get(port, "other.ruyin.work", "/");
  assert.equal(
    unregistered.status,
    404,
    "Unregistered homepage must be rejected",
  );
  assert.doesNotMatch(unregistered.body, /Registered portal smoke test/);
  console.log(
    "Customer Portal smoke passed: homepage, login redirect and unregistered host.",
  );
} finally {
  if (portal.pid && portal.exitCode === null && portal.signalCode === null) {
    const exited = once(portal, "exit");
    portal.kill();
    await exited;
  }
  upstream.closeAllConnections();
  upstream.close();
}
