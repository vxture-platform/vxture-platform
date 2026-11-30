/**
 * Browser transport checks for inventory identity, precision and failure states.
 * @package @vxture/opera
 * @layer Presentation
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { operationsCostApi } from "./operations-cost.api";
import { OperaApiError } from "@/lib/api";

const product = "25a51166-5d04-4011-ab91-7d7749464de4";
afterEach(() => vi.unstubAllGlobals());

describe("operations inventory transport", () => {
  it("keeps template preview separate from the explicit CAS-protected batch save", async () => {
    const fetch = vi
      .fn()
      .mockImplementation(
        async () => new Response(JSON.stringify({ entries: [], items: [] })),
      );
    vi.stubGlobal("fetch", fetch);
    const body = {
      reason: "Reviewed",
      entries: [
        {
          metric: "storage.bytes",
          revision: "0",
          limit: "9223372036854775807",
          period: "none" as const,
          effective_from: "immediate",
        },
      ],
    };
    await operationsCostApi.previewQuotaBatch(product, "beta", body);
    expect(fetch).toHaveBeenLastCalledWith(
      `/api/products/${product}/operations/environments/beta/quota-batch/preview`,
      expect.objectContaining({ method: "POST", body: JSON.stringify(body) }),
    );
    const headers = {
      "If-Match": '"1"',
      "Idempotency-Key": "reviewed-template",
    };
    await operationsCostApi.putQuotaBatch(product, "beta", body, headers);
    expect(fetch).toHaveBeenLastCalledWith(
      `/api/products/${product}/operations/environments/beta/quota-batch`,
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify(body),
        headers: { ...headers, "content-type": "application/json" },
      }),
    );
  });
  it.each([null, "0", "9223372036854775807"])(
    "preserves exact inventory %s",
    async (value) => {
      const fetch = vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ items: [{ value }] })),
        );
      vi.stubGlobal("fetch", fetch);
      const result = await operationsCostApi.gauges(product, "beta");
      expect(result.items[0]?.value).toBe(value);
      expect(fetch).toHaveBeenCalledWith(
        `/api/products/${product}/operations/environments/beta/gauges`,
        expect.objectContaining({ credentials: "include", cache: "no-store" }),
      );
    },
  );

  it("writes maintenance independently from execution with CAS and replay headers", async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          enabled: true,
          revision: "3",
          metrics: ["storage.bytes"],
        }),
      ),
    );
    vi.stubGlobal("fetch", fetch);
    const body = {
      enabled: true,
      metrics: ["storage.bytes"] as ["storage.bytes"],
    };
    const headers = { "If-Match": '"2"', "Idempotency-Key": "same-command" };
    await operationsCostApi.putMeteringProfile(
      product,
      "stable",
      body,
      headers,
    );
    expect(fetch).toHaveBeenCalledWith(
      `/api/products/${product}/operations/environments/stable/metering-profile`,
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify(body),
        headers: { ...headers, "content-type": "application/json" },
      }),
    );
  });

  it.each([
    [403, "AUTH_STEP_UP_REQUIRED"],
    [409, "REVISION_CONFLICT"],
    [500, "INTERNAL_ERROR"],
  ])(
    "preserves %s / %s rather than inventing an empty snapshot",
    async (status, code) => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            new Response(JSON.stringify({ code }), { status: Number(status) }),
          ),
      );
      await expect(
        operationsCostApi.meteringProfile(product, "stable"),
      ).rejects.toMatchObject({ status, code });
    },
  );

  it("rejects network failure instead of presenting zero usage", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    await expect(
      operationsCostApi.gauges(product, "stable"),
    ).rejects.toBeInstanceOf(OperaApiError);
  });
});
