/**
 * Verify shared-service public/private routing with real Nginx and synthetic upstreams.
 * @package @vxture/repo
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-12-10
 * This transport regression does not claim native editor or real-save acceptance.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIPv4 } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect } from "node:tls";

// ============================================================================
// Cloud-owned resources only; never create a local listener or real credentials.
// ============================================================================
if (process.env.CI !== "true" || process.platform !== "linux")
  throw new Error(
    "Shared-service proxy integration runs on Linux cloud CI only",
  );
const docker = (...args) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    timeout: 120_000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const nonce = randomUUID().slice(0, 8);
const network = `shared-services-${nonce}`;
const names = [`shared-origin-${nonce}`, `shared-nginx-${nonce}`];
const directory = await mkdtemp(path.join(tmpdir(), "vxture-shared-services-"));
const started = [];
const API = "/capabilities/v1/documents/sessions";
const DOCUMENTS = "documents.vxture.com";
const SERVICES = "services.vxture.com";
let networkCreated = false,
  certificate,
  nginxAddress;

/** Echo trusted transport fields and reject unknown document-front routes. */
function fixtureServer() {
  const http = require("node:http");
  const crypto = require("node:crypto");
  for (const port of [3130, 8080]) {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const pathname = new URL(req.url, "http://fixture").pathname;
        if (port === 3130) {
          if (pathname === "/capabilities/v1/documents/sessions") {
            if (
              req.headers.authorization !== "Bearer fixture-product-identity"
            ) {
              res.writeHead(401);
              res.end("identity-required");
              return;
            }
          } else if (
            ![
              "/.well-known/jwks.json",
              "/web-apps/apps/api/documents/api.js",
              "/10.0.0-test/web-apps/apps/documenteditor/main/index.html",
              "/cache/files/fixture/output.docx",
              "/upload",
            ].includes(pathname)
          ) {
            res.writeHead(404);
            res.end("not-a-browser-route");
            return;
          }
        }
        res.setHeader("set-cookie", "fixture-only=1; Secure; HttpOnly");
        res.setHeader("cache-control", "public,max-age=86400");
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            destination: port === 3130 ? "document-front" : "platform",
            path: req.url,
            method: req.method,
            host: req.headers.host,
            forwardedHost: req.headers["x-forwarded-host"],
            proto: req.headers["x-forwarded-proto"],
            cookie: req.headers.cookie ?? null,
            authorization: req.headers.authorization ?? null,
            internal: req.headers["x-vxture-internal-auth"] ?? null,
            clientCertificate: req.headers["x-forwarded-client-cert"] ?? null,
            requestId: req.headers["x-request-id"] ?? null,
            size: Buffer.concat(chunks).length,
          }),
        );
      });
    });
    server.on("upgrade", (req, socket) => {
      if (port !== 3130 || req.url !== "/doc/fixture/c/1/websocket") {
        socket.destroy();
        return;
      }
      const accept = crypto
        .createHash("sha1")
        .update(
          req.headers["sec-websocket-key"] +
            "258EAFA5-E914-47DA-95CA-C5AB0DC85B11",
        )
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
          accept +
          "\r\n\r\n",
      );
      let pending = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        if (pending.length >= 8) {
          socket.write(Buffer.from([129, 2, 104, 105]));
          pending = pending.subarray(8);
        }
      });
    });
    server.listen(port, "0.0.0.0");
  }
}

/** Request the actual vhost with test-CA verification and explicit SNI. */
function call(host, url, method = "GET", body, headers = {}, mode = "https") {
  return new Promise((resolve, reject) => {
    const secure = mode === "https";
    const req = (secure ? httpsRequest : httpRequest)(
      {
        host: nginxAddress,
        port: secure ? 443 : mode === "private" ? 8080 : 80,
        ...(secure ? { servername: host, ca: certificate } : {}),
        path: url,
        method,
        headers: {
          Host: host,
          ...headers,
          ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
          }),
        );
      },
    );
    req.setTimeout(5000, () =>
      req.destroy(new Error("Shared-service fixture request timed out")),
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** Verify native WebSocket transport without publishing a host port. */
async function webSocket() {
  await new Promise((resolve, reject) => {
    let upgraded = false,
      pending = Buffer.alloc(0);
    const socket = connect(
      { host: nginxAddress, port: 443, servername: DOCUMENTS, ca: certificate },
      () =>
        socket.write(
          "GET /doc/fixture/c/1/websocket HTTP/1.1\r\nHost: documents.vxture.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
        ),
    );
    socket.setTimeout(5000, () =>
      socket.destroy(new Error("Shared-service WebSocket timed out")),
    );
    socket.on("error", reject);
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      if (!upgraded) {
        const end = pending.indexOf("\r\n\r\n");
        if (end < 0) return;
        try {
          assert.match(
            pending.subarray(0, end).toString(),
            /101 Switching Protocols/u,
          );
        } catch (error) {
          socket.destroy();
          reject(error);
          return;
        }
        upgraded = true;
        pending = pending.subarray(end + 4);
        socket.write(Buffer.from([129, 130, 1, 2, 3, 4, 105, 107]));
      }
      if (upgraded && pending.length >= 4) {
        try {
          assert.equal(pending.subarray(2, 4).toString(), "hi");
        } catch (error) {
          socket.destroy();
          reject(error);
          return;
        }
        socket.destroy();
        resolve();
      }
    });
  });
}

try {
  await chmod(directory, 0o755);
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=documents.vxture.com",
      "-addext",
      "subjectAltName=DNS:documents.vxture.com,DNS:services.vxture.com",
      "-keyout",
      path.join(directory, "privkey.pem"),
      "-out",
      path.join(directory, "fullchain.pem"),
    ],
    { stdio: "ignore" },
  );
  await chmod(path.join(directory, "privkey.pem"), 0o644);
  certificate = await readFile(path.join(directory, "fullchain.pem"));
  await writeFile(
    path.join(directory, "origin.cjs"),
    `(${fixtureServer.toString()})()`,
  );
  docker("network", "create", "--internal", network);
  networkCreated = true;
  docker(
    "run",
    "-d",
    "--name",
    names[0],
    "--network",
    network,
    "--network-alias",
    "shared-document-origin",
    "--network-alias",
    "vx-platform-api",
    "--user",
    "1000:1000",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges:true",
    "--memory",
    "64m",
    "--cpus",
    "0.25",
    "-v",
    `${directory}:/test:ro`,
    "node:24-alpine",
    "node",
    "/test/origin.cjs",
  );
  started.push(names[0]);
  for (const file of [
    "services.vxture.com.conf",
    "documents.vxture.com.conf",
    "platform-internal.conf",
  ]) {
    const source = await readFile(
      new URL(`./sites-enabled/${file}`, import.meta.url),
      "utf8",
    );
    await writeFile(
      path.join(directory, file),
      source
        .replaceAll("${VX_WORKER02_TAILNET_IP}", "shared-document-origin")
        .replaceAll("/etc/nginx/ssl/live/vxture.com/", "/test/"),
    );
  }
  await writeFile(
    path.join(directory, "nginx.conf"),
    "pid /tmp/nginx.pid; error_log /dev/stderr error; events {}\nhttp { access_log off; " +
      "client_body_temp_path /tmp/body; proxy_temp_path /tmp/proxy; fastcgi_temp_path /tmp/fastcgi; " +
      "uwsgi_temp_path /tmp/uwsgi; scgi_temp_path /tmp/scgi; " +
      "map $http_upgrade $connection_upgrade { default upgrade; '' close; } " +
      "include /test/services.vxture.com.conf; include /test/documents.vxture.com.conf; include /test/platform-internal.conf; }",
  );
  docker(
    "run",
    "-d",
    "--name",
    names[1],
    "--network",
    network,
    "--user",
    "1000:1000",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges:true",
    "--memory",
    "32m",
    "--cpus",
    "0.25",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=16m,uid=1000,gid=1000",
    "-v",
    `${directory}:/test:ro`,
    "--entrypoint",
    "nginx",
    "nginx:1.29-alpine",
    "-c",
    "/test/nginx.conf",
    "-g",
    "daemon off;",
  );
  started.push(names[1]);
  const networks = JSON.parse(
    docker(
      "inspect",
      "--format",
      "{{json .NetworkSettings.Networks}}",
      names[1],
    ),
  );
  nginxAddress = networks[network]?.IPAddress;
  assert.ok(isIPv4(nginxAddress ?? ""));
  let ready = false;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      ready = (await call(DOCUMENTS, "/.well-known/jwks.json")).status === 200;
    } catch {}
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(
    ready,
    "New document vhost must reach its independent service front",
  );

  // ========================================================================
  // Public domains expose browser transport, never product admission or controls.
  // ========================================================================
  const forbidden = [
    "/",
    API,
    API + "/",
    "/internal/documents/callback",
    "/platform/office/sessions",
    "/usage/consume",
    "/provisioning/ack",
    "/admin",
    "/metrics",
    "/demo/",
    "/10.0.0-test/examples/",
    "/coauthoring/CommandService.ashx",
    "/ConvertService.ashx",
    "/converter",
    "/docbuilder",
  ];
  for (const host of [SERVICES, DOCUMENTS]) {
    for (const url of forbidden)
      for (const method of ["GET", "POST"])
        assert.equal(
          (
            await call(host, url, method, undefined, {
              Authorization: "Bearer fixture-product-identity",
            })
          ).status,
          404,
          `${host} ${method} ${url}`,
        );
    const redirect = await call(
      host,
      "/example?source=fixture",
      "GET",
      undefined,
      {},
      "redirect",
    );
    assert.equal(redirect.status, 308);
    assert.equal(
      redirect.headers.location,
      `https://${host}/example?source=fixture`,
    );
  }
  for (const url of [
    "/.well-known/jwks.json",
    "/web-apps/apps/api/documents/api.js",
    "/10.0.0-test/web-apps/apps/documenteditor/main/index.html",
    "/cache/files/fixture/output.docx",
  ]) {
    const response = await call(DOCUMENTS, url, "GET", undefined, {
      Cookie: "vx_sid=not-for-documents",
      Authorization: "Bearer not-for-engine",
      "X-Vxture-Internal-Auth": "not-trusted",
      "X-Forwarded-Host": "attacker.invalid",
      "X-Forwarded-Proto": "http",
      "X-Forwarded-Client-Cert": "forged-certificate",
    });
    assert.equal(response.status, 200, url);
    const body = JSON.parse(response.body);
    assert.equal(body.host, DOCUMENTS);
    assert.equal(body.forwardedHost, DOCUMENTS);
    assert.equal(body.proto, "https");
    assert.equal(body.cookie, null);
    assert.equal(body.authorization, null);
    assert.equal(body.internal, null);
    assert.equal(body.clientCertificate, null);
    assert.match(body.requestId, /^[0-9a-f]{32}$/u);
    assert.equal(response.headers["set-cookie"], undefined);
    assert.equal(response.headers["x-frame-options"], undefined);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal((await call(SERVICES, url)).status, 404);
  }
  const upload = await call(
    DOCUMENTS,
    "/upload",
    "POST",
    "x".repeat(2 * 1024 * 1024),
  );
  assert.equal(upload.status, 200);
  assert.equal(JSON.parse(upload.body).size, 2 * 1024 * 1024);
  await webSocket();

  // ========================================================================
  // Admission uses the existing private listener and preserves only its bearer.
  // ========================================================================
  const admission = await call(
    SERVICES,
    API,
    "POST",
    "{}",
    {
      "Content-Type": "application/json",
      Authorization: "Bearer fixture-product-identity",
      Cookie: "not-for-adapter=1",
      "X-Vxture-Internal-Auth": "not-trusted",
      "X-Forwarded-Host": "attacker.invalid",
      "X-Forwarded-Client-Cert": "forged",
    },
    "private",
  );
  assert.equal(admission.status, 200);
  const admitted = JSON.parse(admission.body);
  assert.equal(admitted.destination, "document-front");
  assert.equal(admitted.path, API);
  assert.equal(admitted.host, SERVICES);
  assert.equal(admitted.forwardedHost, SERVICES);
  assert.equal(admitted.authorization, "Bearer fixture-product-identity");
  assert.equal(admitted.cookie, null);
  assert.equal(admitted.internal, null);
  assert.equal(admitted.clientCertificate, null);
  assert.equal(admission.headers["set-cookie"], undefined);
  assert.equal(admission.headers["cache-control"], "no-store");
  assert.equal(
    (await call(SERVICES, API, "POST", "{}", {}, "private")).status,
    401,
  );
  for (const method of ["GET", "HEAD", "PUT", "DELETE", "OPTIONS"])
    assert.equal(
      (await call(SERVICES, API, method, undefined, {}, "private")).status,
      405,
    );
  for (const url of [
    API + "/",
    API + "/other",
    "/capabilities/v1/spatial/jobs",
    "/internal/documents/callback",
  ])
    assert.equal(
      (await call(SERVICES, url, "POST", undefined, {}, "private")).status,
      404,
    );
  assert.equal(
    (
      await call(
        SERVICES,
        API,
        "POST",
        "x".repeat(2 * 1024 * 1024),
        {},
        "private",
      )
    ).status,
    413,
  );
  assert.equal(
    (
      await call(
        SERVICES,
        "/platform/entitlements",
        "GET",
        undefined,
        {},
        "private",
      )
    ).status,
    200,
  );
  console.log(
    "PASS shared-service TLS, canonical headers, public API refusal, private admission, bounded uploads and WebSocket transport; real editor/save acceptance remains separate",
  );
} finally {
  const cleanupFailures = [];
  for (const name of started.reverse()) {
    try {
      docker("rm", "-f", name);
    } catch {
      cleanupFailures.push(name);
    }
  }
  if (networkCreated) {
    try {
      docker("network", "rm", network);
    } catch {
      cleanupFailures.push(network);
    }
  }
  await rm(directory, { recursive: true, force: true });
  assert.deepEqual(
    cleanupFailures,
    [],
    "All task-owned proxy fixtures must be cleaned",
  );
}
