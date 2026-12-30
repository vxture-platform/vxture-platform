/**
 * auth.schema.ts - Authentication configuration schema
 * @package @vxture/core-config
 * @description
 *   Zod schema for authentication (JWT) configuration
 *
 * @author AI-Generated
 * @date 2026-03-15
 */

import { z } from "zod";

// ============================================================================
// Resource identities are trust configuration, never product entitlements.
// ============================================================================
const reservedResourceAudiences = new Set([
  "vxture",
  "atlas",
  "runos",
  "accounts",
  "auth",
  "website",
  "console",
  "admin",
  "opera",
  "arche",
  "gateway",
  "platform-api",
  "ruyin-desktop",
]);
const resourceTargetSchema = z
  .object({
    audience: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
    scope: z.string().regex(/^tool:[a-z][a-z0-9-]{0,63}$/u),
    mode: z.literal("customer-obo"),
  })
  .strict();
const sharedResourceTargetsSchema = z
  .string()
  .max(8192)
  .default(
    '[{"audience":"office","scope":"tool:office","mode":"customer-obo"}]',
  )
  .transform((raw, context): unknown => {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      context.addIssue({
        code: "custom",
        message: "Shared resource targets require valid JSON",
      });
      return z.NEVER;
    }
  })
  .pipe(z.array(resourceTargetSchema).max(32))
  .superRefine((targets, context) => {
    const seen = new Set<string>();
    for (const [index, target] of targets.entries()) {
      if (
        seen.has(target.audience) ||
        reservedResourceAudiences.has(target.audience) ||
        target.scope !== `tool:${target.audience}`
      ) {
        context.addIssue({
          code: "custom",
          path: [index],
          message: "Duplicate, reserved, or mismatched resource target",
        });
      }
      seen.add(target.audience);
    }
  });

// ============================================================================
// Auth Schema  (JWT + Session)
// ============================================================================

export const authSchema = z.object({
  /** Bounded target identities; no per-product capability grants or service mode. */
  AUTH_SHARED_RESOURCE_TARGETS: sharedResourceTargetsSchema,
  /** Access token signing secret, must be ≥ 32 random characters in production */
  JWT_SECRET: z
    .string()
    .min(32, "JWT_SECRET must be at least 32 characters for security"),

  /** Refresh token signing secret — must differ from JWT_SECRET to prevent cross-token forgery */
  JWT_REFRESH_SECRET: z
    .string()
    .min(32, "JWT_REFRESH_SECRET must be at least 32 characters for security"),

  /** Access token expiration, supports vercel/ms format: 15m, 1h, 7d */
  JWT_ACCESS_EXPIRES_IN: z.string().default("8h"),

  /** Refresh token expiration */
  JWT_REFRESH_EXPIRES_IN: z.string().default("30d"),

  /**
   * Refresh token blacklist storage backend
   * redis  — Recommended for production, supports active revocation
   * memory — Only for single-process testing, lost after restart
   */
  JWT_BLACKLIST_STORAGE: z.enum(["redis", "memory"]).default("redis"),

  /** BCRYPT password hash rounds, higher is safer but slower */
  BCRYPT_ROUNDS: z.coerce.number().int().min(10).max(14).default(12),

  /**
   * 两把共享口令，同一个请求头 `x-vxture-internal-auth`，**各开一张面**（2026-10-04 拆分）：
   *
   * - `AUTH_INTERNAL_TOKEN` —— **产品面**。platform-api 的 C2/C3 自助端点收它，console-bff 与
   *   各产品后台发它。值发给了产品团队，本次拆分不轮换、不改。
   * - `IDP_INTERNAL_TOKEN` —— **内部面**。auth-bff 的 `/internal/*`（运营账号 / 客户账号管理、
   *   step-up）只认它；admin-bff / arche-bff / opera-bff 发它。只注入这四个容器
   *   （`deploy/secrets/platform-idp-internal.env`），产品手里的值从此开不了运营管理面。
   *
   * 两者都没有默认值：未配置时各自的接收方 401 `internal_auth_unavailable`（fail-closed），
   * 发送方 503 `operator_*_unavailable`。**代码里不写回落**（`IDP ?? AUTH` 会把产品值重新
   * 放进内部面），谁读哪把钥匙由 `scripts/guardrails/check-internal-auth-key-usage.mjs` 钉住。
   * 此前这里写着「本地有非密默认值」——不成立，schema 从来没有默认值；真有默认值的是
   * `@vxture/core-auth` 里那份零消费方的 `resolveInternalAuthToken`（2026-10-04 PR B 已删，
   * 那个包只剩 `sharedSecretMatches`，不读 env）。
   */
  AUTH_INTERNAL_TOKEN: z.string().min(1).optional(),
  IDP_INTERNAL_TOKEN: z.string().min(1).optional(),

  /** Dedicated rotating keys for anonymous voucher credentials; no JWT fallback. */
  VOUCHER_CLAIM_ACTIVE_KEY: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,32}$/)
    .optional(),
  /** JSON version-to-hex-key map, validated by the credential consumer. */
  VOUCHER_CLAIM_KEYS: z.string().min(2).optional(),

  // ── OIDC IdP (P0; coexists with the HS256 path until P5) ──────────────────
  /** OIDC issuer — the public-facing auth origin used as the `iss` claim */
  OIDC_ISSUER: z.string().default("http://localhost:3081"),

  /** Absolute interactive authorization lifetime (seconds), enforced by Auth. */
  OIDC_INTERACTIVE_LOGIN_TTL: z.coerce
    .number()
    .int()
    .min(60)
    .max(3600)
    .default(1200),

  /** Asymmetric signing algorithm for OIDC assets (id_token / access_token) */
  OIDC_ALGORITHM: z.enum(["RS256", "ES256"]).default("RS256"),

  /** Active signing key id (JWT header `kid`); when absent, OIDC issuance is disabled */
  OIDC_ACTIVE_KID: z.string().optional(),

  /**
   * Active signing private key (PEM PKCS8). In production injected via secret manager;
   * public keys / historical kids are tracked in identity.signing_key for rotation.
   */
  OIDC_SIGNING_PRIVATE_KEY: z.string().optional(),

  /** access_token lifetime (seconds) */
  OIDC_ACCESS_TTL: z.coerce.number().int().positive().default(900),

  /** refresh_token lifetime (seconds) */
  OIDC_REFRESH_TTL: z.coerce.number().int().positive().default(2592000),

  /**
   * 客户面（console / website）中央会话的**总时效**，秒。
   *
   * ── 闲置去哪了 ───────────────────────────────────────────────────────
   * 原先还有一个 `OIDC_SESSION_IDLE_TTL`，由 IdP 拿"空闲"的名义计时。**IdP 没有
   * 判断空闲所需的信息**：它看不见用户点击，只看得见换票，于是那个"空闲 TTL"实际
   * 退化成固定寿命——`min(idle, abs)` 恒等于 idle，`abs` 从未生效，配套的
   * `touchOidcSession` 又全仓零调用点，活跃用户照样被踢。
   *
   * 在场判断已移到门户：`@vxture/core-identity-sdk` 的 `startIdleWatcher`，由真实
   * 交互事件驱动，客户面阈值 4 小时（`IDLE_MS.customer`）。
   *
   * 总时效不因活动延长——这正是它存在的意义：给"一直有人点"的会话画一个终点。
   * 24 小时是 NIST 800-63B AAL2 的建议上限（owner 2026-08-07 定，workplans §二十三）。
   */
  OIDC_SESSION_ABS_TTL: z.coerce.number().int().positive().default(86400),

  /**
   * 运营面（admin / opera）中央会话的**总时效**，秒。
   *
   * **与 `OIDC_SESSION_ABS_TTL` 是两条独立的策略**，当前取值相同纯属巧合，不要合并
   * 成一个变量：运营面是高权限面，将来收紧总时效时只会动这一个。两者的差别今天体
   * 现在门户的闲置阈值上——运营面 30 分钟对客户面 4 小时（`IDLE_MS.workforce`）。
   *
   * 取 24 小时而不是原来的 8 小时：8 小时正好卡在一个工作日的长度上，必然切断正在
   * 干活的人，而 owner 的要求是连续工作不被打断（同上）。
   */
  OPERATOR_SESSION_ABS_TTL: z.coerce.number().int().positive().default(86400),

  /**
   * AES-256-GCM key for operator TOTP secrets at rest (admin.operator_mfa.totp_secret).
   * Derived to 32 bytes via SHA-256, so any ≥32-char random secret works. When
   * absent, operator TOTP enrollment/verification is unavailable (fail-closed) —
   * see identity-platform-operator.md §9.
   */
  OPERATOR_TOTP_ENC_KEY: z.string().min(32).optional(),

  // ── operator WebAuthn / Passkey (identity-platform-operator.md §2.1/§9) ────
  /** Relying Party ID = the registrable domain of the operator login surface. */
  OPERATOR_WEBAUTHN_RP_ID: z.string().optional(),
  /** Human-readable Relying Party name shown by the authenticator. */
  OPERATOR_WEBAUTHN_RP_NAME: z.string().default("Vxture"),
  /** Expected ceremony origin (exact scheme+host[+port]) for attestation/assertion. */
  OPERATOR_WEBAUTHN_ORIGIN: z.string().optional(),

  /**
   * Skip operator MFA entirely for local login testing. Explicit opt-in, local
   * convenience only — OperatorMfaService also gates this on `!config.isProduction`,
   * so it has no effect in production regardless of this value. Only the literal
   * string "true" enables it (not `z.coerce.boolean()`, which would treat any
   * non-empty string — including "false" — as true).
   */
  OPERATOR_MFA_DEV_BYPASS: z
    .string()
    .optional()
    .transform((v) => v === "true"),
});

export type AuthConfig = z.infer<typeof authSchema>;
