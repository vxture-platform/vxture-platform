#!/usr/bin/env bash
# Exercise the actual edge hardening configuration against HTTP/2 requests.
# @package @vxture/repo
# @layer Infrastructure
# @category test
# @author AI-Generated
# @date 2026-12-01
set -euo pipefail
LIB_DIR="$(cd "$(dirname "$0")" && pwd)"
DEPLOY_DIR="$(cd "$LIB_DIR/../.." && pwd)"
fixture="$(mktemp -d)"
container="vx-nginx-hardening-$$-${RANDOM}"
started=0
cleanup() {
  local status=$?
  if [ "$started" = 1 ]; then
    if [ "$status" != 0 ]; then docker logs --tail 30 "$container" >&2 || true; fi
    docker rm -f "$container" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$fixture"
}
trap cleanup EXIT
chmod 755 "$fixture"
cp "$DEPLOY_DIR/nginx/conf.d/00-hardening.conf" "$fixture/candidate.conf"

# Exercise the production rendering function without running host synchronization.
eval "$(sed -n '/^render_nginx() {$/,/^}$/p' "$DEPLOY_DIR/scripts/20-sync-nginx-config.sh")"
envsubst() { cat; }
printf 'old\n' > "$fixture/atomic.conf"
chmod 444 "$fixture/atomic.conf"
old_inode="$(stat -c %i "$fixture/atomic.conf")"
render_nginx "$fixture/candidate.conf" "$fixture/atomic.conf"
cmp "$fixture/candidate.conf" "$fixture/atomic.conf"
[ "$(stat -c %a "$fixture/atomic.conf")" = 444 ]
[ "$(stat -c %i "$fixture/atomic.conf")" != "$old_inode" ]
envsubst() { printf 'partial output'; return 1; }
if render_nginx "$fixture/candidate.conf" "$fixture/atomic.conf"; then
  echo 'FAIL: partial rendering unexpectedly passed' >&2; exit 1
fi
cmp "$fixture/candidate.conf" "$fixture/atomic.conf"
[ "$(stat -c %a "$fixture/atomic.conf")" = 444 ]
if compgen -G "$fixture/atomic.conf.tmp.*" >/dev/null; then
  echo 'FAIL: rendering left temporary files' >&2; exit 1
fi
ln -s "$fixture/atomic.conf" "$fixture/linked.conf"
if render_nginx "$fixture/candidate.conf" "$fixture/linked.conf"; then
  echo 'FAIL: linked destination unexpectedly passed' >&2; exit 1
fi
unset -f envsubst render_nginx
echo 'PASS: atomic rendering replaces read-only files and preserves failures and modes'

# The former 50-request cap is a failing control, with the original zone keys.
cat > "$fixture/legacy.conf" <<'CONF'
map $server_port $vx_limit_key {
    default $binary_remote_addr;
    8080 "";
    8081 "";
}
limit_req_zone $vx_limit_key zone=vx_perip:10m rate=50r/s;
limit_conn_zone $vx_limit_key zone=vx_perip_conn:10m;
limit_req zone=vx_perip burst=100 nodelay;
limit_conn vx_perip_conn 50;
limit_req_status 429;
limit_conn_status 429;
CONF
cp "$fixture/legacy.conf" "$fixture/current.conf"
printf '\nmap "" $test_generation { default legacy; }\n' >> "$fixture/current.conf"
cat > "$fixture/nginx.conf" <<'CONF'
user nginx;
worker_processes 2;
pid /var/run/nginx.pid;
error_log /var/log/nginx/hardening-test.log error;
events { worker_connections 1024; }
http {
    access_log off;
    postpone_output 0;
    include /fixture/current.conf;
    http2 on;
    http2_max_concurrent_streams 1024;
    server {
        listen 8443;
        listen 8080;
        listen 8081;
        server_name _;
        add_header X-Test-Generation $test_generation always;
        location = /ready { return 204; }
        location = /hold { alias /fixture/hold.bin; limit_rate 128; }
        location = /fast { alias /fixture/fast.txt; }
    }
}
CONF
dd if=/dev/zero of="$fixture/hold.bin" bs=65536 count=1 2>/dev/null
printf 'fixture\n' > "$fixture/fast.txt"
chmod 644 "$fixture/"*.conf "$fixture/hold.bin" "$fixture/fast.txt"

# Node's built-in client uses one h2c TCP session for hundreds of active streams.
# A slow static body keeps requests in flight without another upstream image.
cat > "$fixture/probe.cjs" <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http2 = require('node:http2');
const {execFileSync} = require('node:child_process');
const path = require('node:path');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const directory = __dirname;
const candidate = fs.readFileSync(path.join(directory, 'candidate.conf'), 'utf8');
const activeConfig = candidate.split('\n').filter(line => !line.trim().startsWith('#')).join('\n');
const counters = text => {
  const result = {};
  for (const match of text.matchAll(/limiting (requests|connections)[^\n]*?by zone "([^"]+)"/g)) {
    const key = `${match[1]}:${match[2]}`;
    result[key] = (result[key] || 0) + 1;
  }
  return result;
};
function staticChecks() {
  assert.match(activeConfig, /map\s+\$server_port\s+\$vx_limit_key\s*\{[^}]*default\s+\$binary_remote_addr\s*;[^}]*8080\s+""\s*;[^}]*8081\s+""\s*;/s);
  assert.match(activeConfig, /limit_req_zone\s+\$vx_limit_key\s+zone=vx_perip:10m\s+rate=50r\/s\s*;/);
  assert.match(activeConfig, /limit_conn_zone\s+\$vx_limit_key\s+zone=vx_perip_conn:10m\s*;/);
  assert.match(activeConfig, /map\s+\$server_port\s+\$vx_host_conn_limit_key\s*\{[^}]*default\s+"\$binary_remote_addr:\$host"\s*;[^}]*8080\s+""\s*;[^}]*8081\s+""\s*;/s);
  assert.match(activeConfig, /limit_conn_zone\s+\$vx_host_conn_limit_key\s+zone=vx_perip_host_conn:2m\s*;/);
  assert.match(activeConfig, /limit_req\s+zone=vx_perip\s+burst=100\s+nodelay\s*;/);
  assert.match(activeConfig, /limit_conn\s+vx_perip_conn\s+256\s*;/);
  assert.match(activeConfig, /limit_conn\s+vx_perip_host_conn\s+128\s*;/);
  assert.match(activeConfig, /limit_req_status\s+429\s*;/);
  assert.match(activeConfig, /limit_conn_status\s+429\s*;/);
  const sample = 'limiting requests, excess: 1 by zone "vx_perip"\nlimiting connections by zone "vx_perip_conn"\nlimiting connections by zone "vx_perip_host_conn"';
  assert.deepEqual(counters(sample), {'requests:vx_perip':1, 'connections:vx_perip_conn':1, 'connections:vx_perip_host_conn':1});
  console.log('PASS: source retains the original rate/global zones and bounded per-host policy');
}
staticChecks();
if (process.argv[2] === 'static') process.exit(0);

// Every Docker operation is scoped to the disposable container supplied by Bash.
const container = process.argv[2];
assert.match(container, /^vx-nginx-hardening-[0-9]+-[0-9]+$/);
const docker = (...args) => execFileSync('docker', args, {encoding:'utf8', timeout:20000, maxBuffer:4 * 1024 * 1024});
const inspect = () => JSON.parse(docker('inspect', container))[0];
const ports = inspect().NetworkSettings.Ports;
const port = internal => Number(ports[`${internal}/tcp`][0].HostPort);
const initial = inspect();
assert.equal(initial.HostConfig.Memory, 64 * 1024 * 1024);
assert.equal(initial.HostConfig.MemorySwap, 64 * 1024 * 1024);
const sessions = new Set();
const records = new Set();
let memoryPeak = 0;
const deadline = setTimeout(() => { console.error('FAIL: HTTP/2 hardening acceptance exceeded 150 seconds'); process.exit(1); }, 150000);

async function connect(internal = 8443) {
  const session = http2.connect(`http://127.0.0.1:${port(internal)}`);
  sessions.add(session);
  session.on('error', () => {});
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('HTTP/2 settings deadline')), 10000);
    session.once('remoteSettings', () => { clearTimeout(timer); resolve(); });
    session.once('error', error => { clearTimeout(timer); reject(error); });
  });
  return session;
}
function request(session, authority = 'one.example.test', target = '/hold') {
  return new Promise((resolve, reject) => {
    const stream = session.request({':path':target, ':authority':authority});
    const record = {stream, bytes:0, ended:false, closing:false, error:null, status:null};
    records.add(record);
    const timer = setTimeout(() => { stream.destroy(); reject(Error('HTTP/2 response deadline')); }, 10000);
    stream.on('data', data => { record.bytes += data.length; });
    stream.on('end', () => { record.ended = true; });
    stream.on('error', error => { if (!record.closing) record.error = error; clearTimeout(timer); reject(error); });
    stream.once('response', headers => {
      clearTimeout(timer);
      record.status = headers[':status'];
      record.generation = headers['x-test-generation'];
      resolve(record);
    });
    stream.end();
  });
}
async function hold(session, count, authority) {
  const held = [];
  for (let index = 0; index < count; index++) {
    const record = await request(session, authority);
    assert.equal(record.status, 200, `paced hold ${authority} #${index + 1}`);
    held.push(record);
    await sleep(25); // 40r/s: leave the unchanged 50r/s request bucket below capacity.
  }
  return held;
}
function alive(held) {
  for (const record of held) {
    assert.equal(record.ended, false, 'a hold request ended before cancellation');
    assert.equal(record.stream.closed, false, 'a hold stream closed before cancellation');
    assert.equal(record.error, null);
  }
}
async function release() {
  for (const record of records) {
    record.closing = true;
    if (!record.stream.closed) record.stream.close(http2.constants.NGHTTP2_CANCEL);
  }
  await Promise.all([...sessions].map(session => new Promise(resolve => {
    if (session.closed || session.destroyed) return resolve();
    const timer = setTimeout(() => { session.destroy(); resolve(); }, 1500);
    session.once('close', () => { clearTimeout(timer); resolve(); });
    session.close();
  })));
  records.clear(); sessions.clear();
  await sleep(2500); // Drain the rate burst and allow worker cancellation cleanup.
}
const readCounters = () => counters(docker('exec', container, 'cat', '/var/log/nginx/hardening-test.log'));
function delta(before, after, key) { return (after[key] || 0) - (before[key] || 0); }
function memory(label) {
  const state = inspect();
  assert.equal(state.State.Running, true);
  assert.equal(state.State.OOMKilled, false);
  assert.equal(state.RestartCount, 0);
  assert.equal(state.State.StartedAt, initial.State.StartedAt, 'reload must not recreate or restart the container');
  const peak = Number(docker('exec', container, 'sh', '-ec', 'if [ -r /sys/fs/cgroup/memory.peak ]; then cat /sys/fs/cgroup/memory.peak; else cat /sys/fs/cgroup/memory/memory.max_usage_in_bytes; fi').trim());
  assert.ok(Number.isFinite(peak) && peak > 0 && peak <= 64 * 1024 * 1024);
  const failures = docker('exec', container, 'sh', '-ec', 'if [ -r /sys/fs/cgroup/memory.events ]; then cat /sys/fs/cgroup/memory.events; else printf "failcnt "; cat /sys/fs/cgroup/memory/memory.failcnt; fi');
  const rejectedAllocations = [...failures.matchAll(/^(oom|oom_kill|failcnt) ([0-9]+)$/gm)];
  assert.ok(rejectedAllocations.length > 0);
  assert.ok(rejectedAllocations.every(match => Number(match[2]) === 0), 'the memory cap must not kill workers or reject allocations');
  memoryPeak = Math.max(memoryPeak, peak);
  console.log(`PASS: ${label}; container unchanged, no OOM, measured cgroup peak=${peak}`);
}

// The old and new workers must share the original aggregate counter on reload.
(async () => {
  let ready;
  for (let attempt = 0; attempt < 30; attempt++) {
    try { ready = await connect(); break; } catch { await sleep(100); }
  }
  assert.ok(ready, 'nginx did not become ready');
  assert.equal((await request(ready, 'legacy.example.test', '/ready')).generation, 'legacy');
  const old = await hold(ready, 50, 'legacy.example.test');
  let before = readCounters();
  assert.equal((await request(ready, 'legacy.example.test')).status, 429);
  let after = readCounters();
  assert.equal(delta(before, after, 'connections:vx_perip_conn'), 1);
  assert.equal(delta(before, after, 'requests:vx_perip'), 0);
  alive(old);
  console.log('PASS: legacy 50-stream negative control rejects stream 51 under HTTP/2');

  const bytesBefore = old.reduce((total, record) => total + record.bytes, 0);
  fs.writeFileSync(path.join(directory, 'current.conf'), `${candidate}\nmap "" $test_generation { default candidate; }\n`);
  docker('exec', container, 'nginx', '-t');
  docker('exec', container, 'nginx', '-s', 'reload');
  let current;
  for (let attempt = 0; attempt < 30; attempt++) {
    current = await connect();
    if ((await request(current, 'probe.example.test', '/ready')).generation === 'candidate') break;
    current.close(); current = null; await sleep(100);
  }
  assert.ok(current, 'new workers did not load the candidate generation');
  const reloadOne = await hold(current, 128, 'one.example.test');
  const reloadTwo = await hold(current, 78, 'two.example.test');
  before = readCounters();
  assert.equal((await request(current, 'two.example.test')).status, 429);
  after = readCounters();
  assert.equal(delta(before, after, 'connections:vx_perip_conn'), 1, 'old 50 + new 206 must consume all 256 aggregate slots');
  assert.equal(delta(before, after, 'requests:vx_perip'), 0);
  alive([...old, ...reloadOne, ...reloadTwo]);
  assert.ok(old.reduce((total, record) => total + record.bytes, 0) > bytesBefore, 'in-flight old-worker bodies must continue through reload');
  memory('in-flight reload and reused aggregate zone');
  await release();

  // Verify exact candidate boundaries with clean counters, not cached responses.
  current = await connect();
  const one = await hold(current, 128, 'one.example.test');
  before = readCounters();
  assert.equal((await request(current, 'one.example.test')).status, 429);
  after = readCounters();
  assert.equal(delta(before, after, 'connections:vx_perip_host_conn'), 1);
  assert.equal(delta(before, after, 'connections:vx_perip_conn'), 0);
  assert.equal(delta(before, after, 'requests:vx_perip'), 0);
  alive(one);
  console.log('PASS: one host admits 128 concurrent HTTP/2 streams and rejects 129');
  const two = await hold(current, 128, 'two.example.test');
  before = readCounters();
  assert.equal((await request(current, 'three.example.test')).status, 429);
  after = readCounters();
  assert.equal(delta(before, after, 'connections:vx_perip_conn'), 1);
  assert.equal(delta(before, after, 'requests:vx_perip'), 0);
  alive([...one, ...two]);
  memory('two hosts fill exactly 256 aggregate streams; stream 257 rejected');
  await release();

  // Empty keys on both internal ports must bypass host, aggregate and rate buckets.
  for (const internal of [8080, 8081]) {
    current = await connect(internal);
    before = readCounters();
    const held = await Promise.all(Array.from({length:300}, () => request(current, 'one.example.test')));
    assert.ok(held.every(record => record.status === 200));
    alive(held);
    assert.deepEqual(readCounters(), before);
    memory(`internal ${internal}: 300 unthrottled concurrent requests`);
    await release();
  }

  // Keep active fast requests below 128 so only the request-rate guard can fire.
  current = await connect();
  before = readCounters();
  let rejected = 0;
  for (let batch = 0; batch < 40; batch++) {
    const result = await Promise.all(Array.from({length:16}, () => request(current, 'rate.example.test', '/fast')));
    assert.ok(result.every(record => [200, 429].includes(record.status)));
    rejected += result.filter(record => record.status === 429).length;
    await Promise.all(result.map(record => new Promise(resolve => {
      if (record.ended || record.stream.closed) resolve(); else record.stream.once('end', resolve);
    })));
  }
  after = readCounters();
  assert.ok(rejected > 0 && delta(before, after, 'requests:vx_perip') > 0);
  assert.equal(delta(before, after, 'connections:vx_perip_conn'), 0);
  assert.equal(delta(before, after, 'connections:vx_perip_host_conn'), 0);
  memory('unchanged 50r/s plus burst100 rate limiter remains enforced');
  await release();
  clearTimeout(deadline);
  console.log(`PASS: real nginx HTTP/2 hardening, reload, internal exemptions and 64MiB bound; peak=${memoryPeak}`);
})().catch(error => {
  clearTimeout(deadline);
  for (const session of sessions) session.destroy();
  console.error(error);
  process.exitCode = 1;
});
NODE

# Static-only mode is for hosts without Docker and never claims live acceptance.
node --check "$fixture/probe.cjs"
node "$fixture/probe.cjs" static
if [ "${NGINX_HARDENING_STATIC_ONLY:-}" = 1 ]; then
  echo 'STATIC ONLY: real nginx/Docker acceptance was not run'
  exit 0
fi
command -v docker >/dev/null
docker info >/dev/null
docker run -d --name "$container" --memory 64m --memory-swap 64m --pids-limit 128 \
  -p 127.0.0.1::8443 -p 127.0.0.1::8080 -p 127.0.0.1::8081 \
  -v "$fixture:/fixture:ro" -v "$fixture/nginx.conf:/etc/nginx/nginx.conf:ro" \
  nginx:1.29-alpine >/dev/null
started=1
node "$fixture/probe.cjs" "$container"
