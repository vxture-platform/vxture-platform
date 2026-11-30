/**
 * Real RS256/JWKS and HTTP admission tests; the IdP validation response is a test double.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import "reflect-metadata";
import { createServer, type Server } from "node:http";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { Module, type INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { VxConfigService } from "@vxture/core-config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OperationsUsageRouter } from "./operations-usage.router";
import { S2sTokenVerifier } from "../authn/s2s-token-verifier.service";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
let issuer: string, validation: unknown;
let validationCalls = 0;
@Module({
  controllers: [OperationsUsageRouter],
  providers: [
    S2sTokenVerifier,
    {
      provide: "COMMERCE_PG_POOL",
      useValue: {
        connect: async () => {
          throw new Error("No database in authentication-only test");
        },
      },
    },
    {
      provide: VxConfigService,
      useFactory: () => ({
        auth: { OIDC_ISSUER: issuer },
        platform: { AUTH_BFF_URL: issuer },
      }),
    },
  ],
})
class OperationsHttpTestModule {}

function token(overrides: Record<string, unknown> = {}) {
  const head = Buffer.from(
    JSON.stringify({ alg: "RS256", kid: "operations-test" }),
  ).toString("base64url");
  const body = Buffer.from(
    JSON.stringify({
      iss: issuer,
      aud: "vxture",
      exp: Math.floor(Date.now() / 1000) + 300,
      act: { sub: "atlas" },
      mode: "service",
      scope: "tool:vxture",
      delegated: true,
      ...overrides,
    }),
  ).toString("base64url");
  return `${head}.${body}.${sign("RSA-SHA256", Buffer.from(`${head}.${body}`), privateKey).toString("base64url")}`;
}

// ============================================================================
// These tests establish the reporter boundary, not end-to-end execution proof.
// ============================================================================
describe("operations reporter HTTP boundary", () => {
  let server: Server, app: INestApplication, base: string;
  beforeAll(async () => {
    server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/oidc/jwks") {
        res.end(
          JSON.stringify({
            keys: [
              {
                ...publicKey.export({ format: "jwk" }),
                kid: "operations-test",
                alg: "RS256",
                use: "sig",
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/oidc/operations/executions/validate") {
        validationCalls++;
        res.end(JSON.stringify(validation));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing listener");
    issuer = `http://127.0.0.1:${address.port}`;
    app = await NestFactory.create(OperationsHttpTestModule, { logger: false });
    await app.listen(0, "127.0.0.1");
    base = await app.getUrl();
  });
  afterAll(async () => {
    await app?.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const begin = (
    bearer: string,
    body: unknown = { execution_token: "execution-test", call_id: "call" },
  ) =>
    fetch(`${base}/usage/operations/begin`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: JSON.stringify(body),
    });
  it("rejects shared secrets and missing bearer credentials", async () => {
    expect(
      (
        await fetch(`${base}/usage/operations/${randomUUID()}`, {
          headers: { "x-vxture-internal-auth": "legacy" },
        })
      ).status,
    ).toBe(401);
  });
  it("rejects product, management, tenant, wrong audience, expired and future credentials before IdP validation", async () => {
    const before = validationCalls;
    for (const claims of [
      { act: { sub: "karda" } },
      { scope: "mgmt:vxture" },
      { workspace_id: randomUUID() },
      { aud: ["vxture"] },
      { exp: Math.floor(Date.now() / 1000) - 1 },
      { exp: null },
      { nbf: Math.floor(Date.now() / 1000) + 300 },
      { delegated: false },
      { sub: "opr_person" },
    ]) {
      expect((await begin(token(claims))).status).toBe(403);
    }
    expect(validationCalls).toBe(before);
  });
  it("rejects invalid signatures without invoking the IdP", async () => {
    const before = validationCalls;
    const parts = token().split(".");
    parts[1] = Buffer.from(JSON.stringify({ act: { sub: "runos" } })).toString(
      "base64url",
    );
    expect((await begin(parts.join("."))).status).toBe(401);
    expect(validationCalls).toBe(before);
  });
  it("fails closed on malformed IdP identity rather than entering the metering transaction", async () => {
    validation = {
      id: randomUUID(),
      subjectId: randomUUID(),
      productId: randomUUID(),
      callId: "call",
    };
    const response = await begin(token());
    expect(response.status).toBe(503);
    expect(((await response.json()) as { code: string }).code).toBe(
      "OPS_UNAVAILABLE",
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
  it("refuses caller correlation substitution after trusted identity validation", async () => {
    validation = {
      id: randomUUID(),
      subjectId: randomUUID(),
      productId: randomUUID(),
      authzRef: randomUUID(),
      clientId: "karda-ops",
      productCode: "karda",
      audience: "atlas",
      environment: "stable",
      callId: "original",
    };
    const response = await begin(token());
    expect(response.status).toBe(403);
    expect(((await response.json()) as { code: string }).code).toBe(
      "OPS_POLICY_DENIED",
    );
  });
  it("rejects query-string tokens and unknown dispatch body fields", async () => {
    expect(
      (
        await fetch(
          `${base}/usage/operations/${randomUUID()}?execution_token=secret`,
          { headers: { authorization: `Bearer ${token()}` } },
        )
      ).status,
    ).toBe(400);
    const response = await fetch(
      `${base}/usage/operations/${randomUUID()}/dispatch`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          execution_token: "token",
          workspace_id: randomUUID(),
        }),
      },
    );
    expect(response.status).toBe(400);
  });
});
