/**
 * Verify product authority and native saves without duplicate business gates.
 * @package @vxture/service-office
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-12-09
 */
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { OfficeSessionService } from "./office-session.service";
import type {
  OfficeCaller,
  OfficeOptions,
  OfficeSaveDelivery,
  OfficeSession,
  OfficeSessionInput,
  OfficeStore,
} from "./office.types";

const caller: OfficeCaller = {
  userId: "12345678-1234-4234-8234-123456789abc",
  tenantId: "22345678-1234-4234-8234-123456789abc",
  workspaceId: "32345678-1234-4234-8234-123456789abc",
  productCode: "jadera",
  clientId: "jadera",
  releaseChannel: "stable",
};
const input: OfficeSessionInput = {
  resourceId: "document-1",
  version: "v1",
  title: "Test.docx",
  fileType: "docx",
  mode: "edit",
  downloadUrl:
    "https://jadera.fixture.invalid/api/office/download?ticket=opaque",
  saveCallbackUrl:
    "https://jadera.fixture.invalid/api/office/save?ticket=opaque",
  permissions: { download: true, print: true, copy: true },
};
const secret = "fixture-only-shared-document-server-".repeat(3);
function token(value: Record<string, unknown>, signingSecret = secret) {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url"),
    p = Buffer.from(
      JSON.stringify({
        operation: "callback",
        iat: now,
        exp: now + 300,
        ...value,
      }),
    ).toString("base64url");
  return `${h}.${p}.${createHmac("sha256", signingSecret).update(`${h}.${p}`).digest("base64url")}`;
}
function fixture() {
  const rows = new Map<string, OfficeSession>();
  const deliver = vi.fn().mockResolvedValue(undefined);
  const productBinding = vi.fn().mockResolvedValue({
    productId: "42345678-1234-4234-8234-123456789abc",
    origins: ["https://jadera.fixture.invalid"],
  });
  const store: OfficeStore = {
    productBinding,
    async insert(row) {
      rows.set(row.id, structuredClone(row));
    },
    async read(id) {
      return rows.get(id) ?? null;
    },
    async append(id, event) {
      const row = rows.get(id)!;
      if (!row.callbackEvents.some((item) => item.eventId === event.eventId))
        row.callbackEvents.push(event);
    },
  };
  const options: OfficeOptions = {
    enabled: true,
    documentServerOrigin: "https://office.fixture.invalid",
    callbackBase: "https://office.fixture.invalid",
    jwtSecret: secret,
    trustedFileSources: "[]",
    saveTransport: { deliver },
  };
  return {
    rows,
    store,
    options,
    deliver,
    productBinding,
    service: new OfficeSessionService(store, options),
  };
}

describe("product-authorized Office", () => {
  it("preserves the product's edit and permission choices without ACL revisions or leases", async () => {
    const f = fixture(),
      result = await f.service.create(caller, input);
    expect(result.editorConfig.document.permissions).toEqual({
      edit: true,
      download: true,
      print: true,
      copy: true,
    });
    expect(result).not.toHaveProperty("leaseExpiresAt");
    expect(result).not.toHaveProperty("aclRevision");
    expect(f.productBinding).toHaveBeenCalledExactlyOnceWith(caller);
    expect(f.rows.get(result.sessionId)?.saveCallbackUrl).toBe(
      input.saveCallbackUrl,
    );
  });

  it("isolates document keys by original product, channel, workspace and resource version", async () => {
    const f = fixture(),
      first = await f.service.create(caller, input);
    for (const [nextCaller, nextInput] of [
      [{ ...caller, releaseChannel: "beta" as const }, input],
      [{ ...caller, workspaceId: "other-workspace" }, input],
      [caller, { ...input, version: "v2" }],
    ] as const) {
      expect(
        (await f.service.create(nextCaller, nextInput)).editorConfig.document
          .key,
      ).not.toBe(first.editorConfig.document.key);
    }
  });

  it("accepts a configured object source and rejects untrusted origins, paths and callback destinations", async () => {
    const f = fixture();
    f.options.trustedFileSources =
      '[{"origin":"https://bucket.fixture.invalid","pathPrefix":"/documents/"}]';
    const service = new OfficeSessionService(f.store, f.options);
    await expect(
      service.create(caller, {
        ...input,
        downloadUrl:
          "https://bucket.fixture.invalid/documents/file.docx?signature=opaque",
      }),
    ).resolves.toHaveProperty("sessionId");
    for (const downloadUrl of [
      "https://bucket.fixture.invalid/private/file.docx",
      "http://jadera.fixture.invalid/file",
      "https://169.254.169.254/latest",
      "https://bucket.fixture.invalid/documents/%2f../other",
    ]) {
      await expect(
        service.create(caller, { ...input, downloadUrl }),
      ).rejects.toMatchObject({ status: 400 });
    }
    await expect(
      service.create(caller, {
        ...input,
        saveCallbackUrl: "https://other.fixture.invalid/save",
      }),
    ).rejects.toMatchObject({ status: 400 });
  });
  it.each(["beta", "canary"] as const)(
    "accepts the matched %s origin and refuses another client or channel's origin",
    async (releaseChannel) => {
      const f = fixture(),
        clientId = `jadera-${releaseChannel}`;
      const origin = `https://${releaseChannel}.fixture.invalid`;
      f.productBinding.mockResolvedValue({
        productId: "42345678-1234-4234-8234-123456789abc",
        origins: [origin],
      });
      const channelCaller = { ...caller, clientId, releaseChannel };
      const channelInput = {
        ...input,
        downloadUrl: `${origin}/api/office/download?ticket=opaque`,
        saveCallbackUrl: `${origin}/api/office/save?ticket=opaque`,
      };
      await expect(
        f.service.create(channelCaller, channelInput),
      ).resolves.toHaveProperty("sessionId");
      for (const other of [
        "https://jadera.fixture.invalid",
        "https://other-product.fixture.invalid",
        "https://accounts.fixture.invalid",
      ]) {
        await expect(
          f.service.create(channelCaller, {
            ...channelInput,
            downloadUrl: `${other}/document`,
          }),
        ).rejects.toMatchObject({ code: "office_file_source_untrusted" });
        await expect(
          f.service.create(channelCaller, {
            ...channelInput,
            saveCallbackUrl: `${other}/save`,
          }),
        ).rejects.toMatchObject({ code: "office_save_origin_untrusted" });
      }
    },
  );

  it("rejects malformed shared source configuration instead of treating it as wildcard access", () => {
    const f = fixture();
    for (const trustedFileSources of [
      "{}",
      "invalid",
      '[{"origin":"https://*.fixture.invalid","pathPrefix":"/"}]',
      '[{"origin":"https://bucket.fixture.invalid","pathPrefix":"/documents"}]',
    ]) {
      expect(
        () =>
          new OfficeSessionService(f.store, {
            ...f.options,
            trustedFileSources,
          }),
      ).toThrow();
    }
  });
});

// ============================================================================
// Durable acknowledgement belongs to the product, never to a stored URL alone.
// ============================================================================
describe("native save confirmation", () => {
  it("accepts the native status notice with adjacent fields and independently signed header and body tokens", async () => {
    const f = fixture(),
      created = await f.service.create(caller, input),
      now = Math.floor(Date.now() / 1000);
    const application = {
      key: created.editorConfig.document.key,
      status: 1,
      users: [caller.userId],
      actions: [{ type: 1, userid: caller.userId }],
    };
    const headerToken = token({ payload: application, iat: now - 1 }),
      bodyToken = token(application);
    expect(headerToken).not.toBe(bodyToken);
    await expect(
      f.service.callback(created.sessionId, `Bearer ${headerToken}`, {
        ...application,
        token: bodyToken,
      }),
    ).resolves.toEqual({ error: 0 });
    expect(f.deliver).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 1, saveUrl: null }),
      expect.any(AbortSignal),
    );
    expect(f.rows.get(created.sessionId)?.callbackEvents).toHaveLength(1);
  });

  it.each([2, 6])(
    "confirms native status %s body-token saves before recording a receipt",
    async (status) => {
      const f = fixture(),
        created = await f.service.create(caller, input);
      const application = {
        key: created.editorConfig.document.key,
        status,
        users: [caller.userId],
        url: "https://office.fixture.invalid/cache/native.docx",
        forcesavetype: status === 6 ? 0 : null,
        lastsave: 1234,
      };
      let release!: () => void;
      f.deliver.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const pending = f.service.callback(created.sessionId, undefined, {
        ...application,
        token: token(application),
      });
      await vi.waitFor(() => expect(f.deliver).toHaveBeenCalledTimes(1));
      expect(f.rows.get(created.sessionId)?.callbackEvents).toHaveLength(0);
      release();
      await expect(pending).resolves.toEqual({ error: 0 });
      expect(f.deliver.mock.calls[0]?.[1]).toMatchObject({
        status,
        lastsave: 1234,
        forcesavetype: status === 6 ? 0 : null,
      });
      expect(f.rows.get(created.sessionId)?.callbackEvents).toEqual([
        expect.objectContaining({ status, saveUrl: null }),
      ]);
    },
  );

  it("retains replay identity across fresh JWT metadata, envelope and business object key order", async () => {
    const f = fixture(),
      created = await f.service.create(caller, input),
      now = Math.floor(Date.now() / 1000);
    const application = {
      key: created.editorConfig.document.key,
      status: 6,
      url: "https://office.fixture.invalid/cache/native.docx",
      actions: [{ type: 1, userid: caller.userId }],
    };
    await f.service.callback(created.sessionId, undefined, {
      ...application,
      token: token({ ...application, iat: now - 10, exp: now + 60 }),
    });
    const reordered = {
      actions: [{ userid: caller.userId, type: 1 }],
      url: application.url,
      status: application.status,
      key: application.key,
    };
    await expect(
      f.service.callback(
        created.sessionId,
        `Bearer ${token({ payload: reordered, iat: now - 1, exp: now + 100 })}`,
        {
          ...reordered,
          token: token({ ...reordered, iat: now, exp: now + 200 }),
        },
      ),
    ).resolves.toEqual({ error: 0 });
    expect(f.deliver).toHaveBeenCalledTimes(1);
    expect(f.rows.get(created.sessionId)?.callbackEvents).toHaveLength(1);
  });

  it("forwards only verified signed fields and acknowledges after product persistence", async () => {
    const f = fixture(),
      created = await f.service.create(caller, input);
    const body = {
      key: created.editorConfig.document.key,
      status: 6,
      forcesavetype: 2,
      lastsave: 1000,
      url: "https://office.fixture.invalid/cache/document.docx",
    };
    await expect(
      f.service.callback(
        created.sessionId,
        `Bearer ${token({ payload: body })}`,
        body,
      ),
    ).resolves.toEqual({ error: 0 });
    expect(f.deliver).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "edit" }),
      expect.objectContaining({
        type: "office.document.save",
        resourceId: input.resourceId,
        version: "v1",
        status: 6,
        forcesavetype: 2,
        lastsave: 1000,
      }),
      expect.any(AbortSignal),
    );
    expect(f.rows.get(created.sessionId)?.callbackEvents).toHaveLength(1);
    await f.service.callback(
      created.sessionId,
      `Bearer ${token({ payload: body })}`,
      body,
    );
    expect(f.deliver).toHaveBeenCalledTimes(1);
  });

  it("does not acknowledge or store a successful receipt while the product save failed", async () => {
    const f = fixture(),
      created = await f.service.create(caller, input);
    const body = {
      key: created.editorConfig.document.key,
      status: 2,
      url: "https://office.fixture.invalid/cache/document.docx",
    };
    f.deliver.mockRejectedValueOnce(new Error("product storage unavailable"));
    await expect(
      f.service.callback(
        created.sessionId,
        `Bearer ${token({ payload: body })}`,
        body,
      ),
    ).rejects.toThrow();
    expect(f.rows.get(created.sessionId)?.callbackEvents).toHaveLength(0);
    await expect(
      f.service.callback(
        created.sessionId,
        `Bearer ${token({ payload: body })}`,
        body,
      ),
    ).resolves.toEqual({ error: 0 });
  });

  it("retains signed saves after new editors are disabled without rechecking business rights", async () => {
    const f = fixture(),
      created = await f.service.create(caller, input);
    f.options.enabled = false;
    f.productBinding.mockResolvedValue(null);
    const body = {
      key: created.editorConfig.document.key,
      status: 2,
      url: "https://office.fixture.invalid/cache/final.docx",
    };
    await expect(
      f.service.callback(
        created.sessionId,
        `Bearer ${token({ payload: body })}`,
        body,
      ),
    ).resolves.toEqual({ error: 0 });
    expect(f.productBinding).toHaveBeenCalledTimes(1);
    await expect(f.service.create(caller, input)).rejects.toMatchObject({
      code: "office_disabled",
    });
  });

  it("rejects header/body disagreement, invalid body tokens, foreign keys and untrusted save URLs", async () => {
    const f = fixture(),
      created = await f.service.create(caller, input);
    const body = {
      key: created.editorConfig.document.key,
      status: 2,
      url: "https://office.fixture.invalid/cache/file.docx",
    };
    const header = `Bearer ${token({ payload: body })}`;
    await expect(
      f.service.callback(created.sessionId, header, {
        ...body,
        url: "https://other.fixture.invalid/file",
      }),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      f.service.callback(created.sessionId, header, {
        ...body,
        token: "mixed",
      }),
    ).rejects.toMatchObject({ status: 401 });
    for (const value of [
      { ...body, key: "foreign" },
      { ...body, url: "https://other.fixture.invalid/file" },
    ]) {
      await expect(
        f.service.callback(
          created.sessionId,
          `Bearer ${token({ payload: value })}`,
          value,
        ),
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it("rejects every unsigned field and nested disagreement without falling back between signatures", async () => {
    const f = fixture(),
      created = await f.service.create(caller, input);
    const application = {
      key: created.editorConfig.document.key,
      status: 1,
      users: [caller.userId],
      actions: [{ type: 1, userid: caller.userId }],
    };
    const validHeader = `Bearer ${token({ payload: application })}`,
      validBodyToken = token(application);
    for (const [header, body] of [
      [validHeader, { ...application, token: validBodyToken, unsigned: true }],
      [
        undefined,
        { ...application, token: validBodyToken, operation: "download" },
      ],
      [
        validHeader,
        {
          ...application,
          actions: [{ type: 0, userid: caller.userId }],
          token: validBodyToken,
        },
      ],
      [
        `Bearer ${token({ payload: { ...application, users: ["other"] } })}`,
        { ...application, token: validBodyToken },
      ],
      [
        `Bearer ${token({ payload: application }, "wrong-fixture-key")}`,
        { ...application, token: validBodyToken },
      ],
      [
        validHeader,
        { ...application, token: token(application, "wrong-fixture-key") },
      ],
      ["Basic invalid", { ...application, token: validBodyToken }],
      ["", { ...application, token: validBodyToken }],
      [validHeader, { ...application, token: undefined }],
      [
        `Bearer ${token({ payload: application, unsigned: true })}`,
        application,
      ],
      [
        `Bearer ${token({ payload: { ...application, operation: "download" } })}`,
        { ...application, operation: "download" },
      ],
      [
        `Bearer ${token({ payload: { ...application, iat: 0 } })}`,
        { ...application, iat: 0 },
      ],
      [
        `Bearer ${token({ payload: { ...application, exp: 1 } })}`,
        { ...application, exp: 1 },
      ],
      [
        undefined,
        {
          ...application,
          token: token({ ...application, payload: application }),
        },
      ],
    ] as const) {
      await expect(
        f.service.callback(created.sessionId, header, body),
      ).rejects.toMatchObject({ status: 401 });
    }
    expect(f.deliver).not.toHaveBeenCalled();
    expect(f.rows.get(created.sessionId)?.callbackEvents).toHaveLength(0);
  });

  it("requires the callback operation and finite current issue/expiry metadata in every envelope", async () => {
    const f = fixture(),
      created = await f.service.create(caller, input),
      now = Math.floor(Date.now() / 1000);
    const application = { key: created.editorConfig.document.key, status: 1 };
    for (const metadata of [
      { operation: undefined },
      { operation: "download" },
      { operation: "editor-session" },
      { iat: undefined },
      { iat: "123" },
      { iat: null },
      { iat: -1 },
      { iat: now - 0.5 },
      { iat: now + 60 },
      { iat: Infinity },
      { exp: undefined },
      { exp: "123" },
      { exp: null },
      { exp: now },
      { exp: now - 1 },
      { exp: now + 0.5 },
      { exp: now, iat: now },
      { exp: NaN },
    ]) {
      const signedFlat = token({ ...application, ...metadata }),
        signedHeader = `Bearer ${token({ payload: application, ...metadata })}`;
      for (const [header, body] of [
        [undefined, { token: signedFlat }],
        [undefined, { ...application, token: signedFlat }],
        [signedHeader, application],
      ] as const) {
        await expect(
          f.service.callback(created.sessionId, header, body),
        ).rejects.toMatchObject({ code: "office_callback_invalid" });
      }
    }
    expect(f.deliver).not.toHaveBeenCalled();
    expect(f.rows.get(created.sessionId)?.callbackEvents).toHaveLength(0);
  });

  it("bounds a stalled receipt read and refuses late delivery after the callback deadline", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(),
        created = await f.service.create(caller, input);
      const row = f.rows.get(created.sessionId)!;
      let releaseRead!: (value: OfficeSession | null) => void;
      f.store.read = vi.fn(
        () =>
          new Promise<OfficeSession | null>((resolve) => {
            releaseRead = resolve;
          }),
      );
      const append = vi.spyOn(f.store, "append");
      const body = {
        key: row.documentKey,
        status: 2,
        url: "https://office.fixture.invalid/cache/final.docx",
      };
      const pending = f.service.callback(
        created.sessionId,
        `Bearer ${token({ payload: body })}`,
        body,
      );
      const rejected = expect(pending).rejects.toMatchObject({
        code: "office_callback_timeout",
      });
      await vi.advanceTimersByTimeAsync(28000);
      await rejected;
      releaseRead(row);
      await Promise.resolve();
      await Promise.resolve();
      expect(f.deliver).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a stalled transport at the total deadline without recording late success", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(),
        created = await f.service.create(caller, input);
      let signal: AbortSignal | undefined;
      let releaseDelivery!: () => void;
      f.deliver.mockImplementationOnce(
        (
          _row: OfficeSession,
          _event: OfficeSaveDelivery,
          receivedSignal?: AbortSignal,
        ) => {
          signal = receivedSignal;
          return new Promise<void>((resolve) => {
            releaseDelivery = resolve;
          });
        },
      );
      const append = vi.spyOn(f.store, "append");
      const body = {
        key: created.editorConfig.document.key,
        status: 2,
        url: "https://office.fixture.invalid/cache/final.docx",
      };
      const pending = f.service.callback(
        created.sessionId,
        `Bearer ${token({ payload: body })}`,
        body,
      );
      const rejected = expect(pending).rejects.toMatchObject({
        code: "office_callback_timeout",
      });
      await vi.advanceTimersByTimeAsync(28000);
      await rejected;
      expect(signal?.aborted).toBe(true);
      releaseDelivery();
      await Promise.resolve();
      await Promise.resolve();
      expect(append).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the signed body token alone and rejects a forged save on a view session", async () => {
    const f = fixture(),
      created = await f.service.create(caller, { ...input, mode: "view" });
    const notice = { key: created.editorConfig.document.key, status: 1 };
    await expect(
      f.service.callback(created.sessionId, undefined, {
        token: token(notice),
      }),
    ).resolves.toEqual({ error: 0 });
    expect(f.deliver.mock.calls[0]?.[1]).toMatchObject({
      status: 1,
      saveUrl: null,
    });
    await expect(
      f.service.callback(created.sessionId, undefined, {
        token: token(notice),
        status: 2,
      }),
    ).rejects.toMatchObject({ status: 401 });
    const save = {
      key: created.editorConfig.document.key,
      status: 2,
      url: "https://office.fixture.invalid/cache/file.docx",
    };
    await expect(
      f.service.callback(
        created.sessionId,
        `Bearer ${token({ payload: save })}`,
        save,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});
