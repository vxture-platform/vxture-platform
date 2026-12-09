/**
 * Confirm existing product webhook delivery and durable-save acknowledgement.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-09
 */
import { expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { deriveSecretKey, encryptSecret } from "@vxture/core-utils";
import { verifyWebhook } from "@vxture/service-provisioning";
import type { OfficeSaveDelivery, OfficeSession } from "@vxture/service-office";
import { officeSaveDelivery } from "./office-save-delivery";

const session: OfficeSession = {
  id: "session",
  productId: "original-product-uuid",
  caller: {
    userId: "user",
    tenantId: "tenant",
    workspaceId: "workspace",
    productCode: "jadera",
    clientId: "jadera",
    releaseChannel: "stable",
  },
  resourceId: "file",
  version: "1",
  documentKey: "key",
  mode: "edit",
  saveCallbackUrl:
    "https://jadera.fixture.invalid/api/office/save?ticket=opaque",
  callbackEvents: [],
};
const event: OfficeSaveDelivery = {
  type: "office.document.save",
  id: "event",
  sessionId: "session",
  documentKey: "key",
  resourceId: "file",
  version: "1",
  status: 2,
  saveUrl: "https://office.fixture.invalid/cache/file.docx",
  workspace_id: "workspace",
  tenant_id: "tenant",
  product: "jadera",
  release_channel: "stable",
  occurred_at: 1000,
  forcesavetype: null,
  lastsave: null,
};
const secret = "existing-product-webhook-secret";
function fixture(body: unknown) {
  const query = vi.fn().mockResolvedValue({
    rows: [
      {
        webhook_secret_enc: null,
        webhook_secret_ref: "EXISTING_PRODUCT_SECRET",
      },
    ],
  });
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));
  const env = { EXISTING_PRODUCT_SECRET: secret };
  return {
    query,
    fetcher,
    env,
    transport: officeSaveDelivery({ query } as unknown as Pool, {
      fetch: fetcher,
      env,
      now: () => 1000000,
    }),
  };
}
it("reuses the product signature and accepts only its explicit durable save receipt", async () => {
  const f = fixture({
    saved: true,
    eventId: "event",
    resourceId: "file",
    version: 2,
  });
  await f.transport.deliver(session, event);
  expect(f.query).toHaveBeenCalledWith(
    expect.stringContaining("WHERE p.id=$1"),
    ["original-product-uuid"],
  );
  const call = f.fetcher.mock.calls[0]!,
    init = call[1]!;
  const headers = init.headers as Record<string, string>;
  expect(
    verifyWebhook(
      secret,
      String(init.body),
      headers["x-vxture-signature"]!,
      1000,
    ),
  ).toBe(true);
  expect(init.redirect).toBe("error");
  expect(headers).not.toHaveProperty("authorization");
});
it("rejects generic success, mismatched receipts, oversized acknowledgements and redirection", async () => {
  for (const body of [
    { error: 0 },
    { saved: true, eventId: "other", resourceId: "file", version: 2 },
    { saved: false, eventId: "event" },
  ]) {
    await expect(
      fixture(body).transport.deliver(session, event),
    ).rejects.toMatchObject({ code: "office_product_save_unconfirmed" });
  }
  const f = fixture({});
  f.fetcher.mockResolvedValueOnce(new Response("x".repeat(9000)));
  await expect(f.transport.deliver(session, event)).rejects.toThrow();
  for (const saveCallbackUrl of [
    "http://jadera.fixture.invalid/save",
    "https://127.0.0.1/save",
    "https://jadera.fixture.invalid/save#fragment",
    "https://user:password@jadera.fixture.invalid/save",
  ]) {
    const invalid = fixture({
      saved: true,
      eventId: "event",
      resourceId: "file",
      version: 2,
    });
    await expect(
      invalid.transport.deliver({ ...session, saveCallbackUrl }, event),
    ).rejects.toThrow();
    expect(invalid.fetcher).not.toHaveBeenCalled();
  }
});
it("does not fall back to an old secret when an existing encrypted secret cannot be opened", async () => {
  const f = fixture({
    saved: true,
    eventId: "event",
    resourceId: "file",
    version: 2,
  });
  f.query.mockResolvedValue({
    rows: [
      {
        webhook_secret_enc: encryptSecret(
          secret,
          deriveSecretKey("correct-master"),
        ),
        webhook_secret_ref: "EXISTING_PRODUCT_SECRET",
      },
    ],
  });
  await expect(f.transport.deliver(session, event)).rejects.toThrow();
  expect(f.fetcher).not.toHaveBeenCalled();
});
it.each(["beta", "canary"] as const)(
  "delivers to the immutable %s callback with the original product UUID secret",
  async (releaseChannel) => {
    const f = fixture({
      saved: true,
      eventId: "event",
      resourceId: "file",
      version: "next-2",
    });
    const saveCallbackUrl = `https://${releaseChannel}.fixture.invalid/api/office/save?ticket=opaque`;
    await f.transport.deliver(
      {
        ...session,
        caller: {
          ...session.caller,
          clientId: `jadera-${releaseChannel}`,
          releaseChannel,
        },
        saveCallbackUrl,
      },
      { ...event, release_channel: releaseChannel },
    );
    expect(String(f.fetcher.mock.calls[0]?.[0])).toBe(saveCallbackUrl);
    expect(f.query).toHaveBeenCalledWith(
      expect.stringContaining("WHERE p.id=$1"),
      [session.productId],
    );
    expect(String(f.query.mock.calls[0]?.[0])).not.toContain("edge_domain");
  },
);
it.each([
  0,
  -1,
  1.5,
  Number.MAX_SAFE_INTEGER + 1,
  "",
  " ",
  "x".repeat(129),
  "line\nbreak",
])("rejects malformed acknowledged resource version %j", async (version) => {
  await expect(
    fixture({
      saved: true,
      eventId: "event",
      resourceId: "file",
      version,
    }).transport.deliver(session, event),
  ).rejects.toMatchObject({ code: "office_product_save_unconfirmed" });
});
it("rejects a numeric Infinity acknowledgement and observes the callback cancellation signal", async () => {
  const f = fixture({});
  f.fetcher.mockResolvedValueOnce(
    new Response(
      '{"saved":true,"eventId":"event","resourceId":"file","version":1e999}',
    ),
  );
  await expect(f.transport.deliver(session, event)).rejects.toMatchObject({
    code: "office_product_save_unconfirmed",
  });
  const controller = new AbortController();
  controller.abort();
  const cancelled = fixture({
    saved: true,
    eventId: "event",
    resourceId: "file",
    version: 2,
  });
  await expect(
    cancelled.transport.deliver(session, event, controller.signal),
  ).rejects.toThrow();
  expect(cancelled.fetcher).not.toHaveBeenCalled();
});
it("does not dispatch after a credential lookup resolves beyond the callback deadline", async () => {
  const f = fixture({
    saved: true,
    eventId: "event",
    resourceId: "file",
    version: 2,
  });
  let releaseQuery!: (value: {
    rows: { webhook_secret_enc: null; webhook_secret_ref: string }[];
  }) => void;
  f.query.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        releaseQuery = resolve;
      }),
  );
  const controller = new AbortController();
  const pending = f.transport.deliver(session, event, controller.signal);
  const rejected = expect(pending).rejects.toThrow();
  controller.abort();
  releaseQuery({
    rows: [
      {
        webhook_secret_enc: null,
        webhook_secret_ref: "EXISTING_PRODUCT_SECRET",
      },
    ],
  });
  await rejected;
  expect(f.fetcher).not.toHaveBeenCalled();
});
