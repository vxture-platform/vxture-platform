/**
 * Real Nginx/Traefik hot-update, SSE, WebSocket and upload verification.
 * @package @vxture/product-edge
 * @layer Infrastructure
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile, readFile, rm, chmod } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { request as httpsRequest } from "node:https";
import { connect } from "node:tls";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { compileSnapshot, providerMatches } from "./route-snapshot.mjs";
import { atomicJson, verifyAppliedRoutes } from "./reconcile.mjs";

// ============================================================================
// All resources are task-owned, use random local host ports and are cleaned up.
// ============================================================================
// Synthetic test-only addresses from the public CGNAT allocation; no host inventory.
const TEST_EDGE_IP_1 = [100, 96, 240, 10].join(".");
const TEST_EDGE_IP_2 = [100, 96, 240, 0].join(".");
const TEST_EDGE_IP_3 = [100, 96, 240, 20].join(".");
const TEST_EDGE_IP_4 = [100, 96, 240, 30].join(".");

const docker = (...args) =>
  execFileSync("docker", args, { encoding: "utf8", timeout: 120000 }).trim();
const nonce = randomUUID().slice(0, 8),
  network = "p6-edge-" + nonce;
const stateVolume = "p6-edge-state-" + nonce;
const names = ["p6-origin-" + nonce, "p6-router-" + nonce, "p6-nginx-" + nonce];
const directory = await mkdtemp(path.join(os.tmpdir(), "p6-edge-"));
// Non-root containers must traverse the synthetic fixture mount.
await chmod(directory, 0o755);
const root = new URL("../../", import.meta.url);
const source = (name) => readFile(new URL(name, root), "utf8");
const image = process.env.PRODUCT_EDGE_TEST_IMAGE;
if (!image || !/^traefik@sha256:[0-9a-f]{64}$/.test(image))
  throw new Error(
    "Supply reviewed local Traefik digest via PRODUCT_EDGE_TEST_IMAGE",
  );
let networkCreated = false;
const mount = directory.replaceAll("\\", "/");
const original = {
  revision: "1",
  enabled: true,
  networks: [`${TEST_EDGE_IP_1}/32`],
  ports: [[3231, 3301]],
  routes: [
    {
      product_id: "11111111-1111-4111-8111-111111111111",
      domain: "one.ruyin.work",
      upstream: `${TEST_EDGE_IP_1}:3300`,
    },
  ],
};
let edgePort, controlPort, certificate;

// ============================================================================
// Exercise the production initializer without default root DAC capabilities.
// ============================================================================
function initializeState() {
  const config = JSON.parse(
    execFileSync(
      "docker",
      [
        "compose",
        "-f",
        fileURLToPath(new URL("deploy/compose.product-edge.yml", root)),
        "--profile",
        "verify",
        "config",
        "--format",
        "json",
      ],
      {
        encoding: "utf8",
        timeout: 10000,
        env: {
          ...process.env,
          PRODUCT_EDGE_NODE_IMAGE: "node:24-alpine",
          PRODUCT_EDGE_TRAEFIK_IMAGE: image,
          PRODUCT_EDGE_CONTROLLER_IMAGE: "node:24-alpine",
          PRODUCT_EDGE_DATABASE_URL: "postgresql://test:test@invalid/test",
          PRODUCT_EDGE_NODE_ID: "test-only",
          PRODUCT_EDGE_TRUSTED_PROXIES: "127.0.0.1/32",
        },
      },
    ),
  );
  const controller = config.services["product-edge-controller"];
  const verifier = config.services["product-edge-verifier"];
  assert.deepEqual(verifier.profiles, ["verify"]);
  assert.deepEqual(verifier.command, [
    "node",
    "/app/reconcile.mjs",
    "--verify",
  ]);
  assert.equal(verifier.image, controller.image);
  assert.deepEqual(verifier.networks, controller.networks);
  assert.equal(verifier.read_only, true);
  assert.equal(verifier.mem_limit, controller.mem_limit);
  assert.equal(verifier.cpus, controller.cpus);
  assert.equal(verifier.volumes, undefined);
  assert.equal(verifier.ports, undefined);
  assert.equal(verifier.depends_on, undefined);
  assert.deepEqual(verifier.cap_drop, ["ALL"]);
  assert.deepEqual(verifier.security_opt, ["no-new-privileges:true"]);
  const initializer = config.services["edge-state-init"];
  assert.equal(initializer.user, "0:0");
  assert.equal(initializer.network_mode, "none");
  assert.equal(initializer.read_only, true);
  assert.deepEqual(initializer.cap_drop, ["ALL"]);
  assert.deepEqual([...initializer.cap_add].sort(), ["CHOWN", "FOWNER"]);
  docker(
    "run",
    "--rm",
    "--network",
    initializer.network_mode,
    "--read-only",
    "--user",
    initializer.user,
    ...initializer.cap_drop.flatMap((capability) => ["--cap-drop", capability]),
    ...initializer.cap_add.flatMap((capability) => ["--cap-add", capability]),
    "-v",
    stateVolume + ":/state",
    initializer.image,
    ...initializer.command,
  );
  assert.equal(
    docker(
      "run",
      "--rm",
      "--network",
      "none",
      "--read-only",
      "--user",
      "1000:1000",
      "--cap-drop",
      "ALL",
      "-v",
      stateVolume + ":/state",
      initializer.image,
      "sh",
      "-ec",
      "stat -c '%u:%g %a' /state /state/dynamic; touch /state/dynamic/write-check; rm /state/dynamic/write-check",
    ),
    "1000:1000 700\n1000:1000 700",
  );
}

// ============================================================================
// HTTPS application probes and non-root atomic routing updates
// ============================================================================
function call(host, url = "/", method = "GET", body) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port: edgePort,
        servername: host,
        ca: certificate,
        path: url,
        method,
        headers: {
          Host: host,
          ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (data) => chunks.push(data));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
          }),
        );
      },
    );
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("request timeout")));
    req.end(body);
  });
}
async function install(compiled) {
  await writeFile(
    path.join(directory, "candidate.json"),
    JSON.stringify(compiled.config),
    { mode: 0o644 },
  );
  docker(
    "run",
    "--rm",
    "--network",
    "none",
    "--read-only",
    "--user",
    "1000:1000",
    "--cap-drop",
    "ALL",
    "-v",
    mount + ":/test:ro",
    "-v",
    stateVolume + ":/state",
    "node:24-alpine",
    "node",
    "-e",
    "const fs=require('node:fs');fs.copyFileSync('/test/candidate.json','/state/dynamic/routes.yml.tmp');fs.chmodSync('/state/dynamic/routes.yml.tmp',0o600);fs.renameSync('/state/dynamic/routes.yml.tmp','/state/dynamic/routes.yml');",
  );
}
async function loaded(compiled) {
  for (let n = 0; n < 100; n++) {
    try {
      const response = await fetch(
        "http://127.0.0.1:" + controlPort + "/api/rawdata",
      );
      const data = await response.json();
      if (providerMatches(data, compiled)) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const data = await (
    await fetch("http://127.0.0.1:" + controlPort + "/api/rawdata")
  ).json();
  console.error(JSON.stringify(data));
  throw new Error("Real provider did not apply expected generation");
}

async function verifyLiveProvider(snapshot) {
  const compiled = compileSnapshot(snapshot);
  return verifyAppliedRoutes(
    {
      connect: async () => {},
      query: async (statement) => {
        if (statement.includes("read_edge_snapshot"))
          return { rows: [{ snapshot }] };
        return {
          rows: [
            {
              applied_revision: compiled.revision,
              applied_digest: compiled.digest,
              status: "applied",
              heartbeat_at: new Date(),
            },
          ],
        };
      },
    },
    { nodeId: "test-only", controlUrl: "http://127.0.0.1:" + controlPort },
  );
}
try {
  docker("network", "create", "--subnet", `${TEST_EDGE_IP_2}/24`, network);
  networkCreated = true;
  docker("volume", "create", stateVolume);
  initializeState();
  console.log("PASS production initializer on a fresh volume");
  initializeState();
  console.log("PASS production initializer replays a non-root 0700 volume");
  // Reproduce Docker's controller-image copy-up before the first deployment.
  docker(
    "run",
    "--rm",
    "--network",
    "none",
    "--read-only",
    "--user",
    "0:0",
    "--cap-drop",
    "ALL",
    "--cap-add",
    "CHOWN",
    "--cap-add",
    "FOWNER",
    "-v",
    stateVolume + ":/state",
    "node:24-alpine",
    "sh",
    "-ec",
    "chown 0:0 /state && chmod 0755 /state && rmdir /state/dynamic && chown 1000:1000 /state",
  );
  initializeState();
  console.log("PASS production initializer on a non-root 0755 copy-up volume");
  const openssl = process.env.PRODUCT_EDGE_TEST_OPENSSL ?? "openssl";
  execFileSync(
    openssl,
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=one.ruyin.work",
      "-addext",
      "subjectAltName=DNS:*.ruyin.work,DNS:*.vxture.com",
      "-keyout",
      path.join(directory, "privkey.pem"),
      "-out",
      path.join(directory, "fullchain.pem"),
    ],
    { stdio: "ignore" },
  );
  certificate = await readFile(path.join(directory, "fullchain.pem"));
  const fixture = `const http=require('node:http'),crypto=require('node:crypto');
 for(const port of [3231,3300,3301]){const server=http.createServer((req,res)=>{
 if(req.url==='/events'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: first\\n\\n');setTimeout(()=>res.end('data: last\\n\\n'),600);return;}
 let size=0;req.on('data',chunk=>{size+=chunk.length;});req.on('end',()=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({port,size,host:req.headers.host,proto:req.headers['x-forwarded-proto'],xff:req.headers['x-forwarded-for'],path:req.url}));});
 });server.on('upgrade',(req,socket)=>{const accept=crypto.createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: '+accept+'\\r\\n\\r\\n');socket.on('data',data=>{if(data.length<6)return;const length=data[1]&127,mask=data.subarray(2,6),payload=data.subarray(6,6+length);for(let n=0;n<payload.length;n++)payload[n]^=mask[n%4];socket.write(Buffer.concat([Buffer.from([129,payload.length]),payload]));});});server.listen(port,'0.0.0.0');}`;
  await writeFile(path.join(directory, "origin.cjs"), fixture);
  docker(
    "run",
    "-d",
    "--name",
    names[0],
    "--network",
    network,
    "--ip",
    `${TEST_EDGE_IP_1}`,
    "-v",
    mount + ":/test:ro",
    "node:24-alpine",
    "node",
    "/test/origin.cjs",
  );
  const compiled = compileSnapshot(original);
  await install(compiled);
  const traefik = await source("deploy/product-edge/traefik.yml");
  await writeFile(
    path.join(directory, "traefik.yml"),
    traefik.replace("/state/routes.yml", "/test/routes.yml"),
  );
  docker(
    "run",
    "-d",
    "--name",
    names[1],
    "--network",
    network,
    "--ip",
    `${TEST_EDGE_IP_3}`,
    "-p",
    "127.0.0.1::8080",
    "-v",
    mount + ":/test:ro",
    "-v",
    stateVolume + ":/state:ro",
    "--user",
    "1000:1000",
    "--cap-drop",
    "ALL",
    image,
    "--entryPoints.products.address=:80",
    "--entryPoints.control.address=:8080",
    "--providers.file.directory=/state/dynamic",
    "--providers.file.watch=true",
    "--providers.providersThrottleDuration=200ms",
    "--api=true",
    "--api.dashboard=false",
    "--log.level=ERROR",
    `--entryPoints.products.forwardedHeaders.trustedIPs=${TEST_EDGE_IP_4}/32`,
  );
  controlPort = Number(docker("port", names[1], "8080/tcp").split(":").at(-1));
  await loaded(compiled);
  const maps = (await source("deploy/nginx/conf.d/05-agent-upstream.conf"))
    .replaceAll("/etc/nginx/conf.d/", "/test/")
    .replace("product-router:80", `${TEST_EDGE_IP_3}:80`);
  await writeFile(path.join(directory, "maps.conf"), maps);
  const fix = (value) =>
    value
      .replaceAll("/etc/nginx/ssl/live/vxture.com/", "/test/")
      .replaceAll("${VX_WORKER02_TAILNET_IP}", `${TEST_EDGE_IP_1}`);
  await writeFile(
    path.join(directory, "products.conf"),
    fix(
      await source("deploy/nginx/sites-enabled/registered-ruyin-products.conf"),
    ),
  );
  await writeFile(
    path.join(directory, "agents.conf"),
    fix(await source("deploy/nginx/templates/agents.vhost.template")),
  );
  for (const product of ["arda", "karda"])
    await writeFile(
      path.join(directory, product + ".conf"),
      fix(
        await source(
          "deploy/nginx/sites-enabled/" + product + ".vxture.com.conf",
        ),
      ),
    );
  await writeFile(
    path.join(directory, "nginx.conf"),
    `events {}
http { include /test/maps.conf; include /test/products.conf; include /test/agents.conf; include /test/arda.conf; include /test/karda.conf; server { listen 443 ssl;server_name accounts.vxture.com;ssl_certificate /test/fullchain.pem;ssl_certificate_key /test/privkey.pem;return 204;} }`,
  );
  docker(
    "run",
    "-d",
    "--name",
    names[2],
    "--network",
    network,
    "--ip",
    `${TEST_EDGE_IP_4}`,
    "-p",
    "127.0.0.1::443",
    "-p",
    "127.0.0.1::80",
    "-v",
    mount + ":/test:ro",
    "nginx:1.29-alpine",
    "nginx",
    "-c",
    "/test/nginx.conf",
    "-g",
    "daemon off;",
  );
  edgePort = Number(docker("port", names[2], "443/tcp").split(":").at(-1));
  for (let n = 0; n < 30; n++) {
    try {
      if ((await call("one.ruyin.work")).status === 200) break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const start = await docker(
    "inspect",
    "--format",
    "{{.State.StartedAt}}",
    names[2],
  );
  const workers = docker("top", names[2], "-eo", "pid,args");
  let response = await call("one.ruyin.work", "/api/ready?value=1");
  assert.equal(response.status, 200);
  let body = JSON.parse(response.body);
  assert.equal(body.port, 3300);
  assert.equal(body.host, "one.ruyin.work");
  assert.equal(body.proto, "https");
  assert.equal(body.path, "/api/ready?value=1");
  assert.equal((await call("unknown.ruyin.work")).status, 404);
  assert.equal((await call("accounts.vxture.com")).status, 204);
  for (const host of ["arda.vxture.com", "karda.vxture.com"]) {
    response = await call(host);
    assert.equal(response.status, 410);
    assert.equal(response.headers.location, undefined);
  }
  assert.equal(
    JSON.parse((await call("beta-arda.vxture.com", "/api/health")).body).port,
    3231,
  );
  console.log(
    "PASS TLS/SNI, original Host, HTTPS forwarding, exact platform precedence, old stable refusal and beta preservation",
  );
  response = await call(
    "one.ruyin.work",
    "/upload",
    "POST",
    "x".repeat(1024 * 1024),
  );
  assert.equal(JSON.parse(response.body).size, 1024 * 1024);
  const first = await new Promise((resolve, reject) => {
    const started = Date.now();
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port: edgePort,
        servername: "one.ruyin.work",
        ca: certificate,
        path: "/events",
        headers: { Host: "one.ruyin.work" },
      },
      (res) => {
        res.once("data", (chunk) =>
          resolve({ elapsed: Date.now() - started, text: chunk.toString() }),
        );
        res.resume();
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.ok(first.elapsed < 500);
  assert.match(first.text, /first/);
  await new Promise((resolve, reject) => {
    const socket = connect(
      {
        host: "127.0.0.1",
        port: edgePort,
        servername: "one.ruyin.work",
        ca: certificate,
      },
      () =>
        socket.write(
          "GET /ws HTTP/1.1\r\nHost: one.ruyin.work\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
        ),
    );
    let upgraded = false;
    socket.setTimeout(5000, () => socket.destroy(new Error("ws timeout")));
    socket.on("error", reject);
    socket.on("data", (data) => {
      if (!upgraded) {
        assert.match(data.toString(), /101 Switching Protocols/);
        upgraded = true;
        socket.write(Buffer.from([129, 130, 1, 2, 3, 4, 105, 107]));
      } else {
        assert.equal(data.subarray(2).toString(), "hi");
        socket.destroy();
        resolve();
      }
    });
  });
  console.log("PASS 1MiB upload, immediate SSE chunk and real WebSocket echo");
  const updatedSnapshot = {
    ...original,
    revision: "2",
    routes: [
      {
        ...original.routes[0],
        domain: "two.ruyin.work",
        upstream: `${TEST_EDGE_IP_1}:3301`,
      },
    ],
  };
  const updated = compileSnapshot(updatedSnapshot);
  assert.equal((await verifyLiveProvider(original)).ok, true);
  assert.equal(
    (await verifyLiveProvider(updatedSnapshot)).code,
    "EDGE_PROVIDER_NOT_APPLIED",
  );
  await install(updated);
  await loaded(updated);
  assert.equal((await verifyLiveProvider(updatedSnapshot)).ok, true);
  console.log(
    "PASS release gate confirms the provider applied the current registry generation",
  );
  assert.equal((await call("one.ruyin.work")).status, 404);
  assert.equal(JSON.parse((await call("two.ruyin.work")).body).port, 3301);
  assert.equal(
    docker("inspect", "--format", "{{.State.StartedAt}}", names[2]),
    start,
  );
  assert.equal(docker("top", names[2], "-eo", "pid,args"), workers);
  const removed = compileSnapshot({ ...original, revision: "3", routes: [] });
  await install(removed);
  await loaded(removed);
  assert.equal((await call("two.ruyin.work")).status, 404);
  console.log(
    "PASS live host/target update and withdrawal without Nginx restart/reload",
  );
  docker("restart", names[1]);
  controlPort = Number(docker("port", names[1], "8080/tcp").split(":").at(-1));
  await loaded(removed);
  assert.equal((await call("two.ruyin.work")).status, 404);
  console.log("PASS restart restores the last persisted withdrawal");
  console.log(
    docker(
      "stats",
      "--no-stream",
      "--format",
      "{{.Name}} {{.MemUsage}}",
      names[1],
      names[2],
    ),
  );
} catch (error) {
  for (const name of names) {
    try {
      console.error(docker("logs", name));
    } catch {}
  }
  throw error;
} finally {
  for (const name of [...names].reverse()) {
    try {
      docker("rm", "-f", name);
    } catch {}
  }
  if (networkCreated) docker("network", "rm", network);
  try {
    docker("volume", "rm", stateVolume);
  } catch {}
  await rm(directory, { recursive: true, force: true });
}
