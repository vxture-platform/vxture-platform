/**
 * http-client.ts - hand-rolled OIDC RP client (fetch + node:crypto JWKS verify)
 * @package @vxture/core-oidc-rp
 * @description
 *   Concrete OidcRpClient for the first-party Vxture IdP. Zero extra deps: uses
 *   the global fetch and pure node:crypto for RS256/JWKS verification
 *   (createPublicKey from JWK + crypto.verify) — controllable and CJS-bundle
 *   friendly (vs pulling an ESM-only OIDC lib into esbuild-bundled BFFs).
 *   See identity-platform-rp-integration.md §1/§5.
 */
import {
  createPublicKey,
  createVerify,
  type JsonWebKey,
  type KeyObject,
} from "node:crypto";
import type {
  OidcAuthorizeParameters,
  OidcIdClaims,
  OidcRpClient,
  OidcRpConfig,
  OidcTokenSet,
} from "./types";
import { OidcTokenRequestError } from "./rp-auth.failure";

type FetchImpl = typeof fetch;

interface Jwk {
  kid: string;
  kty: string;
  alg?: string;
  [k: string]: unknown;
}

interface TokenResponse {
  access_token: string;
  id_token: string;
  refresh_token: string;
  expires_in: number;
}

/** Skew (seconds) tolerated on exp checks. */
const CLOCK_SKEW = 60;

export class HttpOidcRpClient implements OidcRpClient {
  private readonly fetchImpl: FetchImpl;
  private keysByKid = new Map<string, KeyObject>();

  constructor(
    private readonly config: OidcRpConfig,
    opts: { fetchImpl?: FetchImpl } = {},
  ) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  // ── back-channel base + JWKS ──────────────────────────────────────────────

  /** Origin for server-to-server calls (token + JWKS). Prefers the internal
   * backchannelIssuer so traffic never hairpins out to the public issuer. */
  private get backchannelBase(): string {
    return (this.config.backchannelIssuer ?? this.config.issuer).replace(
      /\/$/,
      "",
    );
  }

  /** Resolve a public key by kid, fetching+caching JWKS (one refresh on miss). */
  private async getKey(kid: string): Promise<KeyObject> {
    if (this.keysByKid.has(kid)) return this.keysByKid.get(kid)!;
    await this.refreshJwks();
    const key = this.keysByKid.get(kid);
    if (!key) throw new Error(`OIDC JWKS: no key for kid=${kid}`);
    return key;
  }

  private async refreshJwks(): Promise<void> {
    const jwks_uri = `${this.backchannelBase}/oidc/jwks`;
    const res = await this.fetchImpl(jwks_uri, {
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });
    if (!res.ok) throw new Error(`OIDC JWKS fetch failed: ${res.status}`);
    const { keys } = (await res.json()) as { keys: Jwk[] };
    const next = new Map<string, KeyObject>();
    for (const jwk of keys) {
      try {
        next.set(
          jwk.kid,
          createPublicKey({ key: jwk as unknown as JsonWebKey, format: "jwk" }),
        );
      } catch {
        // skip unusable key
      }
    }
    this.keysByKid = next;
  }

  // ── authorize / token / refresh ───────────────────────────────────────────

  buildAuthorizeUrl(input: OidcAuthorizeParameters): string {
    // Built synchronously from issuer + the standard path (avoids awaiting
    // discovery on the hot login path; our IdP path is stable).
    const base = `${this.config.issuer.replace(/\/$/, "")}/oidc/authorize`;
    const u = new URL(base);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("client_id", this.config.clientId);
    u.searchParams.set("redirect_uri", this.config.redirectUri);
    u.searchParams.set("scope", this.config.scopes.join(" "));
    u.searchParams.set("state", input.state);
    u.searchParams.set("nonce", input.nonce);
    u.searchParams.set("code_challenge", input.codeChallenge);
    u.searchParams.set("code_challenge_method", "S256");
    if (input.uiLocales) u.searchParams.set("ui_locales", input.uiLocales);
    if (input.prompt) u.searchParams.set("prompt", input.prompt);
    if (input.tenantHint) u.searchParams.set("tenant_hint", input.tenantHint);
    if (input.workspaceHint)
      u.searchParams.set("workspace_hint", input.workspaceHint);
    return u.toString();
  }

  async startAuthorization(input: OidcAuthorizeParameters) {
    const url = new URL(this.buildAuthorizeUrl(input));
    if (input.prompt === "none")
      return { authorizationUrl: url.href, callbackTtlSeconds: 600 };

    const { clientId, clientSecret } = this.config;
    const basic = Buffer.from(
      `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`,
    ).toString("base64");
    const response = await this.fetchImpl(
      `${this.backchannelBase}/oidc/authorize/prepare`,
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
          ...(clientSecret && { authorization: `Basic ${basic}` }),
        },
        body: url.searchParams.toString(),
        signal: AbortSignal.timeout(10000),
        cache: "no-store",
        redirect: "error",
      },
    );
    if (!response.ok) throw new Error("OIDC authorization preparation failed");
    const result = (await response.json()) as {
      authorization_url?: unknown;
      callback_ttl_seconds?: unknown;
    };
    const seconds = result?.callback_ttl_seconds;
    if (
      typeof result?.authorization_url !== "string" ||
      typeof seconds !== "number" ||
      !Number.isSafeInteger(seconds) ||
      seconds <= 0
    )
      throw new Error("Invalid OIDC authorization preparation response");
    const location = new URL(result.authorization_url);
    if (
      location.origin !== url.origin ||
      location.pathname !== url.pathname ||
      location.username ||
      location.password ||
      location.hash ||
      location.searchParams.get("client_id") !== clientId ||
      !location.searchParams.get("request_id") ||
      [...location.searchParams.keys()].some(
        (key) =>
          !["client_id", "request_id"].includes(key) ||
          location.searchParams.getAll(key).length !== 1,
      )
    )
      throw new Error("Invalid OIDC authorization URL");
    return { authorizationUrl: location.href, callbackTtlSeconds: seconds };
  }

  async exchangeCode(input: {
    code: string;
    codeVerifier: string;
  }): Promise<OidcTokenSet> {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: this.config.redirectUri,
      code_verifier: input.codeVerifier,
    });
    return this.tokenRequest(body);
  }

  async refresh(refreshToken: string): Promise<OidcTokenSet> {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    return this.tokenRequest(body);
  }

  private async tokenRequest(body: URLSearchParams): Promise<OidcTokenSet> {
    const token_endpoint = `${this.backchannelBase}/oidc/token`;
    const basic = Buffer.from(
      `${encodeURIComponent(this.config.clientId)}:${encodeURIComponent(this.config.clientSecret)}`,
    ).toString("base64");
    const res = await this.fetchImpl(token_endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${basic}`,
      },
      body: body.toString(),
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });
    if (!res.ok) {
      const failure: unknown = await res.json().catch(() => null);
      throw new OidcTokenRequestError(
        res.status === 400 &&
          typeof failure === "object" &&
          failure !== null &&
          "error" in failure &&
          failure.error === "invalid_grant",
      );
    }
    const t = (await res.json()) as TokenResponse;
    if (
      typeof t.id_token !== "string" ||
      !t.id_token ||
      typeof t.access_token !== "string" ||
      !t.access_token ||
      typeof t.refresh_token !== "string" ||
      !t.refresh_token ||
      !Number.isFinite(t.expires_in) ||
      t.expires_in <= 0
    )
      throw new OidcTokenRequestError(false);
    return {
      idToken: t.id_token,
      accessToken: t.access_token,
      refreshToken: t.refresh_token,
      accessExpiresAt: Math.floor(Date.now() / 1000) + (t.expires_in ?? 0),
    };
  }

  // ── verification ──────────────────────────────────────────────────────────

  async verifyIdToken(
    idToken: string,
    expectedNonce?: string,
  ): Promise<OidcIdClaims> {
    const claims = await this.verifyJws(idToken);
    if (claims.aud !== this.config.clientId) {
      throw new Error("OIDC id_token aud mismatch");
    }
    if (expectedNonce !== undefined && claims.nonce !== expectedNonce) {
      throw new Error("OIDC id_token nonce mismatch");
    }
    if (
      typeof claims.sub !== "string" ||
      !claims.sub ||
      typeof claims.sid !== "string" ||
      !claims.sid
    )
      throw new Error("OIDC id_token identity missing");
    return {
      sub: String(claims.sub),
      sid: String(claims.sid ?? ""),
      aud: String(claims.aud),
      iss: String(claims.iss),
      exp: Number(claims.exp),
      nonce: claims.nonce as string | undefined,
      authTime: claims.auth_time as number | undefined,
      userType: claims.userType as string | undefined,
    };
  }

  async verifyAccessToken(
    accessToken: string,
  ): Promise<Record<string, unknown>> {
    const claims = await this.verifyJws(accessToken);
    if (claims.aud !== this.config.clientId) {
      throw new Error("OIDC access_token aud mismatch");
    }
    return claims;
  }

  /**
   * Verify an IdP back-channel logout_token (OpenID Back-Channel Logout 1.0
   * §2.4): RS256/JWKS + iss + exp (via verifyJws) + aud = this client, the
   * backchannel-logout event present, a `sid` (or `sub`), and NO `nonce`.
   * Returns the sid so the RP can `destroyBySid`. Replay is harmless
   * (destroyBySid is idempotent), so no jti store is needed.
   */
  async verifyLogoutToken(
    logoutToken: string,
  ): Promise<{ sid: string; sub?: string }> {
    const claims = await this.verifyJws(logoutToken);
    if (claims.aud !== this.config.clientId) {
      throw new Error("OIDC logout_token aud mismatch");
    }
    const events = claims.events;
    if (
      typeof events !== "object" ||
      events === null ||
      !("http://schemas.openid.net/event/backchannel-logout" in events)
    ) {
      throw new Error("OIDC logout_token: missing backchannel-logout event");
    }
    if (claims.nonce !== undefined) {
      throw new Error("OIDC logout_token: nonce must not be present");
    }
    const sid = typeof claims.sid === "string" ? claims.sid : "";
    if (!sid && claims.sub === undefined) {
      throw new Error("OIDC logout_token: must contain sid or sub");
    }
    const sub = claims.sub !== undefined ? String(claims.sub) : undefined;
    return { sid, ...(sub !== undefined ? { sub } : {}) };
  }

  /**
   * Verify a compact JWS (RS256) against the IdP JWKS and the issuer, returning
   * the decoded claims. Rejects alg downgrade (none/HS) and expired tokens.
   */
  private async verifyJws(token: string): Promise<Record<string, unknown>> {
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("OIDC token: malformed JWS");
    const [h, p, s] = parts as [string, string, string];
    const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as {
      alg?: string;
      kid?: string;
    };
    if (header.alg !== "RS256") {
      throw new Error(`OIDC token: unsupported alg ${header.alg}`);
    }
    if (!header.kid) throw new Error("OIDC token: missing kid");

    const key = await this.getKey(header.kid);
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${h}.${p}`);
    verifier.end();
    if (!verifier.verify(key, Buffer.from(s, "base64url"))) {
      throw new Error("OIDC token: signature verification failed");
    }

    const claims = JSON.parse(
      Buffer.from(p, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    if (claims.iss !== this.config.issuer) {
      throw new Error("OIDC token: iss mismatch");
    }
    const now = Math.floor(Date.now() / 1000);
    if (typeof claims.exp === "number" && claims.exp + CLOCK_SKEW < now) {
      throw new Error("OIDC token: expired");
    }
    return claims;
  }

  buildEndSessionUrl(input: {
    idTokenHint?: string;
    postLogoutRedirectUri: string;
    state?: string;
  }): string {
    const base = `${this.config.issuer.replace(/\/$/, "")}/oidc/end_session`;
    const u = new URL(base);
    /* 一律带上 client_id(RP-Initiated Logout 1.0 允许)。IdP 用它校验回跳白名单——
       在**中央会话已经过期**的场合,这是唯一还能用的依据:那时会话上的 client 名单
       已经没了,不带 client_id 就没有任何客户端可比,回跳会被当成开放重定向挡掉,
       人被扔在 IdP 侧(owner 2026-09-10 走查:会话到期后停在 accounts/logout)。 */
    u.searchParams.set("client_id", this.config.clientId);
    u.searchParams.set("post_logout_redirect_uri", input.postLogoutRedirectUri);
    if (input.idTokenHint)
      u.searchParams.set("id_token_hint", input.idTokenHint);
    if (input.state) u.searchParams.set("state", input.state);
    return u.toString();
  }
}
