/**
 * token-exchange.service.ts — RFC 8693 token exchange grant (T1, product_210 §3).
 *
 * Mints short-lived S2S tokens for product↔product calls, replacing
 * `AUTH_INTERNAL_TOKEN` as the long-term direction (product_210 §1/§5).
 * Two modes (product_210 §3.2):
 *  - OBO (on-behalf-of): the caller presents a `subject_token` — a real user
 *    access_token this IdP issued. Context (org/workspace/sub) is read from
 *    that token, not trusted from the request body — the caller cannot forge
 *    a workspace it has no user session in.
 *  - service: no subject_token; the caller declares `workspace_id` (+ optional
 *    `org_id`) explicitly. D2 gates minting on the caller product holding real
 *    coverage of that workspace (active/trialing subscription OR a provisioned
 *    state) — "you can only speak for a workspace you're actually opened in".
 *
 * Claims follow product_210 §3.1 exactly: `aud` = target product_code (single
 * value), `act.sub` = caller product_code, `org_id`/`workspace_id`, `mode`,
 * `scope = tool:{target}` (product-level, D3). `sub` is present only in OBO
 * mode (service-mode tokens have no user behind them). TTL = 300s,
 * not-refreshable (D1) — the caller re-exchanges on expiry.
 *
 * The provider (被调方) verification obligations (§3.3: RS256-only, kid
 * lookup, iss/aud/exp/act.sub checks, never accept AUTH_INTERNAL_TOKEN for
 * this) are NOT this file's concern — they land wherever a tool endpoint
 * verifies inbound S2S tokens: per-provider for T3, and — for the platform's
 * own `/platform/*`/`/usage/*` endpoints — `PlatformAuthGuard` (T2, scoped
 * to those three routers only — NOT `InternalAuthGuard`, which protects
 * operator/account admin-internal routers and must never accept this
 * grant's tokens), which accepts `aud = PLATFORM_S2S_AUDIENCE` tokens
 * minted by this same grant.
 *
 * Fourth minting shape (decision 3 PR C, 2026-10-04 — L3 分层设计 §4.3 形态 A,
 * E3a 的前置件): the **delegated reporter** ticket. atlas (L1, the platform's
 * only inference metering entry) attributes every served inference to the
 * CALLER product (ADR-013 D1), so it needs a platform-face ticket that does
 * not name a product at all: `aud = vxture`, `act.sub = "atlas"`, `mode =
 * service`, `delegated: true`, **no workspace_id**. platform-api's
 * `scopeToS2sCaller` reads `delegated` and takes the request's declared
 * product as the ATTRIBUTED product (still catalog-resolved) and the declared
 * workspace as-is. See `exchangeDelegatedReporter`.
 */
import {
  BadRequestException,
  Inject,
  Optional,
  Injectable,
  Logger,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { OidcKeyService } from "./oidc-key.service";
import { OPERATIONS_PG_POOL } from "../operations.pool";
// ⚠️ 跨层引用: IAM persists live product operations authority.
import {
  OperationsExecutionService,
  type OperationsEmployee,
  type OperationsSessionCheck,
} from "@vxture/service-iam";

// Inline the DI token (same idiom as app-scope.resolver.ts): avoid importing
// SubscriptionModule directly here, which pulls NestJS module-level code that
// breaks vitest in auth-bff's test scope. SubscriptionModule is already
// imported into AppModule, so the token resolves at runtime regardless.
const COMMERCE_PG_POOL = "COMMERCE_PG_POOL";

/**
 * TD-034: support.audit_logs.actor_type has no value that fits "the caller
 * was a product/client, not a person" — this is the platform-wide zero-UUID
 * sentinel already used for the same "no real actor" purpose elsewhere (e.g.
 * services/model/platform's COMMERCE_SENTINEL_UUID). actor_type='system'
 * pairs with it here rather than inventing a new per-package sentinel.
 */
const AUDIT_SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-000000000000";

export const TOKEN_EXCHANGE_GRANT_TYPE =
  "urn:ietf:params:oauth:grant-type:token-exchange";
export const TOKEN_EXCHANGE_ISSUED_TOKEN_TYPE =
  "urn:ietf:params:oauth:token-type:access_token";
/** D1: short enough that a leaked/transitively-forwarded token has little value. */
export const TOKEN_EXCHANGE_TTL_SECONDS = 300;
/**
 * T2 (product_210 §3.5/§8): the platform itself as a token-exchange target —
 * for the platform-face endpoints (`/platform/*`, `/usage/*`) migrating off
 * `AUTH_INTERNAL_TOKEN`. L0/vxture is explicitly NOT a row in
 * product.products (product_100 §1: "L0 不是产品"), so no product has this
 * code today. `resolveTargetProductCode` still checks product.products
 * FIRST and only falls back to this sentinel when no real row matches
 * (post-review hardening, 2026-07-12) — the DB stays authoritative, so a
 * hypothetical future product literally named "vxture" would win over the
 * sentinel rather than being silently shadowed by it.
 */
export const PLATFORM_S2S_AUDIENCE = "vxture";
/** Workspace discovery is a separate read-only grant, never a supply token. */
export const PROVISIONING_READ_SCOPE = "provisioning:read";

/**
 * What an allowlisted platform-level caller may mint. One grant per member —
 * the two shapes are deliberately disjoint, so membership never says more
 * than the member needs:
 *
 *  - `"workspace-service"`: service-mode tokens for a platform-level target
 *    (atlas / runos) or a product, declaring an explicit `workspace_id`
 *    (`exchangePlatformCaller`). `aud = vxture` is refused on this grant.
 *  - `"delegated-reporter"`: exactly one shape — `aud = vxture`,
 *    `delegated: true`, no workspace (`exchangeDelegatedReporter`). Any other
 *    audience is refused on this grant.
 */
type PlatformCallerGrant =
  | "workspace-service"
  | "delegated-reporter"
  | "health-reader";

/**
 * Platform-level caller allowlist (2026-07-28, atlas C2/C3 wiring line):
 * confidential platform BFFs that are not themselves products (productCode
 * null) but need to mint service-mode tokens without asserting a product
 * identity. Deliberately an explicit allowlist, not "any platform-level
 * client" — keeps the blast radius of this bypass scoped and auditable.
 *
 *  - `console` (2026-07-28): proxies tenant model/grant/quota/usage reads to
 *    atlas and needs a signed S2S token (atlas's S2sAuthGuard has no
 *    shared-secret fallback). Its own session middleware, not this service,
 *    establishes the workspace binding before this code path is reached.
 *  - `atlas` (2026-10-04, decision 3 PR C): the L1 reporter. It reports
 *    inference usage under the CALLER product (ADR-013 D1) and reads C2 for
 *    that product, so it can never satisfy `act.sub == product`; it gets the
 *    delegated-reporter shape instead. Built once per L1 reporter — the Nth
 *    L3 product still needs zero platform code (owner 铁律; L3 分层设计 D9).
 *
 * Naming: E3a 设计 §3.1 (one allowlist, atlas joins it); ticket shape: L3
 * 分层设计 §4.3 形态 A (`delegated: true`, not a `caller_kind` claim).
 */
const PLATFORM_LEVEL_S2S_CALLERS: ReadonlyMap<string, PlatformCallerGrant> =
  new Map([
    ["console", "workspace-service"],
    ["atlas", "delegated-reporter"],
    ["runos", "delegated-reporter"],
    // `platform-api` (2026-10-09, #562): the unattended model-health watchdog.
    // It has no human operator session and no workspace — it only needs to READ
    // Atlas health — so it gets a workspace-less `health:<target>` ticket, a
    // third grant disjoint from both `tool:` (supply) and `mgmt:` (management).
    // Atlas accepts it only on `GET /s2s/health` via HealthReadGuard.
    ["platform-api", "health-reader"],
  ]);

/**
 * Platform-level *target* allowlist (2026-09-23, L1-out-of-catalog line) —
 * the mirror image of the caller allowlist above.
 *
 * atlas and runos are the platform's own infrastructure (model gateway /
 * runtime), in the same class as opera/admin/console: not customer-facing
 * subscription goods. Until today they sat in `product.products` purely so
 * that `resolveTargetProductCode` could find them — i.e. **a catalog row was
 * doing an OIDC client's job**, and removing them from the catalog would have
 * killed karda/arda's C1 outbound *and* opera/admin's own management-plane
 * calls (`aud = "atlas"`).
 *
 * So the question "does this audience exist?" moves to where it belongs: the
 * client table. Deliberately an explicit set rather than "any active
 * platform-level client" — website/console/admin/ruyin are downstream
 * callers, never S2S targets, and minting `aud = "website"` tokens nothing
 * can ever verify is not a capability worth acquiring by accident. Same
 * reasoning, and same shape, as PLATFORM_LEVEL_S2S_CALLERS.
 *
 * Membership here is necessary, not sufficient: the row must still exist and
 * be `status = 'active'` platform-level. That split is the point — this set
 * says *which* clients may be targets, the DB says *whether one counts right
 * now*. A disabled atlas stops being a valid audience without a code change.
 */
const PLATFORM_LEVEL_S2S_TARGETS = new Set(["atlas", "runos", "office"]);

export interface TokenExchangeCaller {
  /** The authenticated client_id (product_210 §2: caller's existing confidential client). */
  clientId: string;
  /** Resolved product_code for that client, or null for a platform-level client. */
  productCode: string | null;
}

export interface TokenExchangeRequest {
  taskId?: string | undefined;
  runId?: string | undefined;
  callId?: string | undefined;
  taskGrantId?: string | undefined;
  subjectTokenType?: string | undefined;
  /** Target product_code — becomes the minted token's `aud`. */
  audience: string | undefined;
  /** OBO mode when present: a user access_token this IdP issued. */
  subjectToken: string | undefined;
  /** service mode: explicit workspace context (required when no subject_token). */
  workspaceId: string | undefined;
  orgId: string | undefined;
  /** Explicit product-wide reconciliation grant; absent for existing grants. */
  scope?: string | undefined;
}

export interface TokenExchangeResult {
  accessToken: string;
  expiresIn: number;
  executionId?: string;
  scope?: string;
}

@Injectable()
export class TokenExchangeService {
  private readonly logger = new Logger(TokenExchangeService.name);

  constructor(
    @Inject(COMMERCE_PG_POOL) private readonly pool: Pool,
    @Inject(OidcKeyService) private readonly keys: OidcKeyService,
    @Optional()
    @Inject(OPERATIONS_PG_POOL)
    private readonly executionPool?: Pool,
  ) {}

  /** @param caller Authenticated product client. @param req Explicit operations fields. @param employee Verified employee/session or null. @param checkSession IdP live session check. @returns Restricted service token. */
  async exchangeOperations(
    caller: TokenExchangeCaller,
    req: TokenExchangeRequest,
    employee: OperationsEmployee | null,
    checkSession: OperationsSessionCheck,
  ): Promise<TokenExchangeResult> {
    const authority = new OperationsExecutionService(
      this.executionPool ?? this.pool,
      checkSession,
    );
    const { execution, productCode, environment } = await authority.admit(
      caller.clientId,
      employee,
      {
        taskId: req.taskId ?? "",
        runId: req.runId ?? "",
        callId: req.callId ?? "",
        audience: req.audience ?? "",
        ...(req.taskGrantId ? { taskGrantId: req.taskGrantId } : {}),
      },
    );
    const now = Math.floor(Date.now() / 1000),
      expires = Math.floor(execution.expires_at.getTime() / 1000),
      ttl = expires - now;
    if (ttl <= 0) throw new BadRequestException("invalid_grant");
    return {
      accessToken: this.keys.sign(
        {
          act: { sub: productCode },
          mode: "service",
          scope: `tool:${execution.audience}`,
          profile: "cost-subject-v1",
          cost_subject_id: execution.subject_id,
          environment,
          purpose: "product_operations",
          execution_id: execution.id,
          authz_ref: execution.authz_ref,
          task_id: execution.task_id,
          call_id: execution.call_id,
        },
        {
          audience: execution.audience,
          expiresInSec: ttl,
          jwtid: randomUUID(),
        },
      ),
      expiresIn: ttl,
      executionId: execution.id,
      scope: `tool:${execution.audience}`,
    };
  }

  async exchange(
    caller: TokenExchangeCaller,
    req: TokenExchangeRequest,
  ): Promise<TokenExchangeResult> {
    if (req.scope?.startsWith("runtime:")) {
      return this.exchangeRuntimeGateway(caller, req);
    }
    if (req.scope === PROVISIONING_READ_SCOPE) {
      return this.exchangeProvisioningReader(caller, req);
    }
    // Operator-OBO (product_250 M-1, batch B): a workforce-realm RP (admin —
    // and later the capability-console shell) presents its operator's access
    // token to mint a management-plane token for a provider (aud=atlas/...).
    // Dispatched before the product-caller gate below, because these callers
    // are platform-level clients (productCode null) which T1 rightly rejects.
    if (req.subjectToken) {
      const subjClaims = this.tryVerify(req.subjectToken);
      if (subjClaims && subjClaims["userType"] === "operator") {
        return this.exchangeOperator(caller, req, subjClaims);
      }
    }
    const platformGrant =
      !req.subjectToken && !caller.productCode
        ? PLATFORM_LEVEL_S2S_CALLERS.get(caller.clientId)
        : undefined;
    if (platformGrant === "delegated-reporter") {
      return this.exchangeDelegatedReporter(caller, req);
    }
    if (platformGrant === "health-reader") {
      return this.exchangeHealthReader(caller, req);
    }
    if (platformGrant === "workspace-service") {
      return this.exchangePlatformCaller(caller, req);
    }
    if (!caller.productCode) {
      // A platform-level client (website/console/admin) has no product
      // identity to assert via act.sub — it is not a valid T1 caller,
      // unless it's in PLATFORM_LEVEL_S2S_CALLERS (handled above).
      throw new BadRequestException("invalid_client");
    }
    if (!req.audience) {
      throw new BadRequestException("invalid_request");
    }
    const target = await this.resolveTargetProductCode(req.audience);
    if (!target) {
      throw new BadRequestException("invalid_target");
    }

    // Office session creation has no service-mode or unattended fallback.
    if (target === "office" && !req.subjectToken) {
      throw new BadRequestException("invalid_request");
    }

    const context = req.subjectToken
      ? await this.resolveOboContext(req.subjectToken, caller.clientId)
      : await this.resolveServiceContext(caller.productCode, req);

    const lifecycleClient =
      target === PLATFORM_S2S_AUDIENCE || target === "office"
        ? await this.resolveLifecycleClient(caller)
        : undefined;
    // Explicit jti (rather than letting sign() generate one internally) so
    // the audit record below cites the exact id the issued token carries.
    const jti = randomUUID();
    const accessToken = this.keys.sign(
      {
        act: { sub: caller.productCode },
        ...(lifecycleClient ?? {}),
        org_id: context.orgId,
        tenant_id: context.tenantId,
        workspace_id: context.workspaceId,
        mode: context.mode,
        scope: `tool:${target}`,
      },
      {
        audience: target,
        // exactOptionalPropertyTypes: omit the key entirely in service mode
        // rather than passing `subject: undefined`.
        ...(context.sub !== undefined ? { subject: context.sub } : {}),
        expiresInSec: TOKEN_EXCHANGE_TTL_SECONDS,
        jwtid: jti,
      },
    );
    await this.recordAudit({
      jti,
      callerProduct: caller.productCode,
      targetProduct: target,
      mode: context.mode,
      workspaceId: context.workspaceId,
      orgId: context.orgId,
      tenantId: context.tenantId,
    });
    return { accessToken, expiresIn: TOKEN_EXCHANGE_TTL_SECONDS };
  }

  /**
   * Mint discovery authority for one registered product, without a workspace.
   * The caller is authenticated by OidcService before reaching this method.
   * @param caller - Authenticated confidential client and its catalog identity.
   * @param req - Explicit read scope with no person or tenant context.
   * @returns A non-refreshable, 300-second reconciliation token.
   * @throws {BadRequestException} If context, audience, or product binding is invalid.
   */
  private async exchangeProvisioningReader(
    caller: TokenExchangeCaller,
    req: TokenExchangeRequest,
  ): Promise<TokenExchangeResult> {
    if (!caller.productCode) throw new BadRequestException("invalid_client");
    if (req.audience !== PLATFORM_S2S_AUDIENCE) {
      throw new BadRequestException("invalid_target");
    }
    if (
      req.subjectToken !== undefined ||
      req.workspaceId !== undefined ||
      req.orgId !== undefined
    ) {
      throw new BadRequestException("invalid_request");
    }
    const result = await this.pool.query<{
      product_code: string;
      release_channel: string;
    }>(
      `select p.product_code, c.release_channel from appoidc.oidc_clients c
         join product.products p on p.id = c.product_id
        where c.client_id = $1 and c.status = 'active'
          and c.client_kind = 'product'
          and c.token_endpoint_auth_method <> 'none'
          and p.product_code = $2 and p.status = 'active'
          and p.deleted_at is null`,
      [caller.clientId, caller.productCode],
    );
    if (
      result.rows[0]?.product_code !== caller.productCode ||
      !["stable", "beta", "canary"].includes(
        result.rows[0]?.release_channel ?? "",
      )
    ) {
      throw new BadRequestException("invalid_client");
    }
    const jti = randomUUID();
    const accessToken = this.keys.sign(
      {
        act: { sub: caller.productCode },
        client_id: caller.clientId,
        release_channel: result.rows[0]!.release_channel,
        mode: "service",
        scope: PROVISIONING_READ_SCOPE,
      },
      {
        audience: PLATFORM_S2S_AUDIENCE,
        expiresInSec: TOKEN_EXCHANGE_TTL_SECONDS,
        jwtid: jti,
      },
    );
    await this.recordAudit({
      jti,
      callerProduct: caller.productCode,
      targetProduct: PLATFORM_S2S_AUDIENCE,
      mode: "service",
      workspaceId: "",
      orgId: null,
    });
    return { accessToken, expiresIn: TOKEN_EXCHANGE_TTL_SECONDS };
  }

  /**
   * Resolve channel from the authenticated registered client, never from request data.
   * @param caller - The confidential client already authenticated by the token endpoint.
   * @returns Signed claim fields bound to its current active product registration.
   * @throws {BadRequestException} If the registration is missing or invalid.
   */
  private async resolveLifecycleClient(
    caller: TokenExchangeCaller,
  ): Promise<{ client_id: string; release_channel: string }> {
    const result = await this.pool.query<{ release_channel: string }>(
      `select c.release_channel from appoidc.oidc_clients c
        join product.products p on p.id = c.product_id
        where c.client_id = $1 and p.product_code = $2
          and c.status = 'active' and c.client_kind = 'product'
          and c.token_endpoint_auth_method <> 'none'
          and p.status = 'active' and p.deleted_at is null`,
      [caller.clientId, caller.productCode],
    );
    const channel = result.rows[0]?.release_channel;
    if (!channel || !["stable", "beta", "canary"].includes(channel))
      throw new BadRequestException("invalid_client");
    return { client_id: caller.clientId, release_channel: channel };
  }

  /**
   * Explicit runtime platform delegation. Ordinary product OBO remains single-audience.
   * The gateway keeps the Console subject token server-side; all actor facts come
   * from current product enrollment and current durable customer membership.
   */
  private async exchangeRuntimeGateway(
    caller: TokenExchangeCaller,
    req: TokenExchangeRequest,
  ): Promise<TokenExchangeResult> {
    const scope =
      /^runtime:atlas:([a-z][a-z0-9_-]{0,63}):([A-Za-z0-9][A-Za-z0-9_.:/-]{0,127})$/.exec(
        req.scope ?? "",
      );
    if (
      caller.clientId !== "runtime-gateway" ||
      caller.productCode !== null ||
      !scope ||
      req.audience !== "atlas" ||
      !req.subjectToken ||
      req.workspaceId !== undefined ||
      req.orgId !== undefined
    )
      throw new BadRequestException("invalid_request");
    const claims = this.tryVerify(req.subjectToken),
      uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    if (
      !claims ||
      claims["aud"] !== "ruyin-desktop" ||
      claims["userType"] === "operator" ||
      (claims["realm"] !== undefined && claims["realm"] !== "customer") ||
      typeof claims["sub"] !== "string" ||
      !claims["sub"].startsWith("usr_") ||
      !uuid.test(claims["sub"].slice(4)) ||
      typeof claims["sid"] !== "string" ||
      typeof claims["active_workspace"] !== "string" ||
      !uuid.test(claims["active_workspace"]) ||
      typeof claims["active_org"] !== "string" ||
      !uuid.test(claims["active_org"]) ||
      typeof claims["exp"] !== "number" ||
      !Number.isFinite(claims["exp"]) ||
      claims["exp"] <= Date.now() / 1000
    )
      throw new BadRequestException("invalid_request");
    const row = (
      await this.pool.query<{
        product_code: string;
        client_id: string;
        release_channel: string;
      }>(
        `
SELECT p.product_code,c.client_id,c.release_channel
FROM session.auth_sessions s
JOIN session.oidc_session_clients binding ON binding.sid=s.sid AND binding.client_id='ruyin-desktop'
JOIN appoidc.oidc_clients source ON source.client_id=binding.client_id AND source.realm='customer' AND source.client_kind='platform' AND source.status='active' AND source.token_endpoint_auth_method='client_secret_basic'
JOIN account.users u ON u.id=s.user_id AND u.status='active' AND u.deleted_at IS NULL
JOIN tenancy.tenant_memberships tm ON tm.user_id=u.id AND tm.tenant_id=$4 AND tm.status='active'
JOIN tenancy.tenants t ON t.id=tm.tenant_id AND t.status='active' AND t.deleted_at IS NULL
JOIN tenancy.workspaces w ON w.id=$3 AND w.tenant_id=t.id AND w.status='active' AND w.deleted_at IS NULL
JOIN tenancy.workspace_memberships wm ON wm.workspace_id=w.id AND wm.tenant_id=t.id AND wm.user_id=u.id AND wm.status='active'
JOIN product.products p ON p.product_code=$5 AND p.status='active' AND p.deleted_at IS NULL
JOIN product.runtime_gateway_profiles rg ON rg.product_id=p.id AND rg.capability=$6 AND rg.release_channel='stable' AND rg.enabled
JOIN appoidc.oidc_clients c ON c.client_id=rg.product_client_id AND c.product_id=p.id AND c.client_kind='product' AND c.realm='customer' AND c.status='active' AND c.release_channel=rg.release_channel AND c.token_endpoint_auth_method='client_secret_basic'
WHERE s.sid=$1 AND s.user_id=$2 AND s.realm='customer' AND s.status='active' AND s.revoked_at IS NULL AND s.expires_at>now()
AND s.active_workspace_id=w.id AND s.active_org_id=t.id
AND EXISTS(SELECT 1 FROM appoidc.oidc_clients gateway WHERE gateway.client_id='runtime-gateway' AND gateway.client_kind='platform' AND gateway.realm='customer' AND gateway.status='active' AND gateway.token_endpoint_auth_method='client_secret_basic')
AND EXISTS(SELECT 1 FROM appoidc.oidc_clients target WHERE target.client_id='atlas' AND target.client_kind='platform' AND target.status='active')
AND EXISTS(SELECT 1 FROM metering.subscriptions sub JOIN product.plan_versions pv ON pv.id=sub.plan_version_id AND pv.is_locked
 JOIN product.plan_components pc ON pc.plan_version_id=sub.plan_version_id AND pc.product_id=p.id
 JOIN metering.product_seats seat ON seat.subscription_id=sub.id AND seat.workspace_id=w.id AND seat.product_id=p.id AND seat.user_id=u.id AND seat.revoked_at IS NULL
 WHERE sub.workspace_id=w.id AND sub.tenant_id=t.id AND sub.deleted_at IS NULL AND sub.status IN('active','trialing')
 AND sub.start_at<=now() AND(sub.end_at IS NULL OR sub.end_at>now()) AND(sub.status<>'trialing' OR sub.trial_end_at IS NULL OR sub.trial_end_at>now()))`,
        [
          claims["sid"],
          claims["sub"].slice(4),
          claims["active_workspace"],
          claims["active_org"],
          scope[1],
          scope[2],
        ],
      )
    ).rows[0];
    if (
      !row ||
      row.product_code !== scope[1] ||
      row.release_channel !== "stable"
    )
      throw new BadRequestException("runtime_admission_denied");
    const jti = randomUUID(),
      accessToken = this.keys.sign(
        {
          act: { sub: row.product_code },
          client_id: row.client_id,
          release_channel: row.release_channel,
          tenant_id: claims["active_org"],
          org_id: claims["active_org"],
          workspace_id: claims["active_workspace"],
          mode: "obo",
          scope: "tool:atlas",
          azp: "runtime-gateway",
        },
        {
          audience: "atlas",
          subject: claims["sub"],
          expiresInSec: 60,
          jwtid: jti,
        },
      );
    await this.recordAudit({
      jti,
      callerProduct: row.product_code,
      targetProduct: "atlas",
      mode: "obo",
      workspaceId: claims["active_workspace"],
      orgId: claims["active_org"],
      tenantId: claims["active_org"],
    });
    return { accessToken, expiresIn: 60 };
  }

  /** Local verify that reports "not ours/expired" as null instead of throwing. */
  private tryVerify(token: string): Record<string, unknown> | null {
    try {
      return this.keys.verify(token);
    } catch {
      return null;
    }
  }

  /**
   * Operator-OBO mode (product_250 M-1): mint a short-lived management-plane
   * token carrying the OPERATOR's identity for a provider audience. Distinct
   * from T1 in every dimension that matters:
   *  - caller = a workforce-realm RP client (platform-level, productCode null),
   *    asserted via the same single-audience discipline as T1 OBO — the
   *    presented operator token must have been minted FOR this exact caller;
   *  - subject = a person (opr_<id>), not a service;
   *  - no org/workspace context (operators are global, dataScope=global) and
   *    scope = `mgmt:{target}` — structurally distinguishable from S2S
   *    `tool:{target}` tokens so a management token can never pass a supply-
   *    surface guard by accident (and vice versa).
   * The platform sentinel audience is refused: management tokens target real
   * provider products only.
   *
   * **`amr` and `operator_role` are deliberately NOT minted** (owner
   * 2026-08-13; `product_250` v0.4 §M-2 补注). They used to be mirrored from
   * the operator session so a provider could gate high-stakes endpoints on
   * step-up freshness. That clause is withdrawn: step-up is judged from
   * `admin.operator_permission.requires_step_up` and executed by the console
   * at the moment of the action — a provider has no UI, cannot run the
   * ceremony, and `amr` only ever said "this session logged in with MFA,
   * possibly eight hours ago", which is a session-level property standing in
   * for an operation-level one. Atlas removed the guard that read `amr` and
   * the parsing of both claims (vxture-atlas#167/#169); runos never read
   * either. The test is whether a claim has a reject branch somewhere — these
   * two had none left, so they stop being minted rather than sitting in the
   * token implying a check that no longer happens.
   *
   * Note the operator SESSION token still carries `operator_role`
   * (oidc.service.ts) — admin-bff and opera-bff read it. Only the OBO mint
   * for provider audiences drops it.
   */
  private async exchangeOperator(
    caller: TokenExchangeCaller,
    req: TokenExchangeRequest,
    subjClaims: Record<string, unknown>,
  ): Promise<TokenExchangeResult> {
    if (caller.productCode !== null || subjClaims["aud"] !== caller.clientId) {
      throw new BadRequestException("invalid_request");
    }
    if (!req.audience || req.audience === PLATFORM_S2S_AUDIENCE) {
      throw new BadRequestException("invalid_target");
    }
    const target = await this.resolveTargetProductCode(req.audience);
    if (!target || target === PLATFORM_S2S_AUDIENCE) {
      throw new BadRequestException("invalid_target");
    }
    const sub = subjClaims["sub"];
    if (typeof sub !== "string" || !sub) {
      throw new BadRequestException("invalid_request");
    }
    const jti = randomUUID();
    const accessToken = this.keys.sign(
      {
        act: { sub: caller.clientId },
        mode: "operator",
        userType: "operator",
        realm: "workforce",
        scope: `mgmt:${target}`,
      },
      {
        audience: target,
        subject: sub,
        expiresInSec: TOKEN_EXCHANGE_TTL_SECONDS,
        jwtid: jti,
      },
    );
    await this.recordAudit({
      jti,
      callerProduct: caller.clientId,
      targetProduct: target,
      mode: "operator",
      workspaceId: "",
      orgId: null,
    });
    return { accessToken, expiresIn: TOKEN_EXCHANGE_TTL_SECONDS };
  }

  /**
   * Platform-caller mode (2026-07-28): an allowlisted platform-level BFF
   * (PLATFORM_LEVEL_S2S_CALLERS, productCode null) mints a service-mode
   * token declaring an explicit workspace_id, without asserting a product
   * identity via act.sub — act.sub becomes the caller's own client_id
   * instead (e.g. "console"), so a provider can distinguish "the platform's
   * console surface asked on a tenant's behalf" from "product X called for
   * its own execution".
   *
   * Deliberately reuses `mode: "service"` (not a new mode value) — the
   * shape is the same (no subject_token, explicit workspace_id) and a new
   * mode would need every provider's guard to accept it; providers that
   * already accept T1 service-mode tokens need no change on their end.
   *
   * No D2 coverage check here (there is no caller product to check
   * subscription coverage for): workspace legitimacy is the caller's own
   * responsibility, already established by its session middleware before
   * this endpoint is reached — these are same-trust-boundary confidential
   * clients (the allowlist), not external parties.
   */
  private async exchangePlatformCaller(
    caller: TokenExchangeCaller,
    req: TokenExchangeRequest,
  ): Promise<TokenExchangeResult> {
    if (!req.audience) {
      throw new BadRequestException("invalid_request");
    }
    const target = await this.resolveTargetProductCode(req.audience);
    if (!target || target === PLATFORM_S2S_AUDIENCE) {
      throw new BadRequestException("invalid_target");
    }
    if (!req.workspaceId) {
      throw new BadRequestException("invalid_request");
    }
    const tenantId = await this.resolveTenantId(req.workspaceId);
    const jti = randomUUID();
    const accessToken = this.keys.sign(
      {
        act: { sub: caller.clientId },
        org_id: req.orgId ?? null,
        tenant_id: tenantId,
        workspace_id: req.workspaceId,
        mode: "service",
        scope: `tool:${target}`,
      },
      {
        audience: target,
        expiresInSec: TOKEN_EXCHANGE_TTL_SECONDS,
        jwtid: jti,
      },
    );
    await this.recordAudit({
      jti,
      callerProduct: caller.clientId,
      targetProduct: target,
      mode: "service",
      workspaceId: req.workspaceId,
      orgId: req.orgId ?? null,
      tenantId,
    });
    return { accessToken, expiresIn: TOKEN_EXCHANGE_TTL_SECONDS };
  }

  /**
   * Delegated-reporter mode (decision 3 PR C, 2026-10-04): an allowlisted L1
   * reporter (grant `"delegated-reporter"`, today only atlas) mints the one
   * platform-face ticket that carries **no product and no workspace**:
   *
   *   aud = vxture · act.sub = <reporter client_id> · mode = service ·
   *   delegated = true · scope = tool:vxture · TTL 300s (D1, re-exchanged on
   *   expiry — the reporter caches one ticket for every workspace it serves)
   *
   * Why this shape and not the product-caller one: atlas reports inference
   * usage under the CALLER product (ADR-013 D1) and reads C2 for that
   * product. A product ticket binds `act.sub == product` and one
   * `workspace_id` at mint time; a reporter speaks for many products across
   * many workspaces per minute, and none of them is itself. So the binding
   * moves to the request: platform-api's `scopeToS2sCaller` takes the
   * declared product as the ATTRIBUTED product (it must still resolve in the
   * catalog — L0/L1 never do, so `product = "atlas"` stays 400
   * `unknown_product`) and the declared workspace as-is.
   *
   * Refusals, each one shape only:
   *   · audience ≠ vxture → `invalid_target` (a reporter mints nothing else);
   *   · workspace_id / org_id present → `invalid_request` (the ticket has no
   *     workspace by design — silently dropping a declared one would let the
   *     caller believe it was bound);
   *   · reporter's client row not `client_kind = 'platform'` → 400
   *     `invalid_client`. The predicate below also requires `status =
   *     'active'`, but over HTTP that half is unreachable: the token endpoint
   *     authenticates the client first (`OidcService.authClient` →
   *     `findEnabledByClientId`, which filters `status = 'active'`) and
   *     answers **401** `invalid_client` for a stopped row before this branch
   *     runs. So "disable the atlas row" reaches atlas as 401, not 400 — both
   *     are non-retryable (080-rp-integration §7). Keeping `status` here is
   *     defence in depth for direct callers (the live-DB itest is one) and
   *     keeps this the same SQL as PLATFORM_LEVEL_S2S_TARGETS: the allowlist
   *     says *who may*, the DB says *whether it counts right now* — stopping
   *     delegated minting needs no code change, which the shared header never
   *     allowed.
   *
   * Blast radius of a stolen ticket = today's shared header (can attribute
   * usage to any catalog product), bounded by 300s and revocable per client
   * row. No D2 coverage check: there is no caller product to check coverage
   * for, and the attributed products' coverage is the consume engine's
   * business (no pool → recorded, not deducted; ADR-013 D10).
   */
  private async exchangeDelegatedReporter(
    caller: TokenExchangeCaller,
    req: TokenExchangeRequest,
  ): Promise<TokenExchangeResult> {
    if (
      caller.clientId === "runos" &&
      (req.workspaceId !== undefined ||
        req.orgId !== undefined ||
        req.scope !== undefined)
    ) {
      throw new BadRequestException("invalid_request");
    }
    if (!req.audience) {
      throw new BadRequestException("invalid_request");
    }
    if (req.audience !== PLATFORM_S2S_AUDIENCE) {
      throw new BadRequestException("invalid_target");
    }
    if (req.workspaceId || req.orgId) {
      throw new BadRequestException("invalid_request");
    }
    const client = await this.pool.query<{ client_id: string }>(
      `select client_id from appoidc.oidc_clients
        where client_id = $1 and status = 'active'
          and client_kind = 'platform'`,
      [caller.clientId],
    );
    if (!client.rows[0]) {
      throw new BadRequestException("invalid_client");
    }
    const jti = randomUUID();
    const accessToken = this.keys.sign(
      {
        act: { sub: caller.clientId },
        mode: "service",
        delegated: true,
        scope: `tool:${PLATFORM_S2S_AUDIENCE}`,
      },
      {
        audience: PLATFORM_S2S_AUDIENCE,
        expiresInSec: TOKEN_EXCHANGE_TTL_SECONDS,
        jwtid: jti,
      },
    );
    await this.recordAudit({
      jti,
      callerProduct: caller.clientId,
      targetProduct: PLATFORM_S2S_AUDIENCE,
      mode: "service",
      workspaceId: "",
      orgId: null,
      delegated: true,
    });
    return { accessToken, expiresIn: TOKEN_EXCHANGE_TTL_SECONDS };
  }

  /**
   * health-reader (#562): mint a workspace-less `health:<target>` service
   * ticket for the platform's model-health watchdog. Unlike delegated-reporter
   * (which only ever mints `aud=vxture`), this one targets a real platform-level
   * S2S audience (atlas) and carries a dedicated `health:` scope — a third plane
   * disjoint from `tool:` (supply) and `mgmt:` (management). Atlas's
   * HealthReadGuard accepts it ONLY on the read-only `GET /s2s/health`; it can
   * reach neither `/v1/*` nor `/capability/*`, so the monitor's blast radius is
   * "read health, nothing else". No workspace/org by design (a fleet-wide
   * monitor has no tenant context).
   */
  private async exchangeHealthReader(
    caller: TokenExchangeCaller,
    req: TokenExchangeRequest,
  ): Promise<TokenExchangeResult> {
    if (!req.audience) {
      throw new BadRequestException("invalid_request");
    }
    if (req.audience !== "atlas") {
      throw new BadRequestException("invalid_target");
    }
    if (req.workspaceId || req.orgId) {
      // A health ticket carries no tenant context; reject rather than silently
      // drop, so a miswired caller is told, not quietly given a narrower token.
      throw new BadRequestException("invalid_request");
    }
    const target = "atlas";
    const targetClient = await this.pool.query<{ client_id: string }>(
      `select client_id from appoidc.oidc_clients
        where client_id = $1 and status = 'active'
          and client_kind = 'platform'`,
      [target],
    );
    if (!targetClient.rows[0]) {
      throw new BadRequestException("invalid_target");
    }
    const client = await this.pool.query<{ client_id: string }>(
      `select client_id from appoidc.oidc_clients
        where client_id = $1 and status = 'active'
          and client_kind = 'platform'`,
      [caller.clientId],
    );
    if (!client.rows[0]) {
      throw new BadRequestException("invalid_client");
    }
    const jti = randomUUID();
    const accessToken = this.keys.sign(
      {
        act: { sub: caller.clientId },
        mode: "service",
        scope: `health:${target}`,
      },
      {
        audience: target,
        expiresInSec: TOKEN_EXCHANGE_TTL_SECONDS,
        jwtid: jti,
      },
    );
    await this.recordAudit({
      jti,
      callerProduct: caller.clientId,
      targetProduct: target,
      mode: "service",
      workspaceId: "",
      orgId: null,
    });
    return { accessToken, expiresIn: TOKEN_EXCHANGE_TTL_SECONDS };
  }

  /**
   * product_210 §6: append-only audit trail for successful token exchanges
   * (actor_type='system' — the caller is a product/client, not a person; see
   * AUDIT_SYSTEM_ACTOR_ID). Best-effort: a write failure must not undo an
   * already-issued token, mirroring provisioning's safeProvisioningHook
   * best-effort convention. Not called on the failure path (product_210 §8's
   * chosen direction scopes this to the success tail; D1's 300s TTL already
   * bounds the abuse window of an unaudited failed attempt).
   */
  private async recordAudit(input: {
    jti: string;
    /** product_code for T1 modes; the workforce client_id for operator mode. */
    callerProduct: string;
    targetProduct: string;
    mode: "obo" | "service" | "operator";
    workspaceId: string;
    orgId: string | null;
    tenantId?: string | null;
    /** delegated-reporter mode only; absent (not `false`) on every other row. */
    delegated?: boolean;
  }): Promise<void> {
    try {
      await this.pool.query(
        `insert into support.audit_logs
           (actor_type, actor_id, action, result, resource_type, resource_id, after, created_at)
         values ('system', $1, 'oidc.token_exchange.issued', 'success', 'oidc_token_exchange', $2, $3, now())`,
        [
          AUDIT_SYSTEM_ACTOR_ID,
          input.jti,
          JSON.stringify({
            caller_product: input.callerProduct,
            target_product: input.targetProduct,
            mode: input.mode,
            workspace_id: input.workspaceId,
            org_id: input.orgId,
            tenant_id: input.tenantId ?? null,
            ...(input.delegated ? { delegated: true } : {}),
          }),
        ],
      );
    } catch (e) {
      this.logger.error(
        `token-exchange audit write failed (jti=${input.jti}): ${(e as Error).message}`,
      );
    }
  }

  /**
   * `tenant_id` claim (vxture-atlas#66 follow-up, platform#170): resolved
   * server-side from the workspace's owning row, not from a caller-declared
   * `org_id` or the session's `active_org` claim — those are both nullable
   * for `personal` tenants (product_210's org concept only covers the
   * `organization` tenant kind), so a token minted for a personal tenant's
   * workspace previously carried no tenancy identity at all. A workspace
   * always has exactly one owning tenant (`tenancy.workspaces.tenant_id`,
   * NOT NULL), so this is always resolvable regardless of tenant kind.
   */
  private async resolveTenantId(workspaceId: string): Promise<string | null> {
    const res = await this.pool.query<{ tenant_id: string }>(
      `select tenant_id from tenancy.workspaces
        where id = $1 and deleted_at is null`,
      [workspaceId],
    );
    return res.rows[0]?.tenant_id ?? null;
  }

  /**
   * Three places an audience can be real, checked in this order:
   *
   *   1. an active catalog product   — the C1 case: `aud` = 产品码, and the
   *      product row carries the "does it still count" semantics (a
   *      suspended product stops being a target, by design).
   *   2. an active platform-level infrastructure client (atlas / runos) —
   *      see PLATFORM_LEVEL_S2S_TARGETS. These are not goods and no longer
   *      have catalog rows (2026-11-04).
   *   3. the L0 sentinel — product_100 §1's "L0 不是产品" means no row exists
   *      for PLATFORM_S2S_AUDIENCE today.
   *
   * DB-first throughout: the sentinel is checked last, rather than
   * short-circuiting on the literal string, so a hypothetical future product
   * literally named "vxture" wins over it instead of being silently shadowed.
   *
   * `deleted_at is null` on branch 1 is load-bearing as of 2026-11-04. It was
   * absent before, and atlas/runos survived their soft-delete only because of
   * that absence — i.e. the system would have been living on a **missing
   * filter**, where adding the obviously-correct filter breaks production and
   * nobody connects the two. Branch 2 makes them reachable for a stated
   * reason, so the filter can go in.
   */
  private async resolveTargetProductCode(
    audience: string,
  ): Promise<string | null> {
    const res = await this.pool.query<{ product_code: string }>(
      `select product_code from product.products
        where product_code = $1 and status = 'active' and deleted_at is null`,
      [audience],
    );
    if (res.rows[0]) {
      return res.rows[0].product_code;
    }
    if (PLATFORM_LEVEL_S2S_TARGETS.has(audience)) {
      const client = await this.pool.query<{ client_id: string }>(
        `select client_id from appoidc.oidc_clients
          where client_id = $1 and status = 'active'
            and client_kind = 'platform'`,
        [audience],
      );
      if (client.rows[0]) {
        return client.rows[0].client_id;
      }
    }
    return audience === PLATFORM_S2S_AUDIENCE ? PLATFORM_S2S_AUDIENCE : null;
  }

  /**
   * OBO: read org/workspace/sub straight off a presented user access_token,
   * self-verified against this IdP's own signing key (`OidcKeyService.verify`
   * — the same check `/userinfo`/`/revoke` do). The caller cannot forge
   * context this way; a malformed/expired/foreign token is rejected outright.
   *
   * Single-audience discipline (product_210 §3.1: "A 的 token 到 B 必拒"):
   * the presented subject_token must have been minted FOR this exact caller
   * (`aud === callerClientId`, mirroring how user access_tokens are minted —
   * `audience: client.clientId` in oidc.service.ts's issueAccessAndId). Without
   * this check, any product could OBO with any user token this IdP ever
   * issued to ANY client, regardless of which client it was meant for —
   * post-review correction, 2026-07-12.
   */
  private async resolveOboContext(
    subjectToken: string,
    callerClientId: string,
  ): Promise<{
    mode: "obo";
    sub: string;
    orgId: string | null;
    tenantId: string | null;
    workspaceId: string;
  }> {
    let claims: Record<string, unknown>;
    try {
      claims = this.keys.verify(subjectToken);
    } catch {
      throw new BadRequestException("invalid_request");
    }
    if (claims["aud"] !== callerClientId) {
      throw new BadRequestException("invalid_request");
    }
    const workspaceId = claims["active_workspace"];
    if (typeof workspaceId !== "string" || !workspaceId) {
      // No active workspace on the presented token — nothing to act on
      // behalf of (also rejects service-mode S2S tokens presented here,
      // which never carry active_workspace).
      throw new BadRequestException("invalid_request");
    }
    const sub = claims["sub"];
    if (typeof sub !== "string" || !sub) {
      throw new BadRequestException("invalid_request");
    }
    const orgId = claims["active_org"];
    const tenantId = await this.resolveTenantId(workspaceId);
    return {
      mode: "obo",
      sub,
      orgId: typeof orgId === "string" ? orgId : null,
      tenantId,
      workspaceId,
    };
  }

  /**
   * service mode: D2 (product_210 §3.2/§9) — the caller product must hold
   * real coverage of the declared workspace, checked directly (no configured
   * allow-list to maintain/drift): an active/trialing subscription OR a
   * provisioned state. Query shape mirrors app-scope.resolver.ts (inlined
   * pool query, same reason: avoid pulling module-level code into this
   * package's test scope).
   */
  private async resolveServiceContext(
    callerProductCode: string,
    req: TokenExchangeRequest,
  ): Promise<{
    mode: "service";
    sub: undefined;
    orgId: string | null;
    tenantId: string | null;
    workspaceId: string;
  }> {
    if (!req.workspaceId) {
      throw new BadRequestException("invalid_request");
    }
    const res = await this.pool.query<{ covered: boolean }>(
      `select (
         exists (
           select 1 from metering.subscriptions ts
           join product.plan_components pc on pc.plan_version_id = ts.plan_version_id
           join product.products prod on prod.id = pc.product_id
           where ts.workspace_id = $1
             and prod.product_code = $2
             and ts.status in ('active', 'trialing')
             and ts.deleted_at is null
         )
         or exists (
           select 1 from provisioning.provisionings pr
           join product.products prod on prod.id = pr.product_id
           where pr.workspace_id = $1
             and prod.product_code = $2
             and pr.status = 'provisioned'
         )
       ) as covered`,
      [req.workspaceId, callerProductCode],
    );
    if (!res.rows[0]?.covered) {
      throw new BadRequestException("invalid_target");
    }
    const tenantId = await this.resolveTenantId(req.workspaceId);
    return {
      mode: "service",
      sub: undefined,
      orgId: req.orgId ?? null,
      tenantId,
      workspaceId: req.workspaceId,
    };
  }
}
