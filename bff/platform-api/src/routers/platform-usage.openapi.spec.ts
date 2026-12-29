/**
 * Check the generated OpenAPI document against the mounted C3 route.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-29
 */
import "reflect-metadata";
import {
  ConflictException,
  Module,
  type INestApplication,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { OpenAPIObject } from "@nestjs/swagger";
// ⚠️ 跨层引用 — Use the same OpenAPI setup and config token as the application.
import { VxConfigService } from "@vxture/core-config";
import { setupOpenApi } from "@vxture/core-config/openapi";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { S2sTokenVerifier } from "../authn/s2s-token-verifier.service";
import { AllExceptionsFilter } from "../filters/all-exceptions.filter";
import { CapabilityUsageService } from "../platform/capability-usage.service";
import { LegacyAuthUsageService } from "../platform/legacy-auth-usage.service";
import { PlatformUsageService } from "../platform/platform-usage.service";
import {
  TokenUsageService,
  type TokenUsageResult,
} from "../platform/token-usage.service";
import { PlatformUsageRouter } from "./platform-usage.router";

// ============================================================================
// HTTP fixture with deterministic domain results
// ============================================================================

const workspaceId = "11111111-1111-4111-8111-111111111111";
const usageEventId = "22222222-2222-4222-8222-222222222222";
const tokenEventId = "33333333-3333-4333-8333-333333333333";
const capabilityEventId = "44444444-4444-4444-8444-444444444444";
const sourceEventId = "55555555-5555-4555-8555-555555555555";
const scope = { workspace_id: workspaceId, product: "karda" };
const amount = {
  ...scope,
  metric: "doc.words",
  amount: "1",
  idempotency_key: "order-1",
};
const token = {
  ...scope,
  request_id: "request-1",
  attempt_index: 0,
  occurred_at: "2026-01-01T00:00:00Z",
  tokens: { input: 1, output: 0, cache_write: 0, cache_read: 0 },
};
const capability = {
  ...scope,
  capability_usage: {
    event_id: sourceEventId,
    call_id: "runos-call-1",
    capability_id: "fixture",
    metric: "runos.call",
    amount: "1",
    unit: "call",
    occurred_at: token.occurred_at,
  },
};

const capabilityReceipt = {
  recorded: true,
  source_event_id: sourceEventId,
  capability_event_id: capabilityEventId,
  replayed: false,
  settlement: "not_configured",
};
const pendingToken: TokenUsageResult = {
  tokenEventId,
  creditsMicro: 1000000n,
  creditSkipReason: null,
  wholeDue: 1n,
  usageEventId: null,
  consume: null,
  replayed: false,
  settleFailed: true,
};
const tokenIngest = vi.fn(async () => pendingToken);
const capabilityIngest = vi.fn(async () => capabilityReceipt);

@Module({
  controllers: [PlatformUsageRouter],
  providers: [
    { provide: VxConfigService, useValue: { auth: {} } },
    {
      provide: S2sTokenVerifier,
      useValue: {
        verify: async (caller: string) => ({
          aud: "vxture",
          act: { sub: caller },
          scope: "tool:vxture",
          mode: "service",
          ...(caller === "karda"
            ? { workspace_id: workspaceId }
            : { delegated: true }),
        }),
      },
    },
    { provide: LegacyAuthUsageService, useValue: { record: vi.fn() } },
    { provide: TokenUsageService, useValue: { ingest: tokenIngest } },
    { provide: CapabilityUsageService, useValue: { ingest: capabilityIngest } },
    {
      provide: PlatformUsageService,
      useValue: {
        resolveProductId: async () => "karda-product",
        isGaugeMetric: async () => false,
        readPools: async () => [],
        noteQuotaExhausted: vi.fn(),
        consume: async ({ intent }: { intent?: string }) =>
          intent === "reserve"
            ? { status: "denied", consumed: "0", perPool: [], replayed: false }
            : {
                status: "ok",
                consumed: "1",
                perPool: [],
                eventId: usageEventId,
                replayed: false,
              },
      },
    },
  ],
})
class UsageContractTestModule {}

// ============================================================================
// Published shapes and live response examples
// ============================================================================

describe("C3 consume OpenAPI", () => {
  let app: INestApplication;
  let base: string;

  beforeAll(async () => {
    app = await NestFactory.create(UsageContractTestModule, { logger: false });
    app.useGlobalFilters(new AllExceptionsFilter());
    setupOpenApi(app, {
      title: "Platform API",
      description: "C3 contract fixture",
      version: "0.1.0",
      serveSpec: true,
    });
    await app.listen(0, "127.0.0.1");
    base = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
  });

  const consume = (caller: string, payload: object) =>
    fetch(`${base}/usage/consume`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${caller}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });

  it("serves three request and success families and both conflicts", async () => {
    const response = await fetch(`${base}/openapi.json`);
    expect(response.status).toBe(200);
    const document = (await response.json()) as OpenAPIObject;
    const operation = document.paths["/usage/consume"]?.post;
    expect(operation).toMatchObject({
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              oneOf: [
                {
                  title: "CommercialUsageRequest",
                  required: Object.keys(amount),
                },
                {
                  title: "AtlasTokenUsageRequest",
                  required: [
                    "workspace_id",
                    "product",
                    "request_id",
                    "occurred_at",
                    "tokens",
                  ],
                  properties: {
                    tokens: { required: Object.keys(token.tokens) },
                  },
                },
                {
                  title: "RunosCapabilityUsageRequest",
                  additionalProperties: false,
                  properties: {
                    capability_usage: {
                      required: Object.keys(capability.capability_usage),
                    },
                  },
                },
              ],
            },
          },
        },
      },
      responses: {
        "200": {
          content: {
            "application/json": {
              schema: {
                oneOf: [
                  { title: "CommercialUsageReceipt" },
                  {
                    title: "AtlasTokenUsageReceipt",
                    required: [
                      "gated",
                      "consumed",
                      "remaining_total",
                      "per_pool_breakdown",
                    ],
                    properties: {
                      token_event_id: { format: "uuid" },
                      credits_deducted: { type: "integer" },
                    },
                  },
                  {
                    title: "RunosCapabilityUsageReceipt",
                    required: Object.keys(capabilityReceipt),
                  },
                ],
              },
            },
          },
        },
        "409": {
          content: {
            "application/json": {
              schema: {
                oneOf: [
                  { title: "CommercialReserveDenied", not: expect.any(Object) },
                  { title: "CapabilityUsageIdempotencyConflict" },
                ],
              },
            },
          },
        },
      },
    });
  });

  it("returns an ordinary usage receipt and a distinct reserve denial", async () => {
    const report = await consume("karda", amount);
    expect(report.status).toBe(200);
    await expect(report.json()).resolves.toEqual({
      gated: false,
      consumed: 1,
      remaining_total: 0,
      per_pool_breakdown: [],
      event_id: usageEventId,
    });
    const reserve = await consume("karda", { ...amount, intent: "reserve" });
    expect(reserve.status).toBe(409);
    await expect(reserve.json()).resolves.toEqual({
      gated: true,
      consumed: 0,
      remaining_total: 0,
      per_pool_breakdown: [],
      enforcement: "hard",
      reason: "quota_exhausted",
    });
  });

  it("keeps the original Token ID as pending usage settles", async () => {
    const response = await consume("atlas", token);
    expect(response.status).toBe(200);
    const receipt: unknown = await response.json();
    expect(receipt).toMatchObject({ token_event_id: tokenEventId });
    expect(receipt).not.toHaveProperty("event_id");
    expect(receipt).not.toHaveProperty("credits_deducted");

    tokenIngest.mockResolvedValueOnce({
      ...pendingToken,
      usageEventId,
      previousConsume: {
        consumed: "1",
        perPool: [{ poolId: "pool-1", took: "1" }],
      },
      replayed: true,
      settleFailed: false,
    });
    const replay = await consume("atlas", token);
    expect(replay.status).toBe(200);
    await expect(replay.json()).resolves.toMatchObject({
      token_event_id: tokenEventId,
      event_id: usageEventId,
      credits_deducted: 1,
      replayed: true,
    });
  });

  it("keeps a Runos persistence receipt and conflicting replay distinct", async () => {
    const response = await consume("runos", capability);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(capabilityReceipt);

    capabilityIngest.mockRejectedValueOnce(
      new ConflictException("capability_usage_idempotency_conflict"),
    );
    const conflict = await consume("runos", capability);
    expect(conflict.status).toBe(409);
    await expect(conflict.json()).resolves.toMatchObject({
      message: "capability_usage_idempotency_conflict",
    });
  });
});
