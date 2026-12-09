/**
 * Office session scope, provider JWT and replay refusal tests.
 * @package @vxture/service-office
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import { OfficeSessionService } from "./office-session.service";
import type {
  OfficeCaller,
  OfficeSession,
  OfficeSessionInput,
  OfficeStore,
} from "./office.types";
const caller: OfficeCaller = {
  userId: "12345678-1234-4234-8234-123456789abc",
  tenantId: "22345678-1234-4234-8234-123456789abc",
  workspaceId: "32345678-1234-4234-8234-123456789abc",
  productCode: "jadera",
  clientId: "jadera-client",
  releaseChannel: "stable",
};
const input: OfficeSessionInput = {
  resourceId: "document-1",
  version: "v7",
  title: "Proposal",
  fileType: "docx",
  mode: "edit",
  downloadUrl: "https://jadera.test/files/signed?ticket=fixture",
  aclRevision: "acl-4",
};
const secret = "fixture-secret-".repeat(4);
function nativeToken(payload: unknown) {
  const h = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url"),
    p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.${createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url")}`;
}
function fixture() {
  const rows = new Map<string, OfficeSession>();
  let active = true,
    now = Date.now(),
    revision = "1";
  const store: OfficeStore = {
    async authority(c) {
      return active
        ? {
            productId:
              c.productCode === "jadera"
                ? "42345678-1234-4234-8234-123456789abc"
                : "52345678-1234-4234-8234-123456789abc",
            domain: "jadera.test",
            revision,
          }
        : null;
    },
    async insert(row) {
      rows.set(row.id, structuredClone(row));
    },
    async read(id) {
      return rows.get(id) ?? null;
    },
    async renew(id, leaseExpiresAt) {
      const row = rows.get(id);
      if (!row || Date.parse(row.leaseExpiresAt) <= now) return false;
      row.leaseExpiresAt = leaseExpiresAt;
      return true;
    },
    async append(id, event) {
      const row = rows.get(id)!;
      if (!row.callbackEvents.some((e) => e.eventId === event.eventId))
        row.callbackEvents.push(event);
    },
  };
  const options = {
    enabled: true,
    documentServerOrigin: "https://office.test",
    callbackBase: "https://platform-internal.test",
    jwtSecret: secret,
    now: () => now,
  };
  return {
    rows,
    store,
    options,
    service: new OfficeSessionService(store, options),
    revoke() {
      active = false;
    },
    advance(ms: number) {
      now += ms;
    },
    reenroll() {
      revision = "2";
    },
    expire() {
      now += 9 * 60 * 60 * 1000;
    },
  };
}

// ============================================================================
// Provider transport is distinct from authority and from product save completion.
// ============================================================================
describe("Office sessions", () => {
  it("permits a numeric tailnet callback without opening a public HTTP exception", async () => {
    const f = fixture();
    const syntheticTailnet = [100, 80, 0, 2].join(".");
    f.options.callbackBase = `http://${syntheticTailnet}:8080`;
    expect(
      (await f.service.create(caller, input)).editorConfig.editorConfig
        .callbackUrl,
    ).toMatch(/^http:\/\/100\.80\.0\.2:8080\//);
    for (const value of [
      "http://public.test",
      "http://127.0.0.1:8080",
      "http://169.254.169.254",
    ]) {
      f.options.callbackBase = value;
      await expect(f.service.create(caller, input)).rejects.toMatchObject({
        status: 503,
      });
    }
  });
  it("creates bounded config without returning the provider key", async () => {
    const f = fixture(),
      result = await f.service.create(caller, input);
    expect(result.editorConfig.document.key).toMatch(/^[a-f0-9]{64}$/);
    expect(result.saveState).toBe("not_saved");
    expect(result.editorConfig.editorConfig.callbackUrl).toContain(
      result.sessionId,
    );
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.editorConfig.token.split(".")).toHaveLength(3);
    const parts = result.editorConfig.token.split(".");
    expect(parts[2]).toBe(
      createHmac("sha256", secret)
        .update(`${parts[0]}.${parts[1]}`)
        .digest("base64url"),
    );
  });
  it("keeps lifecycle deadlines consistent when the clock advances between reads", async () => {
    const f = fixture(),
      createdAt = Date.parse("2026-12-09T04:02:35.122Z");
    let clock = createdAt;
    f.options.now = () => clock++;
    const result = await f.service.create(caller, input);
    expect(result.leaseExpiresAt).toBe(
      new Date(createdAt + 15 * 60 * 1000).toISOString(),
    );
    expect(result.editDeadline).toBe(
      new Date(createdAt + 8 * 60 * 60 * 1000).toISOString(),
    );
    expect(Date.parse(result.expiresAt) - Date.parse(result.editDeadline)).toBe(
      15 * 60 * 1000,
    );
    expect(f.rows.get(result.sessionId)).toMatchObject({
      leaseExpiresAt: result.leaseExpiresAt,
      editDeadline: result.editDeadline,
      expiresAt: result.expiresAt,
    });
  });
  it("binds document key across product, workspace, environment and version", async () => {
    const f = fixture(),
      first = await f.service.create(caller, input);
    for (const changed of [
      { ...caller, workspaceId: "other" },
      { ...caller, releaseChannel: "beta" as const },
      { ...caller, productCode: "other" },
    ])
      expect(
        (await f.service.create(changed, input)).editorConfig.document.key,
      ).not.toBe(first.editorConfig.document.key);
    expect(
      (await f.service.create(caller, { ...input, version: "v8" })).editorConfig
        .document.key,
    ).not.toBe(first.editorConfig.document.key);
  });
  for (const field of [
    { downloadUrl: "https://evil.test/file" },
    { downloadUrl: "https://jadera.test@evil.test/file" },
    { downloadUrl: "http://jadera.test/file" },
    { resourceId: "../file" },
    { fileType: "exe" },
    { mode: "admin" },
    { title: "bad\nname" },
    { userId: "other" },
  ])
    it("rejects malformed or caller-overridden request", async () => {
      const f = fixture();
      await expect(
        f.service.create(caller, { ...input, ...field } as OfficeSessionInput),
      ).rejects.toMatchObject({ status: 400 });
    });
  it("defaults closed and requires explicit client enrollment", async () => {
    const f = fixture();
    f.options.enabled = false;
    await expect(f.service.create(caller, input)).rejects.toMatchObject({
      code: "office_disabled",
    });
    f.options.enabled = true;
    f.revoke();
    await expect(f.service.create(caller, input)).rejects.toMatchObject({
      status: 403,
    });
  });
  it("keeps editing and save receipts independent from the five-minute admission token", async () => {
    const f = fixture(),
      result = await f.service.create(caller, input);
    f.advance(6 * 60 * 1000);
    expect(
      (await f.service.read(caller, result.sessionId)).editingLeaseActive,
    ).toBe(true);
    const renewed = await f.service.renew(caller, result.sessionId, {
      resourceId: input.resourceId,
      version: input.version,
      aclRevision: input.aclRevision,
    });
    expect(Date.parse(renewed.leaseExpiresAt)).toBeGreaterThan(
      Date.parse(result.leaseExpiresAt),
    );
    await expect(
      f.service.renew(caller, result.sessionId, {
        resourceId: input.resourceId,
        version: "changed",
        aclRevision: input.aclRevision,
      }),
    ).rejects.toMatchObject({ status: 409 });
    f.reenroll();
    await expect(
      f.service.read(caller, result.sessionId),
    ).rejects.toMatchObject({ code: "office_enrollment_changed" });
  });
  it("accepts delayed signed saves within grace but cannot reopen an expired lease", async () => {
    const f = fixture(),
      result = await f.service.create(caller, input);
    f.advance(16 * 60 * 1000);
    await expect(
      f.service.renew(caller, result.sessionId, {
        resourceId: input.resourceId,
        version: input.version,
        aclRevision: input.aclRevision,
      }),
    ).rejects.toMatchObject({ status: 410 });
    const save = nativeToken({
      key: result.editorConfig.document.key,
      status: 2,
      url: "https://office.test/cache/save",
    });
    await expect(f.service.callback(result.sessionId, save)).resolves.toEqual({
      error: 0,
    });
    await expect(
      f.service.callback(
        result.sessionId,
        nativeToken({ key: result.editorConfig.document.key, status: 1 }),
      ),
    ).rejects.toMatchObject({ status: 410 });
    f.advance(15 * 60 * 1000);
    await expect(
      f.service.callback(result.sessionId, save),
    ).rejects.toMatchObject({ status: 410 });
  });
  it("revocation prevents read and callbacks on existing sessions", async () => {
    const f = fixture(),
      r = await f.service.create(caller, input);
    f.revoke();
    await expect(f.service.read(caller, r.sessionId)).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      f.service.callback(
        r.sessionId,
        nativeToken({ key: r.editorConfig.document.key, status: 4 }),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
  it("does not expose sessions to another user or workspace", async () => {
    const f = fixture(),
      r = await f.service.create(caller, input);
    for (const other of [
      { ...caller, userId: "other" },
      { ...caller, workspaceId: "other" },
    ])
      await expect(f.service.read(other, r.sessionId)).rejects.toMatchObject({
        status: 404,
      });
  });
  it("records signed save receipt once and requires product version CAS", async () => {
    const f = fixture(),
      r = await f.service.create(caller, input),
      token = nativeToken({
        key: r.editorConfig.document.key,
        status: 2,
        url: "https://office.test/cache/file.docx",
      });
    await f.service.callback(r.sessionId, token);
    await f.service.callback(r.sessionId, token);
    const state = await f.service.read(caller, r.sessionId);
    expect(state.events).toHaveLength(1);
    expect(state.version).toBe("v7");
    expect(state.saveState).toBe("product_cas_required");
  });
  it("rejects forged, cross-resource, off-origin, expired and view-mode save callbacks", async () => {
    const f = fixture(),
      r = await f.service.create(caller, { ...input, mode: "view" });
    await expect(
      f.service.callback(r.sessionId, "unsigned"),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      f.service.callback(r.sessionId, nativeToken({ key: "other", status: 4 })),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      f.service.callback(
        r.sessionId,
        nativeToken({
          key: r.editorConfig.document.key,
          status: 2,
          url: "https://office.test/file",
        }),
      ),
    ).rejects.toMatchObject({ status: 403 });
    const edit = await f.service.create(caller, input);
    await expect(
      f.service.callback(
        edit.sessionId,
        nativeToken({
          key: edit.editorConfig.document.key,
          status: 2,
          url: "https://metadata.invalid/file",
        }),
      ),
    ).rejects.toMatchObject({ status: 400 });
    f.expire();
    await expect(f.service.read(caller, edit.sessionId)).rejects.toMatchObject({
      status: 410,
    });
  });
});
