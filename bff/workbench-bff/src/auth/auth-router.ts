/**
 * Browser-bound authorization, explicit context switching and central logout.
 * @package @vxture/bff-workbench
 * @layer Application
 * @category router
 * @author AI-Generated
 * @date 2026-11-05
 */
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  LOCALE_CONSTANTS,
  type Locale,
} from "@vxture-platform/shared";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  HttpException,
  Body,
  Controller,
  Get,
  Post,
  Patch,
  Inject,
  Req,
  Res,
} from "@nestjs/common";
import type { CookieOptions, Request, Response } from "express";
import {
  SessionEventsEndpoint,
  IdentityEventVerificationError,
  IdentityChangeConflict,
  generatePkce,
  HttpOidcRpClient,
  randomToken,
  mapAccessClaims,
} from "@vxture/core-oidc-rp"; // ⚠️ 跨层引用: use platform PKCE and cryptographic randomness.
import { failure } from "../errors";
import type { WorkbenchConfig } from "../config";
import { ScopeService } from "../scope-service";
import { SessionStore } from "./session-store";
import { WorkbenchOidcClient, validateBinding } from "./oidc-client";
import { SessionService } from "./session-service";
import { CONFIG } from "../tokens";

interface AuthRequest {
  loginDeadlineMs?: number;
  silent?: boolean;
  nonce: string;
  verifier: string;
  binding: string;
  returnTo: string;
  userId?: string;
  tenantId?: string;
  workspaceId?: string;
}
const HANDLE = /^[A-Za-z0-9_-]{32,128}$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function parameter(req: Request, name: string): string | undefined {
  const query = new URL(req.originalUrl, "http://localhost").searchParams;
  if (
    query.getAll(name).length > 1 ||
    [...query.keys()].some((key) => key.startsWith(`${name}[`))
  )
    throw failure(
      400,
      "WORKBENCH_REQUEST_INVALID",
      "Ambiguous authorization parameters",
    );
  const value: unknown = req.query[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 4096)
    throw failure(
      400,
      "WORKBENCH_REQUEST_INVALID",
      "Invalid authorization parameters",
    );
  return value;
}
function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

@Controller("auth")
export class AuthRouter {
  constructor(
    @Inject(CONFIG) private readonly config: WorkbenchConfig,
    @Inject(SessionStore) private readonly store: SessionStore,
    @Inject(WorkbenchOidcClient) private readonly client: WorkbenchOidcClient,
    @Inject(SessionService) private readonly auth: SessionService,
    @Inject(ScopeService) private readonly scopes: ScopeService,
  ) {}

  @Get("events")
  async events(@Req() req: Request, @Res() res: Response): Promise<void> {
    const store = this.store,
      client = this.client,
      auth = this.auth,
      runtime = this.config;
    const sync = store.sync;
    const endpoint = new SessionEventsEndpoint(
      sync?.hub ?? null,
      sync?.recovery ?? null,
      store,
      {
        resolve: async (id) => {
          try {
            await auth.authenticate(req);
            const current = await store.get(id);
            if (!current) return { status: "expired" };
            const claims = await client.verifyAccessToken(current.accessToken);
            return {
              status: "ok",
              rpsid: id,
              claims,
              accessToken: current.accessToken,
              refreshed: false,
            };
          } catch (error) {
            if (error instanceof HttpException && error.getStatus() === 401)
              return { status: "expired" };
            return { status: "unavailable", reauthorizationRequired: false };
          }
        },
      },
      {
        defaultReturnTo: runtime.origin,
        cookieSecure: runtime.secure,
        cookieName: runtime.cookieName,
        config: runtime.oidc,
        sessionPollingRetirement: sync?.retirement ?? false,
      },
      sync?.changes,
    );
    await endpoint.events(req, res);
  }

  @Post("identity-events")
  async identityEvent(
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const sync = this.store.sync;
    res.setHeader("Cache-Control", "no-store");
    if (!sync?.changes || !sync.verifier) {
      res.status(404).end();
      return;
    }
    if (
      !req.is("application/jwt") ||
      typeof req.body !== "string" ||
      Buffer.byteLength(req.body) > 65536
    ) {
      res.status(400).end();
      return;
    }
    try {
      await sync.changes.apply(await sync.verifier.verify(req.body));
      res.status(204).end();
    } catch (error) {
      const status =
        error instanceof IdentityEventVerificationError
          ? error.unavailable
            ? 503
            : 401
          : error instanceof IdentityChangeConflict
            ? 409
            : 503;
      res.status(status).json({
        code:
          status === 503 ? "IDENTITY_UNAVAILABLE" : "IDENTITY_EVENT_REJECTED",
      });
    }
  }

  // ========================================================================
  // Browser navigation and one-time authorization requests
  // ========================================================================
  private options(): CookieOptions {
    return {
      httpOnly: true,
      secure: this.config.secure,
      sameSite: "lax",
      path: "/",
    };
  }
  private stateCookie(state: string): string {
    return `${this.config.secure ? "__Host-" : ""}vx_workbench_auth_${state}`;
  }
  private destination(req: Request): string {
    try {
      const url = new URL(
        parameter(req, "returnTo") ?? "/",
        this.config.origin,
      );
      if (
        url.origin === this.config.origin &&
        !url.username &&
        !url.password &&
        ["/", "/apps"].includes(url.pathname)
      )
        return url.href;
    } catch {
      /* Untrusted navigation falls back to the workbench home. */
    }
    return `${this.config.origin}/`;
  }
  private assertNavigation(req: Request): void {
    // Customer subdomains share a site, but must not control this RP's session.
    if (
      ["cross-site", "same-site"].includes(
        String(req.headers["sec-fetch-site"]),
      )
    )
      throw failure(
        403,
        "WORKBENCH_NAVIGATION_FORBIDDEN",
        "Open this action from the workbench",
      );
  }

  private async begin(
    req: Request,
    res: Response,
    hints: { userId?: string; tenantId?: string; workspaceId?: string } = {},
    prompt?: string,
  ): Promise<void> {
    const state = randomToken();
    const binding = randomToken();
    const nonce = randomToken();
    const pkce = generatePkce();
    const { ttlSeconds, loginDeadlineMs } =
      HttpOidcRpClient.loginWindow(prompt);
    const payload: AuthRequest = {
      loginDeadlineMs,
      nonce,
      verifier: pkce.verifier,
      binding: digest(binding),
      returnTo: this.destination(req),
      ...(prompt === "none" && !hints.tenantId && { silent: true }),
      ...hints,
    };
    await this.store.redis.setex(
      `${this.store.prefix}authreq:${state}`,
      ttlSeconds,
      JSON.stringify(payload),
    );
    res.cookie(this.stateCookie(state), binding, {
      ...this.options(),
      maxAge: ttlSeconds * 1000,
    });
    res.redirect(
      this.client.buildAuthorizeUrl({
        state,
        ...(prompt !== "none" && { loginDeadlineMs }),
        nonce,
        codeChallenge: pkce.challenge,
        uiLocales: (() => {
          const queryLocale = parameter(req, "ui_locales");
          const cookieLocale: unknown =
            req.cookies?.[LOCALE_CONSTANTS.COOKIE_KEY];
          const locale = queryLocale ?? cookieLocale;
          return SUPPORTED_LOCALES.includes(locale as Locale)
            ? (locale as Locale)
            : DEFAULT_LOCALE;
        })(),
        ...(prompt ? { prompt } : {}),
        ...(hints.tenantId ? { tenantHint: hints.tenantId } : {}),
        ...(hints.workspaceId ? { workspaceHint: hints.workspaceId } : {}),
      }),
    );
  }

  private async assertPortalAccount(
    req: Request,
    userId: string,
  ): Promise<void> {
    const currentId = this.auth.cookie(req);
    const current = currentId ? await this.store.read(currentId) : null;
    if (current && current.session.sub !== `usr_${userId}`)
      throw failure(
        409,
        "PORTAL_ACCOUNT_MISMATCH",
        "The target portal uses another account; switch accounts explicitly",
      );
  }

  @Get("login")
  async login(@Req() req: Request, @Res() res: Response): Promise<void> {
    const prompt = parameter(req, "prompt");
    if (prompt && !["none", "login", "select_account"].includes(prompt))
      throw failure(400, "WORKBENCH_REQUEST_INVALID", "Invalid login prompt");
    const surface = parameter(req, "surface");
    const userId = parameter(req, "userId");
    const tenantId = parameter(req, "tenantId");
    const workspaceId = parameter(req, "workspaceId");
    if (surface === "portal") {
      if (
        prompt !== undefined ||
        !userId ||
        !UUID.test(userId) ||
        !tenantId ||
        !UUID.test(tenantId) ||
        !workspaceId ||
        !UUID.test(workspaceId)
      )
        throw failure(
          400,
          "WORKBENCH_REQUEST_INVALID",
          "Portal entry requires one account and exact workspace context",
        );
      await this.assertPortalAccount(req, userId.toLowerCase());
      await this.begin(req, res, {
        userId: userId.toLowerCase(),
        tenantId: tenantId.toLowerCase(),
        workspaceId: workspaceId.toLowerCase(),
      });
    } else {
      if (
        surface !== undefined ||
        userId !== undefined ||
        tenantId !== undefined ||
        workspaceId !== undefined
      )
        throw failure(
          400,
          "WORKBENCH_REQUEST_INVALID",
          "Unexpected portal context",
        );
      await this.begin(req, res, {}, prompt);
    }
  }

  @Get("callback")
  async callback(@Req() req: Request, @Res() res: Response): Promise<void> {
    const state = parameter(req, "state");
    if (!state || !HANDLE.test(state))
      throw failure(
        400,
        "WORKBENCH_STATE_INVALID",
        "Invalid authorization state",
      );
    const cookie: unknown = (
      req.cookies as Record<string, unknown> | undefined
    )?.[this.stateCookie(state)];
    const raw = await this.store.redis.get(
      `${this.store.prefix}authreq:${state}`,
    );
    if (!raw || typeof cookie !== "string")
      throw failure(
        400,
        "WORKBENCH_STATE_INVALID",
        "Authorization did not originate in this browser",
      );
    const pending = JSON.parse(raw) as AuthRequest;
    const actual = digest(cookie);
    if (
      (pending.loginDeadlineMs !== undefined &&
        pending.loginDeadlineMs <= Date.now()) ||
      actual.length !== pending.binding.length ||
      !timingSafeEqual(Buffer.from(actual), Buffer.from(pending.binding))
    )
      throw failure(
        400,
        "WORKBENCH_STATE_INVALID",
        "Authorization browser binding mismatch",
      );
    if (
      (await this.store.redis.getdel(
        `${this.store.prefix}authreq:${state}`,
      )) !== raw
    )
      throw failure(
        400,
        "WORKBENCH_STATE_INVALID",
        "Authorization request already consumed",
      );
    res.clearCookie(this.stateCookie(state), this.options());
    const error = parameter(req, "error");
    if (
      pending.silent &&
      (error === "login_required" || error === "interaction_required")
    ) {
      const previous = this.auth.cookie(req);
      if (previous) await this.store.destroy(previous);
      res.clearCookie(this.config.cookieName, this.options());
      const destination = new URL(pending.returnTo);
      destination.searchParams.set("vx_sso_silent", "0");
      res.redirect(destination.href);
      return;
    }
    if (error)
      throw failure(
        401,
        "WORKBENCH_LOGIN_FAILED",
        "Authorization was not completed",
      );
    const code = parameter(req, "code");
    if (!code)
      throw failure(
        400,
        "WORKBENCH_REQUEST_INVALID",
        "Missing authorization code",
      );
    const tokens = await this.client.exchangeCode({
      code,
      codeVerifier: pending.verifier,
    });
    const identity = await this.client.verifyIdToken(
      tokens.idToken,
      pending.nonce,
    );
    const access = await this.client.verifyAccessToken(tokens.accessToken);
    validateBinding(identity, access);
    if (pending.userId) {
      if (identity.sub !== `usr_${pending.userId}`)
        throw failure(
          403,
          "PORTAL_ACCOUNT_MISMATCH",
          "Central SSO returned a different account",
        );
      await this.assertPortalAccount(req, pending.userId);
      await this.scopes.assertCurrent(mapAccessClaims(access));
    }
    if (
      (pending.tenantId && access.active_org !== pending.tenantId) ||
      (pending.workspaceId && access.active_workspace !== pending.workspaceId)
    )
      throw failure(
        403,
        "WORKBENCH_CONTEXT_NOT_APPLIED",
        "The requested context was not applied",
      );
    const id = randomToken();
    const central = await this.client.centralStatus(identity.sid);
    if (!central.valid)
      throw failure(401, "WORKBENCH_LOGIN_REQUIRED", "Central session ended");
    await this.store.create(id, {
      ...tokens,
      sid: identity.sid,
      sub: identity.sub,
      org: access.active_org as string,
      workspace: access.active_workspace as string,
      expiresAt: Math.floor(Date.now() / 1000) + this.config.oidc.sessionTtlSec,
      nextCheckAt: central.nextCheckAt,
    });
    const old = this.auth.cookie(req);
    if (old) await this.store.destroy(old);
    res.cookie(this.config.cookieName, id, {
      ...this.options(),
      maxAge: this.config.oidc.sessionTtlSec * 1000,
    });
    const destination = new URL(pending.returnTo);
    destination.searchParams.set("vx_sso_checked", "1");
    res.redirect(destination.href);
  }

  @Get("session")
  async session(@Req() req: Request) {
    const current = await this.auth.authenticate(req, true);
    return { status: "active", userId: current.user.userId };
  }

  /** Read the current account language without returning session tokens. */
  @Get("language")
  async language(@Req() req: Request) {
    return this.accountLanguage(req);
  }

  /** Save a language-only choice from this origin after session verification. */
  @Patch("language")
  async saveLanguage(@Req() req: Request, @Body() body: unknown) {
    if (
      req.headers.origin !== this.config.origin ||
      req.headers["x-workbench-request"] !== "1" ||
      (req.headers["sec-fetch-site"] &&
        req.headers["sec-fetch-site"] !== "same-origin")
    )
      throw failure(
        403,
        "WORKBENCH_REQUEST_FORBIDDEN",
        "Same-origin request required",
      );
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).length !== 1 ||
      !("language" in body) ||
      !SUPPORTED_LOCALES.includes(body.language as Locale)
    )
      throw failure(400, "WORKBENCH_INVALID_INPUT", "Invalid language");
    return this.accountLanguage(req, body.language as Locale);
  }

  private async accountLanguage(req: Request, language?: Locale) {
    const current = await this.auth.authenticate(req);
    const record = await this.store.read(current.id);
    if (!record)
      throw failure(401, "WORKBENCH_LOGIN_REQUIRED", "Sign in to continue");
    return this.client.languagePreference(record.session.accessToken, language);
  }

  @Get("switch-tenant")
  async switchTenant(@Req() req: Request, @Res() res: Response): Promise<void> {
    this.assertNavigation(req);
    const { user } = await this.auth.authenticate(req);
    const tenantId = parameter(req, "tenantId");
    const workspaceId = parameter(req, "workspaceId");
    if (
      !tenantId ||
      !UUID.test(tenantId) ||
      (workspaceId !== undefined && !UUID.test(workspaceId)) ||
      !(await this.scopes.canSwitch(user, tenantId, workspaceId))
    )
      throw failure(
        403,
        "WORKBENCH_SCOPE_FORBIDDEN",
        "Organization is not accessible",
      );
    await this.begin(
      req,
      res,
      { tenantId, ...(workspaceId ? { workspaceId } : {}) },
      "none",
    );
  }

  @Get("switch-workspace")
  async switchWorkspace(
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    this.assertNavigation(req);
    const { user } = await this.auth.authenticate(req);
    const workspaceId = parameter(req, "workspaceId");
    if (
      !workspaceId ||
      !UUID.test(workspaceId) ||
      !(await this.scopes.canSwitch(user, undefined, workspaceId))
    )
      throw failure(
        403,
        "WORKBENCH_SCOPE_FORBIDDEN",
        "Workspace is not accessible",
      );
    await this.begin(
      req,
      res,
      { tenantId: user.activeOrg!, workspaceId },
      "none",
    );
  }

  // ========================================================================
  // Central and back-channel logout
  // ========================================================================
  private async end(
    req: Request,
    res: Response,
    switchUser: boolean,
  ): Promise<void> {
    this.assertNavigation(req);
    const id = this.auth.cookie(req);
    if (id) await this.store.destroy(id);
    res.clearCookie(this.config.cookieName, this.options());
    const state = randomToken();
    const binding = randomToken();
    await this.store.redis.setex(
      `${this.store.prefix}logoutreq:${state}`,
      600,
      JSON.stringify({ binding: digest(binding), switchUser }),
    );
    res.cookie(this.stateCookie(state), binding, {
      ...this.options(),
      maxAge: 600000,
    });
    res.redirect(
      this.client.buildEndSessionUrl({
        postLogoutRedirectUri: `${this.config.origin}/auth/signed-out`,
        state,
      }),
    );
  }
  @Get("logout")
  async logout(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.end(req, res, false);
  }
  @Get("switch")
  async switch(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.end(req, res, true);
  }

  @Get("signed-out")
  async signedOut(@Req() req: Request, @Res() res: Response): Promise<void> {
    const state = parameter(req, "state");
    const cookie: unknown =
      state && HANDLE.test(state)
        ? (req.cookies as Record<string, unknown> | undefined)?.[
            this.stateCookie(state)
          ]
        : undefined;
    if (!state || typeof cookie !== "string")
      throw failure(400, "WORKBENCH_STATE_INVALID", "Invalid logout state");
    const key = `${this.store.prefix}logoutreq:${state}`;
    const raw = await this.store.redis.get(key);
    if (!raw)
      throw failure(400, "WORKBENCH_STATE_INVALID", "Logout state expired");
    const pending = JSON.parse(raw) as { binding: string; switchUser: boolean };
    if (
      digest(cookie) !== pending.binding ||
      (await this.store.redis.getdel(key)) !== raw
    )
      throw failure(
        400,
        "WORKBENCH_STATE_INVALID",
        "Invalid logout browser binding",
      );
    res.clearCookie(this.stateCookie(state), this.options());
    if (pending.switchUser) await this.begin(req, res, {}, "login");
    else res.redirect(`${this.config.origin}/`);
  }

  @Post("backchannel-logout")
  async backchannel(@Req() req: Request, @Res() res: Response): Promise<void> {
    const body: unknown = req.body;
    if (
      !body ||
      typeof body !== "object" ||
      !("logout_token" in body) ||
      typeof body.logout_token !== "string"
    )
      throw failure(400, "WORKBENCH_LOGOUT_INVALID", "Missing logout token");
    let sid: string;
    try {
      ({ sid } = await this.client.verifyLogoutToken(body.logout_token));
      const payload: unknown = JSON.parse(
        Buffer.from(body.logout_token.split(".")[1]!, "base64url").toString(
          "utf8",
        ),
      );
      if (
        !payload ||
        typeof payload !== "object" ||
        !("exp" in payload) ||
        typeof payload.exp !== "number" ||
        !Number.isFinite(payload.exp) ||
        payload.exp <= Date.now() / 1000 ||
        !("iat" in payload) ||
        typeof payload.iat !== "number" ||
        !Number.isFinite(payload.iat) ||
        payload.iat > Date.now() / 1000 + 60 ||
        !("jti" in payload) ||
        typeof payload.jti !== "string" ||
        !payload.jti ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(sid)
      )
        throw new Error("Invalid logout lifetime");
    } catch {
      throw failure(400, "WORKBENCH_LOGOUT_INVALID", "Invalid logout token");
    }
    await this.store.revokeSid(sid);
    res.status(200).json({ status: "logged_out" });
  }
}
