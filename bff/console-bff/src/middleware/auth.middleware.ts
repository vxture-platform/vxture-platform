import {
  Inject,
  Injectable,
  Optional,
  type NestMiddleware,
} from "@nestjs/common";
import {
  JwtAuthScope,
  JwtUserType,
  OAuthProviderType,
  type JwtAccessPayload,
} from "@vxture/core-auth";
import {
  rpAuthFailure,
  mapAccessClaims,
  rpSessionCookieName,
  type RpAuthService,
  type RpSessionStore,
} from "@vxture/core-oidc-rp";
import type { NextFunction, Request, Response } from "express";
import { ConsoleAuthService } from "../auth/auth.service";
import {
  RP_AUTH_SERVICE,
  RP_RUNTIME,
  RP_CHANGES,
  RP_SESSION_STORE,
  type RpRuntime,
} from "../oidc/oidc-rp.tokens";
import type { RequestContext } from "../types/console.types";
import type { IdentityChangesAuthority } from "../oidc/identity-changes.authority";

/** Org-scope governance role from the scope-prefixed roles claim (e.g. org:owner → owner). */
function deriveOrgRole(roles: string[]): string {
  const r = roles.find((x) => x.startsWith("org:"));
  return r ? r.slice("org:".length) : "member";
}

/**
 * Map verified OIDC access-token claims (sub + active_org + active_workspace +
 * roles) to the console request context. The legacy JwtAccessPayload shape is
 * kept as a bridge (tenantId carries the active_org id, role is the org role) so
 * downstream tenant.middleware/routers keep working without a wider rename.
 */
function claimsToPayload(claims: Record<string, unknown>): JwtAccessPayload {
  const u = mapAccessClaims(claims);
  return {
    sub: u.userId,
    tenantId: u.activeOrg ?? "",
    email: (claims.email as string | undefined) ?? "",
    role: deriveOrgRole(u.roles),
    userType: JwtUserType.TENANT_USER,
    authScope: JwtAuthScope.TENANT_CONSOLE,
    permissions: [],
    provider: OAuthProviderType.PASSWORD,
  };
}

@Injectable()
export class AuthMiddleware implements NestMiddleware {
  constructor(
    @Inject(ConsoleAuthService)
    private readonly consoleAuthService: ConsoleAuthService,
    @Inject(RP_AUTH_SERVICE) private readonly rpAuth: RpAuthService,
    @Inject(RP_RUNTIME) private readonly rpRuntime: RpRuntime,
    @Optional()
    @Inject(RP_CHANGES)
    private readonly changes?: IdentityChangesAuthority | null,
    @Optional()
    @Inject(RP_SESSION_STORE)
    private readonly store?: RpSessionStore,
  ) {}

  async use(req: Request, res: Response, next: NextFunction) {
    // OIDC RP session is the only auth path (legacy HS256 retired). The cookie
    // holds an opaque rpsid; tokens stay server-side (RpAuthService).
    const rpsid = req.cookies?.[
      rpSessionCookieName(
        this.rpRuntime.cookieSecure,
        this.rpRuntime.config.clientId,
      )
    ] as string | undefined;
    const unauthorized = () =>
      res
        .status(401)
        .json({ code: "UNAUTHORIZED", message: "No active session" });

    if (!rpsid) {
      unauthorized();
      return;
    }
    const outcome = await this.rpAuth.resolve(rpsid);
    if (outcome.status === "unavailable") {
      res.status(503).setHeader("Cache-Control", "no-store");
      res.json(rpAuthFailure(outcome));
      return;
    }
    if (outcome.status !== "ok") {
      unauthorized();
      return;
    }
    let claims = outcome.claims;
    if (this.changes) {
      try {
        const session = await this.store?.get(rpsid);
        if (!session || session.sub !== claims.sub) {
          unauthorized();
          return;
        }
        const view = await this.changes.view(session);
        if (!view || !(await this.store?.get(rpsid))) {
          unauthorized();
          return;
        }
        // This is a server view, not a new JWT. Governance is read from its facts.
        claims = {
          ...claims,
          active_org: view.context?.org_id ?? null,
          active_workspace: view.context?.workspace_id ?? null,
          roles: [],
        };
      } catch {
        res.status(503).setHeader("Cache-Control", "no-store");
        res.json({
          code: "IDENTITY_UNAVAILABLE",
          message: "Identity recovery unavailable",
        });
        return;
      }
    }
    const payload = claimsToPayload(claims);
    const user = await this.consoleAuthService.getCurrentUser(payload.sub);
    if (!user) {
      unauthorized();
      return;
    }
    const context = req as Request & RequestContext;
    context.auth = payload;
    if (typeof claims.sid === "string") context.centralSessionId = claims.sid;
    const workspaceId = mapAccessClaims(claims).activeWorkspace;
    if (workspaceId) context.activeWorkspaceId = workspaceId;
    else delete context.activeWorkspaceId;
    context.user = user;
    // Only session restoration reads remain available; accounts owns recovery.
    if (user.accountStatus === "deleting" && !isDeletionAllowedRoute(req)) {
      res.status(403).json({
        code: "ACCOUNT_DELETING",
        message: "account_deleting",
        deletionRequestedAt: user.deletionRequestedAt ?? null,
      });
      return;
    }
    next();
  }
}

const DELETION_READ_ALLOWLIST = new Set([
  "/api/me",
  "/api/tenant-context",
  "/api/tenant-context/options",
  "/api/capabilities",
]);

/** Only session restoration reads are allowed during account deletion. */
export function isDeletionAllowedRoute(
  req: Pick<Request, "method" | "originalUrl" | "url">,
): boolean {
  const raw = (req.originalUrl ?? req.url ?? "").split("?")[0] ?? "";
  const path = raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
  return req.method === "GET" && DELETION_READ_ALLOWLIST.has(path);
}
