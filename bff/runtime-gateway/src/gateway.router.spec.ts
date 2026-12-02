/**
 * Gateway error semantics separate quota pause, rate limits and unknown outcomes.
 * @package @vxture/bff-runtime-gateway
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { it, expect, vi } from "vitest";
import { RuntimeError } from "@vxture/service-runtime-gateway";
import type { GatewayService } from "./gateway.service";
import type { RuntimeRequest } from "./runtime-session.guard";
import { GatewayRouter } from "./gateway.router";
for (const error of [
  new RuntimeError(402, "QUOTA_EXHAUSTED", false, "quota"),
  new RuntimeError(429, "RATE_LIMITED", true),
  new RuntimeError(504, "UPSTREAM_RESULT_UNKNOWN", false),
])
  it(`preserves ${error.code} action semantics`, async () => {
    const router = new GatewayRouter({
      turn: vi.fn().mockRejectedValue(error),
    } as unknown as GatewayService);
    try {
      await router.turn(
        { runtimeSubjectToken: "server-only" } as RuntimeRequest,
        {},
      );
      throw new Error("expected refusal");
    } catch (e) {
      expect(e).toMatchObject({ status: error.status });
      const response = (
        e as { getResponse: () => Record<string, unknown> }
      ).getResponse();
      expect(response["retryable"]).toBe(error.retryable);
      expect(response["requestId"]).toMatch(/^[0-9a-f-]{36}$/);
      if (error.status === 402) expect(response["resumeHint"]).toBe("quota");
      if (error.status === 429) expect(response["retryAfter"]).toBe(30);
    }
  });

// ============================================================================
// Real HTTP ingress: server-held session proof and response privacy.
// ============================================================================
it("HTTP keeps session credentials server-side and enforces the rpsid guard", async () => {
  const { Module } = await import("@nestjs/common");
  const { NestFactory } = await import("@nestjs/core");
  const { VxConfigService } = await import("@vxture/core-config");
  const { RuntimeSessionGuard } = await import("./runtime-session.guard");
  const { GatewayService } = await import("./gateway.service");
  const desktopToken = `header.${Buffer.from(JSON.stringify({ aud: "ruyin-desktop", sid: "central", active_org: "org", active_workspace: "workspace" })).toString("base64url")}.signature`;
  const turn = vi
      .fn()
      .mockImplementation(
        async (_subject: string, _input: unknown, requestId: string) => ({
          kind: "content",
          content: "done",
          requestId,
        }),
      ),
    get = vi
      .fn()
      .mockImplementation(async (key: string) =>
        key.includes(":sess:")
          ? JSON.stringify({
              sid: "central",
              accessToken: desktopToken,
              desktopScope: { tenantId: "org", workspaceId: "workspace" },
            })
          : null,
      );
  @Module({
    controllers: [GatewayRouter],
    providers: [
      RuntimeSessionGuard,
      { provide: GatewayService, useValue: { turn } },
      { provide: "RUNTIME_REDIS", useValue: { get } },
      {
        provide: VxConfigService,
        useValue: {
          platform: { RUNTIME_GATEWAY_ENABLED: true },
          redis: { REDIS_KEY_PREFIX: "fixture:" },
        },
      },
    ],
  })
  class FixtureModule {}
  const app = await NestFactory.create(FixtureModule, { logger: false });
  try {
    await app.listen(0, "127.0.0.1");
    const base = await app.getUrl();
    const send = (headers: Record<string, string>) =>
      fetch(base + "/gateway/v1/turn", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: "{}",
      });
    expect((await send({})).status).toBe(401);
    expect(turn).not.toHaveBeenCalled();
    const result = await send({
      "x-vxture-session": "fixture-session-1234567890",
    });
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    const requestId = result.headers.get("x-request-id");
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await result.json()).toEqual({
      kind: "content",
      content: "done",
      requestId,
    });
    expect(turn).toHaveBeenCalledWith(desktopToken, {}, requestId);
    turn.mockRejectedValueOnce(
      new RuntimeError(504, "UPSTREAM_RESULT_UNKNOWN", false),
    );
    const unknown = await send({
      "x-vxture-session": "fixture-session-1234567890",
      "x-request-id": "caller-cannot-set-this",
    });
    expect(unknown.status).toBe(504);
    const failure = (await unknown.json()) as {
      requestId: string;
      retryable: boolean;
    };
    expect(failure.requestId).toBe(unknown.headers.get("x-request-id"));
    expect(failure.requestId).not.toBe(requestId);
    expect(failure.requestId).not.toBe("caller-cannot-set-this");
    expect(failure.retryable).toBe(false);
    expect(
      (
        await send({
          authorization: "Bearer caller-token",
          "x-vxture-session": "fixture-session-1234567890",
        })
      ).status,
    ).toBe(401);
  } finally {
    await app.close();
  }
}, 60000);

it("unexpected errors retain correlation without exposing private error text", async () => {
  const router = new GatewayRouter({
    turn: vi
      .fn()
      .mockRejectedValue(new Error("secret-bearing upstream details")),
  } as unknown as GatewayService);
  try {
    await router.turn(
      { runtimeSubjectToken: "server-only" } as RuntimeRequest,
      {},
    );
    throw new Error("expected refusal");
  } catch (error) {
    const payload = (
      error as { getResponse: () => Record<string, unknown> }
    ).getResponse();
    expect(payload).toMatchObject({
      code: "GATEWAY_UNAVAILABLE",
      retryable: false,
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(JSON.stringify(payload)).not.toContain("secret-bearing");
  }
});
