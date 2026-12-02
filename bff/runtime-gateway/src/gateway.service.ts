/**
 * Server-side credential exchange and bounded Atlas transport; no prompt logs.
 * @package @vxture/bff-runtime-gateway
 * @layer Application
 * @category aggregator
 * @author AI-Generated
 * @date 2026-12-01
 */
import { Inject, Injectable } from "@nestjs/common";
import { VxConfigService } from "@vxture/core-config";
import {
  RuntimeError,
  RuntimeGatewayService,
  type RuntimeAtlasResult,
  type RuntimeTurn,
} from "@vxture/service-runtime-gateway";
import type { Pool } from "pg";
import { randomUUID } from "node:crypto";

/**
 * Project context only from the token endpoint's successful server response.
 * This is not a verifier for caller-supplied JWTs: Auth already authenticated
 * and admitted the source session, and Atlas independently verifies this ticket.
 */
function admittedTenant(accessToken: string, productCode: string): string {
  try {
    const parts = accessToken.split(".");
    if (
      parts.length !== 3 ||
      parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))
    )
      throw new Error();
    const claims: unknown = JSON.parse(
      Buffer.from(parts[1]!, "base64url").toString("utf8"),
    );
    if (!claims || typeof claims !== "object" || Array.isArray(claims))
      throw new Error();
    const value = claims as Record<string, unknown>;
    const uuid = (id: unknown): id is string =>
      typeof id === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        id,
      );
    const act = value["act"];
    if (
      value["aud"] !== "atlas" ||
      value["scope"] !== "tool:atlas" ||
      value["mode"] !== "obo" ||
      value["azp"] !== "runtime-gateway" ||
      !act ||
      typeof act !== "object" ||
      Array.isArray(act) ||
      !("sub" in act) ||
      act.sub !== productCode ||
      !uuid(value["tenant_id"]) ||
      value["org_id"] !== value["tenant_id"] ||
      !uuid(value["workspace_id"]) ||
      typeof value["sub"] !== "string" ||
      !value["sub"].startsWith("usr_") ||
      !uuid(value["sub"].slice(4)) ||
      typeof value["client_id"] !== "string" ||
      !value["client_id"] ||
      value["release_channel"] !== "stable" ||
      typeof value["exp"] !== "number" ||
      !Number.isFinite(value["exp"]) ||
      value["exp"] <= Date.now() / 1000
    )
      throw new Error();
    return value["tenant_id"];
  } catch {
    throw new RuntimeError(502, "IDENTITY_INVALID_RESPONSE", true);
  }
}
const trustedBase = (value: string) => {
  const url = new URL(value);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new RuntimeError(503, "GATEWAY_CONFIGURATION_UNAVAILABLE", true);
  return url.origin;
};
async function boundedJson(response: Response, dispatched = false) {
  const reader = response.body?.getReader();
  if (!reader)
    throw new RuntimeError(502, "UPSTREAM_INVALID_RESPONSE", !dispatched);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 2 * 1024 * 1024) {
        await reader.cancel();
        throw new RuntimeError(502, "UPSTREAM_RESPONSE_TOO_LARGE", !dispatched);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof RuntimeError) throw error;
    if (dispatched)
      throw new RuntimeError(504, "UPSTREAM_RESULT_UNKNOWN", false);
    throw new RuntimeError(502, "UPSTREAM_INVALID_RESPONSE", true);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString()) as unknown;
  } catch {
    throw new RuntimeError(502, "UPSTREAM_INVALID_RESPONSE", !dispatched);
  }
}

// ============================================================================
// User session and commercial admission are rechecked in Auth on every turn.
// ============================================================================
@Injectable()
export class GatewayService {
  constructor(
    @Inject("RUNTIME_POOL") private readonly pool: Pool,
    @Inject(VxConfigService) private readonly config: VxConfigService,
  ) {}
  async turn(
    subjectToken: string,
    input: unknown,
    requestId: string = randomUUID(),
  ) {
    if (!this.config.platform.RUNTIME_GATEWAY_ENABLED)
      throw new RuntimeError(503, "GATEWAY_DISABLED", true);
    const domain = new RuntimeGatewayService({
      invoke: (request, chat) =>
        this.invoke(subjectToken, request, chat, requestId),
    });
    return { ...(await domain.turn(input)), requestId };
  }
  private async invoke(
    subjectToken: string,
    request: RuntimeTurn,
    chat: Record<string, unknown>,
    requestId: string,
  ): Promise<RuntimeAtlasResult> {
    const p = this.config.platform;
    if (!p.RUNTIME_GATEWAY_CLIENT_SECRET)
      throw new RuntimeError(503, "GATEWAY_CONFIGURATION_UNAVAILABLE", true);
    const profile = (
      await this.pool.query<{ endpoint_code: string }>(
        `SELECT rg.endpoint_code FROM product.runtime_gateway_profiles rg JOIN product.products p ON p.id=rg.product_id WHERE p.product_code=$1 AND p.status='active' AND p.deleted_at IS NULL AND rg.capability=$2 AND rg.enabled AND rg.release_channel='stable'`,
        [request.productCode, request.capability],
      )
    ).rows[0];
    if (!profile)
      throw new RuntimeError(403, "PRODUCT_CAPABILITY_NOT_ENABLED", false);
    const auth = trustedBase(p.AUTH_BFF_URL),
      atlas = trustedBase(p.ATLAS_API_URL);
    let ticket: Response;
    try {
      ticket = await fetch(`${auth}/oidc/token`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: {
          authorization: `Basic ${Buffer.from(`runtime-gateway:${p.RUNTIME_GATEWAY_CLIENT_SECRET}`).toString("base64")}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          audience: "atlas",
          scope: `runtime:atlas:${request.productCode}:${request.capability}`,
          subject_token: subjectToken,
        }),
      });
    } catch {
      throw new RuntimeError(503, "IDENTITY_UNAVAILABLE", true);
    }
    if (!ticket.ok)
      throw new RuntimeError(
        ticket.status === 401 ? 401 : ticket.status >= 500 ? 503 : 403,
        ticket.status >= 500
          ? "IDENTITY_UNAVAILABLE"
          : "RUNTIME_ADMISSION_DENIED",
        ticket.status >= 500,
      );
    const token = await boundedJson(ticket);
    if (
      !token ||
      typeof token !== "object" ||
      !("access_token" in token) ||
      typeof token.access_token !== "string" ||
      token.access_token.length > 32768
    )
      throw new RuntimeError(502, "IDENTITY_INVALID_RESPONSE", true);
    const tenantId = admittedTenant(token.access_token, request.productCode);
    let response: Response;
    try {
      response = await fetch(`${atlas}/v1/chat`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(120000),
        headers: {
          authorization: `Bearer ${token.access_token}`,
          "content-type": "application/json",
          "x-request-id": requestId,
        },
        body: JSON.stringify({
          ...chat,
          endpointCode: profile.endpoint_code,
          tenantId,
          requestId,
        }),
      });
    } catch {
      throw new RuntimeError(504, "UPSTREAM_RESULT_UNKNOWN", false);
    }
    if (response.status === 402)
      throw new RuntimeError(402, "QUOTA_EXHAUSTED", false, "quota");
    if (response.status === 429)
      throw new RuntimeError(429, "RATE_LIMITED", true);
    if (!response.ok)
      throw new RuntimeError(
        response.status >= 500 ? 502 : response.status === 403 ? 403 : 422,
        "UPSTREAM_REFUSED",
        response.status >= 500,
      );
    return (await boundedJson(response, true)) as RuntimeAtlasResult;
  }
}
