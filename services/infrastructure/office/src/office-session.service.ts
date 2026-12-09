/**
 * Sign product-authorized editor configurations and confirm durable product saves.
 * @package @vxture/service-office
 * @layer Domain
 * @category service
 * @author AI-Generated
 * @date 2026-12-09
 */
import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";
import {
  OfficeError,
  type OfficeCaller,
  type OfficeEvent,
  type OfficeOptions,
  type OfficeSession,
  type OfficeSessionInput,
  type OfficeStore,
} from "./office.types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADMISSION_SECONDS = 300;
const CALLBACK_BUDGET_MS = 28000;
const fail = (status: number, code: string): never => {
  throw new OfficeError(status, code);
};
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
/**
 * Extract the verified native application fields without accepting another envelope.
 * @throws OfficeError when callback claims contain an invalid wrapper.
 */
function callbackApplication(
  claims: Record<string, unknown>,
  wrapped: boolean,
): Record<string, unknown> {
  if (wrapped) {
    const payload = claims["payload"];
    if (
      !record(payload) ||
      Object.keys(claims).some(
        (key) => !["payload", "operation", "iat", "exp"].includes(key),
      ) ||
      Object.keys(payload).some((key) =>
        ["payload", "token", "operation", "iat", "exp"].includes(key),
      )
    )
      return fail(401, "office_callback_invalid");
    return payload;
  }
  if (Object.hasOwn(claims, "payload") || Object.hasOwn(claims, "token"))
    return fail(401, "office_callback_invalid");
  return Object.fromEntries(
    Object.entries(claims).filter(
      ([key]) => !["operation", "iat", "exp"].includes(key),
    ),
  );
}
/**
 * Preserve every business field while removing object-key order from replay identity.
 * @throws OfficeError when a callback value cannot be represented as JSON.
 */
function callbackJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(callbackJson).join(",")}]`;
  if (record(value))
    return `{${Object.keys(value)
      .sort((left, right) => {
        // Replay identities require the same code-unit order across host locales.
        if (left === right) return 0;
        return left < right ? -1 : 1;
      })
      .map((key) => `${JSON.stringify(key)}:${callbackJson(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? fail(401, "office_callback_invalid");
}
function origin(value: string, allowTailnet = false) {
  const url = new URL(value),
    octets = url.hostname.split(".").map(Number);
  const tailnet =
    allowTailnet &&
    isIP(url.hostname) === 4 &&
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
function remoteFileUrl(value: unknown): URL {
  if (typeof value !== "string" || value.length > 4096)
    return fail(400, "office_url_invalid");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return fail(400, "office_url_invalid");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    isIP(url.hostname) !== 0 ||
    !url.hostname.includes(".") ||
    /(^|\.)(localhost|local|internal|localdomain|lan|home)$/i.test(
      url.hostname,
    ) ||
    /%(?:2e|2f|5c)/i.test(url.pathname) ||
    url.pathname.includes("\\")
  )
    return fail(400, "office_url_invalid");
  return url;
}

// ============================================================================
// File sources are transport configuration, not product authorization.
// ============================================================================
function fileSources(raw: string): { origin: string; pathPrefix: string }[] {
  if (Buffer.byteLength(raw) > 16384)
    return fail(503, "office_file_sources_invalid");
  let values: unknown;
  try {
    values = JSON.parse(raw);
  } catch {
    return fail(503, "office_file_sources_invalid");
  }
  if (!Array.isArray(values) || values.length > 32)
    return fail(503, "office_file_sources_invalid");
  const seen = new Set<string>();
  return values.map((value: unknown) => {
    if (
      !record(value) ||
      Object.keys(value).some(
        (key) => !["origin", "pathPrefix"].includes(key),
      ) ||
      typeof value["origin"] !== "string" ||
      typeof value["pathPrefix"] !== "string"
    )
      return fail(503, "office_file_sources_invalid");
    try {
      const source = remoteFileUrl(value["origin"]),
        prefix = value["pathPrefix"];
      if (
        source.origin !== value["origin"] ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(
          source.hostname,
        ) ||
        source.pathname !== "/" ||
        source.search ||
        prefix.length > 1024 ||
        !/^\/(?:[A-Za-z0-9._~-]+\/)*$/.test(prefix) ||
        prefix.split("/").some((part) => part === "." || part === "..") ||
        seen.has(`${source.origin}${prefix}`)
      )
        return fail(503, "office_file_sources_invalid");
      seen.add(`${source.origin}${prefix}`);
      return { origin: source.origin, pathPrefix: prefix };
    } catch {
      return fail(503, "office_file_sources_invalid");
    }
  });
}

export class OfficeSessionService {
  private readonly sources: { origin: string; pathPrefix: string }[];
  constructor(
    private readonly store: OfficeStore,
    private readonly options: OfficeOptions,
  ) {
    this.sources = fileSources(options.trustedFileSources);
  }
  private now() {
    return (this.options.now ?? Date.now)();
  }
  private configuration(newEditor: boolean) {
    // Disabling new editors must not discard already-produced signed saves.
    if (newEditor && !this.options.enabled) fail(503, "office_disabled");
    if (Buffer.byteLength(this.options.jwtSecret) < 32)
      fail(503, "office_configuration_unavailable");
    try {
      return {
        server: origin(this.options.documentServerOrigin),
        callback: origin(this.options.callbackBase, true),
      };
    } catch {
      return fail(503, "office_configuration_unavailable");
    }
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
      const [h, p, s] = parts as [string, string, string],
        signature = Buffer.from(s, "base64url");
      const expected = createHmac("sha256", this.options.jwtSecret)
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
        ),
        claims: unknown = JSON.parse(Buffer.from(p, "base64url").toString());
      if (!record(header) || header["alg"] !== "HS256" || !record(claims))
        throw new Error();
      const issuedAt = claims["iat"],
        expiresAt = claims["exp"],
        now = this.now() / 1000;
      if (
        claims["operation"] !== "callback" ||
        typeof issuedAt !== "number" ||
        !Number.isInteger(issuedAt) ||
        issuedAt < 0 ||
        issuedAt > now ||
        typeof expiresAt !== "number" ||
        !Number.isInteger(expiresAt) ||
        expiresAt <= issuedAt ||
        expiresAt <= now
      )
        throw new Error();
      return claims;
    } catch {
      return fail(401, "office_callback_invalid");
    }
  }

  /**
   * Require every supplied signature and every adjacent application field to agree.
   * @throws OfficeError when authentication, purpose, lifetime or body binding fails.
   */
  private callbackPayload(
    header: string | undefined,
    body: Record<string, unknown>,
  ): Record<string, unknown> {
    let headerPayload: Record<string, unknown> | undefined;
    if (header !== undefined) {
      if (!header.startsWith("Bearer "))
        return fail(401, "office_callback_invalid");
      headerPayload = callbackApplication(this.verify(header.slice(7)), true);
    }
    const hasBodyToken = Object.hasOwn(body, "token");
    const bodyPayload = hasBodyToken
      ? callbackApplication(this.verify(body["token"]), false)
      : undefined;
    const payload = bodyPayload ?? headerPayload;
    if (!payload) return fail(401, "office_callback_invalid");
    if (
      headerPayload &&
      bodyPayload &&
      !isDeepStrictEqual(headerPayload, bodyPayload)
    )
      return fail(401, "office_callback_body_mismatch");
    const application = Object.fromEntries(
      Object.entries(body).filter(([key]) => key !== "token"),
    );
    // A token-only envelope has no unsigned fields; native adjacent fields must all agree.
    if (
      (!hasBodyToken || Object.keys(application).length > 0) &&
      !isDeepStrictEqual(payload, application)
    )
      return fail(401, "office_callback_body_mismatch");
    return payload;
  }

  // ========================================================================
  // The product has already decided its entitlement and document permissions.
  // ========================================================================
  async create(caller: OfficeCaller, input: OfficeSessionInput) {
    const config = this.configuration(true),
      binding = await this.store.productBinding(caller);
    if (!binding) return fail(401, "office_product_identity_invalid");
    if (
      !record(input) ||
      Object.keys(input).some(
        (key) =>
          ![
            "resourceId",
            "version",
            "title",
            "fileType",
            "mode",
            "downloadUrl",
            "saveCallbackUrl",
            "permissions",
          ].includes(key),
      )
    )
      return fail(400, "office_request_invalid");
    for (const value of [input.resourceId, input.version]) {
      if (
        typeof value !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)
      )
        fail(400, "office_resource_invalid");
    }
    if (
      typeof input.title !== "string" ||
      !input.title.trim() ||
      input.title.length > 255 ||
      /[\u0000-\u001f]/.test(input.title) ||
      !["docx", "xlsx", "pptx"].includes(input.fileType) ||
      !["view", "edit"].includes(input.mode)
    )
      return fail(400, "office_request_invalid");
    const download = remoteFileUrl(input.downloadUrl),
      callback = remoteFileUrl(input.saveCallbackUrl);
    if (
      !binding.origins.includes(download.origin) &&
      !this.sources.some(
        (source) =>
          download.origin === source.origin &&
          download.pathname.startsWith(source.pathPrefix),
      )
    )
      return fail(400, "office_file_source_untrusted");
    if (!binding.origins.includes(callback.origin))
      return fail(400, "office_save_origin_untrusted");
    const permissions = input.permissions;
    if (
      permissions !== undefined &&
      (!record(permissions) ||
        Object.entries(permissions).some(
          ([key, value]) =>
            !["download", "print", "copy", "comment", "review"].includes(key) ||
            typeof value !== "boolean",
        ))
    )
      return fail(400, "office_request_invalid");
    const id = randomUUID(),
      key = createHash("sha256")
        .update(
          JSON.stringify([
            binding.productId,
            caller.releaseChannel,
            caller.workspaceId,
            input.resourceId,
            input.version,
          ]),
        )
        .digest("hex");
    const session: OfficeSession = {
      id,
      productId: binding.productId,
      caller,
      resourceId: input.resourceId,
      version: input.version,
      documentKey: key,
      mode: input.mode,
      saveCallbackUrl: callback.href,
      callbackEvents: [],
    };
    await this.store.insert(session, binding.productId);
    const editorConfig = {
      documentType: ({ docx: "word", xlsx: "cell", pptx: "slide" } as const)[
        input.fileType
      ],
      document: {
        fileType: input.fileType,
        key,
        title: input.title,
        url: download.href,
        permissions: { ...permissions, edit: input.mode === "edit" },
      },
      editorConfig: {
        mode: input.mode,
        user: { id: caller.userId },
        callbackUrl: `${config.callback}/platform/office/sessions/${id}/callback`,
        customization: { autosave: true, forcesave: true },
      },
      exp: Math.floor(this.now() / 1000) + ADMISSION_SECONDS,
    };
    return {
      sessionId: id,
      resourceId: input.resourceId,
      version: input.version,
      documentServerOrigin: config.server,
      editorConfig: { ...editorConfig, token: this.sign(editorConfig) },
      saveState: "product_save_required",
    };
  }

  // ========================================================================
  // Native callbacks are acknowledged only after the product confirms storage.
  // ========================================================================
  async callback(id: string, header: string | undefined, body: unknown) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new OfficeError(503, "office_callback_timeout");
        controller.abort(error);
        reject(error);
      }, CALLBACK_BUDGET_MS);
    });
    try {
      return await Promise.race([
        this.receiveCallback(id, header, body, controller.signal),
        expired,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async receiveCallback(
    id: string,
    header: string | undefined,
    body: unknown,
    signal: AbortSignal,
  ) {
    const config = this.configuration(false);
    if (!UUID.test(id) || !record(body))
      return fail(400, "office_callback_invalid");
    const payload = this.callbackPayload(header, body);
    const row = await this.store.read(id);
    signal.throwIfAborted();
    if (!row) return fail(404, "office_session_not_found");
    const status = payload["status"];
    if (
      payload["key"] !== row.documentKey ||
      typeof status !== "number" ||
      ![1, 2, 3, 4, 6, 7].includes(status)
    )
      return fail(400, "office_callback_scope_invalid");
    const save = status === 2 || status === 6;
    if (save && row.mode !== "edit")
      return fail(403, "office_read_only_session");
    const url = save ? remoteFileUrl(payload["url"]) : null;
    if (url && url.origin !== config.server)
      return fail(400, "office_save_origin_untrusted");
    const event: OfficeEvent = {
      eventId: createHash("sha256")
        .update(callbackJson([id, payload]))
        .digest("hex"),
      status,
      saveUrl: url?.href ?? null,
      receivedAt: new Date(this.now()).toISOString(),
    };
    if (row.callbackEvents.some((old) => old.eventId === event.eventId))
      return { error: 0 };
    await this.options.saveTransport.deliver(
      row,
      {
        type: "office.document.save",
        id: event.eventId,
        sessionId: id,
        documentKey: row.documentKey,
        resourceId: row.resourceId,
        version: row.version,
        status,
        saveUrl: event.saveUrl,
        workspace_id: row.caller.workspaceId,
        tenant_id: row.caller.tenantId,
        product: row.caller.productCode,
        release_channel: row.caller.releaseChannel,
        occurred_at: Math.floor(this.now() / 1000),
        forcesavetype:
          typeof payload["forcesavetype"] === "number" &&
          Number.isInteger(payload["forcesavetype"])
            ? payload["forcesavetype"]
            : null,
        lastsave:
          typeof payload["lastsave"] === "number" &&
          Number.isFinite(payload["lastsave"])
            ? payload["lastsave"]
            : null,
      },
      signal,
    );
    signal.throwIfAborted();
    // The product has saved the bytes; do not retain temporary signed URLs.
    await this.store.append(id, { ...event, saveUrl: null });
    return { error: 0 };
  }
}
