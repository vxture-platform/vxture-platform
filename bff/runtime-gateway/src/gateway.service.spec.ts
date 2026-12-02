/**
 * Transport enrollment, no token export and upstream error classification tests.
 * @package @vxture/bff-runtime-gateway
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { afterEach, it, expect, vi } from "vitest";
import type { Pool } from "pg";
import type { VxConfigService } from "@vxture/core-config";
import { GatewayService } from "./gateway.service";
import { createSign, generateKeyPairSync, createVerify } from "node:crypto";
import { createServer, type Server } from "node:http";
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const tenant = "12345678-1234-4234-8234-123456789abc";
function accessTicket(over: Record<string, unknown> = {}) {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = {
    aud: "atlas",
    scope: "tool:atlas",
    mode: "obo",
    azp: "runtime-gateway",
    act: { sub: "bidproposal" },
    tenant_id: tenant,
    org_id: tenant,
    workspace_id: "22345678-1234-4234-8234-123456789abc",
    sub: "usr_32345678-1234-4234-8234-123456789abc",
    client_id: "bidproposal-client",
    release_channel: "stable",
    exp: Math.floor(Date.now() / 1000) + 60,
    ...over,
  };
  const signing = encode({ alg: "RS256", typ: "JWT" }) + "." + encode(body);
  return (
    signing +
    "." +
    createSign("RSA-SHA256")
      .update(signing)
      .sign(rsa.privateKey)
      .toString("base64url")
  );
}
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const input = {
  taskId: "tsk_1",
  projectId: "prj_1",
  productCode: "bidproposal",
  capability: "draft",
  objective: "Write",
  constraints: [],
  context: [],
  messages: [],
  tools: [],
};
function fixture() {
  const query = vi
    .fn()
    .mockResolvedValue({ rows: [{ endpoint_code: "chat/registered" }] });
  return {
    query,
    service: new GatewayService(
      { query } as unknown as Pool,
      {
        platform: {
          RUNTIME_GATEWAY_ENABLED: true,
          RUNTIME_GATEWAY_CLIENT_SECRET: "fixture-secret",
          AUTH_BFF_URL: "https://auth.test",
          ATLAS_API_URL: "https://atlas.test",
        },
      } as VxConfigService,
    ),
  };
}
afterEach(() => vi.unstubAllGlobals());
// ============================================================================
// Behavioral verification
// ============================================================================

it("uses fixed registered target and explicit platform grant without exporting tokens", async () => {
  const f = fixture(),
    fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ access_token: accessTicket() }))
      .mockResolvedValueOnce(Response.json({ message: { content: "done" } }));
  vi.stubGlobal("fetch", fetcher);
  const result = await f.service.turn("console-server-token", input);
  expect(result).toEqual({
    kind: "content",
    content: "done",
    requestId: expect.stringMatching(uuidPattern),
  });
  expect(fetcher.mock.calls[0]![0]).toBe("https://auth.test/oidc/token");
  expect(String(fetcher.mock.calls[0]![1].body)).toContain(
    "runtime%3Aatlas%3Abidproposal%3Adraft",
  );
  expect(JSON.parse(fetcher.mock.calls[1]![1].body).endpointCode).toBe(
    "chat/registered",
  );
  expect(JSON.stringify(result)).not.toContain("ticket");
});
for (const [status, code, retryable] of [
  [402, "QUOTA_EXHAUSTED", false],
  [429, "RATE_LIMITED", true],
  [503, "UPSTREAM_REFUSED", true],
] as const)
  it(`maps Atlas ${status}`, async () => {
    const f = fixture();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ access_token: accessTicket() }))
        .mockResolvedValueOnce(new Response(null, { status })),
    );
    await expect(
      f.service.turn("console-server-token", input),
    ).rejects.toMatchObject({ code, retryable });
  });
it("missing enrollment never contacts identity or provider", async () => {
  const f = fixture();
  f.query.mockResolvedValue({ rows: [] });
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  await expect(f.service.turn("server-token", input)).rejects.toMatchObject({
    status: 403,
  });
  expect(fetcher).not.toHaveBeenCalled();
});
it("timeout after provider dispatch is unknown and not blindly retryable", async () => {
  const f = fixture();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ access_token: accessTicket() }))
      .mockRejectedValueOnce(new Error("timeout")),
  );
  await expect(f.service.turn("server-token", input)).rejects.toMatchObject({
    code: "UPSTREAM_RESULT_UNKNOWN",
    retryable: false,
  });
});

// ============================================================================
// The live Atlas contract requires body tenantId before routing or inference.
// ============================================================================
it("projects admitted tenant and a distinct per-call id while retaining the task correlation", async () => {
  const f = fixture(),
    fetcher = vi
      .fn()
      .mockImplementation(async (url: string) =>
        url.includes("/oidc/token")
          ? Response.json({ access_token: accessTicket() })
          : Response.json({ message: { content: "done" } }),
      );
  vi.stubGlobal("fetch", fetcher);
  const a = await f.service.turn("server-token", input),
    b = await f.service.turn("server-token", input);
  const first = JSON.parse(fetcher.mock.calls[1]![1].body),
    second = JSON.parse(fetcher.mock.calls[3]![1].body);
  expect(first.tenantId).toBe(tenant);
  expect(first.requestId).toBe(a.requestId);
  expect(second.requestId).toBe(b.requestId);
  expect(a.requestId).not.toBe(b.requestId);
  expect(first.taskId).toBe(input.taskId);
  expect(second.taskId).toBe(input.taskId);
  expect(fetcher.mock.calls[1]![1].headers["x-request-id"]).toBe(a.requestId);
});
for (const patch of [
  { tenant_id: undefined },
  { tenant_id: "bad" },
  { org_id: "different" },
  { workspace_id: undefined },
  { sub: "opr_123" },
  { aud: "runos" },
  { scope: "mgmt:atlas" },
  { mode: "service" },
  { azp: "other" },
  { act: { sub: "other-product" } },
  { release_channel: "beta" },
  { client_id: "" },
  { exp: 0 },
]) {
  it("rejects malformed or mismatched Auth ticket context before Atlas dispatch", async () => {
    const f = fixture(),
      fetcher = vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ access_token: accessTicket(patch) }),
        );
    vi.stubGlobal("fetch", fetcher);
    await expect(f.service.turn("server-token", input)).rejects.toMatchObject({
      code: "IDENTITY_INVALID_RESPONSE",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
}
it("rejects desktop tenant/request overrides instead of using them as admission facts", async () => {
  const f = fixture(),
    fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  for (const patch of [
    { tenantId: tenant },
    { requestId: "caller-id" },
    { workspaceId: tenant },
  ])
    await expect(
      f.service.turn("server-token", { ...input, ...patch }),
    ).rejects.toMatchObject({ code: "INVALID_TURN" });
  expect(fetcher).not.toHaveBeenCalled();
});
it("HTTP admission ticket supplies the tenant required by Atlas and carries the same call id", async () => {
  const listen = async (server: Server) => {
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing test listener");
    return "http://127.0.0.1:" + address.port;
  };
  let seen: Record<string, unknown> | undefined;
  const auth = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const params = new URLSearchParams(body);
    if (
      req.url !== "/oidc/token" ||
      params.get("scope") !== "runtime:atlas:bidproposal:draft" ||
      params.get("subject_token") !== "server-held-fixture"
    ) {
      res.writeHead(403).end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ access_token: accessTicket() }));
  });
  const atlas = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += String(chunk);
    const body = JSON.parse(text) as Record<string, unknown>,
      token = req.headers.authorization?.slice(7) ?? "",
      parts = token.split(".");
    const valid =
      parts.length === 3 &&
      createVerify("RSA-SHA256")
        .update(parts[0] + "." + parts[1])
        .verify(rsa.publicKey, Buffer.from(parts[2]!, "base64url"));
    if (!valid) {
      res.writeHead(401).end();
      return;
    }
    if (
      typeof body["tenantId"] !== "string" ||
      !uuidPattern.test(body["tenantId"])
    ) {
      res
        .writeHead(400, { "content-type": "application/json" })
        .end(JSON.stringify({ code: "TENANT_ID_REQUIRED" }));
      return;
    }
    const claims = JSON.parse(
      Buffer.from(parts[1]!, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    if (body["tenantId"] !== claims["tenant_id"]) {
      res.writeHead(403).end();
      return;
    }
    seen = body;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ message: { content: "accepted" } }));
  });
  try {
    const authBase = await listen(auth),
      atlasBase = await listen(atlas);
    const service = new GatewayService(
      {
        query: vi
          .fn()
          .mockResolvedValue({ rows: [{ endpoint_code: "chat/registered" }] }),
      } as unknown as Pool,
      {
        platform: {
          RUNTIME_GATEWAY_ENABLED: true,
          RUNTIME_GATEWAY_CLIENT_SECRET: "fixture-secret",
          AUTH_BFF_URL: authBase,
          ATLAS_API_URL: atlasBase,
        },
      } as VxConfigService,
    );
    const result = await service.turn("server-held-fixture", input);
    expect(result).toMatchObject({ kind: "content", content: "accepted" });
    expect(seen).toMatchObject({
      tenantId: tenant,
      requestId: result.requestId,
      taskId: input.taskId,
      endpointCode: "chat/registered",
    });
  } finally {
    await Promise.all(
      [auth, atlas].map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
    );
  }
}, 60000);

it("connection loss while reading a dispatched response remains unknown and cannot auto-replay", async () => {
  const f = fixture();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error("connection lost after response headers"));
    },
  });
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ access_token: accessTicket() }))
      .mockResolvedValueOnce(new Response(body)),
  );
  await expect(f.service.turn("server-token", input)).rejects.toMatchObject({
    status: 504,
    code: "UPSTREAM_RESULT_UNKNOWN",
    retryable: false,
  });
});
it("a complete but malformed provider reply does not invite another billable call", async () => {
  const f = fixture();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ access_token: accessTicket() }))
      .mockResolvedValueOnce(new Response("not-json")),
  );
  await expect(f.service.turn("server-token", input)).rejects.toMatchObject({
    status: 502,
    code: "UPSTREAM_INVALID_RESPONSE",
    retryable: false,
  });
});
