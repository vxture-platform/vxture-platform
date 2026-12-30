/**
 * oidc.router.ts - OIDC IdP endpoints
 * @package @vxture/bff-auth
 * @description
 *   The platform-as-IdP OIDC endpoints. P0-5a: discovery + JWKS (live).
 *   authorize/token/userinfo/revoke/end_session land in subsequent P0-5 slices.
 *   See docs/design/identity-platform-idp.md §5/§11.
 *
 *   Paths are served relative to the auth-bff origin; the discovery document
 *   advertises ${OIDC_ISSUER}/oidc/* — nginx must route those public paths here.
 */
import {
  SUPPORTED_LOCALES,
  LOCALE_CONSTANTS,
  type Locale,
} from "@vxture-platform/shared";
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Header,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Post,
  Patch,
  Query,
  Req,
  Res,
  UnauthorizedException,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { extractClientIp } from "@vxture/core-utils";
import { VxConfigService } from "@vxture/core-config";
import type { OidcClientInfo } from "@vxture/service-iam";
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import {
  OidcService,
  pickSessionForRealm,
  type OidcAuthorizeRequest,
  type OidcClientCredentials,
  type OidcMfaChallenge,
  type OidcTokenResponse,
  type OidcTokenExchangeResponse,
} from "../oidc/oidc.service";
import { AccountsOriginGuard } from "../accounts/accounts-origin.guard";
import { TOKEN_EXCHANGE_GRANT_TYPE } from "../oidc/token-exchange.service";
import {
  parseSessionStatusCredentials,
  type OidcSessionStatus,
} from "../oidc/session-status";
import type { OidcJwk } from "../oidc/oidc-key.service";
import {
  buildSidCookie,
  buildHintCookie,
  SID_COOKIE_NAME as SID_COOKIE,
  HINT_COOKIE_NAME,
} from "../authn/cookie";

/** Raw form fields accepted at the token endpoint. */
interface TokenRequestBody {
  task_id?: string;
  run_id?: string;
  call_id?: string;
  task_grant_id?: string;
  subject_token_type?: string;
  requested_token_type?: string;
  grant_type?: string;
  code?: string;
  redirect_uri?: string;
  code_verifier?: string;
  refresh_token?: string;
  scope?: string;
  client_id?: string;
  client_secret?: string;
  // token-exchange grant (RFC 8693, T1, product_210 §3.2). `subject_token`
  // present = OBO mode; absent = service mode, which requires `workspace_id`
  // — except the delegated-reporter shape (decision 3 PR C, product_210 §3.5:
  // an allowlisted L1 reporter asking for `audience=vxture`), which requires
  // it ABSENT. The explicit provisioning:read scope is another separate
  // no-workspace grant. The service decides per grant; nothing is validated here.
  subject_token?: string;
  audience?: string;
  workspace_id?: string;
  org_id?: string;
}

@Controller()
export class OidcRouter {
  constructor(
    @Inject(OidcService) private readonly oidc: OidcService,
    @Inject(VxConfigService) private readonly config: VxConfigService,
  ) {}

  /** OIDC discovery document. */
  @Get(".well-known/openid-configuration")
  discovery(): Record<string, unknown> {
    return this.oidc.buildDiscoveryDocument();
  }

  /** Register the authorization before navigating to the identity surface. */
  @Post("oidc/authorize/prepare")
  @HttpCode(HttpStatus.CREATED)
  @Header("Cache-Control", "no-store")
  async prepareAuthorization(
    @Body() body: Record<string, unknown> | undefined,
    @Headers("authorization") authorization?: string,
  ) {
    if (!body) throw new BadRequestException("invalid_request");
    const request = parseAuthorizeRequest(body);
    let credentials: OidcClientCredentials;
    try {
      credentials = resolveClientCredentials(
        { client_id: request.clientId },
        authorization,
      );
    } catch {
      throw new UnauthorizedException("invalid_client");
    }
    return this.oidc.prepareAuthorization(request, credentials);
  }

  /**
   * Authorization endpoint. Validates the request, then either 302s to the
   * client's redirect_uri (success code / OIDC error) or 302s to the IdP login
   * UI carrying a login_challenge when interactive login is required.
   */
  @Get("oidc/authorize")
  async authorize(
    @Query() q: Record<string, string | undefined>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const presentedId = q.request_id;
    const clientId = q.client_id;
    let prepared:
      | Awaited<ReturnType<OidcService["consumePreparedAuthorization"]>>
      | undefined;
    if (presentedId !== undefined) {
      if (
        typeof clientId !== "string" ||
        clientId.length > 256 ||
        typeof presentedId !== "string" ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(presentedId) ||
        Object.keys(q).some(
          (key) => key !== "request_id" && key !== "client_id",
        )
      )
        throw new BadRequestException("invalid_request");
      prepared = await this.oidc.consumePreparedAuthorization(
        clientId,
        presentedId,
      );
    }
    const authorization = prepared?.request ?? parseAuthorizeRequest(q);
    // The realm of the requested client decides which session cookie to read.
    // The router cannot know that realm without a client lookup, so it hands
    // BOTH candidates to the service and the service — which has the client —
    // picks.
    //
    // This used to be `tenant ?? operator`, which only falls through when the
    // tenant cookie is ABSENT. A browser holding both (anyone who has also
    // signed into console or the website) therefore had its operator session
    // shadowed: the tenant sid was looked up, its realm did not match a
    // workforce client, and the operator was sent to a full login — with the
    // operator cookie sitting right there. Admin and opera each forced a fresh
    // login, MFA included, and each shadowed the other.
    const cookies = (req.cookies ?? {}) as Record<string, string | undefined>;
    const sids = {
      tenant: cookies[SID_COOKIE.tenant],
      operator: cookies[SID_COOKIE.operator],
    };

    const result = await this.oidc.authorize(
      authorization,
      sids,
      prepared?.deadline,
    );

    const locale =
      typeof authorization.uiLocales === "string"
        ? authorization.uiLocales
            .split(/\s+/)
            .find((value) => SUPPORTED_LOCALES.includes(value as Locale))
        : undefined;
    if (locale) {
      const host = req.hostname;
      const domain =
        host === "vxture.com" || host.endsWith(".vxture.com")
          ? ".vxture.com"
          : undefined;
      if (domain) res.clearCookie(LOCALE_CONSTANTS.COOKIE_KEY, { path: "/" });
      res.cookie(LOCALE_CONSTANTS.COOKIE_KEY, locale, {
        path: "/",
        domain,
        sameSite: "lax",
        secure: req.secure,
        maxAge: 365 * 24 * 60 * 60 * 1000,
      });
    }
    if (result.kind === "redirect") {
      res.redirect(result.location);
      return;
    }
    // Interactive login: hand off to the accounts login UI with the challenge.
    // Decoupled from any one app onto the neutral identity surface (prod:
    // accounts.vxture.com, same-origin with these OIDC endpoints).
    // See docs/design/identity-platform-idp.md.
    const loginBase = this.config.platform.LOGIN_UI_BASE_URL;
    const loginUrl = new URL(
      result.realm === "workforce" ? "/workforce/login" : "/login",
      loginBase,
    );
    loginUrl.searchParams.set("login_challenge", result.loginChallenge);
    res.redirect(loginUrl.toString());
  }

  /**
   * Cross-tab session-resume probe. The accounts login page polls this on
   * visibilitychange/focus: if a vx_sid cookie is present and the parked
   * challenge is still valid, the challenge is atomically consumed and this
   * returns { redirectTo } so the tab can complete the OIDC flow without
   * requiring the user to log in again. Returns 204 when no session exists yet.
   */
  @Get("oidc/authorize/resume")
  async resume(
    @Query("login_challenge") loginChallenge: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    if (!loginChallenge) {
      res.status(400).json({ code: "INVALID_REQUEST" });
      return;
    }
    const cookies = (req.cookies ?? {}) as Record<string, string | undefined>;
    const redirectTo = await this.oidc.resumeWithExistingSession(
      loginChallenge,
      {
        tenant: cookies[SID_COOKIE.tenant],
        operator: cookies[SID_COOKIE.operator],
      },
    );
    if (!redirectTo) {
      res.status(204).end();
      return;
    }
    res.json({ redirectTo });
  }

  /** Read-only presentation context; never returns credentials or redirect targets. */
  @Get("oidc/authorize/login-context")
  async loginContext(
    @Query("login_challenge") challenge: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ realm: "customer" | "workforce"; expiresInMs: number }> {
    res.setHeader("Cache-Control", "no-store");
    if (!challenge) throw new BadRequestException("invalid_request");
    return this.oidc.loginContext(challenge);
  }

  /** JWKS — RP signature verification (active + rotating public keys). */
  @Get("oidc/jwks")
  async jwks(): Promise<{ keys: OidcJwk[] }> {
    return this.oidc.getJwks();
  }

  /**
   * Public client branding (name / display_name / logo_url) for the login and
   * post-logout surfaces. No secrets; only enabled clients. See D-AU / D-AX.
   */
  @Get("oidc/client-info")
  async clientInfo(
    @Query("client_id") clientId?: string,
  ): Promise<OidcClientInfo> {
    if (!clientId) throw new BadRequestException("client_id required");
    const info = await this.oidc.getClientInfo(clientId);
    if (!info) throw new NotFoundException("unknown_client");
    return info;
  }

  /** UserInfo — Bearer access_token → profile claims. */
  @Get("oidc/userinfo")
  async userinfo(
    @Res({ passthrough: true }) res: Response,
    @Headers("authorization") authorization?: string,
  ): Promise<Record<string, unknown>> {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Pragma", "no-cache");
    const token = authorization?.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : null;
    if (!token) {
      throw new UnauthorizedException("invalid_token");
    }
    return this.oidc.userinfo(token);
  }

  /** Save the account language using a live customer RP access token. */
  @Patch("oidc/customer/language")
  @Header("Cache-Control", "private, no-store")
  async updateLanguage(
    @Body() body: unknown,
    @Headers("authorization") authorization?: string,
  ) {
    const token = authorization?.startsWith("Bearer ")
      ? authorization.slice(7)
      : "";
    if (!token) throw new UnauthorizedException("invalid_token");
    return this.oidc.updateLanguage(token, body);
  }

  /** Authenticated revocation (RFC 7009); unknown/foreign tokens return 200. */
  @Post("oidc/revoke")
  @HttpCode(HttpStatus.OK)
  async revoke(
    @Body()
    body: TokenRequestBody & { token?: string; token_type_hint?: string },
    @Res({ passthrough: true }) res: Response,
    @Headers("authorization") authorization?: string,
  ): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    if (
      typeof body?.token !== "string" ||
      !body.token ||
      (body.token_type_hint !== undefined &&
        typeof body.token_type_hint !== "string")
    )
      throw new BadRequestException("invalid_request");
    let creds: OidcClientCredentials;
    try {
      if (
        authorization === undefined &&
        (typeof body.client_id !== "string" ||
          (body.client_secret !== undefined &&
            typeof body.client_secret !== "string"))
      )
        throw new UnauthorizedException("invalid_client");
      creds =
        authorization !== undefined
          ? parseSessionStatusCredentials(authorization)
          : resolveClientCredentials(body);
      if (
        typeof creds.clientId !== "string" ||
        (creds.clientSecret !== undefined &&
          typeof creds.clientSecret !== "string")
      )
        throw new UnauthorizedException("invalid_client");
    } catch {
      res.setHeader("WWW-Authenticate", 'Basic realm="accounts"');
      throw new UnauthorizedException("invalid_client");
    }
    try {
      await this.oidc.revoke(creds, body.token, body.token_type_hint);
    } catch (error) {
      if (error instanceof UnauthorizedException)
        res.setHeader("WWW-Authenticate", 'Basic realm="accounts"');
      throw error;
    }
  }

  /** Product-side central session status; confidential Basic clients only. */
  @Post("oidc/session/status")
  @HttpCode(HttpStatus.OK)
  async sessionStatus(
    @Body() body: unknown,
    @Headers("authorization") authorization: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<OidcSessionStatus> {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Pragma", "no-cache");
    try {
      const creds = parseSessionStatusCredentials(authorization);
      if (!req.is("application/json") || Object.keys(req.query).length > 0) {
        throw new BadRequestException({
          code: "INVALID_REQUEST",
          message: "Expected JSON body without query parameters",
          retryable: false,
        });
      }
      return await this.oidc.sessionStatus(creds, body);
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        res.setHeader("WWW-Authenticate", 'Basic realm="accounts"');
      }
      throw error;
    }
  }

  /** End session — destroy central session, back-channel logout, redirect. */
  @Get("oidc/end_session")
  async endSession(
    @Query() q: Record<string, string | undefined>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const cookies = (req.cookies ?? {}) as Record<string, string | undefined>;
    /**
     * **只结束发起登出那个 client 所在 realm 的会话**，cookie 也只清那一份。
     *
     * 此前一律两个 realm 都结束：从 console 退出会把同一浏览器里的 opera 一起踢下线，
     * 反过来也一样——三平面隔离在登出这一步被打穿（owner 2026-09-15 报「串台」）。
     *
     * 更早的 `tenant ?? operator` 的教训仍然成立：销毁的会话和清掉的 cookie 必须是
     * 同一份，否则服务端留下拿不到 cookie 的孤儿会话；也不能挑错——运营者点了登出却
     * 销毁了租户会话，下一次 authorize 又被静默 SSO 送回登录态。按 client 的 realm 挑
     * 两件事都满足。
     *
     */
    const realm = await this.oidc.logoutRealmOf(q.client_id);
    // An unresolved caller must never broaden logout into both identity realms.
    if (!realm) throw new BadRequestException("invalid_client");
    const sids = {
      tenant: cookies[SID_COOKIE.tenant],
      operator: cookies[SID_COOKIE.operator],
    };
    const redirect = await this.oidc.endSession(
      [pickSessionForRealm(realm, sids)],
      q.post_logout_redirect_uri,
      q.state,
      /* 发起登出的 RP(RP-Initiated Logout 1.0)。回跳白名单**兜底**用它:
         中央会话已过期时,会话上的 client 名单没了,不带它就一个客户端都比不到,
         回跳被当成开放重定向挡掉,人停在 IdP 侧。 */
      q.client_id,
      realm,
    );

    // Clear only the cookie belonging to the resolved realm.
    const cookieDomain = this.config.platform.COOKIE_DOMAIN_PLATFORM;
    if (realm === "workforce") {
      res.clearCookie(SID_COOKIE.operator, { path: "/" });
    }
    if (realm === "customer") {
      res.clearCookie(SID_COOKIE.tenant, {
        path: "/",
        ...(cookieDomain ? { domain: cookieDomain } : {}),
      });
      // The JS-readable login-state hint mirrors the tenant session only.
      res.clearCookie(HINT_COOKIE_NAME, {
        path: "/",
        ...(cookieDomain ? { domain: cookieDomain } : {}),
      });
    }

    if (redirect) {
      res.redirect(redirect);
      return;
    }
    /**
     * 没有可信任的回跳地址时，落到 IdP 自己的登出页——**不是 204**。
     *
     * 这个端点是用**顶层导航**到达的（accounts 域的会话 cookie 是 SameSite=Lax，
     * 只有顶层导航带得上它）。浏览器收到 204 会停在原页一动不动：会话其实已经结束，
     * 用户看到的却是"点了登出没反应"——和登出坏掉时一模一样。一个专门用来结束会话
     * 的端点，最不该做的就是让成功看起来像失败。
     *
     * 走到这里有两种情形，都该看到同一个页面：调用方没给 post_logout_redirect_uri，
     * 或者给的地址不在该会话任何 client 的登记里。防开放重定向的判断一点没放松——
     * 不受信任的地址依旧不跳，只是改跳我们自己的页面。
     */
    const logoutUrl = new URL(
      "/logout",
      this.config.platform.LOGIN_UI_BASE_URL,
    );
    res.redirect(logoutUrl.toString());
  }

  /**
   * Interactive login completion (password). The IdP login UI POSTs the
   * login_challenge + credentials. Tenant logins (and operator logins owing no
   * second factor) set a central-session cookie and return the client redirect
   * with the authorization code. An operator owing a second factor returns an
   * `mfa_required` continuation instead — no cookie — to be completed at
   * /oidc/authorize/mfa/verify (identity-platform-operator.md §3.2).
   */
  @Post("oidc/authorize/login")
  @HttpCode(HttpStatus.OK)
  async authorizeLogin(
    @Body()
    body: {
      login_challenge?: string;
      identifier?: string;
      password?: string;
      captcha_token?: string;
    },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ redirectTo: string } | OidcMfaChallenge> {
    if (!body.login_challenge || !body.identifier || !body.password) {
      throw new BadRequestException("invalid_request");
    }
    const result = await this.oidc.completeLoginWithPassword({
      loginChallenge: body.login_challenge,
      identifier: body.identifier,
      password: body.password,
      captchaToken: body.captcha_token,
      clientIp: extractClientIp(req),
      userAgent: resolveUserAgent(req),
    });
    if ("status" in result) {
      // MFA continuation: no session established yet.
      return result;
    }
    await this.setSessionCookie(req, res, result);
    return { redirectTo: result.redirectTo };
  }

  /**
   * Step2 of operator login — verify the second factor against a pending MFA
   * challenge. On success the operator central-session cookie is set and the
   * client redirect (with code) is returned. See identity-platform-operator.md
   * §3.2. Operator realm only.
   */
  @Post("oidc/authorize/mfa/verify")
  @HttpCode(HttpStatus.OK)
  async authorizeMfaVerify(
    @Body()
    body: { mfa_token?: string; method?: string; code?: string },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ redirectTo: string }> {
    if (!body.mfa_token || !body.method) {
      throw new BadRequestException("invalid_request");
    }
    const completion = await this.oidc.completeOperatorMfa({
      mfaToken: body.mfa_token,
      method: body.method,
      code: body.code ?? "",
      clientIp: extractClientIp(req),
      userAgent: resolveUserAgent(req),
    });
    await this.setSessionCookie(req, res, completion);
    return { redirectTo: completion.redirectTo };
  }

  /**
   * Step2 (WebAuthn) — begin: assertion options for the pending operator's
   * registered passkeys (challenge parked server-side). No session. Operator
   * realm only. See identity-platform-operator.md §3.2.
   */
  @Post("oidc/authorize/mfa/webauthn/options")
  @HttpCode(HttpStatus.OK)
  async authorizeMfaWebauthnOptions(
    @Body() body: { mfa_token?: string },
  ): Promise<PublicKeyCredentialRequestOptionsJSON> {
    if (!body.mfa_token) {
      throw new BadRequestException("invalid_request");
    }
    return this.oidc.beginOperatorWebauthnAuth(body.mfa_token);
  }

  /**
   * Step2 (WebAuthn) — verify the assertion. On success the operator
   * central-session cookie is set and the client redirect (with code) is
   * returned. Operator realm only.
   */
  @Post("oidc/authorize/mfa/webauthn/verify")
  @HttpCode(HttpStatus.OK)
  async authorizeMfaWebauthnVerify(
    @Body() body: { mfa_token?: string; response?: AuthenticationResponseJSON },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ redirectTo: string }> {
    if (!body.mfa_token || !body.response) {
      throw new BadRequestException("invalid_request");
    }
    const completion = await this.oidc.completeOperatorWebauthn({
      mfaToken: body.mfa_token,
      response: body.response,
      clientIp: extractClientIp(req),
      userAgent: resolveUserAgent(req),
    });
    await this.setSessionCookie(req, res, completion);
    return { redirectTo: completion.redirectTo };
  }

  /**
   * Enroll-on-login (WebAuthn) — begin: registration options for the pending
   * high-privilege operator's first passkey (§2.1 bootstrap). No session.
   */
  @Post("oidc/authorize/mfa/enroll/webauthn/options")
  @HttpCode(HttpStatus.OK)
  async authorizeMfaEnrollWebauthnOptions(
    @Body() body: { mfa_token?: string },
  ): Promise<PublicKeyCredentialCreationOptionsJSON> {
    if (!body.mfa_token) {
      throw new BadRequestException("invalid_request");
    }
    return this.oidc.beginOperatorWebauthnEnrollment(body.mfa_token);
  }

  /**
   * Enroll-on-login (WebAuthn) — verify: a verified registration completes the
   * login (session cookie + client redirect with code). Operator realm only.
   */
  @Post("oidc/authorize/mfa/enroll/webauthn/verify")
  @HttpCode(HttpStatus.OK)
  async authorizeMfaEnrollWebauthnVerify(
    @Body() body: { mfa_token?: string; response?: RegistrationResponseJSON },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ redirectTo: string }> {
    if (!body.mfa_token || !body.response) {
      throw new BadRequestException("invalid_request");
    }
    const completion = await this.oidc.confirmOperatorWebauthnEnrollment({
      mfaToken: body.mfa_token,
      response: body.response,
      clientIp: extractClientIp(req),
      userAgent: resolveUserAgent(req),
    });
    await this.setSessionCookie(req, res, completion);
    return { redirectTo: completion.redirectTo };
  }

  /**
   * Enroll-on-login (TOTP) — begin. Stages a fresh secret for the pending
   * operator and returns the base32 secret + otpauth URI for the QR. No session
   * is established. Operator realm only. See identity-platform-operator.md §3.2.
   */
  @Post("oidc/authorize/mfa/enroll/totp")
  @HttpCode(HttpStatus.OK)
  async authorizeMfaEnrollTotp(
    @Body() body: { mfa_token?: string },
  ): Promise<{ secret: string; otpauthUri: string }> {
    if (!body.mfa_token) {
      throw new BadRequestException("invalid_request");
    }
    return this.oidc.beginOperatorTotpEnrollment(body.mfa_token);
  }

  /**
   * Enroll-on-login (TOTP) — confirm. The first valid code enables TOTP and
   * completes the login (session cookie + client redirect with code). Operator
   * realm only.
   */
  @Post("oidc/authorize/mfa/enroll/totp/confirm")
  @HttpCode(HttpStatus.OK)
  async authorizeMfaEnrollTotpConfirm(
    @Body() body: { mfa_token?: string; code?: string },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ redirectTo: string; recoveryCodes: string[] }> {
    if (!body.mfa_token || !body.code) {
      throw new BadRequestException("invalid_request");
    }
    const completion = await this.oidc.confirmOperatorTotpEnrollment({
      mfaToken: body.mfa_token,
      code: body.code,
      clientIp: extractClientIp(req),
      userAgent: resolveUserAgent(req),
    });
    await this.setSessionCookie(req, res, completion);
    // recoveryCodes are returned ONCE here for the UI to display.
    return {
      redirectTo: completion.redirectTo,
      recoveryCodes: completion.recoveryCodes,
    };
  }

  /**
   * Interactive login completion via phone code (tenant realm only). The login
   * UI POSTs the login_challenge + phone + SMS code; on success the central
   * session cookie is set and the client redirect (with code) is returned.
   */
  @Post("oidc/authorize/login/workforce-phone")
  @HttpCode(HttpStatus.OK)
  async workforcePhone(
    @Req() req: Request,
    @Body() body: { login_challenge?: string; phone?: string; code?: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    new AccountsOriginGuard(this.config).assertRequest(req);
    if (
      typeof body?.login_challenge !== "string" ||
      !body.login_challenge ||
      typeof body.phone !== "string" ||
      !body.phone ||
      typeof body.code !== "string" ||
      !/^\d{6}$/.test(body.code)
    )
      throw new BadRequestException("invalid_request");
    const result = await this.oidc.completeWorkforcePhone({
      loginChallenge: body.login_challenge,
      phone: body.phone,
      code: body.code,
      clientIp: extractClientIp(req),
      userAgent: resolveUserAgent(req),
    });
    if ("status" in result) return result;
    await this.setSessionCookie(req, res, result);
    return { redirectTo: result.redirectTo };
  }

  @Post("oidc/authorize/login/phone")
  @HttpCode(HttpStatus.OK)
  async authorizeLoginPhone(
    @Body()
    body: { login_challenge?: string; phone?: string; code?: string },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ redirectTo: string } | OidcMfaChallenge> {
    if (!body.login_challenge || !body.phone || !body.code) {
      throw new BadRequestException("invalid_request");
    }
    const completion = await this.oidc.completeLoginWithPhone({
      loginChallenge: body.login_challenge,
      phone: body.phone,
      code: body.code,
      clientIp: extractClientIp(req),
      userAgent: resolveUserAgent(req),
    });
    if ("status" in completion) {
      this.setCustomerMfaCookie(res, completion.mfaToken);
      return completion;
    }
    await this.setSessionCookie(req, res, completion);
    return { redirectTo: completion.redirectTo };
  }

  /**
   * 注册补齐（owner 2026-09-08）。上面那条手机登录若判定「补齐未完成」，
   * 返回的 redirectTo 指向 accounts 的补齐页而不是应用；补齐页用这两个端点收尾。
   *
   * 身份只认中央会话 cookie —— 会话在手机验证那一步就建好了，
   * 缺的只是资料；授权码则还没发（finishTenantLogin 判定补齐未完成时会把回跳意图挂起）。
   */
  @Get("oidc/onboarding/account-availability")
  async onboardingAvailability(
    @Req() req: Request,
    @Query("account") account: string,
  ) {
    if (typeof account !== "string" || account.length > 24)
      throw new BadRequestException("invalid_account");
    return this.oidc.checkOnboardingAccount(
      this.requireTenantSid(req),
      account,
    );
  }

  @Get("oidc/onboarding")
  async onboardingState(@Req() req: Request): Promise<{
    phone: string;
    account: string;
    displayName: string | null;
    email: string | null;
  }> {
    return this.oidc.getOnboardingState(this.requireTenantSid(req));
  }

  /**
   * 提交补齐并走完 OIDC。三项落库、标记完成之后才发授权码，
   * 所以「注册完成」与「能回应用」是同一个瞬间。
   */
  @Post("oidc/onboarding")
  @HttpCode(HttpStatus.OK)
  async submitOnboarding(
    @Body()
    body: { account?: string; display_name?: string; email?: string },
    @Req() req: Request,
  ): Promise<{ redirectTo: string }> {
    const account = body.account?.trim() ?? "";
    const displayName = body.display_name?.trim() ?? "";
    const email = body.email?.trim() ?? "";
    // 三项都必填（owner 2026-09-08）。格式与唯一性由下面各层负责：
    // 用户名格式走 assertValidAccount、重名 409；邮箱唯一冲突同样 409。
    if (!account || !displayName || !email) {
      throw new BadRequestException("invalid_request");
    }
    const redirectTo = await this.oidc.submitProfileCompletion(
      this.requireTenantSid(req),
      { account, displayName, email },
    );
    return { redirectTo };
  }

  /** 租户会话 sid；没有就是没登录，让补齐页把人送回登录。 */
  private requireTenantSid(req: Request): string {
    const cookies = (req.cookies ?? {}) as Record<string, string | undefined>;
    const sid = cookies[SID_COOKIE.tenant];
    if (!sid) throw new UnauthorizedException("invalid_session");
    return sid;
  }

  /**
   * Interactive login completion via email code (tenant realm only, login-only).
   * The login UI POSTs the login_challenge + email + code; on success the central
   * session cookie is set and the client redirect (with code) is returned.
   */
  @Post("oidc/authorize/login/email")
  @HttpCode(HttpStatus.OK)
  async authorizeLoginEmail(
    @Body()
    body: { login_challenge?: string; email?: string; code?: string },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ redirectTo: string } | OidcMfaChallenge> {
    if (!body.login_challenge || !body.email || !body.code) {
      throw new BadRequestException("invalid_request");
    }
    const completion = await this.oidc.completeLoginWithEmail({
      loginChallenge: body.login_challenge,
      email: body.email,
      code: body.code,
      clientIp: extractClientIp(req),
      userAgent: resolveUserAgent(req),
    });
    if ("status" in completion) {
      this.setCustomerMfaCookie(res, completion.mfaToken);
      return completion;
    }
    await this.setSessionCookie(req, res, completion);
    return { redirectTo: completion.redirectTo };
  }

  /** Set the realm central-session cookie (tenant shares .vxture.com; operator host-only, D-7). */
  private setCustomerMfaCookie(res: Response, token: string) {
    res.cookie("vx_customer_mfa", token, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env["IDP_COOKIE_INSECURE"] !== "true",
      path: "/",
      maxAge: 300000,
    });
  }

  @Get("oidc/customer/mfa/pending")
  @Header("Cache-Control", "no-store")
  customerMfaPending(@Req() req: Request) {
    new AccountsOriginGuard(this.config).assertRequest(req);
    const token: unknown = req.cookies?.vx_customer_mfa;
    if (typeof token !== "string" || !/^[0-9a-f-]{36}$/.test(token))
      throw new UnauthorizedException("mfa_session_expired");
    return { mfaToken: token };
  }

  @Post("oidc/customer/mfa/verify")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  async customerMfaVerify(
    @Req() req: Request,
    @Body() body: { mfa_token?: string; method?: string; code?: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    new AccountsOriginGuard(this.config).assertRequest(req);
    if (!body?.mfa_token || !body.method || !body.code)
      throw new BadRequestException("invalid_request");
    const completion = await this.oidc.completeCustomerMfa(
      body.mfa_token,
      body.method,
      body.code,
    );
    await this.setSessionCookie(req, res, completion);
    res.clearCookie("vx_customer_mfa", { path: "/" });
    return { redirectTo: completion.redirectTo };
  }

  private async setSessionCookie(
    req: Request,
    res: Response,
    completion: { sid: string; realm: string; sessionMaxAge: number },
  ): Promise<void> {
    if (completion.realm === "customer")
      await this.oidc.replaceCustomerSession(
        req.cookies?.[SID_COOKIE.tenant],
        completion.sid,
      );
    const secure = process.env["IDP_COOKIE_INSECURE"] !== "true";
    const cookie = buildSidCookie({
      sid: completion.sid,
      realm: completion.realm === "workforce" ? "workforce" : "customer",
      maxAgeSeconds: completion.sessionMaxAge,
      platformCookieDomain: this.config.platform.COOKIE_DOMAIN_PLATFORM ?? null,
      secure,
    });
    res.cookie(cookie.name, cookie.value, cookie.options);
    // Tenant realm: also drop the JS-readable login-state hint so the marketing
    // website can skip the prompt=none bounce for anonymous visitors.
    if (completion.realm !== "workforce") {
      const hint = buildHintCookie({
        maxAgeSeconds: completion.sessionMaxAge,
        platformCookieDomain:
          this.config.platform.COOKIE_DOMAIN_PLATFORM ?? null,
        secure,
      });
      res.cookie(hint.name, hint.value, hint.options);
    }
  }

  /** Token endpoint — authorization_code + refresh_token + token-exchange grants (confidential client). */
  @Post("oidc/token")
  @HttpCode(HttpStatus.OK)
  async token(
    @Body() body: TokenRequestBody,
    @Headers("authorization") authorization?: string,
  ): Promise<OidcTokenResponse | OidcTokenExchangeResponse> {
    const creds = resolveClientCredentials(body, authorization);

    switch (body.grant_type) {
      case "authorization_code": {
        if (!body.code || !body.redirect_uri || !body.code_verifier) {
          throw new BadRequestException("invalid_request");
        }
        return this.oidc.tokenWithAuthCode(creds, {
          code: body.code,
          redirectUri: body.redirect_uri,
          codeVerifier: body.code_verifier,
        });
      }
      case "refresh_token": {
        if (!body.refresh_token) {
          throw new BadRequestException("invalid_request");
        }
        return this.oidc.tokenWithRefresh(creds, {
          refreshToken: body.refresh_token,
          scope: body.scope,
        });
      }
      case TOKEN_EXCHANGE_GRANT_TYPE: {
        if (body.scope === "operations:execute") {
          const allowed = [
            "grant_type",
            "scope",
            "audience",
            "subject_token",
            "subject_token_type",
            "requested_token_type",
            "task_grant_id",
            "task_id",
            "run_id",
            "call_id",
          ];
          if (
            !authorization?.startsWith("Basic ") ||
            Object.keys(body).some((k) => !allowed.includes(k)) ||
            (body.requested_token_type !== undefined &&
              body.requested_token_type !==
                "urn:ietf:params:oauth:token-type:access_token")
          )
            throw new BadRequestException("invalid_request");
        }
        return this.oidc.tokenExchange(creds, {
          taskId: body.task_id,
          runId: body.run_id,
          callId: body.call_id,
          taskGrantId: body.task_grant_id,
          subjectTokenType: body.subject_token_type,
          audience: body.audience,
          subjectToken: body.subject_token,
          workspaceId: body.workspace_id,
          orgId: body.org_id,
          scope: body.scope,
        });
      }
      default:
        throw new BadRequestException("unsupported_grant_type");
    }
  }
}

/** The request User-Agent, truncated defensively (operator audit). */
function resolveUserAgent(req: Request): string | undefined {
  const ua = req.headers["user-agent"];
  return typeof ua === "string" && ua ? ua.slice(0, 512) : undefined;
}

/** Decode OAuth form or query fields without accepting duplicate arrays. */
function parseAuthorizeRequest(
  params: Record<string, unknown>,
): OidcAuthorizeRequest {
  const field = (name: string, maximum = 512) => {
    const value = params[name];
    if (
      value !== undefined &&
      (typeof value !== "string" || value.length > maximum)
    )
      throw new BadRequestException("invalid_request");
    return value;
  };
  const clientId = field("client_id", 256);
  const redirectUri = field("redirect_uri", 2048);
  const scope = field("scope");
  const codeChallenge = field("code_challenge", 128);
  if (!clientId || !redirectUri || !scope || !codeChallenge)
    throw new BadRequestException("invalid_request");
  return {
    clientId,
    redirectUri,
    scope,
    codeChallenge,
    responseType: field("response_type") ?? "",
    codeChallengeMethod: field("code_challenge_method") ?? "",
    state: field("state"),
    nonce: field("nonce"),
    prompt: field("prompt"),
    tenantHint: field("tenant_hint"),
    workspaceHint: field("workspace_hint"),
    uiLocales: field("ui_locales"),
  };
}

/**
 * Resolve client credentials from `client_secret_basic` (Authorization: Basic)
 * or `client_secret_post` (form body). Basic takes precedence per RFC 6749.
 */
function resolveClientCredentials(
  body: TokenRequestBody,
  authorization?: string,
): OidcClientCredentials {
  if (authorization?.startsWith("Basic ")) {
    const decoded = Buffer.from(
      authorization.slice("Basic ".length),
      "base64",
    ).toString("utf8");
    const sep = decoded.indexOf(":");
    if (sep > 0) {
      return {
        clientId: decodeURIComponent(decoded.slice(0, sep)),
        clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
      };
    }
  }
  if (body.client_id && body.client_secret) {
    return { clientId: body.client_id, clientSecret: body.client_secret };
  }
  // 公共客户端（RFC 8252）：仅 client_id、无 secret，凭 PKCE 证明。
  if (body.client_id) {
    return { clientId: body.client_id };
  }
  throw new BadRequestException("invalid_client");
}
