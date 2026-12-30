/**
 * oidc.service.ts - OIDC IdP orchestration (Identity Platform).
 * @package @vxture/bff-auth
 * @description
 *   OIDC IdP endpoints over the new model. Login is delegated to AuthnService
 *   (service-account credentials), the active-org context to ActiveContextService
 *   (service-organization), and token minting to TokenService (RS256 access with
 *   sub+active_org+active_workspace+roles; opaque refresh in session.refresh_tokens).
 *   The legacy HS256/tenant/entitlement path is retired.
 */
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { ProductIdentityReadService } from "./product-identity-read.service";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { SUPPORTED_LOCALES, type Locale } from "@vxture-platform/shared";
import { VxConfigService } from "@vxture/core-config";
import {
  AccountService,
  type PendingSignInNotice,
  type UserView,
} from "@vxture/service-account";
import { ActiveContextService } from "@vxture/service-organization";
import {
  authMethodToAmr,
  OperationsError,
  type OperationsEmployee,
  PgOidcClientRepository,
  PgOperatorAuditRepository,
  PgOperatorRepository,
  PgSigningKeyRepository,
  type OidcClientConfig,
  type OidcClientInfo,
  type OperatorView,
} from "@vxture/service-iam";
import {
  RedisService,
  type OidcCentralSession,
  type OidcLoginChallenge,
  type OperatorMfaPending,
} from "../redis/redis.service";
import {
  parseSessionStatusBody,
  sessionStatusUnauthorized,
  sessionStatusUnavailable,
  type OidcSessionStatus,
} from "./session-status";
import { AuthnService } from "../authn/authn.service";
import { SessionService } from "../authn/session.service";
import { UserOnboardingService } from "../authn/user-onboarding.service";
import { LoginAttemptRepository } from "../token/login-attempt.repository";
import { TokenService } from "../token/token.service";
import { OidcKeyService, type OidcJwk } from "./oidc-key.service";
import { PhoneCodeService } from "@vxture/service-sms";
import { CustomerMfaService } from "./customer-mfa.service";
import { OperatorLoginGuard } from "./operator-login-guard.service";
import {
  OperatorMfaService,
  type TotpEnrollment,
} from "./operator-mfa.service";
import { OperatorWebauthnService } from "./operator-webauthn.service";
import { OperatorAnomalyService } from "./operator-anomaly.service";
import { TenantLoginGuard } from "../authn/tenant-login-guard.service";
import {
  realmSubjectMatches,
  operatorSessionCurrent,
  type IdentityRealm,
} from "./realm-session.service";
import { AppScopeResolver } from "./app-scope.resolver";
import {
  TokenExchangeService,
  TOKEN_EXCHANGE_GRANT_TYPE,
  TOKEN_EXCHANGE_ISSUED_TOKEN_TYPE,
  type TokenExchangeRequest,
} from "./token-exchange.service";
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";

/** Operator two-step login: pending MFA challenge TTL + failed-attempt cap. */
const LOGIN_MFA_TTL_SECONDS = 300;
const OPERATOR_MFA_MAX_ATTEMPTS = 5;
/**
 * Single-use authorization code lifetime. Was 60s, which is fine for normal
 * flows (code → immediate redirect → exchange in <1s) but too short for an
 * operator's first enroll-on-login: the completion returns recovery codes that
 * the user reads/saves BEFORE the browser redirects to the RP callback, so the
 * code can be minted-but-unexchanged for well over a minute → invalid_grant.
 * 300s comfortably covers that and is still within RFC 6749 §4.1.2 (≤600s
 * recommended); the code stays single-use + PKCE-bound, so the longer max
 * window is low-risk.
 */
const OIDC_AUTH_CODE_TTL_SECONDS = 300;
/** Step-up re-auth credential lifetime (short; high-risk action freshness). */
const OPERATOR_STEPUP_TTL_SECONDS = 300;
/** Operator realm OIDC client id (aud of operator tokens incl. step-up). */
const OPERATOR_CLIENT_ID = "admin";

/** A single business request bound to the authenticated RP session. */
export interface OperatorStepUpAction {
  sessionHash: string;
  requestHash: string;
}

function validStepUpAction(value: unknown): value is OperatorStepUpAction {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return (
    "sessionHash" in value &&
    typeof value.sessionHash === "string" &&
    /^[a-f0-9]{64}$/.test(value.sessionHash) &&
    "requestHash" in value &&
    typeof value.requestHash === "string" &&
    /^[a-f0-9]{64}$/.test(value.requestHash)
  );
}

function stepUpActionBinding(
  operatorId: string,
  audience: string,
  action: OperatorStepUpAction,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "operator-stepup-action",
        operatorId,
        audience,
        action.sessionHash,
        action.requestHash,
      ]),
    )
    .digest("hex");
}

/** Result of /token — the OIDC token response body. */
export interface OidcTokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  id_token: string;
  scope: string;
}

/** Result of the token-exchange grant (RFC 8693) — a distinct, smaller shape. */
export interface OidcTokenExchangeResponse {
  execution_id?: string;
  scope?: string;
  access_token: string;
  issued_token_type: typeof TOKEN_EXCHANGE_ISSUED_TOKEN_TYPE;
  token_type: "Bearer";
  expires_in: number;
}

export interface OidcClientCredentials {
  clientId: string;
  /** 机密客户端出示的 secret；公共客户端（RFC 8252）无 secret，此处缺省。 */
  clientSecret?: string;
}

export interface OidcAuthCodeGrant {
  code: string;
  redirectUri: string;
  codeVerifier: string;
}

export interface OidcRefreshGrant {
  refreshToken: string;
  scope?: string | undefined;
}

export interface OidcAuthorizeRequest {
  responseType: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  state?: string | undefined;
  codeChallenge: string;
  codeChallengeMethod: string;
  nonce?: string | undefined;
  prompt?: string | undefined;
  uiLocales?: string | undefined;
  /** active-org hint (legacy param name tenant_hint maps here). */
  tenantHint?: string | undefined;
  /**
   * active-workspace hint(`workspace_hint`)。与 `tenant_hint` 形状对称:
   * 两级各自可切,在 console 切工作空间不该动 website 那边的任何东西。
   *
   * 提示**站不住时静默退回默认**(不属于本租户 / 已停用 / 我不是成员)——判定在
   * organization 仓储的 SQL 里。提示来自地址栏与 Redis 里的旧值,过期是常态。
   */
  workspaceHint?: string | undefined;
}

export type OidcAuthorizeResult =
  | { kind: "redirect"; location: string }
  | { kind: "login"; loginChallenge: string; realm: string };

export interface OidcPasswordLoginInput {
  loginChallenge: string;
  identifier: string;
  password: string;
  /** Single-use human-verification proof for the server-selected identity realm. */
  captchaToken?: string | undefined;
  /** Resolved client IP (operator rate-limiting and audit). */
  clientIp?: string | undefined;
  /** User-Agent (operator audit). */
  userAgent?: string | undefined;
}

export interface OidcPhoneLoginInput {
  loginChallenge: string;
  phone: string;
  code: string;
  clientIp?: string | undefined;
  userAgent?: string | undefined;
}

export interface OidcEmailLoginInput {
  loginChallenge: string;
  email: string;
  code: string;
  clientIp?: string | undefined;
  userAgent?: string | undefined;
}

export interface OidcLoginCompletion {
  sid: string;
  realm: string;
  sessionMaxAge: number;
  redirectTo: string;
}

/**
 * Step1 outcome when the operator's first factor passed but a second factor is
 * required (identity-platform-operator.md §3.2). No session is established yet;
 * the client completes Step2 at /oidc/authorize/mfa/verify with `mfaToken`.
 */
export interface OidcMfaChallenge {
  status: "mfa_required";
  realm?: "customer" | "workforce";
  mfaToken: string;
  expiresInMs: number;
  /** Registered second factors usable now; empty when enrollment is required. */
  methods: string[];
  /** Required policy but nothing enrolled → run enroll-on-login before verify. */
  enrollRequired: boolean;
  /** Which factor the enroll ceremony must register (null when already enrolled). */
  enrollFactor: "totp" | "webauthn" | null;
}

/** Interactive-login result: a completed login, or an MFA continuation. */
export type OidcLoginResult = OidcLoginCompletion | OidcMfaChallenge;

/**
 * Completion of an enroll-on-login (TOTP) flow: a normal login completion plus
 * the freshly-issued recovery codes, surfaced ONCE for the UI to display.
 */
export interface OidcEnrollCompletion extends OidcLoginCompletion {
  recoveryCodes: string[];
}

/** Snapshot fields needed to resume an authorize and issue the code. */
interface OperatorAuthorizeSnapshot {
  expiresAt?: number;
  credentialVersion?: string;
  authenticationVersion?: string;
  enrollRequired?: boolean;
  redirectUri: string;
  scope: string;
  state?: string | undefined;
  codeChallenge: string;
  nonce?: string | undefined;
}

@Injectable()
export class OidcService {
  private readonly logger = new Logger(OidcService.name);

  constructor(
    @Inject(VxConfigService) private readonly config: VxConfigService,
    @Inject(OidcKeyService) private readonly keys: OidcKeyService,
    @Inject(PgSigningKeyRepository)
    private readonly signingKeys: PgSigningKeyRepository,
    @Inject(PgOidcClientRepository)
    private readonly clients: PgOidcClientRepository,
    @Inject(PgOperatorRepository)
    private readonly operators: PgOperatorRepository,
    @Inject(PgOperatorAuditRepository)
    private readonly operatorAudit: PgOperatorAuditRepository,
    @Inject(AccountService) private readonly account: AccountService,
    @Inject(ActiveContextService)
    private readonly activeContext: ActiveContextService,
    @Inject(AuthnService) private readonly authn: AuthnService,
    @Inject(SessionService) private readonly durableSession: SessionService,
    @Inject(UserOnboardingService)
    private readonly onboarding: UserOnboardingService,
    @Inject(LoginAttemptRepository)
    private readonly loginAttempts: LoginAttemptRepository,
    @Inject(TokenService) private readonly token: TokenService,
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(OperatorLoginGuard)
    private readonly operatorGuard: OperatorLoginGuard,
    @Inject(OperatorMfaService)
    private readonly operatorMfa: OperatorMfaService,
    @Inject(OperatorWebauthnService)
    private readonly operatorWebauthn: OperatorWebauthnService,
    @Inject(OperatorAnomalyService)
    private readonly operatorAnomaly: OperatorAnomalyService,
    @Inject(TenantLoginGuard)
    private readonly tenantGuard: TenantLoginGuard,
    @Inject(AppScopeResolver)
    private readonly appScope: AppScopeResolver,
    @Inject(TokenExchangeService)
    private readonly tokenExchangeSvc: TokenExchangeService,
    @Inject(CustomerMfaService)
    private readonly customerMfa: CustomerMfaService,
    @Inject(PhoneCodeService) private readonly workforcePhone: PhoneCodeService,
    @Inject(ProductIdentityReadService)
    private readonly identityReads: ProductIdentityReadService,
  ) {}

  /** OIDC discovery document (/.well-known/openid-configuration). */
  buildDiscoveryDocument(): Record<string, unknown> {
    const issuer = this.config.auth.OIDC_ISSUER;
    return {
      issuer,
      authorization_endpoint: `${issuer}/oidc/authorize`,
      vxture_login_start_endpoint: `${issuer}/oidc/authorize/prepare`,
      token_endpoint: `${issuer}/oidc/token`,
      userinfo_endpoint: `${issuer}/oidc/userinfo`,
      tenant_context_options_endpoint: `${issuer}/oidc/tenant-context/options`,
      workforce_subject_endpoint: `${issuer}/oidc/workforce/subject`,
      identity_capabilities_endpoint: `${issuer}/oidc/identity/capabilities`,
      jwks_uri: `${issuer}/oidc/jwks`,
      end_session_endpoint: `${issuer}/oidc/end_session`,
      revocation_endpoint: `${issuer}/oidc/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: [
        "authorization_code",
        "refresh_token",
        TOKEN_EXCHANGE_GRANT_TYPE,
      ],
      code_challenge_methods_supported: ["S256"],
      /*
       * 可选字段，但这里**必须给**：缺席时消费方只能靠探针猜，而探针在这件事上
       * 判定不了（未登录状态下任何 prompt 值的回应都一样，包括无效值）。
       * ruyin 就为此记了一条 TD-057，猜了两周。
       *
       * 与 `authorize()` 的分支由 `lint:oidc-discovery` 钉住一致。
       */
      prompt_values_supported: ["none", "login", "select_account"],
      id_token_signing_alg_values_supported: [this.keys.algorithm],
      subject_types_supported: ["public"],
      token_endpoint_auth_methods_supported: [
        "client_secret_basic",
        "client_secret_post",
        // 公共客户端（RFC 8252 原生应用）：client_id + PKCE，无 secret。
        "none",
      ],
      scopes_supported: ["openid", "profile", "email", "phone"],
      claims_supported: [
        "sub",
        "iss",
        "aud",
        "exp",
        "iat",
        "jti",
        "sid",
        "userType",
        "name",
        "preferred_username",
        "picture",
        "phone",
        "phone_verified",
        "email",
        "email_verified",
        "real_name_verified",
        "account_status",
        "active_org",
        "active_org_type",
        "active_org_name",
        "active_org_display_name",
        "active_org_logo_url",
        "active_workspace",
        "active_workspace_name",
        "roles",
      ],
      backchannel_logout_supported: true,
      backchannel_logout_session_supported: true,
    };
  }

  /** JWKS = active env key merged with publishable appoidc.signing_keys rows, deduped by kid. */
  async getJwks(): Promise<{ keys: OidcJwk[] }> {
    const byKid = new Map<string, OidcJwk>();
    for (const k of this.keys.getJwks().keys) {
      byKid.set(k.kid, k);
    }
    for (const raw of await this.signingKeys.listPublishableJwks()) {
      const kid = (raw as { kid?: string }).kid;
      if (kid && !byKid.has(kid)) {
        byKid.set(kid, raw as unknown as OidcJwk);
      }
    }
    return { keys: [...byKid.values()] };
  }

  // ─── /userinfo, /revoke, /end_session ─────────────────────────────────────

  /** UserInfo — verify the IdP access_token and return profile claims. */
  async userinfo(
    accessToken: string,
    includeVerification = true,
  ): Promise<Record<string, unknown>> {
    let claims: Record<string, unknown>;
    try {
      claims = this.keys.verify(accessToken);
    } catch {
      throw new UnauthorizedException("invalid_token");
    }
    const realm =
      claims.userType === "operator"
        ? "workforce"
        : claims.userType === "tenant_user"
          ? "customer"
          : null;
    const sub = claims.sub;
    if (
      !realm ||
      typeof sub !== "string" ||
      !realmSubjectMatches(realm, sub) ||
      typeof claims.aud !== "string" ||
      typeof claims.sid !== "string" ||
      !claims.sid ||
      typeof claims.jti !== "string" ||
      !claims.jti ||
      !Array.isArray(claims.roles) ||
      typeof claims.scope !== "string" ||
      !claims.scope.split(/\s+/).includes("openid") ||
      claims.scope.split(/\s+/).some((scope) => scope.startsWith("mgmt:")) ||
      claims.stepup === true ||
      claims.act !== undefined ||
      claims.mode !== undefined
    ) {
      throw new UnauthorizedException("invalid_token");
    }
    const client = await this.clients.findEnabledByClientId(claims.aud);
    if (
      !client ||
      client.realm !== realm ||
      (await this.redis.isBlacklisted(claims.jti))
    ) {
      throw new UnauthorizedException("invalid_token");
    }
    try {
      await this.requireTokenSession(client, { sid: claims.sid, sub, realm });
    } catch (error) {
      if (error instanceof BadRequestException)
        throw new UnauthorizedException("invalid_token");
      throw error;
    }
    const id = stripSubPrefix(sub);

    if (sub.startsWith("opr_")) {
      const operator = await this.operators.findById(id);
      if (!operator) {
        throw new UnauthorizedException("invalid_token");
      }
      const profile = await this.operators.getOperatorProfile(id);
      if (!profile) {
        throw new UnauthorizedException("invalid_token");
      }
      const scopes = claims.scope.split(/\s+/);
      const phone =
        scopes.includes("phone") &&
        client.tokenEndpointAuthMethod === "client_secret_basic" &&
        client.allowedScopes.includes("phone")
          ? profile.phone
          : null;
      // Provisioning an operator does not prove control of its email address.
      return {
        sub,
        name: profile.display_name.trim() || operator.username,
        ...(profile.avatar_id && scopes.includes("profile")
          ? {
              picture: `${this.config.auth.OIDC_ISSUER}/avatar/oprpic_${profile.avatar_id}`,
            }
          : {}),
        ...(phone
          ? {
              phone_number: phone,
              phone_number_verified: profile.phone_verified === true,
            }
          : {}),
        ...(operator.email
          ? {
              email: operator.email,
              email_verified: operator.emailVerified === true,
            }
          : {}),
      };
    }

    const user = await this.account.getUserById(id);
    if (!user) {
      throw new UnauthorizedException("invalid_token");
    }
    return {
      sub,
      name: user.name ?? user.account,
      language: user.language ?? null,
      ...(includeVerification && claims.scope.split(/\s+/).includes("profile")
        ? { real_name_verified: await this.identityReads.realNameVerified(id) }
        : {}),
      ...(user.avatarHash
        ? {
            picture: `${this.config.auth.OIDC_ISSUER}/avatar/usr_${user.id}?v=${user.avatarHash}`,
          }
        : {}),
      phone_number: user.phone,
      phone_number_verified: true,
      email: user.email ?? undefined,
      email_verified:
        user.email != null ? (user.emailVerified ?? false) : undefined,
    };
  }

  /**
   * Persist only language for the customer identified by a live RP access token.
   * @param accessToken - Server-held customer session access token.
   * @param body - Untrusted language-only patch.
   * @returns The saved language.
   * @throws {BadRequestException} For unsupported languages or extra fields.
   * @throws {UnauthorizedException} For non-customer or inactive identities.
   */
  async updateLanguage(accessToken: string, body: unknown) {
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).length !== 1 ||
      !("language" in body) ||
      !SUPPORTED_LOCALES.includes(body.language as Locale)
    ) {
      throw new BadRequestException("invalid_language");
    }
    const identity = await this.userinfo(accessToken);
    if (typeof identity.sub !== "string" || !identity.sub.startsWith("usr_")) {
      throw new UnauthorizedException("invalid_token");
    }
    const user = await this.account.getUserById(stripSubPrefix(identity.sub));
    if (!user || user.status !== "active")
      throw new UnauthorizedException("invalid_token");
    const updated = await this.account.updateProfile(user.id, {
      language: body.language as Locale,
    });
    if (!updated) throw new UnauthorizedException("invalid_token");
    return { language: body.language as Locale };
  }

  /**
   * Revoke a token (RFC 7009). access_token → blacklist its jti; refresh_token →
   * revoke only the authenticated client's family in its own realm store.
   * Unknown or foreign tokens are a no-op after client authentication.
   */
  async revoke(
    creds: OidcClientCredentials,
    token: string,
    hint?: string,
  ): Promise<void> {
    const client = await this.authClient(creds);
    if (client.realm !== "customer" && client.realm !== "workforce")
      throw new UnauthorizedException("invalid_client");
    const binding = { clientId: client.clientId, realm: client.realm };
    if (hint === "refresh_token") {
      await this.token.revokeRefreshToken(token, binding);
      return;
    }
    let claims: Record<string, unknown>;
    try {
      claims = this.keys.verify(token);
    } catch {
      await this.token.revokeRefreshToken(token, binding);
      return;
    }
    // Ownership and token purpose precede any revocation side effect.
    if (
      claims.aud !== client.clientId ||
      typeof claims.sub !== "string" ||
      !realmSubjectMatches(client.realm, claims.sub) ||
      claims.userType !==
        (client.realm === "workforce" ? "operator" : "tenant_user") ||
      !Array.isArray(claims.roles) ||
      typeof claims.sid !== "string" ||
      !claims.sid ||
      claims.stepup === true ||
      claims.act !== undefined ||
      claims.mode !== undefined ||
      typeof claims.jti !== "string" ||
      !claims.jti ||
      typeof claims.exp !== "number"
    )
      return;
    await this.redis.addToBlacklist(
      claims.jti,
      Math.max(1, claims.exp - Math.floor(Date.now() / 1000)),
    );
  }

  /** Retire the customer session replaced by a successful login in this browser. */
  async replaceCustomerSession(previous: unknown, next: string): Promise<void> {
    if (typeof previous !== "string" || !previous || previous === next) return;
    const [oldSession, newSession] = await Promise.all([
      this.redis.getOidcSession(previous),
      this.redis.getOidcSession(next),
    ]);
    // A customer cookie must never select a workforce session for revocation.
    if (oldSession?.realm !== "customer") return;
    if (newSession?.realm !== "customer")
      throw new UnauthorizedException("invalid_customer_session");
    await this.endSession([previous]);
  }

  /** End the central session, revoke its refresh chain, and back-channel-logout RPs. */
  async endSession(
    /**
     * 要结束的会话。**接受多个**：调用方清掉了两个 realm 的 cookie，服务端就得把
     * 两边都销毁，否则留下的是一个拿不到 cookie、也永不过期的孤儿会话。
     */
    sids: ReadonlyArray<string | undefined>,
    postLogoutRedirectUri?: string,
    state?: string,
    /**
     * 发起登出的 RP(`client_id`,RP-Initiated Logout 1.0)。
     *
     * 回跳白名单原本**只**对着「这个会话发过令牌的 client」校验。那份名单存在会话上,
     * 于是**会话一过期它就没了**——`isRegisteredPostLogout(uri, [])` 的循环一次都不进、
     * 直接返回 false,回跳被当成开放重定向挡掉,路由兜底把人送到 `${issuer}/logout`。
     * 结果是「会话还在时登出」能回官网,「会话过期后登出」反而停在 IdP 侧,恰好反了
     * (owner 2026-09-10 走查)。
     *
     * 并进来的**仍然是注册过的地址**,不是放开校验:客户端自称身份,但它能回跳到哪
     * 依旧由那个 client 在库里登记的 post_logout_redirect_uris 决定——
     * 自称 website 也只能回 website 登记过的地址。
     */
    initiatingClientId?: string,
    resolvedRealm?: IdentityRealm,
  ): Promise<string | null> {
    let clientIds: string[] = initiatingClientId ? [initiatingClientId] : [];
    for (const sid of sids) {
      if (!sid) continue;
      const customer =
        resolvedRealm === "workforce"
          ? null
          : await this.durableSession.customerOwner(sid);
      if (customer) {
        const durableClients = await this.durableSession.getClients(sid);
        await this.durableSession.revoke(sid);
        clientIds = [...new Set([...clientIds, ...durableClients])];
        // Revocation and its delivery tasks have committed; Redis is now a cache.
        await this.token
          .revokeSession(sid)
          .catch(() => this.logger.error("Customer refresh cleanup pending"));
        await this.redis
          .deleteOidcSession(sid)
          .catch(() => this.logger.error("Customer cache cleanup pending"));
        continue;
      }
      if (
        process.env.WORKFORCE_IDENTITY_SYNC_ENABLED === "true" &&
        resolvedRealm !== "customer"
      ) {
        const owner = await this.durableSession.workforceOwner(sid);
        if (owner) {
          const recipients = await this.durableSession.getClients(
            sid,
            "workforce",
          );
          await this.durableSession.revoke(sid, "workforce");
          clientIds = [...new Set([...clientIds, ...recipients])];
          await this.token
            .revokeSession(sid)
            .catch(() =>
              this.logger.error("Workforce refresh cleanup pending"),
            );
          await this.redis
            .deleteOidcSession(sid)
            .catch(() => this.logger.error("Workforce cache cleanup pending"));
          continue;
        }
      }
      const legacy = await this.redis.getOidcSession(sid);
      if (resolvedRealm && legacy && legacy.realm !== resolvedRealm) continue;
      if (resolvedRealm === "workforce" && !legacy) continue;
      const work = await this.redis.beginOidcLogout(sid);
      /* 回跳白名单要对着**所有**被结束会话的 client 校验：从 opera 登出时，
         允许回跳的是 opera 登记的地址，而它可能只挂在其中一个会话上。 */
      clientIds = [...new Set([...clientIds, ...work.clientIds])];
      await this.processOidcLogout(sid, true);
    }
    // Internal Accounts intents have no registered RP. Their exit is fixed by
    // server configuration, never by a caller-provided redirect or state.
    if (
      initiatingClientId === "accounts-self:customer" ||
      initiatingClientId === "accounts-self:workforce"
    ) {
      return new URL("/", this.config.platform.WEBSITE_BASE_URL).toString();
    }
    if (!postLogoutRedirectUri) return null;
    // Open-redirect guard: only redirect to a post_logout_redirect_uri registered
    // by one of the session's clients (origin+path match; query like ?client= ok).
    if (
      !(await this.isRegisteredPostLogout(postLogoutRedirectUri, clientIds))
    ) {
      return null;
    }
    return state
      ? this.appendParams(postLogoutRedirectUri, { state })
      : postLogoutRedirectUri;
  }

  // ============================================================================
  // Resumable logout cleanup and delivery
  // ============================================================================

  private logoutBacklogAlerted = false;
  private logoutBacklogLastAlertAt = 0;

  /**
   * Emit aggregate queue telemetry and rate-limited sustained-failure alerts.
   * @returns Resolves after one bounded Redis snapshot, independently of retries.
   * @throws When monitoring storage is unavailable; the job isolates this failure.
   */
  async reportLogoutBacklog(): Promise<void> {
    const snapshot = await this.redis.oidcLogoutBacklog();
    const alert =
      snapshot.pending >= 100 ||
      snapshot.oldestAgeSeconds >= 60 ||
      snapshot.unknownAge > 0 ||
      snapshot.corruptSamples > 0;
    this.logger.log({ event: "oidc_logout_backlog", ...snapshot });
    if (alert) {
      const now = Date.now();
      if (
        !this.logoutBacklogAlerted ||
        now - this.logoutBacklogLastAlertAt >= 300_000
      ) {
        this.logger.error({ event: "oidc_logout_backlog_alert", ...snapshot });
        this.logoutBacklogLastAlertAt = now;
      }
    } else if (this.logoutBacklogAlerted) {
      this.logger.log({ event: "oidc_logout_backlog_recovered", ...snapshot });
    }
    this.logoutBacklogAlerted = alert;
  }

  /** Retry a bounded due batch; each record remains until cleanup and delivery succeed. */
  async retryPendingLogouts(): Promise<void> {
    await Promise.all(
      (await this.redis.pendingOidcLogouts()).map(async (sid) => {
        try {
          await this.processOidcLogout(sid);
        } catch {
          this.logger.error("Central logout retry remains pending");
        }
      }),
    );
  }

  private async processOidcLogout(
    sid: string,
    interactive = false,
  ): Promise<void> {
    const lease = randomUUID();
    const work = await this.redis.claimOidcLogout(sid, lease);
    if (!work) {
      // Another worker owns cleanup; do not report durable completion prematurely.
      if (interactive) throw sessionStatusUnavailable();
      return;
    }
    work.attempts += 1;
    try {
      if (!work.cleanupComplete) {
        const results = await Promise.allSettled([
          this.token.revokeSession(sid),
          // Workforce central sessions do not belong to the customer session store.
          ...(work.realm === "workforce"
            ? []
            : [this.durableSession.revoke(sid)]),
        ]);
        const failure = results.find((result) => result.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
        work.cleanupComplete = true;
      }
    } catch {
      this.logger.error("Central logout durable cleanup remains pending");
    }
    // Notify even if the durable store is unavailable: the central Redis session
    // has already been retired, so RPs should deny the old identity immediately.
    const batch = work.clientIds.slice(0, 8);
    const results = await Promise.allSettled(
      batch.map(async (clientId) => {
        if (work.sub)
          await this.sendBackChannelLogouts(sid, work.sub, [clientId], true);
        return clientId;
      }),
    );
    const delivered = new Set(
      results.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      ),
    );
    // Rotate failures behind unattempted clients so unavailable products cannot
    // starve the rest of a growing product catalog.
    work.clientIds = [
      ...work.clientIds.slice(batch.length),
      ...batch.filter((id) => !delivered.has(id)),
    ];
    if (work.clientIds.length > 0) {
      this.logger.warn(
        `Back-channel logout pending: clients=${work.clientIds.join(",")} attempt=${work.attempts}`,
      );
    }
    if (!(await this.redis.saveOidcLogout(work, lease))) {
      throw sessionStatusUnavailable();
    }
    if (!work.cleanupComplete && interactive) throw sessionStatusUnavailable();
  }

  /** Public client branding (name/display/logo) for the login + post-logout surfaces; no secrets. */
  async getClientInfo(clientId: string): Promise<OidcClientInfo | null> {
    return this.clients.getPublicClientInfo(clientId);
  }

  /** True if uri matches (origin+path) a registered post_logout of any session client. */
  private async isRegisteredPostLogout(
    uri: string,
    clientIds: string[],
  ): Promise<boolean> {
    const req = parseUrlOrNull(uri);
    if (!req) return false;
    for (const clientId of clientIds) {
      const client = await this.clients.findEnabledByClientId(clientId);
      for (const reg of client?.postLogoutRedirectUris ?? []) {
        const r = parseUrlOrNull(reg);
        if (r && r.origin === req.origin && r.pathname === req.pathname) {
          return true;
        }
      }
    }
    return false;
  }

  /** Resolve recipients before deleting Redis; the lifecycle journal persists them. */
  async getCustomerLogoutClients(
    userId: string,
    sid: string,
  ): Promise<string[]> {
    const owner = await this.durableSession.customerOwner(sid);
    if (owner && owner !== userId)
      throw new BadRequestException("customer_session_owner_mismatch");
    const cached = await this.redis.getOidcSession(sid);
    if (
      cached &&
      (cached.realm !== "customer" || cached.sub !== `usr_${userId}`)
    )
      throw new BadRequestException("customer_session_owner_mismatch");
    const durable = await this.durableSession.getClients(sid);
    const cachedClients = await this.redis.getOidcSessionClients(sid);
    return [...new Set([...durable, ...cachedClients])];
  }

  /** Retry an exact customer logout target; persisted recipients survive cache loss. */
  async cleanupCustomerLifecycleSession(
    userId: string,
    sid: string,
    clients: readonly string[],
  ): Promise<void> {
    const cached = await this.redis.getOidcSession(sid);
    if (
      cached &&
      (cached.realm !== "customer" || cached.sub !== `usr_${userId}`)
    )
      throw new BadRequestException("customer_session_owner_mismatch");
    await this.token.revokeSession(sid);
    await this.redis.deleteOidcSession(sid);
    await this.sendBackChannelLogouts(sid, `usr_${userId}`, [...clients], true);
  }

  /** Clean only matching customer caches and RP sessions after durable security revocation. */
  async cleanupCustomerSessions(
    userId: string,
    sids: readonly string[],
  ): Promise<void> {
    for (const sid of sids) {
      const cached = await this.redis.getOidcSession(sid);
      if (
        cached &&
        (cached.realm !== "customer" || cached.sub !== `usr_${userId}`)
      )
        continue;
      await this.endSession([sid]);
    }
  }

  /**
   * Revoke an owned customer session before cleaning caches and notifying RPs.
   * @param userId - Authenticated customer, never taken from request input.
   * @param sid - Target central session.
   * @returns Whether an active customer session was revoked.
   * @throws {Error} If durable revocation or token/cache cleanup fails.
   */
  async endCustomerSession(userId: string, sid: string): Promise<boolean> {
    const durable = await this.durableSession.get(sid);
    if (!durable || durable.realm !== "customer" || durable.userId !== userId)
      return false;
    const cached = await this.redis.getOidcSession(sid);
    // Refuse inconsistent authority records rather than touching another realm.
    if (
      cached &&
      (cached.realm !== "customer" || cached.sub !== `usr_${userId}`)
    )
      return false;
    await this.redis.beginOidcLogout(sid);
    const revoked = await this.account.revokeSession(userId, sid);
    await this.processOidcLogout(sid, true);
    return revoked;
  }

  /**
   * 结束一个运营者的全部中央会话（强制下线、停用、重置 MFA / 密码）。
   *
   * 只吊销刷新令牌不够：中央会话还在，门户下一次 authorize 就被静默 SSO 放回来——
   * 「强制下线」自己就失效了。这里和登出同一套收尾：删中央会话、吊销令牌链、
   * 给登录过的平台发后端通道登出。返回结束的会话数。
   */
  async endOperatorSessions(operatorId: string): Promise<number> {
    const sub = `opr_${operatorId}`;
    // Commit authority and durable recipients before touching fallible caches.
    const durable =
      process.env.WORKFORCE_IDENTITY_SYNC_ENABLED === "true"
        ? await this.durableSession.revokeOperatorSessions(operatorId)
        : [];
    const sessions = (await this.redis.listOperatorSessions()).filter(
      (session) => session.sub === sub,
    );
    const sids = [
      ...new Set([...durable, ...sessions.map((session) => session.sid)]),
    ];
    for (const sid of sids) {
      await this.endSession(
        [sid],
        undefined,
        undefined,
        undefined,
        "workforce",
      );
    }
    return sids.length;
  }

  private async sendBackChannelLogouts(
    sid: string,
    sub: string,
    clientIds: string[],
    strict = false,
  ): Promise<void> {
    await Promise.all(
      clientIds.map(async (clientId) => {
        const client = await this.clients.findEnabledByClientId(clientId);
        if (!client?.backChannelLogoutUri) return;
        /*
         * 参与方式是**判据**，不再只是个声明（owner 2026-09-30 裁定）。
         *
         * 此前这里只看 URI 非空，于是 `slo_participation` 全仓零读者——而通则里
         * 「新登记的客户端 slo_participation=none，收不到后台登出」那句话引用的
         * 正是这个不存在的判据，照它去请运维改那一列的人什么也改不到。
         *
         * 加上判据之前必须先补存量（迁移 2026-11-27）：实测 13 个客户端全是 'none'，
         * 其中 11 个 URI 非空、**今天确实在收**。少了那一份，这一行就是一次
         * 谁都不会报错的全站回归。所以这里留一条 warn：登记了端点却没参与，
         * 唯一可能的成因就是迁移没跑到，而那件事必须看得见。
         */
        if (client.sloParticipation !== "back_channel") {
          this.logger.warn(
            `back-channel logout skipped: client=${clientId} has a logout endpoint but slo_participation=${client.sloParticipation}`,
          );
          return;
        }
        const logoutToken = this.keys.sign(
          {
            sid,
            events: {
              "http://schemas.openid.net/event/backchannel-logout": {},
            },
          },
          { audience: client.clientId, subject: sub, expiresInSec: 120 },
        );
        try {
          const response = await fetch(client.backChannelLogoutUri, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ logout_token: logoutToken }).toString(),
            signal: AbortSignal.timeout(5000),
            redirect: "error",
          });
          if (!response.ok) throw new Error("backchannel_delivery_failed");
        } catch (error) {
          if (strict) throw error;
          this.logger.warn(
            `Back-channel logout delivery failed: client=${clientId}`,
          );
        }
      }),
    );
  }

  // ─── /authorize ─────────────────────────────────────────────────────────

  /** Prepare a login using the registered client's server credentials. */
  async prepareAuthorization(
    req: OidcAuthorizeRequest,
    credentials: OidcClientCredentials,
  ): Promise<{ authorization_url: string; callback_ttl_seconds: number }> {
    const client = await this.authClient(credentials);
    if (client.clientId !== req.clientId)
      throw new UnauthorizedException("invalid_client");
    this.validateAuthorizationClient(client, req);
    const error = this.authorizationRequestError(client, req);
    if (error) throw new BadRequestException(error);
    if (
      !/^[A-Za-z0-9_-]{43}$/.test(req.codeChallenge) ||
      !req.state ||
      !req.nonce ||
      req.prompt === "none"
    )
      throw new BadRequestException("invalid_request");

    const deadline = this.loginDeadline();
    const id = randomUUID();
    await this.redis.storeOidcAuthorizationRequest(id, {
      request: req,
      deadline,
    });
    const authorizationUrl = new URL(
      "/oidc/authorize",
      this.config.auth.OIDC_ISSUER,
    );
    authorizationUrl.searchParams.set("client_id", client.clientId);
    authorizationUrl.searchParams.set("request_id", id);
    return {
      authorization_url: authorizationUrl.toString(),
      callback_ttl_seconds:
        Math.ceil((deadline - Date.now()) / 1000) + OIDC_AUTH_CODE_TTL_SECONDS,
    };
  }

  /** Redeem a previously prepared browser request exactly once. */
  async consumePreparedAuthorization(clientId: string, id: string) {
    const prepared = await this.redis.consumeOidcAuthorizationRequest(
      clientId,
      id,
    );
    if (!prepared) throw new BadRequestException("invalid_request");
    return prepared;
  }

  private loginDeadline(): number {
    return Date.now() + this.config.auth.OIDC_INTERACTIVE_LOGIN_TTL * 1000;
  }

  private validateAuthorizationClient(
    client: OidcClientConfig,
    req: OidcAuthorizeRequest,
  ) {
    if (client.realm !== "customer" && client.realm !== "workforce")
      throw new BadRequestException("unsupported_realm");
    if (!redirectUriAllowed(client.redirectUris, req.redirectUri))
      throw new BadRequestException("invalid_redirect_uri");
  }

  private authorizationRequestError(
    client: OidcClientConfig,
    req: OidcAuthorizeRequest,
  ) {
    if (req.responseType !== "code") return "unsupported_response_type";
    if (req.codeChallengeMethod !== "S256" || !req.codeChallenge)
      return "invalid_request";
    const requested = req.scope.split(/\s+/).filter(Boolean);
    return requested.every((scope) => client.allowedScopes.includes(scope))
      ? null
      : "invalid_scope";
  }

  async authorize(
    req: OidcAuthorizeRequest,
    /**
     * 两个 realm 的候选会话。**由这一层按 client 的 realm 挑**——router 不查库、
     * 不知道 realm，所以它把两个都交上来。
     */
    sids: RealmSids,
    preparedDeadline?: number,
  ): Promise<OidcAuthorizeResult> {
    const client = await this.clients.findEnabledByClientId(req.clientId);
    if (!client) throw new BadRequestException("invalid_client");
    this.validateAuthorizationClient(client, req);
    const error = this.authorizationRequestError(client, req);
    if (error) return this.errorRedirect(req, error);
    const sid = pickSessionForRealm(client.realm, sids);
    if (preparedDeadline !== undefined && preparedDeadline <= Date.now())
      return this.errorRedirect(req, "login_required");

    let session = sid ? await this.redis.getOidcSession(sid) : null;
    // 已被远程下线(持久镜像 status ≠ active)的中央会话不再可用于静默 SSO。
    if (
      session &&
      sid &&
      session.realm === "customer" &&
      ((await this.durableSession.isRevoked(sid)) ||
        ((await this.customerMfa.enabled(session.sub.slice(4))) &&
          !/\+(totp|recovery)$/.test(session.authMethod)))
    ) {
      await this.redis.deleteOidcSession(sid);
      await this.token.revokeSession(sid);
      session = null;
    }
    if (
      session?.realm === "workforce" &&
      !(await this.workforceSessionCurrent(session, sid))
    )
      session = null;
    /*
     * ── prompt 的三态（RFC 6749 / OIDC Core §3.1.2.1）────────────────────────
     *
     * 此前这里**只认 `none`**，其余值一律被静默忽略——有可用会话时下面的代码
     * 根本不读 `req.prompt`，直接发码。
     *
     * 那条沉默造成过一次真实误判：ruyin 为「退出后再登录至少要有一屏」带上了
     * `prompt=select_account`，并在自己仓里记了 TD-057 说「平台认不认，没验证过」
     * ——他们的探针方法是对的，而那个探针在这件事上**判定不了**（未登录状态下
     * 四种 prompt 的回应逐字相同，连 `bogus_value` 都照单全收）。于是一个已经
     * 写好的缓解措施从未生效，而两侧都不知道。
     *
     * 缺陷在沉默，不在取舍：OP 允许忽略不认识的值，但**不该不告诉任何人**。
     * 所以这一批同时做三件——支持、在 discovery 里公布（`prompt_values_supported`）、
     * 用守卫钉住两者一致。少任何一件，下一个消费方还得再猜一遍。
     *
     *   none            无会话 → login_required（静默探测用）
     *   login           **强制重新认证**：有会话也当没有
     *   select_account  **强制账号选择**：有会话也当没有，让用户看得见、能换人
     *
     * 后两者在本实现里落到同一个动作（走交互式登录流程）。它们语义有别——
     * `login` 是「再证明一次你是你」，`select_account` 是「这次想用哪个身份」——
     * 但当前登录页同时承担这两件事，所以**不为一个不存在的区别造两条分支**；
     * 真要分开（比如 `login` 强制重输密码而 `select_account` 只列账号），改的是
     * 登录页，不是这里。
     */
    const forcesInteraction =
      req.prompt === "login" || req.prompt === "select_account";
    const hasUsableSession = Boolean(
      session &&
      session.realm === client.realm &&
      realmSubjectMatches(client.realm, session.sub) &&
      !forcesInteraction,
    );

    if (!hasUsableSession) {
      if (req.prompt === "none") {
        return this.errorRedirect(req, "login_required");
      }
      const challenge = randomUUID();
      await this.redis.storeOidcLoginChallenge(challenge, {
        clientId: client.clientId,
        loginDeadlineMs: preparedDeadline ?? this.loginDeadline(),
        realm: client.realm,
        requiresReauthentication: forcesInteraction,
        redirectUri: req.redirectUri,
        scope: req.scope,
        state: req.state,
        codeChallenge: req.codeChallenge,
        nonce: req.nonce,
        orgHint: req.tenantHint,
        workspaceHint: req.workspaceHint,
      });
      return { kind: "login", loginChallenge: challenge, realm: client.realm };
    }

    const activeOrg = await this.resolveActiveOrg(
      sid as string,
      client.clientId,
      session!.sub,
      client.realm,
      req.tenantHint,
    );
    // Persist the validated pair before redirecting so subsequent RPs and refreshes
    // inherit the current selection instead of their historical personal tenant.
    await this.rememberActiveWorkspace(
      sid as string,
      client.clientId,
      stripSubPrefix(session!.sub),
      client.realm,
      activeOrg,
      req.workspaceHint,
    );
    if (preparedDeadline !== undefined && preparedDeadline <= Date.now())
      return this.errorRedirect(req, "login_required");
    const code = await this.issueAuthCode({
      client,
      sub: session!.sub,
      sid: sid as string,
      realm: client.realm,
      redirectUri: req.redirectUri,
      scope: req.scope,
      codeChallenge: req.codeChallenge,
      nonce: req.nonce,
      activeOrg,
    });
    return {
      kind: "redirect",
      location: this.appendParams(req.redirectUri, {
        code,
        ...(req.state ? { state: req.state } : {}),
      }),
    };
  }

  /** Revalidate and persist the current tenant/workspace pair for this session. */
  private async rememberActiveWorkspace(
    sid: string,
    clientId: string,
    /* **裸 userId**,不是带前缀的 sub。两个调用方一个有 sub、一个有 userId,
       在这里收 sub 的话另一边就得靠「UUID 里没有下划线所以 stripSubPrefix 是空操作」
       蒙混过去——那种巧合迟早会被换个 id 形状打破。 */
    userId: string,
    realm: string,
    activeOrg: string | null,
    workspaceHint?: string,
  ): Promise<void> {
    if (realm !== "customer" || !activeOrg) return;
    const durableContext = await this.durableSession.getContext(sid);
    const stored = durableContext
      ? durableContext.workspaceId
      : await this.redis.getOidcActiveWorkspace(sid, clientId);
    const hint = workspaceHint ?? stored ?? undefined;
    const ctx = await this.activeContext.resolveActiveContext(
      userId,
      activeOrg,
      hint,
    );
    const chosen = ctx?.activeWorkspace ?? null;
    if (chosen && chosen !== stored) {
      await this.redis.setOidcActiveWorkspace(sid, clientId, chosen);
    }
    if (ctx?.activeOrg) {
      const context = { orgId: ctx.activeOrg, workspaceId: chosen };
      await this.durableSession.setContext(sid, context);
      await this.redis.setOidcActiveContext(sid, context);
    }
  }

  /**
   * Resolve explicit choice, current session choice, then the user's login default.
   * Every choice is revalidated by ActiveContextService before token issuance.
   */
  private async resolveActiveOrg(
    sid: string,
    clientId: string,
    sub: string,
    realm: string,
    orgHint?: string,
  ): Promise<string | null> {
    if (realm !== "customer") return null;
    const userId = stripSubPrefix(sub);
    const durableContext = await this.durableSession.getContext(sid);
    const stored =
      durableContext?.orgId ??
      (await this.redis.getOidcActiveOrg(sid, clientId));
    const hint = orgHint ?? stored ?? undefined;
    const ctx = await this.activeContext.resolveActiveContext(userId, hint);
    const chosen = ctx?.activeOrg ?? null;
    if (chosen && chosen !== stored) {
      await this.redis.setOidcActiveOrg(sid, clientId, chosen);
    }
    return chosen;
  }

  /** Mint a single-use authorization code bound to the session + PKCE challenge. */
  async issueAuthCode(input: {
    client: OidcClientConfig;
    sub: string;
    sid: string;
    realm: string;
    redirectUri: string;
    scope: string;
    codeChallenge: string;
    nonce?: string | undefined;
    activeOrg: string | null;
    amr?: string[] | undefined;
  }): Promise<string> {
    if (
      input.client.realm !== input.realm ||
      !realmSubjectMatches(input.realm, input.sub)
    ) {
      throw new BadRequestException("invalid_grant");
    }
    if (
      input.realm === "customer" ||
      (process.env.WORKFORCE_IDENTITY_SYNC_ENABLED === "true" &&
        input.realm === "workforce")
    ) {
      await this.durableSession.bindClient(
        input.sid,
        stripSubPrefix(input.sub),
        input.client.clientId,
        input.realm as "customer" | "workforce",
      );
    }
    const code = randomUUID();
    await this.redis.storeOidcAuthCode(
      code,
      {
        clientId: input.client.clientId,
        sub: input.sub,
        sid: input.sid,
        realm: input.realm,
        redirectUri: input.redirectUri,
        scope: input.scope,
        codeChallenge: input.codeChallenge,
        nonce: input.nonce,
        activeOrg: input.activeOrg ?? undefined,
        amr: input.amr,
        authTime: Math.floor(Date.now() / 1000),
      },
      OIDC_AUTH_CODE_TTL_SECONDS,
    );
    /* 记下这个会话服务过哪个 client。end_session 要靠它决定回跳是否可信、
       以及往谁发后端通道登出——两件事都必须覆盖静默 SSO 进来的 client，
       而这里是交互登录与静默 SSO 唯一的共同必经点。 */
    await this.redis.addOidcSessionClient(input.sid, input.client.clientId);
    return code;
  }

  /**
   * 凭据验过之后才把登录挑战用掉（原子 GETDEL）。
   *
   * 此前三条交互登录（密码 / 手机码 / 邮箱码）一进门就 GETDEL：人机验证没过、密码
   * 输错，挑战都已经没了，第二次提交必然 400 invalid_login_challenge。登录页把 400
   * 当成「会话失效」送人回「上一个应用」——而那份记忆不分 realm，于是在 opera 登录页
   * 输错一次密码的运营者被送进了 console（浏览器里恰好还有租户会话），根本见不到
   * 二次验证那一步（owner 2026-09-15 报「串台」）。
   *
   * 现在进门只读（readOidcLoginChallenge），这里才消耗；两个标签页同时提交时只有一个
   * 拿得到，另一个照旧 invalid_login_challenge。
   */
  private async claimLoginChallenge(loginChallenge: string): Promise<void> {
    const claimed = await this.redis.consumeOidcLoginChallenge(loginChallenge);
    if (!claimed) {
      throw new BadRequestException("invalid_login_challenge");
    }
  }

  /**
   * Resolve registered RP clients and the two reserved Accounts intents.
   * Unknown or disabled clients cannot establish a logout realm.
   */
  async logoutRealmOf(
    clientId: string | undefined,
  ): Promise<"customer" | "workforce" | null> {
    if (clientId === "accounts-self:customer") return "customer";
    if (clientId === "accounts-self:workforce") return "workforce";
    if (!clientId) return null;
    const client = await this.clients.findEnabledByClientId(clientId);
    return client?.realm === "customer" || client?.realm === "workforce"
      ? client.realm
      : null;
  }

  /**
   * Interactive password login against a parked login_challenge. Tenant logins
   * complete directly; an operator login may return an `mfa_required`
   * continuation when a second factor is owed (§3.2).
   */
  /** Start a first-party identity session with a fixed destination and no RP tokens. */
  async beginAccountsLogin(realm: "customer" | "workforce") {
    const loginChallenge = randomUUID();
    await this.redis.storeOidcLoginChallenge(loginChallenge, {
      clientId: `accounts-self:${realm}`,
      loginDeadlineMs: this.loginDeadline(),
      realm,
      redirectUri: realm === "customer" ? "/account" : "/workforce/account",
      scope: "openid",
      codeChallenge: randomUUID(),
    });
    return { loginChallenge };
  }

  /** Resolve internal intents only on the interactive-login path, never at authorize/token. */
  private async loginClient(
    clientId: string,
  ): Promise<OidcClientConfig | null> {
    if (
      clientId !== "accounts-self:customer" &&
      clientId !== "accounts-self:workforce"
    )
      return this.clients.findEnabledByClientId(clientId);
    const realm = clientId.endsWith(":customer") ? "customer" : "workforce";
    return {
      clientId,
      realm,
      name: "Accounts",
      displayName: null,
      logoUrl: null,
      clientSecretHash: null,
      redirectUris: [],
      postLogoutRedirectUris: [],
      backChannelLogoutUri: null,
      sloParticipation: "none",
      allowedScopes: [],
      accessTokenTtl: 0,
      refreshTokenTtl: 0,
      pkceRequired: true,
      tokenEndpointAuthMethod: "none",
      isEnabled: true,
      productCode: null,
    };
  }

  async completeLoginWithPassword(
    input: OidcPasswordLoginInput,
  ): Promise<OidcLoginResult> {
    /* 先读不消耗：凭据验过才用掉它（claimLoginChallenge）。 */
    const challenge = await this.redis.readOidcLoginChallenge(
      input.loginChallenge,
    );
    if (!challenge) {
      throw new BadRequestException("invalid_login_challenge");
    }
    const client = await this.loginClient(challenge.clientId);
    if (!client) {
      throw new BadRequestException("invalid_client");
    }
    if (client.realm !== challenge.realm) {
      throw new BadRequestException("invalid_client_realm");
    }

    if (challenge.realm === "workforce") {
      return this.completeOperatorLogin(input, challenge, client);
    }
    if (challenge.realm !== "customer") {
      throw new BadRequestException("unsupported_realm");
    }

    // Consume the customer proof before checking credentials.
    // The accounts password form solves a fresh token
    // per attempt; phone-code login is gated separately at send time.
    await this.tenantGuard.verifyHuman(
      input.captchaToken,
      input.clientIp ?? "unknown",
    );

    const user = await this.authn.loginWithPassword(
      input.identifier,
      input.password,
    );
    if (!user) {
      await this.recordTenantAttempt({
        identifier: input.identifier,
        authMethod: "password",
        result: "bad_credentials",
        ipAddress: input.clientIp,
        userAgent: input.userAgent,
      });
      throw new UnauthorizedException("invalid_credentials");
    }
    await this.claimLoginChallenge(input.loginChallenge);
    await this.recordTenantAttempt({
      userId: user.id,
      identifier: input.identifier,
      authMethod: "password",
      result: "success",
      ipAddress: input.clientIp,
      userAgent: input.userAgent,
    });
    return this.finishTenantLogin(user.id, client, challenge, "password", {
      ipAddress: input.clientIp,
      userAgent: input.userAgent,
    });
  }

  /** Interactive phone-code login (tenant realm only; login == registration for new phones). */
  async completeLoginWithPhone(
    input: OidcPhoneLoginInput,
  ): Promise<OidcLoginResult> {
    /* 先读不消耗：凭据验过才用掉它（claimLoginChallenge）。 */
    const challenge = await this.redis.readOidcLoginChallenge(
      input.loginChallenge,
    );
    if (!challenge) {
      throw new BadRequestException("invalid_login_challenge");
    }
    if (challenge.realm !== "customer") {
      throw new BadRequestException("unsupported_realm");
    }
    const client = await this.loginClient(challenge.clientId);
    if (!client) {
      throw new BadRequestException("invalid_client");
    }
    if (client.realm !== challenge.realm) {
      throw new BadRequestException("invalid_client_realm");
    }

    let user;
    let isNew = false;
    try {
      ({ user, isNew } = await this.authn.loginWithPhoneCode(
        input.phone,
        input.code,
      ));
    } catch (err) {
      await this.recordTenantAttempt({
        identifier: input.phone,
        authMethod: "phone",
        result: "invalid_phone_code",
        ipAddress: input.clientIp,
        userAgent: input.userAgent,
      });
      throw err;
    }
    await this.claimLoginChallenge(input.loginChallenge);
    await this.recordTenantAttempt({
      userId: user.id,
      identifier: input.phone,
      authMethod: "phone",
      result: "success",
      ipAddress: input.clientIp,
      userAgent: input.userAgent,
    });
    /*
     * 这里原先是 `({ user } = ...)`——把下面那层算好的 isNew 丢掉，然后无条件发码回跳，
     * 新老用户走同一个出口。于是从子域应用注册的人手机验完就被弹回应用：没有补齐、
     * 也没有任何「注册成功」的交代，过几天开 console 才被 console 自己的门拦下来补
     * （owner 2026-09-08 报的正是这个）。
     *
     * 现在「要不要先去补齐」由 finishTenantLogin 统一判（判据是库里的事实，
     * 见那里的注释），这里不再需要 isNew——留着解构只为让新建这件事进日志：
     * 「谁是这一刻注册的」在排查时值钱，而它本来一直被丢掉。
     */
    if (isNew) {
      this.logger.log(`registered new tenant user ${user.id} via phone code`);
    }
    return this.finishTenantLogin(user.id, client, challenge, "phone", {
      ipAddress: input.clientIp,
      userAgent: input.userAgent,
    });
  }

  /**
   * Interactive email-code login (tenant realm only). Login-only — never
   * registers (D-CB): an email that maps to no account yields 404
   * email_not_registered (vs 401 for a bad code), so the UI can tell the user
   * to register by phone first.
   */
  async completeLoginWithEmail(
    input: OidcEmailLoginInput,
  ): Promise<OidcLoginResult> {
    /* 先读不消耗：凭据验过才用掉它（claimLoginChallenge）。 */
    const challenge = await this.redis.readOidcLoginChallenge(
      input.loginChallenge,
    );
    if (!challenge) {
      throw new BadRequestException("invalid_login_challenge");
    }
    if (challenge.realm !== "customer") {
      throw new BadRequestException("unsupported_realm");
    }
    const client = await this.loginClient(challenge.clientId);
    if (!client) {
      throw new BadRequestException("invalid_client");
    }
    if (client.realm !== challenge.realm) {
      throw new BadRequestException("invalid_client_realm");
    }

    const user = await this.authn.loginWithEmailCode(input.email, input.code);
    if (!user) {
      await this.recordTenantAttempt({
        identifier: input.email,
        authMethod: "email",
        result: "email_not_registered",
        ipAddress: input.clientIp,
        userAgent: input.userAgent,
      });
      throw new NotFoundException("email_not_registered");
    }
    await this.claimLoginChallenge(input.loginChallenge);
    await this.recordTenantAttempt({
      userId: user.id,
      identifier: input.email,
      authMethod: "email",
      result: "success",
      ipAddress: input.clientIp,
      userAgent: input.userAgent,
    });
    return this.finishTenantLogin(user.id, client, challenge, "email", {
      ipAddress: input.clientIp,
      userAgent: input.userAgent,
    });
  }

  /**
   * Complete a tenant login for an ALREADY-resolved user — social login (upstream
   * OAuth verified the identity) or the post-bind-phone tail. Consumes the parked
   * challenge and runs the shared tenant tail; no credential check here (the caller
   * owns authentication). See docs/design/identity-platform-account.md §5/§7.
   */
  async completeLoginWithUser(
    loginChallenge: string,
    userId: string,
    authMethod: string,
    options?: {
      ipAddress?: string | undefined;
      userAgent?: string | undefined;
    },
  ): Promise<OidcLoginResult> {
    const challenge =
      await this.redis.consumeOidcLoginChallenge(loginChallenge);
    if (!challenge) {
      throw new BadRequestException("invalid_login_challenge");
    }
    if (challenge.realm !== "customer") {
      throw new BadRequestException("unsupported_realm");
    }
    const client = await this.loginClient(challenge.clientId);
    if (!client) {
      throw new BadRequestException("invalid_client");
    }
    if (client.realm !== challenge.realm) {
      throw new BadRequestException("invalid_client_realm");
    }
    // Social/bind-tail: the caller owns authentication, so this is a success
    // record by definition. ipAddress/userAgent are supplied by the caller
    // (the social controller extracts them from its own HTTP request — the
    // upstream OAuth redirect itself carries neither).
    await this.recordTenantAttempt({
      userId,
      identifier: userId,
      authMethod,
      result: "success",
      ipAddress: options?.ipAddress,
      userAgent: options?.userAgent,
    });
    return this.finishTenantLogin(userId, client, challenge, authMethod, {
      ipAddress: options?.ipAddress,
      userAgent: options?.userAgent,
    });
  }

  /**
   * Resolve login presentation from the parked request, never a browser realm parameter.
   * @param loginChallenge - Opaque parked authorization request.
   * @returns Validated identity realm for the login entry.
   * @throws {BadRequestException} For expired challenges or changed client realms.
   */
  async loginContext(
    loginChallenge: string,
  ): Promise<{ realm: IdentityRealm; expiresInMs: number }> {
    const context = await this.redis.oidcLoginContext(loginChallenge);
    if (!context) throw new BadRequestException("invalid_login_challenge");
    const { payload: challenge } = context;
    const client = await this.loginClient(challenge.clientId);
    if (!client || client.realm !== challenge.realm) {
      throw new BadRequestException("invalid_client_realm");
    }
    if (challenge.realm !== "customer" && challenge.realm !== "workforce") {
      throw new BadRequestException("unsupported_realm");
    }
    return { realm: challenge.realm, expiresInMs: context.expiresInMs };
  }

  /**
   * Resume a parked OIDC challenge using an already-established central session
   * (vx_sid). Used by the accounts login page for cross-tab session detection:
   * when a user logs in via another RP while the login page is open in other tabs,
   * those tabs call this to auto-complete the OIDC flow without re-authenticating.
   * Returns the RP redirect URL on success, null if no usable session exists.
   */
  async resumeWithExistingSession(
    loginChallenge: string,
    sids: RealmSids,
  ): Promise<string | null> {
    // Peek first to avoid destroying the challenge if the session is invalid.
    const peeked = await this.redis.peekOidcLoginChallenge(loginChallenge);
    if (!peeked || peeked.requiresReauthentication) return null;
    const sid = pickSessionForRealm(peeked.realm, sids);
    if (!sid) return null;

    const session = await this.redis.getOidcSession(sid);
    if (
      !session ||
      session.realm !== peeked.realm ||
      (session.realm === "workforce" &&
        !/\+(totp|recovery|webauthn)$/.test(session.authMethod)) ||
      !realmSubjectMatches(session.realm, session.sub)
    )
      return null;
    if (
      session.realm === "customer" &&
      ((await this.durableSession.isRevoked(sid)) ||
        ((await this.customerMfa.enabled(session.sub.slice(4))) &&
          !/\+(totp|recovery)$/.test(session.authMethod)))
    )
      return null;

    if (
      session.realm === "workforce" &&
      !(await this.workforceSessionCurrent(session, sid))
    )
      return null;
    const client = await this.loginClient(peeked.clientId);
    if (!client || client.realm !== peeked.realm) return null;

    // Atomic consume — another tab may have won this race; that's fine.
    const challenge =
      await this.redis.consumeOidcLoginChallenge(loginChallenge);
    if (!challenge) return null;

    if (client.clientId.startsWith("accounts-self:")) {
      if (client.realm === "workforce") return "/workforce/account";
      if (await this.account.isProfileCompleted(session.sub.slice(4)))
        return "/account";
      await this.redis.storePendingProfileCompletion(sid, {
        clientId: client.clientId,
        redirectUri: challenge.redirectUri,
        scope: challenge.scope,
        state: challenge.state,
        codeChallenge: challenge.codeChallenge,
        nonce: challenge.nonce,
        sub: session.sub,
        activeOrg: null,
        ...(challenge.loginDeadlineMs !== undefined && {
          loginDeadlineMs: challenge.loginDeadlineMs,
        }),
      });
      return this.onboardingUrl();
    }

    const activeOrg = await this.resolveActiveOrg(
      sid,
      client.clientId,
      session.sub,
      client.realm,
      challenge.orgHint,
    );

    await this.rememberActiveWorkspace(
      sid,
      client.clientId,
      stripSubPrefix(session.sub),
      client.realm,
      activeOrg,
      challenge.workspaceHint,
    );

    const code = await this.issueAuthCode({
      client,
      sub: session.sub,
      sid,
      realm: client.realm,
      redirectUri: challenge.redirectUri,
      scope: challenge.scope,
      codeChallenge: challenge.codeChallenge,
      nonce: challenge.nonce,
      activeOrg,
      amr: session.amr,
    });

    return this.appendParams(challenge.redirectUri, {
      code,
      ...(challenge.state ? { state: challenge.state } : {}),
    });
  }

  /**
   * Shared tail for tenant-realm interactive logins: ensure a personal org (PLG),
   * establish the central session, persist active_org, and issue the code.
   */
  /** Complete the customer second factor before creating any central session or code. */
  async completeCustomerMfa(
    token: string,
    method: string,
    code: string,
  ): Promise<OidcLoginCompletion> {
    const raw = await this.redis.attemptAccountsCeremony(token);
    if (!raw) throw new BadRequestException("mfa_session_expired");
    const pending = JSON.parse(raw) as {
      kind: string;
      userId: string;
      challenge: OidcLoginChallenge;
      authMethod: string;
      meta: { ipAddress?: string; userAgent?: string };
    };
    if (
      pending.kind !== "customer-login" ||
      pending.challenge.realm !== "customer"
    )
      throw new BadRequestException("invalid_mfa_context");
    if (!(await this.customerMfa.verify(pending.userId, method, code)))
      throw new UnauthorizedException("invalid_mfa_code");
    if (!(await this.redis.consumeAccountsCeremony(token, raw)))
      throw new BadRequestException("mfa_session_expired");
    const user = await this.account.getUserById(pending.userId);
    if (!user || !["active", "deleting"].includes(user.status))
      throw new UnauthorizedException("invalid_session");
    const client = await this.loginClient(pending.challenge.clientId);
    if (!client || client.realm !== "customer")
      throw new BadRequestException("invalid_client");
    const result = await this.finishTenantLogin(
      pending.userId,
      client,
      pending.challenge,
      `${pending.authMethod}+${method}`,
      pending.meta,
      true,
    );
    if ("status" in result)
      throw new BadRequestException("invalid_mfa_context");
    return result;
  }

  private async finishTenantLogin(
    userId: string,
    client: OidcClientConfig,
    challenge: OidcLoginChallenge,
    authMethod: string,
    meta?: { ipAddress?: string | undefined; userAgent?: string | undefined },
    mfaVerified = false,
  ): Promise<OidcLoginResult> {
    if (
      challenge.loginDeadlineMs !== undefined &&
      challenge.loginDeadlineMs <= Date.now()
    ) {
      throw new BadRequestException("invalid_login_challenge");
    }
    if (!mfaVerified && (await this.customerMfa.enabled(userId))) {
      const mfaToken = randomUUID();
      const ttlSeconds = loginMfaTtlSeconds(challenge.loginDeadlineMs);
      await this.redis.storeAccountsCeremony(
        mfaToken,
        {
          kind: "customer-login",
          userId,
          challenge,
          authMethod,
          meta: meta ?? {},
        },
        ttlSeconds,
      );
      return {
        status: "mfa_required",
        realm: "customer",
        mfaToken,
        expiresInMs: ttlSeconds * 1000,
        methods: ["totp"],
        enrollRequired: false,
        enrollFactor: null,
      };
    }
    let ctx = await this.activeContext.resolveActiveContext(
      userId,
      challenge.orgHint,
    );
    if (!ctx) {
      // PLG + self-heal: the onboarding ensemble (user-onboarding.service —
      // the single checklist file) provisions the personal org and backfills
      // any missing associated rows (loyalty baseline, ...).
      await this.onboarding.ensureOnboarded(userId);
      ctx = await this.activeContext.resolveActiveContext(
        userId,
        challenge.orgHint,
      );
    }
    const activeOrg = ctx?.activeOrg ?? null;

    const now = Math.floor(Date.now() / 1000);
    // IdP 侧只剩总时效一个钟；在场判断在门户（见 identity-sdk/idle.ts）。
    const absTtl = this.config.auth.OIDC_SESSION_ABS_TTL;
    const sid = randomUUID();
    // Durable authority must commit before any cookie or code can escape.
    await this.durableSession.create({
      sid,
      userId,
      realm: "customer",
      authMethod,
      ip: meta?.ipAddress ?? null,
      userAgent: meta?.userAgent ?? null,
      absTtlSeconds: absTtl,
      expiresAt: new Date((now + absTtl) * 1000),
    });
    try {
      await this.redis.createOidcSession(
        sid,
        {
          sub: `usr_${userId}`,
          realm: "customer",
          authMethod,
          amr: authMethodToAmr(authMethod),
          createdAt: now,
          lastActiveAt: now,
          absExpiresAt: now + absTtl,
        },
        absTtl,
      );
      if (activeOrg) {
        await this.redis.setOidcActiveOrg(sid, client.clientId, activeOrg);
        /* 交互式登录也走同一条:提示是跨过登录页从挑战里带过来的
         (例如「切工作空间」时会话过期,登录完要回到那个工作空间,而不是默认)。 */
        await this.rememberActiveWorkspace(
          sid,
          client.clientId,
          userId,
          client.realm,
          activeOrg,
          challenge.workspaceHint,
        );
      }

      /*
       * 注册补齐未完成：会话照建（补齐页要靠它认身份），但**码留到补齐完成再发**。
       * 授权码 TTL 只有 300 秒，人填三项资料很容易填过头，先发码等于让他填完却登不进去。
       *
       * 判断放在这条**共用尾巴**里，而不是放在各个调用方：建号的入口不止手机验证码
       * 一处（社交登录的 social-auth.service 也会 createUser，走的是
       * completeLoginWithUser 这条），把判断留给调用方 = 每加一个登录入口就要有人
       * 记得补一次，漏了不会报错、只会又出现一个"注册完就回应用"的洞。
       *
       * 对存量账号无影响：迁移已把 profile_completed_at 回填成 created_at。
       * 顺带覆盖"补齐填到一半退出、下次换个入口再登录"——判据是库里的事实，
       * 不是本次是不是新建的。
       */
      if (!(await this.account.isProfileCompleted(userId))) {
        await this.redis.storePendingProfileCompletion(sid, {
          clientId: client.clientId,
          redirectUri: challenge.redirectUri,
          scope: challenge.scope,
          state: challenge.state,
          codeChallenge: challenge.codeChallenge,
          nonce: challenge.nonce,
          sub: `usr_${userId}`,
          activeOrg,
          ...(challenge.loginDeadlineMs !== undefined && {
            loginDeadlineMs: challenge.loginDeadlineMs,
          }),
        });
        return {
          sid,
          realm: "customer",
          sessionMaxAge: absTtl,
          redirectTo: this.onboardingUrl(),
        };
      }

      if (client.clientId === "accounts-self:customer")
        return {
          sid,
          realm: "customer",
          sessionMaxAge: absTtl,
          redirectTo: "/account",
        };

      const code = await this.issueAuthCode({
        client,
        sub: `usr_${userId}`,
        sid,
        realm: "customer",
        redirectUri: challenge.redirectUri,
        scope: challenge.scope,
        codeChallenge: challenge.codeChallenge,
        nonce: challenge.nonce,
        activeOrg,
      });

      return {
        sid,
        realm: "customer",
        sessionMaxAge: absTtl,
        redirectTo: this.appendParams(challenge.redirectUri, {
          code,
          ...(challenge.state ? { state: challenge.state } : {}),
        }),
      };
    } catch (error) {
      // Fail closed even if cache setup, onboarding or code persistence failed.
      // A failed compensation never turns an unsuccessful login into success.
      await this.durableSession
        .revoke(sid)
        .catch(() =>
          this.logger.error("Customer login rollback needs recovery"),
        );
      await this.redis
        .deleteOidcSession(sid)
        .catch(() =>
          this.logger.error("Customer login cache cleanup needs recovery"),
        );
      throw error;
    }
  }

  /**
   * 补齐页的地址。相对路径：accounts 与 OIDC API 在生产同源
   * （accounts.vxture.com），登录页拿到它直接 `window.location` 即可；
   * 开发态 accounts 跑在自己的端口上，同样是它自己的路由。
   */
  private onboardingUrl(): string {
    return "/onboarding";
  }

  /**
   * 补齐页要展示的当前状态：手机号（只读锚点）+ 预填的默认用户名。
   * 顺带当鉴权探针——sid 无效直接 401，页面据此把人送回登录。
   */
  async getOnboardingState(sid: string): Promise<{
    phone: string;
    account: string;
    displayName: string | null;
    email: string | null;
    phoneVerified: boolean;
    emailVerified: boolean;
  }> {
    const userId = await this.userIdFromSid(sid);
    const user = await this.account.getUserById(userId);
    if (!user) throw new UnauthorizedException("invalid_session");
    return {
      phone: user.phone,
      phoneVerified: user.phoneVerified ?? false,
      emailVerified: user.emailVerified ?? false,
      account: user.account,
      displayName: user.name ?? null,
      email: user.email ?? null,
    };
  }

  /**
   * 提交注册补齐，然后接着走完 OIDC（owner 2026-09-08）。
   * 三项都落库、标记完成之后才发授权码——所以「注册完成」这件事和「能回应用」
   * 是同一个瞬间，不会出现资料没填全却已经进了应用的中间态。
   */
  async checkOnboardingAccount(sid: string, account: string) {
    const userId = await this.userIdFromSid(sid);
    return {
      available: await this.account.isAccountAvailable(account, userId),
    };
  }

  async submitProfileCompletion(
    sid: string,
    input: { account: string; displayName: string; email: string },
  ): Promise<string> {
    const userId = await this.userIdFromSid(sid);
    await this.account.completeProfile(userId, input);
    return this.resumeAfterProfileCompletion(sid);
  }

  /** 会话 cookie → user id。补齐页除了 sid 没有别的身份可用。 */
  private async userIdFromSid(sid: string): Promise<string> {
    const session = await this.redis.getOidcSession(sid);
    if (
      !session ||
      session.realm !== "customer" ||
      !realmSubjectMatches("customer", session.sub) ||
      (await this.durableSession.isRevoked(sid)) ||
      ((await this.customerMfa.enabled(session.sub.slice(4))) &&
        !/\+(totp|recovery)$/.test(session.authMethod))
    ) {
      throw new UnauthorizedException("invalid_session");
    }
    return session.sub.slice("usr_".length);
  }

  /**
   * 补齐完成后接着走完 OIDC：取出挂起的回跳意图、这时才发授权码。
   * 挂起记录单次消费——重复提交拿不到第二张码。
   */
  async resumeAfterProfileCompletion(sid: string): Promise<string> {
    const pending = await this.redis.consumePendingProfileCompletion(sid);
    if (!pending) {
      throw new BadRequestException("no_pending_login");
    }
    const client = await this.loginClient(pending.clientId);
    if (
      !client ||
      client.realm !== "customer" ||
      !realmSubjectMatches("customer", pending.sub)
    ) {
      throw new BadRequestException("invalid_client_realm");
    }
    if (client.clientId === "accounts-self:customer") return "/account";

    const code = await this.issueAuthCode({
      client,
      sub: pending.sub,
      sid,
      realm: "customer",
      redirectUri: pending.redirectUri,
      scope: pending.scope,
      codeChallenge: pending.codeChallenge,
      nonce: pending.nonce,
      activeOrg: pending.activeOrg ?? null,
    });
    return this.appendParams(pending.redirectUri, {
      code,
      ...(pending.state ? { state: pending.state } : {}),
    });
  }

  /**
   * Operator (admin.operator_account) first-factor (password) login. On success,
   * resolve the MFA obligation (§2.2): if no second factor is owed, establish the
   * operator session + code immediately (unchanged behaviour); otherwise park an
   * mfa_pending challenge and return an `mfa_required` continuation for Step2.
   */
  /** Send through a dedicated workforce scheme without registering or enumerating accounts. */
  async sendWorkforceLoginCode(input: {
    loginChallenge: string;
    phone: string;
    captchaToken?: string;
    clientIp: string;
  }) {
    const context = await this.loginContext(input.loginChallenge);
    if (context.realm !== "workforce" || !/^1[3-9]\d{9}$/.test(input.phone))
      throw new BadRequestException("invalid_request");
    this.operatorGuard.assertWithinRateLimit(input.clientIp, input.phone);
    await this.operatorGuard.verifyHuman(input.captchaToken, input.clientIp);
    if (
      !(await this.redis.reserveCustomerSecurityBudget(
        `workforce-login-send:${input.phone}`,
      ))
    )
      throw new BadRequestException("too_many_attempts");
    await this.workforcePhone.sendCode(input.phone, {
      scope: "workforce-login",
    });
    return { sent: true };
  }

  async completeWorkforcePhone(
    input: OidcPhoneLoginInput,
  ): Promise<OidcLoginResult> {
    const challenge = await this.redis.readOidcLoginChallenge(
      input.loginChallenge,
    );
    if (!challenge || challenge.realm !== "workforce")
      throw new BadRequestException("invalid_login_challenge");
    const client = await this.loginClient(challenge.clientId);
    if (!client || client.realm !== "workforce")
      throw new BadRequestException("invalid_client_realm");
    const ip = input.clientIp ?? "unknown";
    this.operatorGuard.assertWithinRateLimit(ip, input.phone);
    if (
      !/^1[3-9]\d{9}$/.test(input.phone) ||
      !/^\d{6}$/.test(input.code) ||
      !(await this.workforcePhone.verifyCode(input.phone, input.code, {
        scope: "workforce-login",
      }))
    ) {
      this.operatorGuard.recordFailure(ip, input.phone);
      throw new UnauthorizedException("invalid_credentials");
    }
    const operator = await this.operators.findByVerifiedPhone(input.phone);
    if (!operator) {
      this.operatorGuard.recordFailure(ip, input.phone);
      throw new UnauthorizedException("invalid_credentials");
    }
    await this.claimLoginChallenge(input.loginChallenge);
    this.operatorGuard.recordSuccess(ip, input.phone);
    return this.beginOperatorSecondFactor(
      operator,
      client,
      challenge,
      "phone",
      ip,
      input.userAgent,
    );
  }

  private async completeOperatorLogin(
    input: OidcPasswordLoginInput,
    challenge: OidcLoginChallenge,
    client: OidcClientConfig,
  ): Promise<OidcLoginResult> {
    // Operator-realm hardening (D-X): rate-limit by IP+identifier, then verify
    // the workforce human-verification proof before
    // touching credentials.
    const ip = input.clientIp ?? "unknown";
    this.operatorGuard.assertWithinRateLimit(ip, input.identifier);
    await this.operatorGuard.verifyHuman(input.captchaToken, ip);

    const operator = await this.operators.authenticateOperator(
      input.identifier,
      input.password,
    );
    if (!operator) {
      this.operatorGuard.recordFailure(ip, input.identifier);
      await this.recordOperatorAttempt({
        identifier: input.identifier,
        authMethod: "password",
        result: "bad_credential",
        ip,
        userAgent: input.userAgent,
      });
      throw new UnauthorizedException("Invalid credentials");
    }
    await this.claimLoginChallenge(input.loginChallenge);
    this.operatorGuard.recordSuccess(ip, input.identifier);

    return this.beginOperatorSecondFactor(
      operator,
      client,
      challenge,
      "password",
      ip,
      input.userAgent,
    );
  }

  private async beginOperatorSecondFactor(
    operator: OperatorView,
    client: OidcClientConfig,
    challenge: OidcLoginChallenge,
    factor1Method: string,
    ip: string,
    userAgent?: string,
  ): Promise<OidcLoginResult> {
    const current = await this.operators.findById(operator.id);
    if (
      !operator.credentialVersion ||
      !operator.authenticationVersion ||
      current?.authenticationVersion !== operator.authenticationVersion
    )
      throw new UnauthorizedException("invalid_credentials");
    const { decision, methods } = await this.operatorMfa.resolveLoginMfa(
      operator.id,
    );
    if (!decision.mfaRequired)
      throw new UnauthorizedException("workforce_mfa_required");

    await this.recordOperatorAttempt({
      operatorId: operator.id,
      identifier: operator.username,
      authMethod: factor1Method,
      result: "mfa_required",
      ip,
      userAgent: userAgent,
    });
    const mfaToken = randomUUID();
    const now = Math.floor(Date.now() / 1000);
    const ttlSeconds = loginMfaTtlSeconds(challenge.loginDeadlineMs);
    await this.redis.storeOperatorMfaPending(
      mfaToken,
      {
        operatorId: operator.id,
        credentialVersion: operator.credentialVersion,
        authenticationVersion: operator.authenticationVersion,
        clientId: client.clientId,
        redirectUri: challenge.redirectUri,
        scope: challenge.scope,
        state: challenge.state,
        codeChallenge: challenge.codeChallenge,
        nonce: challenge.nonce,
        factor1Method,
        attempts: 0,
        enrollRequired: decision.enrollRequired,
        webauthnRequired: decision.webauthnRequired,
        expiresAt: now + ttlSeconds,
      },
      ttlSeconds,
    );
    return {
      status: "mfa_required",
      mfaToken,
      expiresInMs: ttlSeconds * 1000,
      methods,
      enrollRequired: decision.enrollRequired,
      enrollFactor: decision.enrollFactor,
    };
  }

  /**
   * Step2 of operator login: verify the second factor against a pending MFA
   * challenge and, on success, establish the operator session + code from the
   * parked authorize snapshot. Missing/expired token → mfa_session_expired;
   * wrong code → 401 (attempt burned); attempt cap → 401 mfa_locked.
   */
  async completeOperatorMfa(input: {
    mfaToken: string;
    method: string;
    code: string;
    clientIp?: string | undefined;
    userAgent?: string | undefined;
  }): Promise<OidcLoginCompletion> {
    const ip = input.clientIp ?? "unknown";
    const pending = await this.redis.getOperatorMfaPending(input.mfaToken);
    const now = Math.floor(Date.now() / 1000);
    if (!pending || pending.expiresAt <= now) {
      if (pending) await this.redis.deleteOperatorMfaPending(input.mfaToken);
      throw new BadRequestException("mfa_session_expired");
    }
    await this.requireOperatorPending(pending);
    if (pending.enrollRequired) {
      // Nothing enrolled to verify against — the client must run the enroll-on-
      // login ceremony first (P2.3+), then retry.
      throw new BadRequestException("mfa_enrollment_required");
    }
    if (pending.webauthnRequired) {
      // High-privilege operator: only a WebAuthn passkey is accepted (§2.1).
      throw new BadRequestException("webauthn_required");
    }

    const ok = await this.operatorMfa.verifySecondFactor({
      operatorId: pending.operatorId,
      method: input.method,
      code: input.code,
    });
    if (!ok) {
      const attempts = pending.attempts + 1;
      const locked = attempts >= OPERATOR_MFA_MAX_ATTEMPTS;
      await this.recordOperatorAttempt({
        operatorId: pending.operatorId,
        identifier: "",
        authMethod: input.method,
        result: locked ? "locked" : "mfa_failed",
        ip,
        userAgent: input.userAgent,
      });
      await this.recordOperatorAudit({
        operatorId: pending.operatorId,
        action: "MfaVerify",
        result: "failure",
        resourceId: pending.operatorId,
        errorCode: locked ? "mfa_locked" : "invalid_mfa_code",
        ip,
        userAgent: input.userAgent,
        metadata: { method: input.method },
      });
      // Failure-spike alert (counts include the failure just recorded).
      await this.operatorAnomaly.evaluateFailureSpike(
        pending.operatorId,
        ip,
        input.userAgent,
      );
      if (locked) {
        await this.redis.deleteOperatorMfaPending(input.mfaToken);
        throw new UnauthorizedException("mfa_locked");
      }
      await this.redis.storeOperatorMfaPending(
        input.mfaToken,
        { ...pending, attempts },
        Math.max(1, pending.expiresAt - now),
      );
      throw new UnauthorizedException("invalid_mfa_code");
    }

    await this.redis.deleteOperatorMfaPending(input.mfaToken);
    const operator = await this.operators.findById(pending.operatorId);
    if (!operator) {
      throw new BadRequestException("invalid_grant");
    }
    const client = await this.loginClient(pending.clientId);
    if (!client) {
      throw new BadRequestException("invalid_client");
    }
    const authMethod = `${pending.factor1Method}+${input.method}`;
    const completion = await this.finishOperatorSession(
      operator,
      client,
      pending,
      authMethod,
    );
    await this.operatorAnomaly.evaluateLogin(operator.id, ip, input.userAgent);
    await this.recordOperatorAttempt({
      operatorId: operator.id,
      identifier: operator.username,
      authMethod: input.method,
      result: "success",
      ip,
      userAgent: input.userAgent,
    });
    await this.recordOperatorAudit({
      operatorId: operator.id,
      action: "MfaVerify",
      result: "success",
      resourceId: operator.id,
      ip,
      userAgent: input.userAgent,
      metadata: { method: input.method },
    });
    await this.recordOperatorAudit({
      operatorId: operator.id,
      action: "OperatorLogin",
      result: "success",
      resourceId: operator.id,
      ip,
      userAgent: input.userAgent,
      metadata: { amr: authMethodToAmr(authMethod) },
    });
    return completion;
  }

  /**
   * Step2 (WebAuthn) — begin: issue assertion options for the pending operator's
   * registered passkeys. Bound to the mfa_pending context; no session yet.
   */
  async beginOperatorWebauthnAuth(
    mfaToken: string,
  ): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const pending = await this.redis.getOperatorMfaPending(mfaToken);
    if (!pending || pending.expiresAt <= Math.floor(Date.now() / 1000)) {
      if (pending) await this.redis.deleteOperatorMfaPending(mfaToken);
      throw new BadRequestException("mfa_session_expired");
    }
    await this.requireOperatorPending(pending);
    if (pending.enrollRequired) {
      throw new BadRequestException("mfa_enrollment_required");
    }
    return this.operatorWebauthn.createAuthenticationOptions(
      pending.operatorId,
    );
  }

  /**
   * Step2 (WebAuthn) — verify the assertion against the pending challenge and, on
   * success, establish the operator session + code. Wrong/failed assertion burns
   * an attempt (cap → mfa_locked); a clone/rollback is rejected. Mirrors
   * completeOperatorMfa, with method "webauthn".
   */
  async completeOperatorWebauthn(input: {
    mfaToken: string;
    response: AuthenticationResponseJSON;
    clientIp?: string | undefined;
    userAgent?: string | undefined;
  }): Promise<OidcLoginCompletion> {
    const ip = input.clientIp ?? "unknown";
    const pending = await this.redis.getOperatorMfaPending(input.mfaToken);
    const now = Math.floor(Date.now() / 1000);
    if (!pending || pending.expiresAt <= now) {
      if (pending) await this.redis.deleteOperatorMfaPending(input.mfaToken);
      throw new BadRequestException("mfa_session_expired");
    }
    await this.requireOperatorPending(pending);
    if (pending.enrollRequired) {
      throw new BadRequestException("mfa_enrollment_required");
    }

    const ok = await this.operatorWebauthn.verifyAuthentication(
      pending.operatorId,
      input.response,
    );
    if (!ok) {
      const attempts = pending.attempts + 1;
      const locked = attempts >= OPERATOR_MFA_MAX_ATTEMPTS;
      await this.recordOperatorAttempt({
        operatorId: pending.operatorId,
        identifier: "",
        authMethod: "webauthn",
        result: locked ? "locked" : "mfa_failed",
        ip,
        userAgent: input.userAgent,
      });
      await this.recordOperatorAudit({
        operatorId: pending.operatorId,
        action: "MfaVerify",
        result: "failure",
        resourceId: pending.operatorId,
        errorCode: locked ? "mfa_locked" : "invalid_webauthn_assertion",
        ip,
        userAgent: input.userAgent,
        metadata: { method: "webauthn" },
      });
      if (locked) {
        await this.redis.deleteOperatorMfaPending(input.mfaToken);
        throw new UnauthorizedException("mfa_locked");
      }
      await this.redis.storeOperatorMfaPending(
        input.mfaToken,
        { ...pending, attempts },
        Math.max(1, pending.expiresAt - now),
      );
      throw new UnauthorizedException("invalid_mfa_code");
    }

    await this.redis.deleteOperatorMfaPending(input.mfaToken);
    const operator = await this.operators.findById(pending.operatorId);
    if (!operator) {
      throw new BadRequestException("invalid_grant");
    }
    const client = await this.loginClient(pending.clientId);
    if (!client) {
      throw new BadRequestException("invalid_client");
    }
    const authMethod = `${pending.factor1Method}+webauthn`;
    const completion = await this.finishOperatorSession(
      operator,
      client,
      pending,
      authMethod,
    );
    await this.recordOperatorAttempt({
      operatorId: operator.id,
      identifier: operator.username,
      authMethod: "webauthn",
      result: "success",
      ip,
      userAgent: input.userAgent,
    });
    await this.recordOperatorAudit({
      operatorId: operator.id,
      action: "MfaVerify",
      result: "success",
      resourceId: operator.id,
      ip,
      userAgent: input.userAgent,
      metadata: { method: "webauthn" },
    });
    await this.recordOperatorAudit({
      operatorId: operator.id,
      action: "OperatorLogin",
      result: "success",
      resourceId: operator.id,
      ip,
      userAgent: input.userAgent,
      metadata: { amr: authMethodToAmr(authMethod) },
    });
    return completion;
  }

  /**
   * Enroll-on-login Step (WebAuthn): registration options for the pending
   * operator's first passkey (high-privilege bootstrap, §2.1). Bound to
   * mfa_pending; no session yet.
   */
  async beginOperatorWebauthnEnrollment(
    mfaToken: string,
  ): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const pending = await this.redis.getOperatorMfaPending(mfaToken);
    if (!pending || pending.expiresAt <= Math.floor(Date.now() / 1000)) {
      if (pending) await this.redis.deleteOperatorMfaPending(mfaToken);
      throw new BadRequestException("mfa_session_expired");
    }
    await this.requireOperatorPending(pending);
    if (!pending.enrollRequired)
      throw new BadRequestException("mfa_already_enrolled");
    return this.operatorWebauthn.createRegistrationOptionsForOperator(
      pending.operatorId,
    );
  }

  /**
   * Enroll-on-login confirm (WebAuthn): a verified registration both registers
   * the passkey AND proves possession, so the login completes. No recovery codes
   * are issued (a webauthn-required operator must not have a non-passkey bypass).
   * Failed attestation burns an attempt (cap → mfa_locked).
   */
  async confirmOperatorWebauthnEnrollment(input: {
    mfaToken: string;
    response: RegistrationResponseJSON;
    clientIp?: string | undefined;
    userAgent?: string | undefined;
  }): Promise<OidcLoginCompletion> {
    const ip = input.clientIp ?? "unknown";
    const pending = await this.redis.getOperatorMfaPending(input.mfaToken);
    const now = Math.floor(Date.now() / 1000);
    if (!pending || pending.expiresAt <= now) {
      if (pending) await this.redis.deleteOperatorMfaPending(input.mfaToken);
      throw new BadRequestException("mfa_session_expired");
    }
    await this.requireOperatorPending(pending);
    if (!pending.enrollRequired)
      throw new BadRequestException("mfa_already_enrolled");

    try {
      await this.operatorWebauthn.verifyRegistrationForOperator(
        pending.operatorId,
        input.response,
      );
    } catch {
      const attempts = pending.attempts + 1;
      const locked = attempts >= OPERATOR_MFA_MAX_ATTEMPTS;
      await this.recordOperatorAttempt({
        operatorId: pending.operatorId,
        identifier: "",
        authMethod: "webauthn",
        result: locked ? "locked" : "mfa_failed",
        ip,
        userAgent: input.userAgent,
      });
      await this.recordOperatorAudit({
        operatorId: pending.operatorId,
        action: "MfaEnroll",
        result: "failure",
        resourceId: pending.operatorId,
        errorCode: locked ? "mfa_locked" : "webauthn_verification_failed",
        ip,
        userAgent: input.userAgent,
        metadata: { method: "webauthn" },
      });
      if (locked) {
        await this.redis.deleteOperatorMfaPending(input.mfaToken);
        throw new UnauthorizedException("mfa_locked");
      }
      await this.redis.storeOperatorMfaPending(
        input.mfaToken,
        { ...pending, attempts },
        Math.max(1, pending.expiresAt - now),
      );
      throw new UnauthorizedException("invalid_mfa_code");
    }

    await this.redis.deleteOperatorMfaPending(input.mfaToken);
    const operator = await this.operators.findById(pending.operatorId);
    if (!operator) {
      throw new BadRequestException("invalid_grant");
    }
    const client = await this.loginClient(pending.clientId);
    if (!client) {
      throw new BadRequestException("invalid_client");
    }
    const authMethod = `${pending.factor1Method}+webauthn`;
    const completion = await this.finishOperatorSession(
      operator,
      client,
      pending,
      authMethod,
    );
    await this.recordOperatorAttempt({
      operatorId: operator.id,
      identifier: operator.username,
      authMethod: "webauthn",
      result: "success",
      ip,
      userAgent: input.userAgent,
    });
    await this.recordOperatorAudit({
      operatorId: operator.id,
      action: "MfaEnroll",
      result: "success",
      resourceId: operator.id,
      ip,
      userAgent: input.userAgent,
      metadata: { method: "webauthn" },
    });
    await this.recordOperatorAudit({
      operatorId: operator.id,
      action: "OperatorLogin",
      result: "success",
      resourceId: operator.id,
      ip,
      userAgent: input.userAgent,
      metadata: { amr: authMethodToAmr(authMethod) },
    });
    return completion;
  }

  /**
   * Enroll-on-login Step (TOTP): stage a fresh secret for the pending operator
   * and return the QR material. Bound to the mfa_pending context so an
   * unauthenticated operator can enroll mid-login (§3.2). No session yet.
   */
  async beginOperatorTotpEnrollment(mfaToken: string): Promise<TotpEnrollment> {
    const pending = await this.redis.getOperatorMfaPending(mfaToken);
    if (!pending || pending.expiresAt <= Math.floor(Date.now() / 1000)) {
      if (pending) await this.redis.deleteOperatorMfaPending(mfaToken);
      throw new BadRequestException("mfa_session_expired");
    }
    await this.requireOperatorPending(pending);
    if (pending.webauthnRequired) {
      // High-privilege: must enroll a passkey, not TOTP (§2.1).
      throw new BadRequestException("webauthn_required");
    }
    if (!pending.enrollRequired)
      throw new BadRequestException("mfa_already_enrolled");
    return this.operatorMfa.beginTotpEnrollment(
      pending.operatorId,
      `login:${mfaToken}`,
      true,
    );
  }

  /**
   * Enroll-on-login confirm (TOTP): the first valid code enables TOTP AND
   * satisfies the second factor, so the login completes (session + code). Wrong
   * code burns an attempt (cap → mfa_locked), mirroring completeOperatorMfa.
   */
  async confirmOperatorTotpEnrollment(input: {
    mfaToken: string;
    code: string;
    clientIp?: string | undefined;
    userAgent?: string | undefined;
  }): Promise<OidcEnrollCompletion> {
    const ip = input.clientIp ?? "unknown";
    const pending = await this.redis.getOperatorMfaPending(input.mfaToken);
    const now = Math.floor(Date.now() / 1000);
    if (!pending || pending.expiresAt <= now) {
      if (pending) await this.redis.deleteOperatorMfaPending(input.mfaToken);
      throw new BadRequestException("mfa_session_expired");
    }
    await this.requireOperatorPending(pending);
    if (pending.webauthnRequired) {
      throw new BadRequestException("webauthn_required");
    }

    if (!pending.enrollRequired)
      throw new BadRequestException("mfa_already_enrolled");
    const result = await this.operatorMfa.confirmTotpEnrollment(
      pending.operatorId,
      input.code,
      `login:${input.mfaToken}`,
    );
    if (!result.ok) {
      const attempts = pending.attempts + 1;
      const locked = attempts >= OPERATOR_MFA_MAX_ATTEMPTS;
      await this.recordOperatorAttempt({
        operatorId: pending.operatorId,
        identifier: "",
        authMethod: "totp",
        result: locked ? "locked" : "mfa_failed",
        ip,
        userAgent: input.userAgent,
      });
      await this.recordOperatorAudit({
        operatorId: pending.operatorId,
        action: "MfaEnroll",
        result: "failure",
        resourceId: pending.operatorId,
        errorCode: locked ? "mfa_locked" : "invalid_mfa_code",
        ip,
        userAgent: input.userAgent,
        metadata: { method: "totp" },
      });
      if (locked) {
        await this.redis.deleteOperatorMfaPending(input.mfaToken);
        throw new UnauthorizedException("mfa_locked");
      }
      await this.redis.storeOperatorMfaPending(
        input.mfaToken,
        { ...pending, attempts },
        Math.max(1, pending.expiresAt - now),
      );
      throw new UnauthorizedException("invalid_mfa_code");
    }

    await this.redis.deleteOperatorMfaPending(input.mfaToken);
    const operator = await this.operators.findById(pending.operatorId);
    if (!operator) {
      throw new BadRequestException("invalid_grant");
    }
    const client = await this.loginClient(pending.clientId);
    if (!client) {
      throw new BadRequestException("invalid_client");
    }
    const authMethod = `${pending.factor1Method}+totp`;
    const completion = await this.finishOperatorSession(
      operator,
      client,
      pending,
      authMethod,
    );
    await this.recordOperatorAttempt({
      operatorId: operator.id,
      identifier: operator.username,
      authMethod: "totp",
      result: "success",
      ip,
      userAgent: input.userAgent,
    });
    await this.recordOperatorAudit({
      operatorId: operator.id,
      action: "MfaEnroll",
      result: "success",
      resourceId: operator.id,
      ip,
      userAgent: input.userAgent,
      metadata: { method: "totp" },
    });
    await this.recordOperatorAudit({
      operatorId: operator.id,
      action: "OperatorLogin",
      result: "success",
      resourceId: operator.id,
      ip,
      userAgent: input.userAgent,
      metadata: { amr: authMethodToAmr(authMethod) },
    });
    return { ...completion, recoveryCodes: result.recoveryCodes };
  }

  /**
   * Shared tail for operator logins: establish the operator central session
   * (host-only vx_sid_op) and issue the authorization code from the authorize
   * snapshot. `authMethod` records the factor(s) cleared → carried as `amr` on
   * the session + code → access token (§4).
   */
  private async finishOperatorSession(
    operator: OperatorView,
    client: OidcClientConfig,
    snap: OperatorAuthorizeSnapshot,
    authMethod: string,
  ): Promise<OidcLoginCompletion> {
    const fresh = await this.operators.findById(operator.id);
    if (
      (snap.expiresAt !== undefined && snap.expiresAt <= Date.now() / 1000) ||
      !snap.credentialVersion ||
      fresh?.credentialVersion !== snap.credentialVersion ||
      (!snap.enrollRequired &&
        fresh.authenticationVersion !== snap.authenticationVersion) ||
      !fresh.mfaEnrolled ||
      (fresh.webauthnRequired && !authMethod.endsWith("+webauthn"))
    )
      throw new BadRequestException("mfa_session_expired");
    const now = Math.floor(Date.now() / 1000);
    // Operator plane uses shorter session TTLs than tenant (§2.3): idle ≤ 30min,
    // absolute ≤ 8h.
    // 同上；运营面与客户面的差别现在体现在门户的闲置阈值（30min vs 4h），不在这里。
    const absTtl = this.config.auth.OPERATOR_SESSION_ABS_TTL;
    const sid = randomUUID();
    const sub = `opr_${operator.id}`;
    const amr = authMethodToAmr(authMethod);
    try {
      if (process.env.WORKFORCE_IDENTITY_SYNC_ENABLED === "true") {
        await this.durableSession.create({
          sid,
          userId: operator.id,
          realm: "workforce",
          authMethod,
          expiresAt: new Date((now + absTtl) * 1000),
          absTtlSeconds: absTtl,
        });
        const committed = await this.operators.findById(operator.id);
        if (committed?.authenticationVersion !== fresh.authenticationVersion) {
          await this.durableSession.revoke(sid, "workforce");
          throw new BadRequestException("mfa_session_expired");
        }
      }
      await this.redis.createOidcSession(
        sid,
        {
          sub,
          realm: "workforce",
          authenticationVersion: fresh.authenticationVersion,
          authMethod,
          amr,
          createdAt: now,
          lastActiveAt: now,
          absExpiresAt: now + absTtl,
        },
        absTtl,
      );

      if (client.clientId === "accounts-self:workforce")
        return {
          sid,
          realm: "workforce",
          sessionMaxAge: absTtl,
          redirectTo: "/workforce/account",
        };

      const code = await this.issueAuthCode({
        client,
        sub,
        sid,
        realm: "workforce",
        redirectUri: snap.redirectUri,
        scope: snap.scope,
        codeChallenge: snap.codeChallenge,
        nonce: snap.nonce,
        activeOrg: null,
        amr,
      });

      return {
        sid,
        realm: "workforce",
        sessionMaxAge: absTtl,
        redirectTo: this.appendParams(snap.redirectUri, {
          code,
          ...(snap.state ? { state: snap.state } : {}),
        }),
      };
    } catch (error) {
      if (process.env.WORKFORCE_IDENTITY_SYNC_ENABLED === "true") {
        await this.durableSession
          .revoke(sid, "workforce")
          .catch(() => this.logger.error("Workforce session cleanup pending"));
        await this.redis
          .deleteOidcSession(sid)
          .catch(() => this.logger.error("Workforce cache cleanup pending"));
      }
      throw error;
    }
  }

  /**
   * Issue a short-lived operator step-up credential (P4.2). Verifies a freshly
   * presented second factor (TOTP) for an ALREADY-authenticated operator and, on
   * success, mints a short-lived RS256 step-up JWT (aud=admin, sub=opr_<id>,
   * stepup=true) the operator RP verifies before high-risk writes. operatorId is
   * supplied by the trusted caller (admin-bff, from the RP session) — never a
   * browser body. Returns null on a bad code (caller maps to 401).
   * Shared reservations include in-flight checks; successful checks release only
   * their own slot. A code is exchanged once across all operator RPs for 90s.
   * @throws {HttpException} When the operator's shared failure budget is exhausted.
   * @throws {ServiceUnavailableException} When replay protection cannot be confirmed.
   */
  async issueOperatorStepUp(input: {
    operatorId: string;
    method: "totp";
    code: string;
    action?: OperatorStepUpAction;
    ip?: string | undefined;
    userAgent?: string | undefined;
    /**
     * 目标 workforce RP 的 client_id（凭证的 `aud`）。缺省 `admin` 保持既有
     * 行为不变——2026-08-13 之前这里硬编码 `OPERATOR_CLIENT_ID = "admin"`，
     * 后果是**除 admin 外没有任何门户能用 step-up**：opera 拿到 `aud=admin`
     * 的凭证，用自己的 RP client（`aud=opera`）验签必然失败。
     * `product_250` v0.4 把 step-up 的执行位定在 console 层，opera 也要跑
     * 仪式，所以这里必须按调用方参数化。
     *
     * 调用方是持 `IDP_INTERNAL_TOKEN`（内部面钥匙）的同信任域 BFF，与 `operatorId` 同等
     * 信任级别——它已经在替操作者声明身份了，再替自己声明受众不放大风险。
     */
    audience?: string | undefined;
  }): Promise<{ stepUpToken: string; expiresIn: number } | null> {
    if (!this.keys.isReady()) {
      throw new BadRequestException("temporarily_unavailable");
    }
    const operatorId =
      typeof input.operatorId === "string"
        ? input.operatorId.toLowerCase()
        : "";
    const code =
      typeof input.code === "string" ? input.code.replace(/\s/g, "") : "";
    if (
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
        operatorId,
      ) ||
      !/^\d{6}$/.test(code) ||
      input.method !== "totp" ||
      (input.action !== undefined && !validStepUpAction(input.action)) ||
      (input.audience !== undefined &&
        (typeof input.audience !== "string" ||
          !input.audience ||
          input.audience.length > 128))
    )
      throw new BadRequestException("invalid_request");
    const replayKey = this.config.auth.OPERATOR_TOTP_ENC_KEY;
    if (!replayKey)
      throw new ServiceUnavailableException("operator_stepup_unavailable");
    const reservation =
      await this.redis.reserveOperatorStepUpAttempt(operatorId);
    if (!reservation.attemptId)
      throw new HttpException(
        {
          message: `too_many_attempts; retry after ${reservation.retryAfter}s`,
          retryAfter: reservation.retryAfter,
        },
        429,
      );
    let ok = false;
    try {
      const policy = await this.operatorMfa.resolveLoginMfa(operatorId);
      if (policy.decision.webauthnRequired)
        throw new ForbiddenException("webauthn_required");
      if (!policy.methods.includes("totp"))
        throw new ForbiddenException("operator_totp_required");
      if (
        await this.operatorMfa.verifySecondFactor({
          operatorId,
          method: "totp",
          code,
        })
      ) {
        // Neither audience nor instance participates: the same code cannot mint another RP ticket.
        const digest = createHmac("sha256", replayKey)
          .update(`operator-stepup:${operatorId}:${code}`)
          .digest("hex");
        ok = await this.redis.consumeOperatorStepUpTotp(digest);
      }
    } finally {
      // A lost/expired reservation must never turn into a newly signed proof.
      if (
        !(await this.redis.finishOperatorStepUpAttempt(
          operatorId,
          reservation.attemptId,
          ok,
        ))
      )
        throw new ServiceUnavailableException("operator_stepup_unavailable");
    }
    if (!ok) {
      await this.recordOperatorAttempt({
        operatorId,
        identifier: "",
        authMethod: input.method,
        result: "mfa_failed",
        ip: input.ip ?? "unknown",
        userAgent: input.userAgent,
      });
      await this.recordOperatorAudit({
        operatorId,
        action: "StepUp",
        result: "failure",
        resourceId: operatorId,
        errorCode: "invalid_mfa_code",
        ip: input.ip,
        userAgent: input.userAgent,
        metadata: { method: input.method },
      });
      return null;
    }

    const action = input.action;
    const audience = input.audience ?? OPERATOR_CLIENT_ID;
    const tokenId = action ? randomUUID() : undefined;
    const stepUpToken = this.keys.sign(
      {
        stepup: true,
        userType: "operator",
        amr: ["otp"],
        ...(action ? { stepup_action: action } : {}),
      },
      {
        audience,
        subject: `opr_${operatorId}`,
        expiresInSec: OPERATOR_STEPUP_TTL_SECONDS,
        ...(tokenId ? { jwtid: tokenId } : {}),
      },
    );
    if (action && tokenId)
      await this.redis.storeOperatorStepUpAction(
        tokenId,
        stepUpActionBinding(operatorId, audience, action),
      );
    await this.recordOperatorAudit({
      operatorId,
      action: "StepUp",
      result: "success",
      resourceId: operatorId,
      ip: input.ip,
      userAgent: input.userAgent,
      metadata: { method: input.method },
    });
    return { stepUpToken, expiresIn: OPERATOR_STEPUP_TTL_SECONDS };
  }

  /**
   * Verify and consume an action proof against the current authenticated caller.
   * @param input - Signed proof and context supplied by the trusted operator RP.
   * @returns One execution permit, or permission to replay only a committed receipt.
   * @throws {ForbiddenException} When any proof, binding or positive grant is absent.
   * @throws {ServiceUnavailableException} When the shared store is unavailable.
   */
  async consumeOperatorStepUp(input: {
    operatorId: string;
    stepUpToken: string;
    action: OperatorStepUpAction;
    audience: string;
  }): Promise<{ mode: "execute" | "replay" }> {
    if (
      !input ||
      typeof input.operatorId !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
        input.operatorId,
      ) ||
      typeof input.audience !== "string" ||
      !input.audience ||
      input.audience.length > 128 ||
      typeof input.stepUpToken !== "string" ||
      !input.stepUpToken ||
      !validStepUpAction(input.action)
    )
      throw new ForbiddenException("step_up_required");
    let claims: Record<string, unknown>;
    try {
      claims = this.keys.verify(input.stepUpToken);
    } catch {
      throw new ForbiddenException("step_up_required");
    }
    const action = claims.stepup_action;
    if (
      !validStepUpAction(input.action) ||
      !validStepUpAction(action) ||
      claims.stepup !== true ||
      claims.userType !== "operator" ||
      claims.sub !== `opr_${input.operatorId}` ||
      claims.aud !== input.audience ||
      typeof claims.exp !== "number" ||
      !Number.isSafeInteger(claims.exp) ||
      claims.exp <= Math.floor(Date.now() / 1000) ||
      typeof claims.jti !== "string" ||
      !/^[a-f0-9-]{36}$/.test(claims.jti) ||
      action.sessionHash !== input.action.sessionHash ||
      action.requestHash !== input.action.requestHash
    )
      throw new ForbiddenException("step_up_required");
    const mode = await this.redis.consumeOperatorStepUpAction(
      claims.jti,
      stepUpActionBinding(input.operatorId, input.audience, action),
    );
    if (!mode) throw new ForbiddenException("step_up_required");
    return { mode };
  }

  // ─── operator audit (best-effort: never break a login) ─────────────────────

  /** Append an operator_login_attempt row; failures are logged, not thrown. */
  /**
   * Customer-realm login audit (session.login_attempts); best-effort.
   *
   * 顺手承担「没见过的设备登录」这条通知（2026-09-29），因为**只有这里知道那件事**：
   * 判据就是这张表里本人此前成功登录过的设备，而这一批四条登录出口（密码 / 手机码 /
   * 邮箱码 / 社交与绑手机尾巴）全都经过这一个写入方。挂在四个出口上是四份会漂的副本。
   *
   * 顺序是硬的：**先问,再写,后发**。
   *   · 问必须在写**之前**——本次这一行一落库,它自己就成了「这台设备我见过」的证据,
   *     判据于是恒为假(这条通知会看起来「装好了」却永远不响,正是本仓最常见的那种缺陷)。
   *   · 发必须在写**之后**——通知是对已发生事实的回执,不是对将要发生的事的预告。
   *   · 两步都不许让登录失败,而且这道门长在**本方法里**:三段各自 try/catch。被调用方
   *     今天也各自吞异常(detectUnseenDevice 整段读 try 住、notifySecurity 走的 emit
   *     只记日志),但那是另一个包里的实现细节——合同写在这里,门就不能寄在别人身上。
   * 只对成功的登录问:失败尝试的 UA 是攻击者的,拿它当「见过」等于让一次撞库失败给
   * 后续的成功登录发通行证(判据里那条 `result = 'success'` 是同一件事的另一半)。
   */
  private async recordTenantAttempt(input: {
    userId?: string | null;
    identifier: string;
    authMethod: string;
    result: string;
    ipAddress?: string | undefined;
    userAgent?: string | undefined;
  }): Promise<void> {
    /*
     * 三段各自 try/catch,一段都不许把异常抛回登录链路。
     *
     * 「两步都不许让登录失败」上面写着,但**光靠被调用方自己吞是不够的**:那是另一个包里
     * 的实现细节,今天 `detectUnseenDevice` 整段读 try 住了、`notifySecurity` 走的 emit
     * 只记日志,明天谁在那两个方法的早期加一句取参数的读查询(或者通知器换个实现),异常就
     * 从这里抛出去——而这一层的每个调用点都是 `await this.recordTenantAttempt(...)`,
     * 抛出去的后果是**一次本来成功的登录变成 500**。合同写在本方法的文档里,门就得长在
     * 本方法里,不能寄在别人身上。
     */
    let pending: PendingSignInNotice | null = null;
    if (input.result === "success" && input.userId) {
      try {
        pending = await this.account.detectUnseenDevice(
          input.userId,
          input.userAgent ?? null,
        );
      } catch (err) {
        /* 判据取不到就**不发**:默认「没见过」会把每次登录都变成一条假警报。 */
        this.logger.warn(`unseen-device criterion read failed: ${String(err)}`);
      }
    }
    try {
      await this.loginAttempts.record(input);
    } catch (err) {
      this.logger.warn(`login_attempt write failed: ${String(err)}`);
    }
    try {
      await this.account.notifyUnseenDevice(pending);
    } catch (err) {
      this.logger.warn(`unseen-device notice failed: ${String(err)}`);
    }
  }

  private async recordOperatorAttempt(input: {
    operatorId?: string | null;
    identifier: string;
    authMethod: string;
    result: string;
    ip: string;
    userAgent?: string | undefined;
  }): Promise<void> {
    try {
      await this.operatorAudit.recordLoginAttempt({
        operatorId: input.operatorId ?? null,
        identifier: input.identifier,
        authMethod: input.authMethod,
        result: input.result,
        ipAddress: input.ip,
        userAgent: input.userAgent ?? null,
      });
    } catch (err) {
      this.logger.warn(`operator_login_attempt write failed: ${String(err)}`);
    }
  }

  /** Append a support.audit_log (actor_type=operator) row; best-effort. */
  private async recordOperatorAudit(input: {
    operatorId: string;
    action: string;
    result: string;
    resourceId: string;
    errorCode?: string | undefined;
    ip?: string | undefined;
    userAgent?: string | undefined;
    metadata?: Record<string, unknown> | undefined;
  }): Promise<void> {
    try {
      await this.operatorAudit.recordAuditEvent({
        operatorId: input.operatorId,
        action: input.action,
        result: input.result,
        resourceId: input.resourceId,
        errorCode: input.errorCode ?? null,
        ipAddress: input.ip ?? null,
        userAgent: input.userAgent ?? null,
        metadata: input.metadata ?? null,
      });
    } catch (err) {
      this.logger.warn(`operator audit_log write failed: ${String(err)}`);
    }
  }

  private errorRedirect(
    req: OidcAuthorizeRequest,
    error: string,
  ): OidcAuthorizeResult {
    return {
      kind: "redirect",
      location: this.appendParams(req.redirectUri, {
        error,
        ...(req.state ? { state: req.state } : {}),
      }),
    };
  }

  private appendParams(url: string, params: Record<string, string>): string {
    const u = new URL(url);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u.toString();
  }

  // ─── /token ───────────────────────────────────────────────────────────────

  private async authClient(
    creds: OidcClientCredentials,
  ): Promise<OidcClientConfig> {
    // 公共客户端（RFC 8252 原生应用，如影桌面端）凭 client_id + PKCE 认证，不持
    // secret；机密客户端凭 secret。先载入再按 auth 方式分流，避免把「无 secret」
    // 误判成认证失败。
    const config = await this.clients.findEnabledByClientId(creds.clientId);
    if (!config) {
      throw new UnauthorizedException("invalid_client");
    }
    if (config.tokenEndpointAuthMethod === "none") {
      // 公共客户端不接受 secret：收到即视为配置错误，拒绝而非忽略。PKCE 由各 grant
      // 内按 code_verifier 校验。
      if (creds.clientSecret) {
        throw new UnauthorizedException("invalid_client");
      }
      return config;
    }
    // 机密客户端：校验所出示的 secret（复用仓储 bcrypt 比对）。
    if (!creds.clientSecret) {
      throw new UnauthorizedException("invalid_client");
    }
    const client = await this.clients.authenticateClient(
      creds.clientId,
      creds.clientSecret,
    );
    if (!client) {
      throw new UnauthorizedException("invalid_client");
    }
    return client;
  }

  /**
   * Query one client's binding to a central session without renewing it.
   * @throws {UnauthorizedException} For disabled, public or invalid clients.
   * @throws {BadRequestException} For malformed status requests.
   * @throws {ServiceUnavailableException} When status cannot be determined.
   */
  async sessionStatus(
    creds: OidcClientCredentials,
    body: unknown,
  ): Promise<OidcSessionStatus> {
    let client: OidcClientConfig;
    try {
      client = await this.authClient(creds);
      if (client.tokenEndpointAuthMethod !== "client_secret_basic") {
        throw sessionStatusUnauthorized();
      }
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        throw sessionStatusUnauthorized();
      }
      throw sessionStatusUnavailable();
    }
    const request = parseSessionStatusBody(body);
    if (client.realm !== "customer" && client.realm !== "workforce") {
      throw sessionStatusUnavailable();
    }
    try {
      if (client.realm === "customer") {
        const durable = await this.durableSession.get(request.sid);
        const cached = await this.redis.getOidcSession(request.sid);
        if (
          !durable ||
          durable.realm !== "customer" ||
          !cached ||
          cached.realm !== "customer" ||
          cached.sub !== `usr_${durable.userId}`
        )
          return { valid: false };
      }
      if (client.realm === "workforce") {
        if (process.env.WORKFORCE_IDENTITY_SYNC_ENABLED === "true") {
          const durable = await this.durableSession.get(request.sid);
          if (!durable || durable.realm !== "workforce")
            return { valid: false };
        }
        const session = await this.redis.getOidcSession(request.sid);
        if (
          !session ||
          !(await this.workforceSessionCurrent(session, request.sid))
        )
          return { valid: false };
      }
      return await this.redis.checkOidcSessionStatus(
        request.sid,
        client.clientId,
        client.realm,
        request.active,
      );
    } catch {
      throw sessionStatusUnavailable();
    }
  }

  /**
   * token-exchange grant (T1, product_210 §3) → a distinct, smaller S2S
   * token response. The caller authenticates as itself (client_secret_basic/
   * _post, same as the other grants); TokenExchangeService derives the
   * caller's product identity from its client row and does the OBO/service
   * context resolution + D2 coverage gate + claim assembly + signing.
   */
  async tokenExchange(
    creds: OidcClientCredentials,
    req: TokenExchangeRequest,
  ): Promise<OidcTokenExchangeResponse> {
    if (!this.keys.isReady()) {
      throw new BadRequestException("temporarily_unavailable");
    }
    const client = await this.authClient(creds);
    // 公共客户端无 secret 证明身份，禁铸 S2S OBO/service 令牌——否则调用方身份与
    // 上下文可伪造（token-exchange 的调用方上下文全部来自「调用方是谁」这一事实）。
    if (client.tokenEndpointAuthMethod === "none") {
      throw new UnauthorizedException("invalid_client");
    }
    // Product operations clients cannot mint tenant supply or platform governance tickets.
    if (client.realm === "workforce" && client.productCode !== null) {
      if (req.scope === "operations:execute") {
        if (
          client.tokenEndpointAuthMethod !== "client_secret_basic" ||
          req.workspaceId !== undefined ||
          req.orgId !== undefined ||
          !!req.subjectToken === !!req.taskGrantId
        )
          throw new BadRequestException("invalid_request");
        let employee: OperationsEmployee | null = null;
        if (req.subjectToken) {
          if (req.subjectTokenType !== TOKEN_EXCHANGE_ISSUED_TOKEN_TYPE)
            throw new BadRequestException("invalid_request");
          await this.userinfo(req.subjectToken);
          const claims = this.keys.verify(req.subjectToken);
          if (
            claims.aud !== client.clientId ||
            claims.userType !== "operator" ||
            typeof claims.sub !== "string" ||
            !claims.sub.startsWith("opr_") ||
            typeof claims.sid !== "string" ||
            claims.active_org !== undefined ||
            claims.active_workspace !== undefined
          )
            throw new BadRequestException("invalid_grant");
          employee = { operatorId: claims.sub.slice(4), sessionId: claims.sid };
        } else if (req.subjectTokenType !== undefined)
          throw new BadRequestException("invalid_request");
        try {
          const result = await this.tokenExchangeSvc.exchangeOperations(
            { clientId: client.clientId, productCode: client.productCode },
            req,
            employee,
            (who, id) => this.requireOperationsSession(who, id),
          );
          return {
            access_token: result.accessToken,
            issued_token_type: TOKEN_EXCHANGE_ISSUED_TOKEN_TYPE,
            token_type: "Bearer",
            expires_in: result.expiresIn,
            ...(result.executionId ? { execution_id: result.executionId } : {}),
            ...(result.scope ? { scope: result.scope } : {}),
          };
        } catch (error) {
          if (error instanceof OperationsError)
            throw new HttpException(
              {
                error:
                  error.code === "OPS_IDEMPOTENCY_CONFLICT"
                    ? "invalid_request"
                    : error.status === 400
                      ? "invalid_request"
                      : "access_denied",
                error_description: error.code,
              },
              error.code === "OPS_IDEMPOTENCY_CONFLICT"
                ? 409
                : error.status === 400
                  ? 400
                  : 403,
            );
          if (error instanceof HttpException) throw error;
          throw new HttpException(
            {
              error: "temporarily_unavailable",
              error_description: "Operations execution is unavailable",
            },
            503,
          );
        }
      }
      throw new BadRequestException("invalid_scope");
    }
    const result = await this.tokenExchangeSvc.exchange(
      { clientId: client.clientId, productCode: client.productCode },
      req,
    );
    return {
      access_token: result.accessToken,
      issued_token_type: TOKEN_EXCHANGE_ISSUED_TOKEN_TYPE,
      token_type: "Bearer",
      expires_in: result.expiresIn,
    };
  }

  /** @param employee Immutable employee/session binding. @param clientId Authenticated RP. @returns Live session validation. @throws BadRequestException */
  async requireOperationsSession(
    employee: OperationsEmployee,
    clientId: string,
  ): Promise<void> {
    const client = await this.clients.findEnabledByClientId(clientId);
    if (!client || client.realm !== "workforce")
      throw new BadRequestException("invalid_grant");
    const durable = await this.durableSession.get(employee.sessionId);
    if (
      !durable ||
      durable.realm !== "workforce" ||
      durable.userId !== employee.operatorId
    )
      throw new BadRequestException("invalid_grant");
    await this.requireTokenSession(client, {
      sid: employee.sessionId,
      sub: `opr_${employee.operatorId}`,
      realm: "workforce",
    });
    const status = await this.redis.checkOidcSessionStatus(
      employee.sessionId,
      clientId,
      "workforce",
      false,
    );
    if (!status.valid) throw new BadRequestException("invalid_grant");
  }

  private async workforceSessionCurrent(
    session: OidcCentralSession,
    sid?: string,
  ): Promise<boolean> {
    if (process.env.WORKFORCE_IDENTITY_SYNC_ENABLED === "true") {
      const durable = sid ? await this.durableSession.get(sid) : null;
      if (
        !durable ||
        durable.realm !== "workforce" ||
        session.sub !== `opr_${durable.userId}`
      )
        return false;
    }
    if (
      session.realm !== "workforce" ||
      !realmSubjectMatches("workforce", session.sub)
    )
      return false;
    return operatorSessionCurrent(
      session,
      await this.operators.findById(session.sub.slice(4)),
    );
  }

  /** Reject stale first factors before MFA verification or enrollment side effects. */
  private async requireOperatorPending(
    pending: OperatorMfaPending,
  ): Promise<void> {
    const operator = await this.operators.findById(pending.operatorId);
    if (
      !pending.credentialVersion ||
      !pending.authenticationVersion ||
      operator?.credentialVersion !== pending.credentialVersion ||
      operator.authenticationVersion !== pending.authenticationVersion
    )
      throw new BadRequestException("mfa_session_expired");
    const { decision } = await this.operatorMfa.resolveLoginMfa(
      pending.operatorId,
    );
    if (
      !decision.mfaRequired ||
      decision.enrollRequired !== pending.enrollRequired ||
      decision.webauthnRequired !== pending.webauthnRequired
    )
      throw new BadRequestException("mfa_session_expired");
  }

  /**
   * Revalidate the grant against the current authority before minting tokens.
   * A code or refresh record is not evidence that its session is still alive.
   * @param client - Authenticated relying party.
   * @param binding - Identity and session captured by the presented grant.
   * @returns The live central session in the grant's own identity domain.
   * @throws {BadRequestException} For invalid, revoked or insufficiently authenticated identities.
   */
  private async requireTokenSession(
    client: OidcClientConfig,
    binding: { sid: string; sub: string; realm: string },
  ): Promise<OidcCentralSession> {
    if (
      !binding.sid ||
      client.realm !== binding.realm ||
      !realmSubjectMatches(binding.realm, binding.sub)
    ) {
      throw new BadRequestException("invalid_grant");
    }
    const session = await this.redis.getOidcSession(binding.sid);
    if (
      !session ||
      session.realm !== binding.realm ||
      session.sub !== binding.sub ||
      !Number.isFinite(session.absExpiresAt) ||
      session.absExpiresAt <= Math.floor(Date.now() / 1000)
    ) {
      throw new BadRequestException("invalid_grant");
    }
    const userId = stripSubPrefix(binding.sub);
    if (binding.realm === "workforce") {
      if (process.env.WORKFORCE_IDENTITY_SYNC_ENABLED === "true") {
        const durable = await this.durableSession.get(binding.sid);
        if (
          !durable ||
          durable.realm !== "workforce" ||
          durable.userId !== userId
        )
          throw new BadRequestException("invalid_grant");
      }
      if (!(await this.workforceSessionCurrent(session, binding.sid))) {
        throw new BadRequestException("invalid_grant");
      }
    } else {
      // get() excludes revoked, missing and expired durable customer sessions.
      const durable = await this.durableSession.get(binding.sid);
      if (
        !durable ||
        durable.realm !== "customer" ||
        durable.userId !== userId
      ) {
        throw new BadRequestException("invalid_grant");
      }
      const user = await this.account.getUserById(userId);
      if (
        !user ||
        !["active", "deleting"].includes(user.status) ||
        ((await this.customerMfa.enabled(userId)) &&
          !/\+(totp|recovery)$/.test(session.authMethod))
      ) {
        throw new BadRequestException("invalid_grant");
      }
    }
    // Rejection never broadens into revocation in the other identity domain.
    return session;
  }

  /** authorization_code grant → token response. */
  async tokenWithAuthCode(
    creds: OidcClientCredentials,
    grant: OidcAuthCodeGrant,
  ): Promise<OidcTokenResponse> {
    if (!this.keys.isReady()) {
      throw new BadRequestException("temporarily_unavailable");
    }
    const client = await this.authClient(creds);

    const payload = await this.redis.consumeOidcAuthCode(grant.code);
    if (!payload) {
      throw new BadRequestException("invalid_grant");
    }
    if (
      payload.clientId !== client.clientId ||
      payload.redirectUri !== grant.redirectUri
    ) {
      throw new BadRequestException("invalid_grant");
    }
    if (!verifyPkceS256(grant.codeVerifier, payload.codeChallenge)) {
      throw new BadRequestException("invalid_grant");
    }

    await this.requireTokenSession(client, payload);
    if (
      payload.realm === "customer" ||
      process.env.WORKFORCE_IDENTITY_SYNC_ENABLED === "true"
    )
      await this.durableSession.bindClient(
        payload.sid,
        stripSubPrefix(payload.sub),
        client.clientId,
        payload.realm === "workforce" ? "workforce" : "customer",
      );

    const { accessToken, idToken } = await this.issueAccessAndId({
      client,
      sub: payload.sub,
      sid: payload.sid,
      realm: payload.realm,
      scope: payload.scope,
      activeOrg: payload.activeOrg ?? null,
      nonce: payload.nonce,
      authTime: payload.authTime,
      amr: payload.amr,
    });
    const refreshToken = await this.token.issueRefreshToken({
      userId: stripSubPrefix(payload.sub),
      sessionId: payload.sid,
      clientId: client.clientId,
      // operator → admin.operator_refresh_token; tenant → session.refresh_tokens.
      realm: payload.realm,
    });
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: client.accessTokenTtl,
      refresh_token: refreshToken,
      id_token: idToken,
      scope: payload.scope,
    };
  }

  /**
   * refresh_token grant → 轮换后的令牌响应。
   *
   * Validate the client, session owner, current account and MFA before rotation.
   * All authority checks run before `consumeRefreshToken`.
   *
   * 旧写法把 `rotateRefreshToken` 放在最前面，于是上面任一项校验失败都已经
   * **烧掉了一枚令牌**（标 rotated + 插入一枚永不交付的子令牌）；客户端重试时
   * 拿的还是那枚已 rotated 的旧令牌 ⇒ 走重放门 ⇒ 整条链被吊销。
   */
  async tokenWithRefresh(
    creds: OidcClientCredentials,
    grant: OidcRefreshGrant,
  ): Promise<OidcTokenResponse> {
    if (!this.keys.isReady()) {
      throw new BadRequestException("temporarily_unavailable");
    }
    const client = await this.authClient(creds);

    let located;
    try {
      located = await this.token.inspectRefreshToken(grant.refreshToken, {
        clientId: client.clientId,
        realm: client.realm,
      });
    } catch {
      throw new BadRequestException("invalid_grant");
    }
    const presented = located.rec;
    if (presented.clientId !== client.clientId) {
      throw new BadRequestException("invalid_grant");
    }
    const session = await this.requireTokenSession(client, {
      sid: presented.sessionId,
      sub: `${client.realm === "workforce" ? "opr_" : "usr_"}${presented.userId}`,
      realm: client.realm,
    });
    if (
      client.realm === "customer" ||
      process.env.WORKFORCE_IDENTITY_SYNC_ENABLED === "true"
    )
      await this.durableSession.bindClient(
        presented.sessionId,
        presented.userId,
        client.clientId,
        client.realm === "workforce" ? "workforce" : "customer",
      );

    // Invalid authority must not consume a refresh token or issue a successor.
    let rotated;
    try {
      rotated = await this.token.consumeRefreshToken(located);
    } catch {
      throw new BadRequestException("invalid_grant");
    }

    const activeOrg =
      (await this.redis.getOidcActiveOrg(rotated.sessionId, client.clientId)) ??
      null;
    const scope = grant.scope ?? client.allowedScopes.join(" ");

    const { accessToken, idToken } = await this.issueAccessAndId({
      client,
      sub: session.sub,
      sid: rotated.sessionId,
      realm: session.realm,
      scope,
      activeOrg,
      authTime: Math.floor(Date.now() / 1000),
      amr: session.amr,
    });
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: client.accessTokenTtl,
      refresh_token: rotated.refreshToken,
      id_token: idToken,
      scope,
    };
  }

  /**
   * Assemble + sign the access_token (new claims via TokenService) and the id_token.
   * Refresh issuance/rotation is handled by the caller (per grant).
   */
  private async issueAccessAndId(input: {
    client: OidcClientConfig;
    sub: string;
    sid: string;
    realm: string;
    scope: string;
    activeOrg: string | null;
    nonce?: string | undefined;
    authTime: number;
    amr?: string[] | undefined;
  }): Promise<{ accessToken: string; idToken: string }> {
    const { client, sub, sid, realm } = input;
    if (client.realm !== realm || !realmSubjectMatches(realm, sub)) {
      throw new BadRequestException("invalid_grant");
    }
    const userId = stripSubPrefix(sub);
    const userType = realm === "workforce" ? "operator" : "tenant_user";

    let accessToken: string;
    // Profile claims mirrored into the id_token. Cloudflare Access reads the
    // email from the id_token (not /userinfo), so an operator login without it
    // fails with "User email was not returned".
    let idProfile: Record<string, unknown> = {};
    if (realm === "workforce") {
      const operator = await this.operators.findById(userId);
      if (!operator) {
        throw new BadRequestException("invalid_grant");
      }
      idProfile = {
        name: operator.username,
        ...(operator.email
          ? {
              email: operator.email,
              email_verified: operator.emailVerified === true,
            }
          : {}),
      };
      accessToken = this.token.issueAccessToken({
        sub,
        audience: client.clientId,
        sessionId: sid,
        roles: [],
        userType,
        ttlSeconds: client.accessTokenTtl,
        extra: {
          account_status: operator.status,
          ...(client.productCode ? {} : { operator_role: operator.roleCode }),
          /**
           * 人类可读身份也进 access_token，与 `operator_role` 同一处。
           *
           * 此前只进 `idProfile`（id_token）。同源 BFF 的 RP 会话解析的是
           * **access_token**（`packages/core/oidc-rp/src/rp-auth.service.ts` 的
           * `verifyAccessToken`），所以一个只读 claims 的门户拿得到角色、却拿不到
           * 名字——opera 的取名链 `name → preferred_username → sub` 前两档必然落空，
           * 直接掉到 `sub`，界面上显示成 `opr_<uuid>`。
           *
           * 一个 RP 能读到角色却读不到姓名，是这两个字段被放在不同 token 里造成的，
           * 不是设计意图。放在一起，任何一个 RP 拿到的身份都是完整的。
           */
          name: operator.username,
          /* `email_verified` 跟着 email 一起走：一个门户拿得到邮箱却拿不到它的
             认证态，只能要么不显示、要么写死一个字面量——admin 那边正是这么错过
             一轮（"原实现恒显未认证，那是一个写死的字面量"）。 */
          ...(operator.email
            ? {
                email: operator.email,
                email_verified: operator.emailVerified === true,
              }
            : {}),
          dataScope: "global",
          scope: input.scope,
          ...(input.amr && input.amr.length > 0 ? { amr: input.amr } : {}),
        },
      });
    } else {
      // An authorization code may predate a context switch in another tab. Read
      // the current tenant as well as workspace when minting either grant type.
      const current =
        (await this.durableSession.getContext(sid)) ??
        (await this.redis.getOidcActiveContext(sid));
      const currentOrg = current?.orgId ?? input.activeOrg;
      const workspaceHint = current
        ? current.workspaceId
        : await this.redis.getOidcActiveWorkspace(sid, client.clientId);
      const ctx = await this.activeContext.resolveActiveContext(
        userId,
        currentOrg ?? input.activeOrg ?? undefined,
        workspaceHint,
      );
      // Cross-domain RPs (e.g. umbra) read identity from the access_token — they
      // cannot reach the IdP DB the way same-origin BFFs do — so release the
      // human-identity claims here (contract §8). Loaded once per token mint.
      const user = await this.account.getUserById(userId);
      if (!user || !["active", "deleting"].includes(user.status)) {
        throw new BadRequestException("invalid_grant");
      }
      const activeOrgId = ctx?.activeOrg ?? input.activeOrg ?? null;
      const activeWorkspaceId = ctx?.activeWorkspace ?? null;
      const requestedScopes = new Set(input.scope.split(/\s+/).filter(Boolean));
      // Subscription claims are workspace-scoped in the new model (ADR-11: the
      // workspace is the cost center that holds subscriptions), derived from the
      // subscription's plan_version -> plan_component -> product (§8).
      const appScopeClaims = activeWorkspaceId
        ? await this.appScope.resolveClaims(activeWorkspaceId, requestedScopes)
        : {};
      accessToken = this.token.issueAccessToken({
        sub,
        audience: client.clientId,
        sessionId: sid,
        activeOrg: activeOrgId,
        activeOrgType: ctx?.activeOrgType ?? null,
        activeOrgName: ctx?.activeOrgName ?? null,
        activeOrgDisplayName: ctx?.activeOrgDisplayName ?? null,
        activeOrgLogoHash: ctx?.activeOrgLogoHash ?? null,
        activeWorkspace: ctx?.activeWorkspace ?? null,
        activeWorkspaceName: ctx?.activeWorkspaceName ?? null,
        roles: ctx?.roles ?? [],
        userType,
        ttlSeconds: client.accessTokenTtl,
        extra: {
          scope: input.scope,
          ...buildTenantIdentityClaims(
            user,
            input.scope,
            this.config.auth.OIDC_ISSUER,
          ),
          ...appScopeClaims,
        },
      });
    }

    const idToken = this.keys.sign(
      {
        sid,
        ...idProfile,
        ...(input.nonce ? { nonce: input.nonce } : {}),
        auth_time: input.authTime,
        userType,
      },
      { audience: client.clientId, subject: sub, expiresInSec: 300 },
    );

    return { accessToken, idToken };
  }
}

/**
 * Human-identity claims released into a tenant user's access_token, per the RP
 * integration contract (identity-platform-ruyin-contract.md §8).
 * Cross-domain RPs read identity from the verified access_token (they do not call
 * /userinfo and have no IdP DB access), so the account anchors — account_status,
 * email/email_verified, phone/phone_verified — ride the token as app context,
 * while the display fields (name, preferred_username) are gated behind the
 * `profile` scope. email/phone appear only when set. `picture` is intentionally
 * omitted: the identity-core user has no avatar field. Exported for unit tests.
 */
export function buildTenantIdentityClaims(
  user: UserView | null,
  scope: string,
  avatarBaseUrl?: string,
): Record<string, unknown> {
  if (!user) return {};
  const scopes = new Set(scope.split(/\s+/).filter(Boolean));
  const claims: Record<string, unknown> = { account_status: user.status };
  if (scopes.has("profile")) {
    claims.name = user.name ?? user.account;
    claims.preferred_username = user.account;
    // picture only when a custom/imported avatar exists; absent → frontend
    // default. Versioned URL (?v=<hash>) = "change avatar = change URL".
    if (user.avatarHash && avatarBaseUrl) {
      claims.picture = `${avatarBaseUrl}/avatar/usr_${user.id}?v=${user.avatarHash}`;
    }
  }
  if (user.email) {
    claims.email = user.email;
    claims.email_verified = user.emailVerified ?? false;
  }
  if (user.phone) {
    claims.phone = user.phone;
    claims.phone_verified = true;
  }
  return claims;
}

/** usr_<id> / opr_<id> → <id>. Exported for unit tests. */
export function stripSubPrefix(sub: string): string {
  const i = sub.indexOf("_");
  return i >= 0 ? sub.slice(i + 1) : sub;
}

/** PKCE S256 verification. Exported for unit tests. */
/** 两个 realm 的候选会话 cookie。两份可以同时存在于同一个浏览器。 */
export interface RealmSids {
  tenant?: string | undefined;
  operator?: string | undefined;
}

/**
 * Select only the session belonging to a supported server-owned realm.
 * @param realm - Realm recorded on the enabled OIDC client or login challenge.
 * @param sids - Both independent browser session candidates.
 * @returns The matching session, or undefined without cross-realm fallback.
 */
export function pickSessionForRealm(
  realm: string,
  sids: RealmSids,
): string | undefined {
  return realm === "workforce"
    ? sids.operator
    : realm === "customer"
      ? sids.tenant
      : undefined;
}

export function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (!verifier || !challenge) return false;
  const computed = createHash("sha256").update(verifier).digest("base64url");
  return computed === challenge;
}

/** Limit second-factor verification to the remaining login window. */
function loginMfaTtlSeconds(loginDeadlineMs: number | undefined): number {
  const ttlSeconds = Math.min(
    LOGIN_MFA_TTL_SECONDS,
    Math.floor(((loginDeadlineMs ?? Infinity) - Date.now()) / 1000),
  );
  if (ttlSeconds <= 0) throw new BadRequestException("invalid_login_challenge");
  return ttlSeconds;
}

/** Parse a URL, returning null instead of throwing on malformed input. */
function parseUrlOrNull(u: string): URL | null {
  try {
    return new URL(u);
  } catch {
    return null;
  }
}

/**
 * redirect_uri 白名单匹配。默认精确相等；对 loopback（RFC 8252 §7.3：http +
 * 127.0.0.1/[::1]）额外允许端口无关匹配——原生应用回调端口由 OS 动态分配、不可
 * 预登记，故登记无端口规范值（http://127.0.0.1/oauth/callback），按 scheme+host+path
 * 比对、忽略端口。仅 loopback + http 生效，机密客户端不受影响。
 */
export function redirectUriAllowed(
  registered: string[],
  presented: string,
): boolean {
  if (registered.includes(presented)) return true;
  const p = parseUrlOrNull(presented);
  if (!p || p.protocol !== "http:") return false;
  const isLoopback =
    p.hostname === "127.0.0.1" ||
    p.hostname === "::1" ||
    p.hostname === "[::1]";
  if (!isLoopback) return false;
  return registered.some((r) => {
    const ru = parseUrlOrNull(r);
    return (
      ru !== null &&
      ru.protocol === "http:" &&
      ru.hostname === p.hostname &&
      ru.pathname === p.pathname
    );
  });
}
