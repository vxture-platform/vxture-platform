/**
 * Verify the production Office vhost with real TLS, proxying and WebSocket traffic.
 * @package @vxture/repo
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-12-08
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIPv4 } from "node:net";
import os from "node:os";
import path from "node:path";
import { connect } from "node:tls";

// ============================================================================
// Cloud-only, bounded fixtures. No real Office image, documents or credentials.
// ============================================================================
if (process.env.CI !== "true" || process.platform !== "linux")
  throw new Error("Office proxy integration runs on Linux cloud CI only");
const docker = (...args) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    timeout: 120000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const nonce = randomUUID().slice(0, 8);
const network = "office-proxy-" + nonce;
const names = ["office-fixture-" + nonce, "office-nginx-" + nonce];
const directory = await mkdtemp(path.join(os.tmpdir(), "office-proxy-"));
const mount = directory.replaceAll("\\", "/");
const source = new URL(
  "./sites-enabled/office.vxture.com.conf",
  import.meta.url,
);
const callback =
  "/platform/office/sessions/11111111-1111-4111-8111-111111111111/callback";
const started = [];
let networkCreated = false,
  certificate,
  nginxAddress;

/** Sign synthetic native receipts without loading a real Document Server key. */
function receiptToken(payload, wrapped = true) {
  const header = Buffer.from(
    JSON.stringify({ alg: "HS256", typ: "JWT" }),
  ).toString("base64url");
  const body = Buffer.from(
    JSON.stringify(wrapped ? { payload } : payload),
  ).toString("base64url");
  const signature = createHmac(
    "sha256",
    "office-proxy-fixture-only-" + "x".repeat(32),
  )
    .update(`${header}.${body}`)
    .digest("base64url");
  return `${header}.${body}.${signature}`;
}

/** Synthetic services verify the native header transport and exact signed body. */
function fixtureServer() {
  const http = require("node:http");
  const crypto = require("node:crypto");
  const { isDeepStrictEqual } = require("node:util");
  for (const port of [3130, 8080]) {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        if (port === 8080) {
          let valid = false;
          try {
            const input = JSON.parse(body.toString());
            const authorization = req.headers.authorization;
            const fromHeader = authorization !== undefined;
            if (fromHeader && !authorization.startsWith("Bearer "))
              throw new Error();
            if (fromHeader && Object.hasOwn(input, "token")) throw new Error();
            if (
              !fromHeader &&
              Object.keys(input).some((key) => key !== "token")
            )
              throw new Error();
            const token = fromHeader ? authorization.slice(7) : input.token;
            if (typeof token !== "string") throw new Error();
            const [header, payload, signature, extra] = token.split(".");
            if (!header || !payload || !signature || extra !== undefined)
              throw new Error();
            const expected = crypto
              .createHmac(
                "sha256",
                "office-proxy-fixture-only-" + "x".repeat(32),
              )
              .update(`${header}.${payload}`)
              .digest();
            const actual = Buffer.from(signature, "base64url");
            if (
              actual.toString("base64url") !== signature ||
              actual.length !== expected.length ||
              !crypto.timingSafeEqual(actual, expected)
            )
              throw new Error();
            if (JSON.parse(Buffer.from(header, "base64url")).alg !== "HS256")
              throw new Error();
            const claims = JSON.parse(Buffer.from(payload, "base64url"));
            const signed = fromHeader ? claims.payload : claims;
            if (!signed || typeof signed !== "object" || Array.isArray(signed))
              throw new Error();
            if (fromHeader && !isDeepStrictEqual(signed, input))
              throw new Error();
            if (signed.key !== "fixture-document-key" || signed.status !== 2)
              throw new Error();
            valid = true;
          } catch {}
          if (!valid) {
            res.writeHead(401, {
              "content-type": "application/json",
              "x-fixture": "callback",
            });
            res.end(JSON.stringify({ code: "office_callback_invalid" }));
            return;
          }
          // A mistaken upstream Set-Cookie must never become a browser session.
          res.setHeader("set-cookie", "fixture_only=1; Secure; HttpOnly");
        }
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            destination: port === 3130 ? "document-server" : "callback",
            path: req.url,
            method: req.method,
            host: req.headers.host,
            proto: req.headers["x-forwarded-proto"],
            cookie: req.headers.cookie ?? null,
            authorization: req.headers.authorization ?? null,
            internal: req.headers["x-vxture-internal-auth"] ?? null,
            size: body.length,
          }),
        );
      });
    });
    server.on("upgrade", (req, socket) => {
      if (port !== 3130) {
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
        if (pending.length < 6 || pending.length < 6 + (pending[1] & 127))
          return;
        const length = pending[1] & 127;
        const mask = pending.subarray(2, 6);
        const payload = Buffer.from(pending.subarray(6, 6 + length));
        for (let n = 0; n < length; n++) payload[n] ^= mask[n % 4];
        socket.write(Buffer.concat([Buffer.from([129, length]), payload]));
        pending = pending.subarray(6 + length);
      });
    });
    server.listen(port, "0.0.0.0");
  }
}

// ============================================================================
// Requests use a test CA and the real Office Host/SNI, never disabled TLS checks.
// ============================================================================
function call(url, method = "GET", body, headers = {}, plain = false) {
  return new Promise((resolve, reject) => {
    const request = plain ? httpRequest : httpsRequest;
    const req = request(
      {
        host: nginxAddress,
        port: plain ? 80 : 443,
        ...(plain ? {} : { servername: "office.vxture.com", ca: certificate }),
        path: url,
        method,
        headers: {
          Host: "office.vxture.com",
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
      req.destroy(new Error("Office test request timeout")),
    );
    req.on("error", reject);
    req.end(body);
  });
}
async function webSocket() {
  await new Promise((resolve, reject) => {
    let upgraded = false,
      pending = Buffer.alloc(0);
    const socket = connect(
      {
        host: nginxAddress,
        port: 443,
        servername: "office.vxture.com",
        ca: certificate,
      },
      () =>
        socket.write(
          "GET /doc/fixture/c/1/websocket HTTP/1.1\r\nHost: office.vxture.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
        ),
    );
    socket.setTimeout(5000, () =>
      socket.destroy(new Error("Office WebSocket timeout")),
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
            /101 Switching Protocols/,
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
      "/CN=office.vxture.com",
      "-addext",
      "subjectAltName=DNS:office.vxture.com",
      "-keyout",
      path.join(directory, "privkey.pem"),
      "-out",
      path.join(directory, "fullchain.pem"),
    ],
    { stdio: "ignore" },
  );
  // This temporary synthetic key is readable by the bounded unprivileged fixture.
  await chmod(path.join(directory, "privkey.pem"), 0o644);
  certificate = await readFile(path.join(directory, "fullchain.pem"));
  await writeFile(
    path.join(directory, "origin.cjs"),
    "(" + fixtureServer.toString() + ")()",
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
    "office-origin",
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
    mount + ":/test:ro",
    "node:24-alpine",
    "node",
    "/test/origin.cjs",
  );
  started.push(names[0]);
  const configuration = (await readFile(source, "utf8"))
    .replaceAll("${VX_WORKER02_TAILNET_IP}", "office-origin")
    .replaceAll("/etc/nginx/ssl/live/vxture.com/", "/test/");
  await writeFile(path.join(directory, "office.conf"), configuration);
  await writeFile(
    path.join(directory, "nginx.conf"),
    "pid /tmp/nginx.pid; error_log /dev/stderr error; events {}\n" +
      "http { access_log off; client_body_temp_path /tmp/body; proxy_temp_path /tmp/proxy; " +
      "fastcgi_temp_path /tmp/fastcgi; uwsgi_temp_path /tmp/uwsgi; scgi_temp_path /tmp/scgi; " +
      "map $http_upgrade $connection_upgrade { default upgrade; '' close; } " +
      "include /test/office.conf; }",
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
    "64m",
    "--cpus",
    "0.25",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=32m,uid=1000,gid=1000",
    "-v",
    mount + ":/test:ro",
    "--entrypoint",
    "nginx",
    "nginx:1.29-alpine",
    "-c",
    "/test/nginx.conf",
    "-g",
    "daemon off;",
  );
  started.push(names[1]);
  const nginxState = JSON.parse(
    docker("inspect", "--format", "{{json .State}}", names[1]),
  );
  assert.equal(nginxState.Running, true, "Office Nginx must be running");
  // Linux CI can reach its own internal bridge without publishing host ports.
  const fixtureNetworks = JSON.parse(
    docker(
      "inspect",
      "--format",
      "{{json .NetworkSettings.Networks}}",
      names[1],
    ),
  );
  nginxAddress = fixtureNetworks[network]?.IPAddress;
  assert.ok(
    isIPv4(nginxAddress ?? ""),
    "Office Nginx must have an address on its dedicated internal bridge",
  );
  let ready = false;
  const readinessDeadline = Date.now() + 10000;
  while (Date.now() < readinessDeadline) {
    try {
      ready = (await call("/healthcheck")).status === 200;
    } catch {}
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(
    ready,
    "The production Office vhost must reach its native upstream",
  );

  // ==========================================================================
  // Native transport, frame compatibility and blocked examples are independent.
  // ==========================================================================
  for (const url of [
    "/healthcheck",
    "/web-apps/apps/api/documents/api.js",
    "/10.0.0-test/web-apps/apps/documenteditor/main/index.html",
    "/10.0.0-test/web-apps/vendor.js",
    "/cache/files/fixture/output.docx",
  ]) {
    const response = await call(url, "GET", undefined, {
      Cookie: "vx_sid=never-forward",
      Authorization: "Bearer never-forward",
      "X-Vxture-Internal-Auth": "never-forward",
    });
    assert.equal(response.status, 200, url);
    const body = JSON.parse(response.body);
    assert.equal(body.destination, "document-server");
    assert.equal(body.host, "office.vxture.com");
    assert.equal(body.proto, "https");
    assert.equal(body.path, url);
    assert.equal(body.cookie, null);
    assert.equal(body.authorization, null);
    assert.equal(body.internal, null);
    assert.equal(response.headers["x-frame-options"], undefined);
  }
  const redirect = await call(
    "/healthcheck?native=1",
    "GET",
    undefined,
    {},
    true,
  );
  assert.equal(redirect.status, 308);
  assert.equal(
    redirect.headers.location,
    "https://office.vxture.com/healthcheck?native=1",
  );
  for (const url of [
    "/",
    "/?example=1",
    "/example",
    "/example/",
    "/examples/",
    "/welcome/",
    "/demo/",
    "/10.0.0-test/example/",
    "/10.0.0-test/examples/",
    "/9.0.0-test/welcome/",
    "/10.0.0/DEMO/",
  ])
    assert.equal((await call(url)).status, 404, url);
  const upload = await call("/upload", "POST", "x".repeat(2 * 1024 * 1024));
  assert.equal(upload.status, 200);
  assert.equal(JSON.parse(upload.body).size, 2 * 1024 * 1024);
  await webSocket();
  console.log(
    "PASS Office TLS/Host/HTTPS, versioned editor assets, cross-origin frame compatibility, upload and WebSocket transport",
  );

  // ==========================================================================
  // Only the exact callback POST reaches the synthetic receipt destination.
  // ==========================================================================
  const invalid = await call(
    callback,
    "POST",
    JSON.stringify({ token: "forged" }),
    { "Content-Type": "application/json" },
  );
  assert.equal(invalid.status, 401);
  assert.equal(invalid.headers["x-fixture"], "callback");
  const signedBody = {
    key: "fixture-document-key",
    status: 2,
    url: "https://office.fixture.invalid/cache/files/output.docx",
  };
  const authorization = `Bearer ${receiptToken(signedBody)}`;
  const receipt = await call(
    callback + "?native=1",
    "POST",
    JSON.stringify(signedBody),
    {
      "Content-Type": "application/json",
      Cookie: "never_forward=1",
      Authorization: authorization,
      "X-Vxture-Internal-Auth": "never-forward",
    },
  );
  assert.equal(receipt.status, 200);
  const seen = JSON.parse(receipt.body);
  assert.equal(seen.destination, "callback");
  assert.equal(seen.path, callback + "?native=1");
  assert.equal(seen.proto, "https");
  assert.equal(seen.cookie, null);
  assert.equal(seen.authorization, authorization);
  assert.equal(seen.internal, null);
  assert.equal(receipt.headers["set-cookie"], undefined);
  const bodyReceipt = await call(
    callback,
    "POST",
    JSON.stringify({ token: receiptToken(signedBody, false) }),
    { "Content-Type": "application/json" },
  );
  assert.equal(bodyReceipt.status, 200);
  assert.equal(JSON.parse(bodyReceipt.body).authorization, null);
  for (const unsigned of [
    { ...signedBody, status: 6 },
    { ...signedBody, url: "https://attacker.fixture.invalid/document.docx" },
    { ...signedBody, unsigned: true },
    { ...signedBody, token: receiptToken(signedBody, false) },
  ]) {
    const rejected = await call(callback, "POST", JSON.stringify(unsigned), {
      "Content-Type": "application/json",
      Authorization: authorization,
    });
    assert.equal(
      rejected.status,
      401,
      "Unsigned or mixed callback content must be refused",
    );
  }
  const forgedHeader = await call(
    callback,
    "POST",
    JSON.stringify(signedBody),
    {
      "Content-Type": "application/json",
      Authorization: "Bearer forged",
    },
  );
  assert.equal(forgedHeader.status, 401);
  for (const method of ["GET", "HEAD", "PUT", "DELETE", "OPTIONS"])
    assert.equal((await call(callback, method)).status, 405, method);
  for (const url of [
    "/platform",
    "/platform/",
    "/platform/office/sessions",
    callback.replace("/callback", ""),
    callback.replace("/callback", "/renew"),
    callback + "/",
    callback + "-extra",
    callback.replace("11111111-1111-4111-8111-111111111111", "invalid"),
    "/platform/entitlements",
    "/platform/office/other",
  ]) {
    for (const method of ["GET", "POST"])
      assert.equal((await call(url, method)).status, 404, method + " " + url);
  }
  assert.equal(
    (await call(callback, "POST", "x".repeat(2 * 1024 * 1024))).status,
    413,
  );
  console.log(
    "PASS exact callback native JWT header/body verification, unsigned-body refusal, credential isolation, limits and blocked adjacent APIs",
  );
} catch (error) {
  for (const name of started) {
    try {
      console.error(
        name,
        docker("inspect", "--format", "{{json .State}}", name),
      );
      execFileSync("docker", ["logs", "--tail", "25", name], {
        stdio: "inherit",
        timeout: 10000,
      });
    } catch {}
  }
  throw error;
} finally {
  const failures = [];
  // A failed docker run can leave a created container before started.push().
  for (const name of [...names].reverse()) {
    try {
      const found = docker(
        "container",
        "ls",
        "-a",
        "--filter",
        "name=^/" + name + "$",
        "--format",
        "{{.Names}}",
      );
      if (found === name) docker("rm", "-f", name);
    } catch (error) {
      failures.push(error);
    }
  }
  if (networkCreated) {
    try {
      docker("network", "rm", network);
    } catch (error) {
      failures.push(error);
    }
  }
  try {
    await rm(directory, { recursive: true, force: true });
  } catch (error) {
    failures.push(error);
  }
  if (failures.length)
    throw new AggregateError(failures, "Office test cleanup failed");
}
