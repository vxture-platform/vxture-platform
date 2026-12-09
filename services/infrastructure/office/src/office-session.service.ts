/**
 * Bounded product-owned editor sessions; no provider secret reaches consumers.
 * @package @vxture/service-office
 * @layer Domain
 * @category service
 * @author AI-Generated
 * @date 2026-12-01
 */
import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  OfficeError,
  type OfficeCaller,
  type OfficeEvent,
  type OfficeOptions,
  type OfficeSessionInput,
  type OfficeStore,
} from "./office.types";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADMISSION_SECONDS = 300;
const LEASE_MS = 15 * 60 * 1000;
const EDIT_LIMIT_MS = 8 * 60 * 60 * 1000;
const SAVE_GRACE_MS = 15 * 60 * 1000;
const fail = (status: number, code: string): never => {
  throw new OfficeError(status, code);
};
function origin(value: string, allowTailnet = false) {
  const url = new URL(value);
  const octets = url.hostname.split(".").map(Number);
  const tailnet =
    allowTailnet &&
    /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname) &&
    octets.length === 4 &&
    octets.every(
      (value) => Number.isInteger(value) && value >= 0 && value <= 255,
    ) &&
    octets[0] === 100 &&
    octets[1]! >= 64 &&
    octets[1]! <= 127;
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && tailnet)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    fail(503, "office_configuration_unavailable");
  return url.origin;
}
function boundUrl(value: string, expectedOrigin: string): string {
  if (typeof value !== "string" || value.length > 4096)
    fail(400, "office_url_invalid");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return fail(400, "office_url_invalid");
  }
  if (
    url.origin !== expectedOrigin ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash
  )
    fail(400, "office_url_invalid");
  return url.href;
}
function sameCaller(a: OfficeCaller, b: OfficeCaller) {
  return (
    a.userId === b.userId &&
    a.tenantId === b.tenantId &&
    a.workspaceId === b.workspaceId &&
    a.productCode === b.productCode &&
    a.clientId === b.clientId &&
    a.releaseChannel === b.releaseChannel
  );
}

// ============================================================================
// JWTs are ONLYOFFICE's existing HS256 native transport, separate from IdP OBO.
// ============================================================================
export class OfficeSessionService {
  constructor(
    private readonly store: OfficeStore,
    private readonly options: OfficeOptions,
  ) {}
  private now() {
    return (this.options.now ?? Date.now)();
  }
  private configuration() {
    if (!this.options.enabled) fail(503, "office_disabled");
    if (Buffer.byteLength(this.options.jwtSecret) < 32)
      fail(503, "office_configuration_unavailable");
    let server: string, callback: string;
    try {
      server = origin(this.options.documentServerOrigin);
      callback = origin(this.options.callbackBase, true);
    } catch {
      return fail(503, "office_configuration_unavailable");
    }
    return { server, callback };
  }
  private sign(payload: Record<string, unknown>) {
    const header = Buffer.from(
      JSON.stringify({ alg: "HS256", typ: "JWT" }),
    ).toString("base64url");
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${header}.${body}.${createHmac("sha256", this.options.jwtSecret).update(`${header}.${body}`).digest("base64url")}`;
  }
  private verify(token: unknown): Record<string, unknown> {
    if (typeof token !== "string" || token.length > 32768)
      return fail(401, "office_callback_invalid");
    try {
      const parts = token.split(".");
      if (parts.length !== 3) throw new Error();
      const [h, p, s] = parts as [string, string, string];
      const signature = Buffer.from(s, "base64url"),
        expected = createHmac("sha256", this.options.jwtSecret)
          .update(`${h}.${p}`)
          .digest();
      if (
        signature.toString("base64url") !== s ||
        signature.length !== expected.length ||
        !timingSafeEqual(signature, expected)
      )
        throw new Error();
      const header: unknown = JSON.parse(
        Buffer.from(h, "base64url").toString(),
      );
      if (
        !header ||
        typeof header !== "object" ||
        !("alg" in header) ||
        header.alg !== "HS256"
      )
        throw new Error();
      const value: unknown = JSON.parse(Buffer.from(p, "base64url").toString());
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error();
      const claims = value as Record<string, unknown>;
      if (
        claims["exp"] !== undefined &&
        (typeof claims["exp"] !== "number" ||
          claims["exp"] <= this.now() / 1000)
      )
        throw new Error();
      return claims;
    } catch {
      return fail(401, "office_callback_invalid");
    }
  }

  // ========================================================================
  // Product assertions are scoped to a trusted caller, never platform file ACLs.
  // ========================================================================
  private async authority(caller: OfficeCaller) {
    const authority = await this.store.authority(caller);
    if (!authority) return fail(403, "office_context_forbidden");
    return authority;
  }
  async create(caller: OfficeCaller, input: OfficeSessionInput) {
    const config = this.configuration(),
      authority = await this.authority(caller);
    if (
      !input ||
      typeof input !== "object" ||
      Object.keys(input).some(
        (key) =>
          ![
            "resourceId",
            "version",
            "title",
            "fileType",
            "mode",
            "downloadUrl",
            "aclRevision",
          ].includes(key),
      )
    )
      fail(400, "office_request_invalid");
    for (const field of [input.resourceId, input.version, input.aclRevision])
      if (
        typeof field !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(field)
      )
        fail(400, "office_resource_invalid");
    if (
      typeof input.title !== "string" ||
      !input.title.trim() ||
      input.title.length > 255 ||
      /[\u0000-\u001f]/.test(input.title) ||
      !["docx", "xlsx", "pptx"].includes(input.fileType) ||
      !["view", "edit"].includes(input.mode)
    )
      fail(400, "office_request_invalid");
    const downloadUrl = boundUrl(
      input.downloadUrl,
      origin(`https://${authority.domain}`),
    );
    // One clock sample keeps the database's save-grace bound exact across ticks.
    const createdAt = this.now(),
      id = randomUUID(),
      editDeadline = new Date(createdAt + EDIT_LIMIT_MS).toISOString(),
      leaseExpiresAt = new Date(createdAt + LEASE_MS).toISOString(),
      expiresAt = new Date(
        createdAt + EDIT_LIMIT_MS + SAVE_GRACE_MS,
      ).toISOString();
    // Product, environment and version prevent accidental cross-document sessions.
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          authority.productId,
          caller.releaseChannel,
          caller.workspaceId,
          input.resourceId,
          input.version,
        ]),
      )
      .digest("hex");
    await this.store.insert(
      {
        id,
        caller,
        resourceId: input.resourceId,
        version: input.version,
        documentKey: key,
        expiresAt,
        editDeadline,
        leaseExpiresAt,
        profileRevision: authority.revision,
        mode: input.mode,
        aclRevision: input.aclRevision,
        callbackEvents: [],
      },
      authority.productId,
    );
    const editorConfig = {
      documentType: ({ docx: "word", xlsx: "cell", pptx: "slide" } as const)[
        input.fileType
      ],
      document: {
        fileType: input.fileType,
        key,
        title: input.title,
        url: downloadUrl,
        permissions: {
          edit: input.mode === "edit",
          download: false,
          print: false,
          copy: input.mode === "edit",
        },
      },
      editorConfig: {
        mode: input.mode,
        user: { id: caller.userId },
        callbackUrl: `${config.callback}/platform/office/sessions/${id}/callback`,
      },
      exp: Math.floor(this.now() / 1000) + ADMISSION_SECONDS,
    };
    return {
      sessionId: id,
      resourceId: input.resourceId,
      version: input.version,
      aclRevision: input.aclRevision,
      expiresAt,
      admissionExpiresAt: new Date(
        this.now() + ADMISSION_SECONDS * 1000,
      ).toISOString(),
      editDeadline,
      leaseExpiresAt,
      renewAfterSeconds: 300,
      documentServerOrigin: config.server,
      editorConfig: { ...editorConfig, token: this.sign(editorConfig) },
      saveState: "not_saved",
      authorization: "product_asserted_acl",
    };
  }
  async read(caller: OfficeCaller, id: string) {
    this.configuration();
    if (!UUID.test(id)) fail(400, "office_session_invalid");
    const authority = await this.authority(caller);
    const row = await this.store.read(id);
    if (!row || !sameCaller(row.caller, caller))
      return fail(404, "office_session_not_found");
    if (row.profileRevision !== authority.revision)
      return fail(403, "office_enrollment_changed");
    if (Date.parse(row.expiresAt) <= this.now())
      return fail(410, "office_session_expired");
    return {
      sessionId: id,
      resourceId: row.resourceId,
      version: row.version,
      aclRevision: row.aclRevision,
      expiresAt: row.expiresAt,
      editDeadline: row.editDeadline,
      leaseExpiresAt: row.leaseExpiresAt,
      editingLeaseActive: Date.parse(row.leaseExpiresAt) > this.now(),
      events: row.callbackEvents,
      saveState: "product_cas_required",
    };
  }
  /**
   * Extend only an active lease after the product reasserts the same resource ACL.
   * @param caller - Verified customer OBO principal.
   * @param id - Existing session UUID.
   * @param assertion - Fresh product authorization for the immutable version and ACL.
   * @returns Bounded lease dates; never another provider credential.
   * @throws OfficeError For expired, revoked or changed authorization.
   */
  async renew(caller: OfficeCaller, id: string, assertion: unknown) {
    this.configuration();
    if (!UUID.test(id)) fail(400, "office_session_invalid");
    const authority = await this.authority(caller);
    const row = await this.store.read(id);
    if (!row || !sameCaller(row.caller, caller))
      return fail(404, "office_session_not_found");
    if (row.profileRevision !== authority.revision)
      return fail(403, "office_enrollment_changed");
    if (!assertion || typeof assertion !== "object" || Array.isArray(assertion))
      return fail(400, "office_request_invalid");
    const values = assertion as Record<string, unknown>;
    if (
      Object.keys(values).some(
        (key) => !["resourceId", "version", "aclRevision"].includes(key),
      )
    )
      return fail(400, "office_request_invalid");
    if (
      values["resourceId"] !== row.resourceId ||
      values["version"] !== row.version ||
      values["aclRevision"] !== row.aclRevision
    )
      return fail(409, "office_resource_changed");
    if (
      Date.parse(row.leaseExpiresAt) <= this.now() ||
      Date.parse(row.editDeadline) <= this.now()
    )
      return fail(410, "office_editing_expired");
    const leaseExpiresAt = new Date(
      Math.min(this.now() + LEASE_MS, Date.parse(row.editDeadline)),
    ).toISOString();
    if (!(await this.store.renew(id, leaseExpiresAt)))
      return fail(410, "office_editing_expired");
    return {
      sessionId: id,
      leaseExpiresAt,
      editDeadline: row.editDeadline,
      expiresAt: row.expiresAt,
      renewAfterSeconds: 300,
    };
  }
  async callback(id: string, token: unknown) {
    const config = this.configuration();
    if (!UUID.test(id)) fail(400, "office_session_invalid");
    const claims = this.verify(token),
      row = await this.store.read(id);
    if (!row || Date.parse(row.expiresAt) <= this.now())
      return fail(410, "office_session_expired");
    const authority = await this.authority(row.caller);
    if (row.profileRevision !== authority.revision)
      return fail(403, "office_enrollment_changed");
    // Only signed payload fields count; unsigned body fields are never merged.
    const payload =
      claims["payload"] &&
      typeof claims["payload"] === "object" &&
      !Array.isArray(claims["payload"])
        ? (claims["payload"] as Record<string, unknown>)
        : claims;
    const status = payload["status"];
    if (
      payload["key"] !== row.documentKey ||
      typeof status !== "number" ||
      ![1, 2, 3, 4, 6, 7].includes(status)
    )
      return fail(400, "office_callback_scope_invalid");
    if (row.mode !== "edit" && [2, 6].includes(status))
      fail(403, "office_read_only_session");
    // A save grace is not permission to reopen or renew an editor.
    if (
      this.now() >= Date.parse(row.leaseExpiresAt) + SAVE_GRACE_MS ||
      (status === 1 && this.now() >= Date.parse(row.leaseExpiresAt))
    )
      return fail(410, "office_editing_expired");
    const saveUrl = [2, 6].includes(status)
      ? boundUrl(payload["url"] as string, config.server)
      : null;
    const event: OfficeEvent = {
      eventId: createHash("sha256")
        .update(JSON.stringify([id, status, saveUrl]))
        .digest("hex"),
      status,
      saveUrl,
      receivedAt: new Date(this.now()).toISOString(),
    };
    await this.store.append(id, event);
    return { error: 0 };
  }
}
