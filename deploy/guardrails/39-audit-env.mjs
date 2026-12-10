#!/usr/bin/env node
/**
 * audit-env.mjs - 部署环境变量归属审计脚本�?
 * @package  @vxture/repo
 * @layer    Infrastructure
 * @category guardrail
 * @description
 *   �?docs/deployment/01-environments.md 的分工检�?env 文件、Compose
 *   注入方式和旧变量残留，避免共享密钥、Turnstile、OAuth、Provider Key
 *   在错误服务之间重复配置�?
 *
 * @author AI-Generated
 * @date 2026-06-02
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";

// ============================================================================
// Constants
// ============================================================================

const ROOT = process.cwd();
const WORKER_DIR = process.env.VX_WORKER_DIR ?? "deploy";
const STRICT_RUNTIME = process.env.VX_ENV_AUDIT_STRICT_RUNTIME === "1";
const RUNTIME_DIR =
  process.env.VX_RUNTIME_DIR ??
  (STRICT_RUNTIME ? "/srv/vxture/runtime" : WORKER_DIR);
const SHOW_OK = process.env.VX_ENV_AUDIT_SHOW_OK === "1";
// CI (quality-gate) sets this to escalate deploy-bundle warnings to errors.
const FAIL_WARNINGS = process.env.VX_ENV_AUDIT_FAIL_WARNINGS === "1";

const SEVERITY_ORDER = new Map([
  ["error", 0],
  ["warning", 1],
]);

const SHARED_SECRET_KEYS = new Set([
  "DATABASE_URL",
  "REDIS_URL",
  "JWT_SECRET",
  "JWT_REFRESH_SECRET",
  "AUTH_INTERNAL_TOKEN",
]);

// 内部面钥匙（2026-10-04 拆分）：auth-bff /internal/* 只认它，只注入 auth / admin / arche /
// opera 四个容器。它**不在** SHARED_SECRET_KEYS 里——那组住 platform.env、进七个容器；
// 放进去等于把新钥匙也交给 platform-api / console / website 三个用不着它的进程。
const IDP_INTERNAL_KEYS = new Set(["IDP_INTERNAL_TOKEN"]);

const COMPOSE_ONLY_KEYS = new Set([
  "VX_IMAGE_REGISTRY",
  "VX_IMAGE_NAMESPACE",
  "VX_IMAGE_TAG",
  // Tailnet addresses of the deployment hosts. They are values, not names, so
  // they belong on the host rather than in a public repo — compose and the
  // nginx templates will interpolate them instead of hardcoding the addresses.
  // Allow-listed here first: this audit rejects unknown keys with an error, so
  // adding them to the host's runtime .env before this landed would fail the
  // next deploy's pre-flight rather than the deploy itself.
  "VX_WORKER01_TAILNET_IP",
  "VX_WORKER02_TAILNET_IP",
]);

const ALIYUN_CAPTCHA_KEYS = new Set([
  "ALIYUN_CAPTCHA_ENABLED",
  "ALIYUN_CAPTCHA_ACCESS_KEY_ID",
  "ALIYUN_CAPTCHA_ACCESS_KEY_SECRET",
  "ALIYUN_CAPTCHA_REGION",
  "ALIYUN_CAPTCHA_PREFIX",
  "ALIYUN_CAPTCHA_CUSTOMER_SCENE_ID",
  "ALIYUN_CAPTCHA_WORKFORCE_SCENE_ID",
]);

const TENANT_TURNSTILE_KEYS = new Set([
  "CF_TURNSTILE_TENANT_SECRET_KEY",
  "CF_TURNSTILE_TENANT_ALLOWED_HOSTNAMES",
]);

const ADMIN_TURNSTILE_KEYS = new Set([
  "CF_TURNSTILE_ADMIN_SECRET_KEY",
  "CF_TURNSTILE_ADMIN_ALLOWED_HOSTNAMES",
]);

const FRONTEND_SITE_KEYS = new Set([
  "NEXT_PUBLIC_CF_TURNSTILE_TENANT_SITE_KEY",
  "NEXT_PUBLIC_CF_TURNSTILE_ADMIN_SITE_ID",
]);

const MAIL_KEYS = new Set([
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_SECURE",
  "SMTP_USER",
  "SMTP_PASS",
  "SMTP_FROM",
]);

const OAUTH_KEYS = new Set([
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "GOOGLE_REDIRECT_URI",
  "DINGTALK_APP_KEY",
  "DINGTALK_APP_SECRET",
  "DINGTALK_REDIRECT_URI",
  "FEISHU_APP_ID",
  "FEISHU_APP_SECRET",
  "FEISHU_REDIRECT_URI",
]);

// Confidential RP client-secret bcrypt hashes. They belong in .env.auth-bff (the
// seed projects them into appoidc.oidc_clients); the plaintext OIDC_CLIENT_SECRET
// belongs in each RP's env. Cross-placement is forbidden. Missing either side �?
// RP token exchange fails 401 invalid_client.
// Active platform RPs �?hashes are REQUIRED in .env.auth-bff.
const OIDC_CLIENT_SECRET_HASH_KEYS = new Set([
  "OIDC_CLIENT_SECRET_HASH_WEBSITE",
  "OIDC_CLIENT_SECRET_HASH_CONSOLE",
  "OIDC_CLIENT_SECRET_HASH_ADMIN",
  // umbra = cross-domain RP at ruyin.ai (ex-ruyin, product_300 §2; worker-04);
  // hash lives in .env.auth-bff (seed -> IdP DB), plaintext stays off-box.
  // See app-integration-standard §11.
  "OIDC_CLIENT_SECRET_HASH_UMBRA",
]);
// Future saas app RPs �?hashes documented in .env.auth-bff.example but NOT yet required
// in auth-bff (become required when Phase E deploys each RP). Already forbidden in all
// RP envs to prevent accidental misplacement.
// NOTE (2026-08-10): this list no longer has to be maintained per product for
// the *forbidden-in-RP-env* checks — those now match the whole
// `OIDC_CLIENT_SECRET_HASH_*` prefix (see isClientSecretHashKey below), so a new
// product's hash is caught in the wrong file without anyone editing this file.
// What remains list-driven is the deliberate policy split: REQUIRED in
// .env.auth-bff (above) vs merely allowed (here). Keeping a product here is a
// statement that its RP is not live yet, which is a judgement, not an inventory.
const OIDC_FUTURE_APP_HASH_KEYS = new Set([
  "OIDC_CLIENT_SECRET_HASH_RUYIN_DESKTOP",
  "OIDC_CLIENT_SECRET_HASH_WORKBENCH",
  // opera = Capability Console shell, second workforce RP (product_250 M-4
  // batch C); local RP on the deploy host like admin. Becomes REQUIRED (move to
  // OIDC_CLIENT_SECRET_HASH_KEYS) when the opera stack first deploys.
  "OIDC_CLIENT_SECRET_HASH_OPERA",
  // ruyin = NEW client-side product surface (ruyin.vxture.com); provisioned when it ships.
  "OIDC_CLIENT_SECRET_HASH_RUYIN",
  "OIDC_CLIENT_SECRET_HASH_RUNOS",
  // nocus: retired client (product_300 §1), row deleted by the 2026-08-30 migration.
  "OIDC_CLIENT_SECRET_HASH_ATLAS",
  // ontos/raven/anlan/forge/xuanzhen were removed 2026-08-30: seed no longer
  // pre-creates clients for products without a catalog row (40-product-registry
  // §5). A client created later through opera 接入凭据 gets its secret from that
  // flow, not from an env hash — so no key is reserved here for them either.
  // vxtpl — 2026-08-13 完全产品化。其栈**已在产**（vxtpl.vxture.com），但 OIDC
  // client 是本次首登，secret 尚未生成转运，所以先留在 FUTURE（可选）；
  // owner 转运完成后按上面 opera 那条注释的规矩迁进 OIDC_CLIENT_SECRET_HASH_KEYS。
  "OIDC_CLIENT_SECRET_HASH_VXTPL",
  "OIDC_CLIENT_SECRET_HASH_ARDA",
  // arda-beta is a separate confidential client (beta release channel)
  "OIDC_CLIENT_SECRET_HASH_ARDA_BETA",
  "OIDC_CLIENT_SECRET_HASH_KARDA",
  // karda-beta deferred (TD-001 in vxture-karda, no beta host yet); documented now.
  "OIDC_CLIENT_SECRET_HASH_KARDA_BETA",
]);

const LEGACY_BANNED_PATTERNS = [
  {
    id: "env/no-turnstile-testing-keys-in-production",
    pattern: /^CF_TURNSTILE_ALLOW_TESTING_KEYS\s*=\s*(?:true|1|yes|on)\s*$/imu,
    paths: [`${WORKER_DIR}`],
    message:
      "CF_TURNSTILE_ALLOW_TESTING_KEYS=true makes the verifier accept Cloudflare dummy-key results (hostname=example.com, no action). Dev only; never on a production box.",
  },
  {
    id: "env/no-env-production-reference",
    pattern: /\.env\.production/u,
    paths: ["docs", `${WORKER_DIR}/scripts/12-generate-env-files.sh`],
    message: "Use platform.env + .env.<service>, not .env.production.",
  },
  {
    id: "env/no-jwt-access-secret",
    pattern: /JWT_ACCESS_SECRET/u,
    paths: ["docs", ".env.example", `${WORKER_DIR}`],
    message: "Use JWT_SECRET and JWT_REFRESH_SECRET.",
  },
  {
    id: "env/no-legacy-jwt-expiry",
    pattern: /JWT_(?:ACCESS|REFRESH)_EXPIRES=/u,
    paths: ["docs", ".env.example", `${WORKER_DIR}`],
    message: "Use JWT_ACCESS_EXPIRES_IN and JWT_REFRESH_EXPIRES_IN.",
  },
  {
    id: "env/no-dingtalk-callback-secret",
    pattern: /DINGTALK_CALLBACK_(?:TOKEN|AES_KEY)/u,
    paths: ["docs", ".env.example", `${WORKER_DIR}`],
    message:
      "DingTalk event callback secrets are not part of current OAuth login env.",
  },
  {
    id: "env/no-legacy-auth-host",
    pattern: /https:\/\/auth\.vxture\.com\/oauth/u,
    paths: ["docs", ".env.example", `${WORKER_DIR}`],
    message:
      "OAuth callbacks must use https://accounts.vxture.com/auth/oauth/<provider>/callback.",
  },
  {
    id: "env/no-root-auth-api-host",
    pattern: /https:\/\/vxture\.com\/auth-api/u,
    paths: ["docs", ".env.example", `${WORKER_DIR}`],
    message:
      "OAuth callbacks must use https://accounts.vxture.com/auth/oauth/<provider>/callback.",
  },
];

const ENV_FILE_RULES = [
  {
    label: "root local env",
    actual: ".env.local",
    example: ".env.example",
    requiredActual: false,
    requiredExample: true,
    strictPlaceholders: false,
  },
  {
    label: "worker compose env",
    actual: `${RUNTIME_DIR}/.env`,
    example: `${WORKER_DIR}/.env.example`,
    requiredActual: STRICT_RUNTIME,
    requiredExample: true,
    allowedKeys: COMPOSE_ONLY_KEYS,
    exactKeyOrder: false,
  },
  {
    label: "worker platform shared secrets",
    actual: `${RUNTIME_DIR}/secrets/platform.env`,
    example: `${WORKER_DIR}/secrets/platform.env.example`,
    requiredActual: STRICT_RUNTIME,
    requiredExample: true,
    allowedKeys: new Set(SHARED_SECRET_KEYS),
    requiredKeys: SHARED_SECRET_KEYS,
  },
  {
    label: "worker platform mail secrets",
    actual: `${RUNTIME_DIR}/secrets/platform-mail.env`,
    example: `${WORKER_DIR}/secrets/platform-mail.env.example`,
    requiredActual: STRICT_RUNTIME,
    requiredExample: true,
    allowedKeys: MAIL_KEYS,
    requiredKeys: MAIL_KEYS,
  },
  {
    // 内部面钥匙（2026-10-04 拆分）：auth-bff /internal/* 只认 IDP_INTERNAL_TOKEN；只注入
    // auth / admin / arche / opera 四个容器（compose env_file 短语法，缺文件即 config 失败）。
    // 本仓第一条「单服务集 secrets 文件」的规则——形状照 mail（allowed = required，占位
    // 严格），不照 identity（那份文件只在两张清单里、没有规则）。值 ≠ AUTH_INTERNAL_TOKEN
    // 的跨文件断言在主机副本的 auditRuntimeSecretFiles（只在严格运行模式下跑，CI 没有运行时文件）。
    label: "worker platform idp-internal secrets",
    actual: `${RUNTIME_DIR}/secrets/platform-idp-internal.env`,
    example: `${WORKER_DIR}/secrets/platform-idp-internal.env.example`,
    requiredActual: STRICT_RUNTIME,
    requiredExample: true,
    allowedKeys: IDP_INTERNAL_KEYS,
    requiredKeys: IDP_INTERNAL_KEYS,
  },
  {
    label: "auth-bff env",
    actual: `${RUNTIME_DIR}/.env.auth-bff`,
    example: `${WORKER_DIR}/.env.auth-bff.example`,
    requiredActual: STRICT_RUNTIME,
    requiredExample: true,
    // Optional keys: empty does not block the deploy.
    // - Operator-MFA secrets: fail-closed feature flags provisioned separately.
    // - OPERATOR_SUPERADMIN_PASSWORD_HASH: deploy-time optional; seed-time
    //   REQUIRED in production (23/29 gate + db-init preflight, 2026-07-21 —
    //   the Admin@2026 default is public).
    // - BETA_BASE_URL variants: empty = beta app not yet deployed; the IdP seed
    //   omits the beta redirect_uri when the value is unset.
    // - OIDC_FUTURE_APP_HASH_KEYS: saas app RP hashes documented for tracking
    //   but not yet required until each RP is deployed (Phase E per app).
    placeholderOptionalKeys: new Set([
      // Operations remains disabled until its dedicated role is provisioned.
      "OPERATIONS_DATABASE_URL",
      "OPERATOR_TOTP_ENC_KEY",
      "OPERATOR_SUPERADMIN_PASSWORD_HASH",
      // Seed projection only; provision separately before enabling the watchdog.
      "OIDC_CLIENT_SECRET_HASH_PLATFORM_API",
      // superadmin contact: optional seed projection (empty = keep DB values)
      "OPERATOR_SUPERADMIN_EMAIL",
      "OPERATOR_SUPERADMIN_PHONE",
      // beta base URLs (optional until beta deployment is live)
      "RUYIN_BETA_BASE_URL",
      "RUNOS_BETA_BASE_URL",
      "WORKBENCH_BASE_URL",
      "ATLAS_BETA_BASE_URL",
      "ARDA_BETA_BASE_URL",
      // tailnet webhook delivery target (product_230 §3.1): empty = seed falls
      // back to ARDA_BASE_URL (public edge) — never blocks deploy
      "ARDA_WEBHOOK_BASE_URL",
      // beta client hash rides the beta deployment (empty until then)
      "OIDC_CLIENT_SECRET_HASH_ARDA_BETA",
      // karda beta base URL — deferred, no beta host assigned yet (TD-001)
      "KARDA_BETA_BASE_URL",
      "OIDC_CLIENT_SECRET_HASH_KARDA_BETA",
      // tailnet webhook delivery target — same pattern as ARDA_WEBHOOK_BASE_URL
      "KARDA_WEBHOOK_BASE_URL",
      // vxtpl — full productization 2026-08-13 (owner). Same trio as karda.
      "VXTPL_BASE_URL",
      "VXTPL_BETA_BASE_URL",
      "VXTPL_WEBHOOK_BASE_URL",
      // future saas app RP hashes (required when each RP goes live)
      ...OIDC_FUTURE_APP_HASH_KEYS,
    ]),
    forbiddenKeys: new Set([
      "CF_TURNSTILE_ENABLED",
      "CF_TURNSTILE_ALLOW_TESTING_KEYS",
      ...TENANT_TURNSTILE_KEYS,
      ...ADMIN_TURNSTILE_KEYS,
      ...SHARED_SECRET_KEYS,
      // 内部面钥匙（2026-10-04 拆分）只住 secrets/platform-idp-internal.env；和五个共享键一样不许复制进服务 env。
      "IDP_INTERNAL_TOKEN",
      "REDIS_PASSWORD",
      ...FRONTEND_SITE_KEYS,
      ...MAIL_KEYS,
      // plaintext RP secret belongs in each RP's env, not the IdP's.
      "OIDC_CLIENT_SECRET",
    ]),
    requiredKeys: new Set([
      "NODE_ENV",
      "AUTH_BFF_PORT",
      "AUTH_COOKIE_DOMAIN",
      "COOKIE_DOMAIN_PLATFORM",
      // OIDC issuer + interactive login/redirect surface (both accounts.vxture.com);
      // missing/wrong �?discovery, all OIDC, social redirect host + bind-phone
      // redirect all break. Previously unlisted �?a stale env silently passed.
      "OIDC_ISSUER",
      "LOGIN_UI_BASE_URL",
      // portal base URLs feed OAuth allowlists + email redirects + the seed's
      // oidc_client redirect_uris. UMBRA_BASE_URL drives umbra's redirect_uri
      // (cross-domain, ruyin.ai); RUYIN_BASE_URL now names the NEW client-side
      // surface (ruyin.vxture.com). Missing -> localhost default -> 400
      // invalid_redirect_uri.
      "WEBSITE_BASE_URL",
      "CONSOLE_BASE_URL",
      "ADMIN_BASE_URL",
      "UMBRA_BASE_URL",
      "RUYIN_BASE_URL",
      ...ALIYUN_CAPTCHA_KEYS,
      ...OAUTH_KEYS,
      // bcrypt hashes the seed projects into appoidc.oidc_clients; missing �?401.
      ...OIDC_CLIENT_SECRET_HASH_KEYS,
    ]),
  },
  {
    label: "website-bff env",
    actual: `${RUNTIME_DIR}/.env.website-bff`,
    example: `${WORKER_DIR}/.env.website-bff.example`,
    requiredActual: STRICT_RUNTIME,
    requiredExample: true,
    forbidsClientSecretHashes: true,
    forbiddenKeys: new Set([
      ...SHARED_SECRET_KEYS,
      // 内部面钥匙（2026-10-04 拆分）只住 secrets/platform-idp-internal.env；和五个共享键一样不许复制进服务 env。
      "IDP_INTERNAL_TOKEN",
      "REDIS_PASSWORD",
      "CF_TURNSTILE_ENABLED",
      ...ALIYUN_CAPTCHA_KEYS,
      ...TENANT_TURNSTILE_KEYS,
      ...ADMIN_TURNSTILE_KEYS,
      ...FRONTEND_SITE_KEYS,
      ...OAUTH_KEYS,
      ...MAIL_KEYS,
      // bcrypt hash belongs in IdP env (.env.auth-bff), not the RP's.
      ...OIDC_CLIENT_SECRET_HASH_KEYS,
      ...OIDC_FUTURE_APP_HASH_KEYS,
    ]),
    requiredKeys: new Set([
      "NODE_ENV",
      "WEBSITE_BFF_PORT",
      "AUTH_BFF_URL",
      "OIDC_ISSUER",
      // this RP's own public origin; redirect_uri is derived from it. Missing �?
      // localhost schema default �?IdP authorize 400 invalid_redirect_uri.
      "WEBSITE_BASE_URL",
      // confidential RP secret presented at the IdP token endpoint; missing �?
      // 401 invalid_client. Provisioned by scripts/27-provision-client-secrets.sh.
      "OIDC_CLIENT_SECRET",
    ]),
  },
  {
    label: "console-bff env",
    actual: `${RUNTIME_DIR}/.env.console-bff`,
    example: `${WORKER_DIR}/.env.console-bff.example`,
    requiredActual: STRICT_RUNTIME,
    requiredExample: true,
    forbidsClientSecretHashes: true,
    forbiddenKeys: new Set([
      ...SHARED_SECRET_KEYS,
      // 内部面钥匙（2026-10-04 拆分）只住 secrets/platform-idp-internal.env；和五个共享键一样不许复制进服务 env。
      "IDP_INTERNAL_TOKEN",
      "REDIS_PASSWORD",
      "CF_TURNSTILE_ENABLED",
      ...ALIYUN_CAPTCHA_KEYS,
      ...TENANT_TURNSTILE_KEYS,
      ...ADMIN_TURNSTILE_KEYS,
      ...FRONTEND_SITE_KEYS,
      ...OAUTH_KEYS,
      ...MAIL_KEYS,
      // bcrypt hash belongs in IdP env (.env.auth-bff), not the RP's.
      ...OIDC_CLIENT_SECRET_HASH_KEYS,
      ...OIDC_FUTURE_APP_HASH_KEYS,
    ]),
    requiredKeys: new Set([
      "NODE_ENV",
      "CONSOLE_BFF_PORT",
      // Required for the desktop catalog; never fall back to localhost:3120.
      "RUNOS_API_URL",
      "AUTH_BFF_URL",
      "OIDC_ISSUER",
      // this RP's own public origin; redirect_uri is derived from it. Missing �?
      // localhost schema default �?IdP authorize 400 invalid_redirect_uri.
      "CONSOLE_BASE_URL",
      // confidential RP secret presented at the IdP token endpoint; missing �?
      // 401 invalid_client. Provisioned by scripts/27-provision-client-secrets.sh.
      "OIDC_CLIENT_SECRET",
    ]),
  },
  {
    label: "admin-bff env",
    actual: `${RUNTIME_DIR}/.env.admin-bff`,
    example: `${WORKER_DIR}/.env.admin-bff.example`,
    requiredActual: STRICT_RUNTIME,
    requiredExample: true,
    forbidsClientSecretHashes: true,
    forbiddenKeys: new Set([
      ...SHARED_SECRET_KEYS,
      // 内部面钥匙（2026-10-04 拆分）只住 secrets/platform-idp-internal.env；和五个共享键一样不许复制进服务 env。
      "IDP_INTERNAL_TOKEN",
      "REDIS_PASSWORD",
      // admin-bff is RP-only (Batch 8): operator login + its Turnstile moved to
      // the IdP (auth-bff). admin-bff verifies no Turnstile.
      "CF_TURNSTILE_ENABLED",
      ...ALIYUN_CAPTCHA_KEYS,
      ...TENANT_TURNSTILE_KEYS,
      ...ADMIN_TURNSTILE_KEYS,
      ...FRONTEND_SITE_KEYS,
      ...OAUTH_KEYS,
      ...MAIL_KEYS,
      // bcrypt hash belongs in IdP env (.env.auth-bff), not the RP's.
      ...OIDC_CLIENT_SECRET_HASH_KEYS,
      ...OIDC_FUTURE_APP_HASH_KEYS,
      // moved to platform-api with the provisioning dispatcher (D13).
      "ARDA_PROVISION_WEBHOOK_SECRET",
      "KARDA_PROVISION_WEBHOOK_SECRET",
      "VXTPL_PROVISION_WEBHOOK_SECRET",
    ]),
    requiredKeys: new Set([
      "NODE_ENV",
      "ADMIN_BFF_PORT",
      "AUTH_BFF_URL",
      "OIDC_ISSUER",
      // this RP's own public origin; redirect_uri is derived from it. Missing �?
      // localhost schema default �?IdP authorize 400 invalid_redirect_uri.
      "ADMIN_BASE_URL",
      // confidential RP secret presented at the IdP token endpoint; missing �?
      // 401 invalid_client. Provisioned by scripts/27-provision-client-secrets.sh.
      "OIDC_CLIENT_SECRET",
      // Runos capability catalog (admin「技能市场」read-only view, 2026-08-30).
      // Missing → zod default localhost:3120 → every /api/runos/* answers 502
      // RUNOS_UNAVAILABLE. Same failure mode ATLAS_API_URL once had here; that
      // key predates this list and is caught by the example-vs-runtime diff
      // instead. Must equal the value in .env.opera-bff.
      "RUNOS_API_URL",
      // opera's public origin — admin only builds the「去 opera 能力注册管理」link
      // from it (/api/runos/management-entry). Missing → link to localhost:3040.
      "OPERA_BASE_URL",
    ]),
  },
  {
    // Capability Console shell BFF (product_250 M-4 batch C) — second workforce
    // RP, same RP-only posture as admin-bff. requiredActual stays false until
    // the opera stack first deploys (then flip to STRICT_RUNTIME so a
    // missing env fails closed like the other services).
    label: "opera-bff env",
    actual: `${RUNTIME_DIR}/.env.opera-bff`,
    example: `${WORKER_DIR}/.env.opera-bff.example`,
    requiredActual: false,
    requiredExample: true,
    forbidsClientSecretHashes: true,
    forbiddenKeys: new Set([
      ...SHARED_SECRET_KEYS,
      // 内部面钥匙（2026-10-04 拆分）只住 secrets/platform-idp-internal.env；和五个共享键一样不许复制进服务 env。
      "IDP_INTERNAL_TOKEN",
      "REDIS_PASSWORD",
      "CF_TURNSTILE_ENABLED",
      ...ALIYUN_CAPTCHA_KEYS,
      ...TENANT_TURNSTILE_KEYS,
      ...ADMIN_TURNSTILE_KEYS,
      ...FRONTEND_SITE_KEYS,
      ...OAUTH_KEYS,
      ...MAIL_KEYS,
      // bcrypt hash belongs in IdP env (.env.auth-bff), not the RP's.
      ...OIDC_CLIENT_SECRET_HASH_KEYS,
      ...OIDC_FUTURE_APP_HASH_KEYS,
    ]),
    requiredKeys: new Set([
      "NODE_ENV",
      "OPERA_BFF_PORT",
      "AUTH_BFF_URL",
      "OIDC_ISSUER",
      // this RP's own public origin (the real hostname lives ONLY in runtime
      // env — the repo carries the x.vxture.com placeholder by hardening policy).
      "OPERA_BASE_URL",
      // confidential RP secret presented at the IdP token endpoint; missing →
      // 401 invalid_client. Provisioned by scripts/27-provision-client-secrets.sh.
      "OIDC_CLIENT_SECRET",
    ]),
    // 产品 webhook 密钥的主密钥（产品接入配置化，2026-09-10）。opera 是**加密侧**：
    // 运营者在产品目录里登记密钥时用它加密落库。与 platform-api（解密侧）**必须同值**，
    // 由 27-provision 同时写两份、任一存在即复制而非新铸。
    // 可选而非必需：这条新路径可能一个产品都还没用上，缺了不该拦部署——真用上了
    // 而它缺失，投递侧会明确报错（服务里那条路径不静默回落）。
    placeholderOptionalKeys: new Set(["PLATFORM_WEBHOOK_ENC_KEY"]),
  },
  {
    // 治理平面 shell BFF（arche）：第三个 workforce-realm RP，也是内部面的第三个发送方。
    // 2026-10-04 之前这里没有它的规则：IDP_INTERNAL_TOKEN 复制进 .env.arche-bff 静默放过
    // （同一份复制进 .env.opera-bff 是红的），OIDC_CLIENT_SECRET 空值也不拦；而 12-generate
    // 现在会从 example 补出这份文件（此前缺文件靠 compose 短语法报错），于是「缺文件停」
    // 变成了「带占位起」——没有这条规则，arche-bff 会带着空 secret 被重建。
    // requiredActual 直接 STRICT_RUNTIME：30-deploy 的 check_file 本就要这份文件。
    label: "arche-bff env",
    actual: `${RUNTIME_DIR}/.env.arche-bff`,
    example: `${WORKER_DIR}/.env.arche-bff.example`,
    requiredActual: STRICT_RUNTIME,
    requiredExample: true,
    forbidsClientSecretHashes: true,
    forbiddenKeys: new Set([
      ...SHARED_SECRET_KEYS,
      // 内部面钥匙（2026-10-04 拆分）只住 secrets/platform-idp-internal.env；和五个共享键一样不许复制进服务 env。
      "IDP_INTERNAL_TOKEN",
      "REDIS_PASSWORD",
      "CF_TURNSTILE_ENABLED",
      ...ALIYUN_CAPTCHA_KEYS,
      ...TENANT_TURNSTILE_KEYS,
      ...ADMIN_TURNSTILE_KEYS,
      ...FRONTEND_SITE_KEYS,
      ...OAUTH_KEYS,
      ...MAIL_KEYS,
      // bcrypt hash belongs in IdP env (.env.auth-bff), not the RP's.
      ...OIDC_CLIENT_SECRET_HASH_KEYS,
      ...OIDC_FUTURE_APP_HASH_KEYS,
    ]),
    requiredKeys: new Set([
      "NODE_ENV",
      "ARCHE_BFF_PORT",
      "AUTH_BFF_URL",
      "OIDC_ISSUER",
      // this RP's own public origin (the real hostname lives ONLY in runtime
      // env — the repo carries the g.vxture.com placeholder by hardening policy).
      "ARCHE_BASE_URL",
      // confidential RP secret presented at the IdP token endpoint; missing →
      // 401 invalid_client. Provisioned by scripts/27-provision-client-secrets.sh.
      "OIDC_CLIENT_SECRET",
    ]),
  },
  {
    label: "workbench portal env",
    actual: `${RUNTIME_DIR}/.env.workbench`,
    example: `${WORKER_DIR}/.env.workbench.example`,
    requiredActual: STRICT_RUNTIME,
    requiredExample: true,
    allowedKeys: new Set([
      "NODE_ENV",
      "PORT",
      "WORKBENCH_SAME_ORIGIN_BFF",
      "WORKBENCH_SAME_ORIGIN_CATALOG",
      "WORKBENCH_WEBSITE_URL",
      "WORKBENCH_CONSOLE_URL",
      "WORKBENCH_HOME_COPY_FILE",
    ]),
    placeholderOptionalKeys: new Set(["WORKBENCH_HOME_COPY_FILE"]),
  },
  {
    label: "workbench-bff env",
    actual: `${RUNTIME_DIR}/.env.workbench-bff`,
    example: `${WORKER_DIR}/.env.workbench-bff.example`,
    requiredActual: STRICT_RUNTIME,
    requiredExample: true,
    forbidsClientSecretHashes: true,
    // DB/Redis are intentionally scoped here instead of injecting platform.env.
    allowedKeys: new Set([
      "NODE_ENV",
      "WORKBENCH_DESKTOP_ENABLED",
      "RUYIN_BFF_BASE",
      "RUYIN_DESKTOP_OIDC_CLIENT_SECRET",
      "RUYIN_DESKTOP_SESSION_TTL",
      "WORKBENCH_BFF_PORT",
      "WORKBENCH_BASE_URL",
      "OIDC_ISSUER",
      "OIDC_BACKCHANNEL_ISSUER",
      "OIDC_CLIENT_ID",
      "OIDC_CLIENT_SECRET",
      "RP_COOKIE_INSECURE",
      "DATABASE_URL",
      "REPORTING_RO_DATABASE_URL",
      "WORKBENCH_INBOX_DATABASE_URL",
      "WORKBENCH_ACTIVITY_DATABASE_URL",
      "RP_IDENTITY_RECOVERY_ENABLED",
      "RP_IDENTITY_CHANGES_ENABLED",
      "RP_SESSION_EVENTS_ENABLED",
      "RP_SESSION_POLLING_RETIREMENT_ENABLED",
      "RP_IDENTITY_ENVIRONMENT",
      "RP_IDENTITY_DATABASE_URL",
      "REDIS_URL",
    ]),
    forbiddenKeys: new Set([
      "IDP_INTERNAL_TOKEN",
      "AUTH_INTERNAL_TOKEN",
      "JWT_SECRET",
      "JWT_REFRESH_SECRET",
    ]),
    requiredKeys: new Set([
      "WORKBENCH_BASE_URL",
      "WORKBENCH_BFF_PORT",
      "OIDC_ISSUER",
      "OIDC_CLIENT_ID",
      "OIDC_CLIENT_SECRET",
      "DATABASE_URL",
      "WORKBENCH_INBOX_DATABASE_URL",
      "WORKBENCH_ACTIVITY_DATABASE_URL",
      "REDIS_URL",
    ]),
    placeholderOptionalKeys: new Set([
      "REPORTING_RO_DATABASE_URL",
      "RUYIN_DESKTOP_OIDC_CLIENT_SECRET",
    ]),
  },
  {
    label: "platform-api env",
    actual: `${RUNTIME_DIR}/.env.platform-api`,
    example: `${WORKER_DIR}/.env.platform-api.example`,
    requiredActual: STRICT_RUNTIME,
    requiredExample: true,
    // Webhook signing degrades to retry/dead-letter when unset — never blocks deploy.
    placeholderOptionalKeys: new Set([
      // Office validates these conditionally when its feature flag is enabled.
      "OFFICE_DOCUMENT_SERVER_ORIGIN",
      "OFFICE_CALLBACK_BASE",
      "OFFICE_JWT_SECRET",
      "OPERATIONS_DATABASE_URL",
      // 旧路径：**每产品一个**密钥进环境。接一个智能体就要改 .env + 重新部署——
      // 产品接入配置化（2026-09-10）正是来去掉这条的。这三个是存量，等它们迁到
      // 密文落库后一并退役；**新产品不要再往这里加**。
      "ARDA_PROVISION_WEBHOOK_SECRET",
      "KARDA_PROVISION_WEBHOOK_SECRET",
      "VXTPL_PROVISION_WEBHOOK_SECRET",
      // 新路径：**只有一个**主密钥，永不随产品增长。platform-api 是解密侧
      // （dispatchPending 只在这个 host 上跑），与 opera-bff（加密侧）必须同值。
      "PLATFORM_WEBHOOK_ENC_KEY",
    ]),
    forbidsClientSecretHashes: true,
    forbiddenKeys: new Set([
      ...SHARED_SECRET_KEYS,
      // 内部面钥匙（2026-10-04 拆分）只住 secrets/platform-idp-internal.env；和五个共享键一样不许复制进服务 env。
      "IDP_INTERNAL_TOKEN",
      "REDIS_PASSWORD",
      // This S2S-only host has its own confidential client for health reads.
      // Browser credentials and IdP signing material still belong elsewhere.
      "CF_TURNSTILE_ENABLED",
      ...ALIYUN_CAPTCHA_KEYS,
      ...TENANT_TURNSTILE_KEYS,
      ...ADMIN_TURNSTILE_KEYS,
      ...FRONTEND_SITE_KEYS,
      ...OAUTH_KEYS,
      ...MAIL_KEYS,
      ...OIDC_CLIENT_SECRET_HASH_KEYS,
      ...OIDC_FUTURE_APP_HASH_KEYS,
      // D13 credential separation: the signing private key stays in auth-bff;
      // this host verifies S2S bearers via the IdP JWKS only.
      "OIDC_SIGNING_PRIVATE_KEY",
      "OIDC_ACTIVE_KID",
    ]),
    requiredKeys: new Set([
      "NODE_ENV",
      "PLATFORM_API_PORT",
      // JWKS back-channel for S2S bearer verification.
      "AUTH_BFF_URL",
      // expected `iss` of IdP-minted S2S tokens.
      "OIDC_ISSUER",
    ]),
  },
  {
    label: "gateway-bff env",
    actual: `${RUNTIME_DIR}/.env.gateway-bff`,
    example: `${WORKER_DIR}/.env.gateway-bff.example`,
    requiredActual: STRICT_RUNTIME,
    requiredExample: true,
    forbiddenKeys: new Set([
      ...SHARED_SECRET_KEYS,
      // 内部面钥匙（2026-10-04 拆分）只住 secrets/platform-idp-internal.env；和五个共享键一样不许复制进服务 env。
      "IDP_INTERNAL_TOKEN",
      "REDIS_PASSWORD",
      "CF_TURNSTILE_ENABLED",
      ...ALIYUN_CAPTCHA_KEYS,
      ...TENANT_TURNSTILE_KEYS,
      ...ADMIN_TURNSTILE_KEYS,
      ...FRONTEND_SITE_KEYS,
      ...OAUTH_KEYS,
      ...MAIL_KEYS,
    ]),
    requiredKeys: new Set([
      "NODE_ENV",
      "GATEWAY_PORT",
      "WEBSITE_BFF_ORIGIN",
      "CONSOLE_BFF_ORIGIN",
      "ADMIN_BFF_ORIGIN",
      "AUTH_BFF_ORIGIN",
      "GATEWAY_ALLOWED_ORIGINS",
    ]),
  },
];

const RUNTIME_SECRET_FILE_RULES = [
  // 2026-08-19 RDS 切换:pg-password(本地容器超户)退役,RDS 侧三件套接管。
  {
    label: "RDS owner connection env",
    path: `${RUNTIME_DIR}/secrets/rds-owner.env`,
  },
  {
    label: "RDS platform_svc raw password",
    path: `${RUNTIME_DIR}/secrets/rds-pw-platform_svc`,
  },
  {
    label: "RDS reporting_ro raw password",
    path: `${RUNTIME_DIR}/secrets/rds-pw-reporting_ro`,
  },
  {
    label: "Tair (Redis) raw password",
    path: `${RUNTIME_DIR}/secrets/tair-pw-default`,
  },
];

const DEPLOY_BUNDLE_REAL_RUNTIME_FILES = [
  ".env.workbench",
  ".env.workbench-bff",
  ".env",
  ".env.auth-bff",
  ".env.gateway-bff",
  ".env.website-bff",
  ".env.console-bff",
  ".env.admin-bff",
  ".env.platform-api",
  "secrets/platform.env",
  "secrets/platform-mail.env",
  "secrets/platform-sms.env",
  "secrets/platform-identity.env",
  "secrets/platform-idp-internal.env",
  "secrets/rds-owner.env",
  "secrets/rds-pw-platform_svc",
  "secrets/rds-pw-reporting_ro",
  "secrets/tair-pw-default",
];

const COMPOSE_SNIPPETS = [
  { service: "workbench", snippet: "/srv/vxture/runtime/.env.workbench" },
  {
    service: "workbench-bff",
    snippet: "/srv/vxture/runtime/.env.workbench-bff",
  },
  {
    service: "auth-bff",
    snippet: "/srv/vxture/runtime/.env.auth-bff",
  },
  {
    service: "website-bff",
    snippet: "/srv/vxture/runtime/.env.website-bff",
  },
  {
    service: "console-bff",
    snippet: "/srv/vxture/runtime/.env.console-bff",
  },
  {
    service: "admin-bff",
    snippet: "/srv/vxture/runtime/.env.admin-bff",
  },
  {
    service: "platform-api",
    snippet: "/srv/vxture/runtime/.env.platform-api",
  },
  {
    service: "gateway-bff",
    snippet: "/srv/vxture/runtime/.env.gateway-bff",
  },
];

const GENERATE_ENV_REQUIRED_GLOBAL_TOKENS = [
  ".env.workbench.example",
  ".env.workbench-bff.example",
  "sync_env_from_example",
  "ensure_plain_secret_file",
  ".env.example",
  ".env.auth-bff.example",
  ".env.website-bff.example",
  ".env.console-bff.example",
  ".env.admin-bff.example",
  ".env.platform-api.example",
  ".env.gateway-bff.example",
  "secrets/platform.env.example",
  "secrets/platform-mail.env",
  "secrets/platform-sms.env",
  "secrets/platform-identity.env",
  "secrets/platform-idp-internal.env",
  "CHANGEME",
  "已废弃待删除",
];

const GENERATE_ENV_FORBIDDEN_TOKENS = [
  "openssl rand",
  "file_get_or_generate",
  "env_get_or_generate",
  "legacy_service_env_get",
  "write_platform_env",
  'write_env "$PLATFORM_DIR/.env.auth-bff"',
];

// ============================================================================
// Types
// ============================================================================

/**
 * @typedef {object} EnvRecord
 * @property {string} key
 * @property {string} value
 * @property {number} line
 */

/**
 * @typedef {object} ParsedEnv
 * @property {string} relativePath
 * @property {boolean} exists
 * @property {EnvRecord[]} records
 * @property {Map<string, EnvRecord[]>} byKey
 */

// ============================================================================
// Helpers
// ============================================================================

/**
 * 将仓库相对路径转换为绝对路径�?
 *
 * @param {string} relativePath - 仓库相对路径�?
 * @returns {string} 绝对路径�?
 */
function absolute(relativePath) {
  if (path.isAbsolute(relativePath)) {
    return relativePath;
  }
  return path.join(ROOT, relativePath);
}

/**
 * 读取文本文件；不存在时返回空字符串�?
 *
 * @param {string} relativePath - 仓库相对路径�?
 * @returns {string} 文件内容�?
 */
function readText(relativePath) {
  const filePath = absolute(relativePath);
  return existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
}

/**
 * 解析 env 文件。只保留 key 和行号，输出时不会泄露真实值�?
 *
 * @param {string} relativePath - 仓库相对路径�?
 * @returns {ParsedEnv} 解析结果�?
 */
function parseEnvFile(relativePath) {
  const filePath = absolute(relativePath);
  if (!existsSync(filePath)) {
    return {
      relativePath,
      exists: false,
      records: [],
      byKey: new Map(),
    };
  }

  const records = [];
  const byKey = new Map();
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/u);

  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const match = /^(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)$/u.exec(line);
    if (!match) {
      continue;
    }

    const record = {
      key: match[1],
      value: match[2],
      line: index + 1,
    };
    records.push(record);

    const existing = byKey.get(record.key) ?? [];
    existing.push(record);
    byKey.set(record.key, existing);
  }

  return {
    relativePath,
    exists: true,
    records,
    byKey,
  };
}

/**
 * 构造诊断对象�?
 *
 * @param {"error" | "warning"} severity - 严重级别�?
 * @param {string} ruleId - 规则 ID�?
 * @param {string} message - 诊断内容�?
 * @param {string} [location] - 文件位置�?
 * @returns {{ severity: "error" | "warning", ruleId: string, message: string, location?: string }}
 */
function diagnostic(severity, ruleId, message, location) {
  return { severity, ruleId, message, location };
}

/**
 * 判断 env 值是否仍是占位符�?
 *
 * @param {string} value - env 原始值�?
 * @returns {boolean} 是否为占位符�?
 */
function isPlaceholder(value) {
  const normalized = value.trim().replace(/^["']|["']$/gu, "");
  return (
    normalized.length === 0 ||
    normalized === "CHANGE_ME" ||
    normalized === "CHANGEME" ||
    normalized.startsWith("CHANGE_ME_") ||
    normalized.startsWith("CHANGEME_") ||
    normalized.startsWith("your-") ||
    normalized.startsWith("change-me-")
  );
}

/**
 * 比较两个 env 文件�?key 顺序�?
 *
 * @param {ParsedEnv} actual - 实际 env�?
 * @param {ParsedEnv} example - 模板 env�?
 * @returns {boolean} 是否完全一致�?
 */
function keysMatch(actual, example) {
  const actualKeys = actual.records.map((record) => record.key);
  const exampleKeys = example.records.map((record) => record.key);
  return (
    actualKeys.length === exampleKeys.length &&
    actualKeys.every((key, index) => key === exampleKeys[index])
  );
}

/**
 * 递归收集文本文件路径。为了避免误扫构建产物，只扫描规则指定目录�?
 *
 * @param {string} relativePath - 仓库相对路径�?
 * @returns {string[]} 文件路径列表�?
 */
function collectTextFiles(relativePath) {
  const fullPath = absolute(relativePath);
  if (!existsSync(fullPath)) {
    return [];
  }

  const ignoredNames = new Set([
    ".git",
    ".next",
    ".turbo",
    "coverage",
    "dist",
    "node_modules",
    "out",
  ]);
  const results = [];

  function walk(currentFullPath, currentRelativePath) {
    const normalizedRelativePath = currentRelativePath.replaceAll("\\", "/");
    if (
      normalizedRelativePath === "guardrails/39-audit-env.mjs" ||
      normalizedRelativePath.endsWith("/guardrails/39-audit-env.mjs")
    ) {
      return;
    }

    const stat = statSync(currentFullPath);
    if (stat.isDirectory()) {
      const name = path.basename(currentFullPath);
      if (ignoredNames.has(name)) {
        return;
      }

      for (const entry of readdirSync(currentFullPath)) {
        walk(
          path.join(currentFullPath, entry),
          path.join(currentRelativePath, entry).replaceAll("\\", "/"),
        );
      }
      return;
    }

    const extension = path.extname(currentFullPath);
    if (
      [
        ".md",
        ".sh",
        ".mjs",
        ".js",
        ".ts",
        ".tsx",
        ".json",
        ".example",
        ".env",
        ".local",
        "",
      ].includes(extension)
    ) {
      results.push(normalizedRelativePath);
    }
  }

  walk(fullPath, relativePath.replaceAll("\\", "/"));
  return results;
}

// ============================================================================
// Audit Rules
// ============================================================================

/**
 * 审计单个 env 文件规则�?
 *
 * @param {typeof ENV_FILE_RULES[number]} rule - 文件规则�?
 * @returns {ReturnType<typeof diagnostic>[]} 诊断列表�?
 */
function auditEnvFileRule(rule) {
  const results = [];
  const actual = parseEnvFile(rule.actual);
  const example = parseEnvFile(rule.example);

  if (rule.requiredExample && !example.exists) {
    results.push(
      diagnostic(
        "error",
        "env/missing-example",
        `${rule.label} example file is missing.`,
        rule.example,
      ),
    );
  }

  if (rule.requiredActual && !actual.exists) {
    results.push(
      diagnostic(
        "error",
        "env/missing-runtime",
        `${rule.label} runtime file is missing in strict runtime mode.`,
        rule.actual,
      ),
    );
  }

  for (const envFile of [actual, example]) {
    if (!envFile.exists) {
      continue;
    }

    for (const [key, records] of envFile.byKey.entries()) {
      if (records.length > 1) {
        results.push(
          diagnostic(
            "error",
            "env/duplicate-key",
            `${key} appears ${records.length} times.`,
            `${envFile.relativePath}:${records.map((record) => record.line).join(",")}`,
          ),
        );
      }
    }

    if (rule.allowedKeys) {
      for (const record of envFile.records) {
        if (!rule.allowedKeys.has(record.key)) {
          results.push(
            diagnostic(
              "error",
              "env/unexpected-key",
              `${record.key} is not allowed in ${rule.label}.`,
              `${envFile.relativePath}:${record.line}`,
            ),
          );
        }
      }
    }

    if (rule.forbiddenKeys) {
      for (const record of envFile.records) {
        // Prefix rule in addition to the explicit set: every
        // OIDC_CLIENT_SECRET_HASH_* belongs in .env.auth-bff and nowhere else,
        // so a NEW product's hash landing in an RP env is caught without this
        // file having been updated for that product. Enumerating them per
        // product is what let OIDC_CLIENT_SECRET_HASH_RUNOS slip through three
        // separate lists (platform#205).
        const misplacedHash =
          rule.forbidsClientSecretHashes === true &&
          record.key.startsWith("OIDC_CLIENT_SECRET_HASH_");
        if (rule.forbiddenKeys.has(record.key) || misplacedHash) {
          results.push(
            diagnostic(
              "error",
              "env/forbidden-key",
              `${record.key} belongs to another env scope.`,
              `${envFile.relativePath}:${record.line}`,
            ),
          );
        }
      }
    }

    if (rule.requiredKeys) {
      for (const key of rule.requiredKeys) {
        if (!envFile.byKey.has(key)) {
          results.push(
            diagnostic(
              "error",
              "env/missing-key",
              `${key} is required by ${rule.label}.`,
              envFile.relativePath,
            ),
          );
        }
      }
    }
  }

  if (
    rule.exactKeyOrder !== false &&
    actual.exists &&
    example.exists &&
    !keysMatch(actual, example)
  ) {
    if (STRICT_RUNTIME) {
      for (const record of example.records) {
        if (!actual.byKey.has(record.key)) {
          results.push(
            diagnostic(
              "error",
              "env/missing-example-key",
              `${record.key} exists in example but is missing from runtime env.`,
              rule.actual,
            ),
          );
        }
      }

      for (const record of actual.records) {
        if (!example.byKey.has(record.key)) {
          results.push(
            diagnostic(
              "warning",
              "env/deprecated-runtime-key",
              `${record.key} is not present in example; it can be deleted / is deprecated pending deletion.`,
              `${actual.relativePath}:${record.line}`,
            ),
          );
        }
      }
    } else {
      results.push(
        diagnostic(
          "error",
          "env/key-order-mismatch",
          `${rule.actual} keys must match ${rule.example} exactly.`,
          rule.actual,
        ),
      );
    }
  }

  if (STRICT_RUNTIME && actual.exists && rule.strictPlaceholders !== false) {
    // Keys whose empty/placeholder value is acceptable in prod because the
    // service treats them as optional (fail-closed feature flag or a seeded
    // default) �?they don't block the deploy, they just gate the feature.
    const placeholderOptional = rule.placeholderOptionalKeys ?? new Set();
    for (const record of actual.records) {
      if (placeholderOptional.has(record.key)) continue;
      /* 已被上面判为「弃用待删」（example 里没有这个键）的，不再按占位值判错。
         同一个键同时报「可以删除」和「必须填值」是自相矛盾——**一个正在退场、连
         example 都不再声明的键，本来就不该有值**，要求它填反而是在挽留它。

         这条不是为了让审计好过：真正在用的键仍然逐个检查，只有 example 已经不认的
         才豁免，而那种键同一轮里必定已经带着一条 warning 出现，不会无声消失。

         实测触发点：worker-01 的 `.env.auth-bff` 留着 `OIDC_CLIENT_SECRET_HASH_RUNA`
         （RUNA → RUNOS 改名的残留，值为空，仓内零消费方）。审计一边说它可以删、
         一边因为它是空值判 ERROR，把一次发布卡在一行早该消失的残留上。 */
      if (!example.byKey.has(record.key)) continue;
      if (isPlaceholder(record.value)) {
        results.push(
          diagnostic(
            "error",
            "env/runtime-placeholder",
            `${record.key} still uses an empty or placeholder value in strict runtime mode.`,
            `${actual.relativePath}:${record.line}`,
          ),
        );
      }
    }
  }

  return results;
}

/**
 * 审计严格运行模式下的原始 secret 文件�?
 *
 * @returns {ReturnType<typeof diagnostic>[]} 诊断列表�?
 */
function auditRuntimeSecretFiles() {
  if (!STRICT_RUNTIME) {
    return [];
  }

  const results = [];
  for (const rule of RUNTIME_SECRET_FILE_RULES) {
    const filePath = absolute(rule.path);
    if (!existsSync(filePath)) {
      results.push(
        diagnostic(
          "error",
          "env/missing-runtime-secret-file",
          `${rule.label} file is missing in strict runtime mode.`,
          rule.path,
        ),
      );
      continue;
    }

    if (readFileSync(filePath, "utf8").trim().length === 0) {
      results.push(
        diagnostic(
          "error",
          "env/empty-runtime-secret-file",
          `${rule.label} file is empty in strict runtime mode.`,
          rule.path,
        ),
      );
    }
  }

  const platformEnv = parseEnvFile(`${RUNTIME_DIR}/secrets/platform.env`);
  if (platformEnv.exists) {
    const pgPassword = readText(
      `${RUNTIME_DIR}/secrets/rds-pw-platform_svc`,
    ).trim();
    const redisPassword = readText(
      `${RUNTIME_DIR}/secrets/tair-pw-default`,
    ).trim();
    const databaseUrl = platformEnv.byKey.get("DATABASE_URL")?.[0]?.value;
    const redisUrl = platformEnv.byKey.get("REDIS_URL")?.[0]?.value;

    if (
      databaseUrl &&
      pgPassword &&
      extractUrlPassword(databaseUrl) !== pgPassword
    ) {
      results.push(
        diagnostic(
          "error",
          "env/derived-database-url-mismatch",
          "DATABASE_URL password must match secrets/rds-pw-platform_svc.",
          `${RUNTIME_DIR}/secrets/platform.env`,
        ),
      );
    }

    if (
      redisUrl &&
      redisPassword &&
      extractUrlPassword(redisUrl) !== redisPassword
    ) {
      results.push(
        diagnostic(
          "error",
          "env/derived-redis-url-mismatch",
          "REDIS_URL password must match secrets/tair-pw-default.",
          `${RUNTIME_DIR}/secrets/platform.env`,
        ),
      );
    }

    // 内部面钥匙 ≠ 产品面钥匙（2026-10-04 拆分）。相等就是把拆分做成了空操作——产品手里的
    // AUTH_INTERNAL_TOKEN 照样开得了 auth-bff 的 /internal/*。只比**运行时文件**：这个函数
    // 本就只在 STRICT_RUNTIME 下跑，CI 没有运行时文件；example 里两边都是 CHANGEME 占位，
    // 比它们没有意义。
    const idpEnv = parseEnvFile(
      `${RUNTIME_DIR}/secrets/platform-idp-internal.env`,
    );
    const normalizeSecret = (value) =>
      (value ?? "").trim().replace(/^["']|["']$/gu, "");
    const authInternal = normalizeSecret(
      platformEnv.byKey.get("AUTH_INTERNAL_TOKEN")?.[0]?.value,
    );
    const idpInternal = idpEnv.exists
      ? normalizeSecret(idpEnv.byKey.get("IDP_INTERNAL_TOKEN")?.[0]?.value)
      : "";
    if (authInternal && idpInternal && authInternal === idpInternal) {
      results.push(
        diagnostic(
          "error",
          "env/idp-internal-token-equals-auth-internal-token",
          "IDP_INTERNAL_TOKEN must differ from AUTH_INTERNAL_TOKEN: with equal values the product-face secret still opens the IdP internal face (/internal/*). Re-mint with scripts/34-provision-idp-internal-secret.sh (FORCE_PROVISION_IDP_INTERNAL=1).",
          `${RUNTIME_DIR}/secrets/platform-idp-internal.env`,
        ),
      );
    }
  }

  return results;
}

/**
 * Validate bounded source configuration without network access or value disclosure.
 * @param {string} raw Managed JSON source list.
 * @returns {boolean} Whether every source has an exact origin and directory prefix.
 */
function validOfficeFileSources(raw) {
  if (Buffer.byteLength(raw) > 16384) return false;
  try {
    const sources = JSON.parse(raw);
    if (!Array.isArray(sources) || sources.length > 32) return false;
    const seen = new Set();
    return sources.every((source) => {
      if (
        !source ||
        typeof source !== "object" ||
        Array.isArray(source) ||
        Object.keys(source).length !== 2 ||
        typeof source.origin !== "string" ||
        typeof source.pathPrefix !== "string"
      )
        return false;
      const url = new URL(source.origin);
      const host = url.hostname;
      const prefix = source.pathPrefix;
      const identity = `${source.origin}${prefix}`;
      if (
        url.protocol !== "https:" ||
        source.origin !== url.origin ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(
          host,
        ) ||
        /(?:^|\.)(?:localhost|local|internal|localdomain|lan|home)$/u.test(
          host,
        ) ||
        prefix.length > 1024 ||
        !/^\/(?:[A-Za-z0-9._~-]+\/)*$/u.test(prefix) ||
        prefix.split("/").some((part) => part === "." || part === "..") ||
        seen.has(identity)
      )
        return false;
      seen.add(identity);
      return true;
    });
  } catch {
    return false;
  }
}

/**
 * Validate enabled Office settings without exposing provider credentials.
 * @returns {ReturnType<typeof diagnostic>[]} Configuration diagnostics.
 */
function auditOfficeEnvironment() {
  const results = [];
  const keys = [
    "OFFICE_SESSION_ENABLED",
    "OFFICE_DOCUMENT_SERVER_ORIGIN",
    "OFFICE_CALLBACK_BASE",
    "OFFICE_JWT_SECRET",
    "OFFICE_TRUSTED_FILE_SOURCES",
  ];
  for (const file of [
    `${WORKER_DIR}/.env.platform-api.example`,
    `${RUNTIME_DIR}/.env.platform-api`,
  ]) {
    const env = parseEnvFile(file);
    if (!env.exists) continue;
    const value = (key) =>
      (env.byKey.get(key)?.at(-1)?.value ?? "")
        .trim()
        .replace(/^(?:"(.*)"|'(.*)')$/u, "$1$2");
    const fail = (message) =>
      diagnostic("error", "env/office-configuration", message, file);
    for (const key of keys) {
      if (!env.byKey.has(key))
        results.push(
          fail(`${key} must be declared for managed Office settings.`),
        );
      else if (env.byKey.get(key).length > 1)
        results.push(fail(`Duplicate Office setting: ${key}.`));
    }
    if (!validOfficeFileSources(value("OFFICE_TRUSTED_FILE_SOURCES")))
      results.push(
        fail(
          "Office file sources require bounded JSON with exact HTTPS origins and directory pathPrefix values.",
        ),
      );
    // Disabled installations need neither provider credentials nor addresses.
    if (value("OFFICE_SESSION_ENABLED") !== "true") continue;
    const validOrigin = (raw, allowTailnet = false) => {
      try {
        const url = new URL(raw);
        const octets = url.hostname.split(".").map(Number);
        const tailnet =
          allowTailnet &&
          /^\d+\.\d+\.\d+\.\d+$/u.test(url.hostname) &&
          octets.length === 4 &&
          octets.every(
            (part) => Number.isInteger(part) && part >= 0 && part <= 255,
          ) &&
          octets[0] === 100 &&
          octets[1] >= 64 &&
          octets[1] <= 127;
        return (
          (url.protocol === "https:" ||
            (url.protocol === "http:" && tailnet)) &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          url.pathname === "/"
        );
      } catch {
        return false;
      }
    };
    if (!validOrigin(value("OFFICE_DOCUMENT_SERVER_ORIGIN")))
      results.push(
        fail("Enabled Office requires an HTTPS Document Server origin."),
      );
    if (!validOrigin(value("OFFICE_CALLBACK_BASE"), true))
      results.push(
        fail(
          "Enabled Office requires an HTTPS or numeric tailnet HTTP callback origin.",
        ),
      );
    const secret = value("OFFICE_JWT_SECRET");
    if (isPlaceholder(secret) || Buffer.byteLength(secret) < 32)
      results.push(
        fail(
          "Enabled Office requires a provisioned OFFICE_JWT_SECRET of at least 32 bytes.",
        ),
      );
  }
  return results;
}

/**
 * 审计 deploy bundle 是否混入真实运行参数�?
 *
 * @returns {ReturnType<typeof diagnostic>[]} 诊断列表�?
 */
function auditDeployBundleRealRuntimeFiles() {
  const results = [];

  for (const relativeFile of DEPLOY_BUNDLE_REAL_RUNTIME_FILES) {
    const relativePath = `${WORKER_DIR}/${relativeFile}`;
    if (existsSync(absolute(relativePath))) {
      results.push(
        diagnostic(
          FAIL_WARNINGS ? "error" : "warning",
          "env/deploy-bundle-real-runtime-file",
          "Deploy bundle must keep only templates; real env/secrets belong to runtime/ or /srv/vxture/runtime.",
          relativePath,
        ),
      );
    }
  }

  return results;
}

/**
 * 从连接串中提取密码。解析失败时返回空字符串，让审计以不匹配失败�?
 *
 * @param {string} value - 连接串�?
 * @returns {string} 解码后的密码�?
 */
function extractUrlPassword(value) {
  try {
    return new URL(value.trim().replace(/^["']|["']$/gu, "")).password;
  } catch {
    return "";
  }
}

/**
 * 审计 Compose env_file 注入模型�?
 *
 * @returns {ReturnType<typeof diagnostic>[]} 诊断列表�?
 */
function auditCompose() {
  const results = [];
  const relativePath = `${WORKER_DIR}/compose.platform.yml`;
  const content = readText(relativePath);

  if (!content) {
    return [
      diagnostic(
        "error",
        "env/missing-compose",
        "compose.platform.yml is missing.",
        relativePath,
      ),
    ];
  }

  for (const { service, snippet } of COMPOSE_SNIPPETS) {
    if (!content.includes(snippet)) {
      results.push(
        diagnostic(
          "error",
          "env/compose-env-file",
          `${service} env_file must include: ${snippet}`,
          relativePath,
        ),
      );
    }
  }

  return results;
}

/**
 * 审计 12-generate-env-files.sh 生成内容是否与模板归属一致�?
 *
 * @returns {ReturnType<typeof diagnostic>[]} 诊断列表�?
 */
function auditGenerateEnvScript() {
  const results = [];
  const relativePath = `${WORKER_DIR}/scripts/12-generate-env-files.sh`;
  const content = readText(relativePath);

  if (!content) {
    return [
      diagnostic(
        "error",
        "env/missing-generate-env-script",
        "12-generate-env-files.sh is missing.",
        relativePath,
      ),
    ];
  }

  for (const token of GENERATE_ENV_REQUIRED_GLOBAL_TOKENS) {
    if (!content.includes(token)) {
      results.push(
        diagnostic(
          "error",
          "env/generate-env-missing-global-token",
          `12-generate-env-files.sh must contain ${token}.`,
          relativePath,
        ),
      );
    }
  }

  for (const token of GENERATE_ENV_FORBIDDEN_TOKENS) {
    if (content.includes(token)) {
      results.push(
        diagnostic(
          "error",
          "env/generate-env-forbidden-token",
          `12-generate-env-files.sh must not contain ${token}.`,
          relativePath,
        ),
      );
    }
  }

  return results;
}

/**
 * 审计文档和部署脚本中的旧口径残留�?
 *
 * @returns {ReturnType<typeof diagnostic>[]} 诊断列表�?
 */
function auditLegacyReferences() {
  const results = [];
  const scanned = new Set();

  for (const rule of LEGACY_BANNED_PATTERNS) {
    for (const scanPath of rule.paths) {
      const files = existsSync(absolute(scanPath))
        ? collectTextFiles(scanPath)
        : [];

      for (const relativePath of files) {
        const scanKey = `${rule.id}:${relativePath}`;
        if (scanned.has(scanKey)) {
          continue;
        }
        scanned.add(scanKey);

        const content = readText(relativePath);
        const lines = content.split(/\r?\n/u);
        for (const [index, line] of lines.entries()) {
          if (rule.pattern.test(line)) {
            results.push(
              diagnostic(
                "error",
                rule.id,
                rule.message,
                `${relativePath}:${index + 1}`,
              ),
            );
          }
        }
      }
    }
  }

  return results;
}

/**
 * 审计所有规则�?
 *
 * @returns {ReturnType<typeof diagnostic>[]} 诊断列表�?
 */
/** Native module settings share the existing workbench runtime and read sources. */
function auditWorkbenchDesktop() {
  if (!STRICT_RUNTIME) return [];
  const file = RUNTIME_DIR + "/.env.workbench-bff";
  const value = (key) =>
    (parseEnvFile(file).byKey.get(key)?.at(-1)?.value ?? "")
      .trim()
      .replace(/^(?:"(.*)"|'(.*)')$/u, "$1$2");
  const fail = (message) =>
    diagnostic("error", "env/desktop-runtime", message, file);
  const flag = value("WORKBENCH_DESKTOP_ENABLED");
  if (!["", "0", "1"].includes(flag))
    return [fail("WORKBENCH_DESKTOP_ENABLED must be 0 or 1.")];
  if (flag !== "1") return [];
  const issues = [];
  if (
    value("RUYIN_BFF_BASE") !== "https://app.ruyin.work" ||
    value("WORKBENCH_BFF_PORT") !== "3061" ||
    value("OIDC_CLIENT_ID") !== "workbench" ||
    value("OIDC_ISSUER") !== "https://accounts.vxture.com"
  )
    issues.push(
      fail(
        "Desktop requires the existing workbench listener, browser identity and confirmed public origin.",
      ),
    );
  const secret = value("RUYIN_DESKTOP_OIDC_CLIENT_SECRET");
  if (isPlaceholder(secret) || secret === value("OIDC_CLIENT_SECRET"))
    issues.push(
      fail(
        "Desktop requires a separately provisioned RP secret; the browser secret must remain independent.",
      ),
    );
  const ttl = value("RUYIN_DESKTOP_SESSION_TTL");
  if (ttl && (!/^\d+$/u.test(ttl) || Number(ttl) < 300 || Number(ttl) > 86400))
    issues.push(
      fail("Desktop session TTL must be between 300 and 86400 seconds."),
    );
  const records = parseEnvFile(file).records;
  for (const key of [
    "WORKBENCH_DESKTOP_ENABLED",
    "RUYIN_BFF_BASE",
    "RUYIN_DESKTOP_OIDC_CLIENT_SECRET",
    "RUYIN_DESKTOP_SESSION_TTL",
  ])
    if (records.filter((record) => record.key === key).length > 1)
      issues.push(fail("Duplicate desktop setting: " + key));
  const hash = (
    parseEnvFile(RUNTIME_DIR + "/.env.auth-bff")
      .byKey.get("OIDC_CLIENT_SECRET_HASH_RUYIN_DESKTOP")
      ?.at(-1)?.value ?? ""
  )
    .trim()
    .replace(/^["']|["']$/gu, "");
  if (!/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/u.test(hash))
    issues.push(
      fail(
        "Enabled desktop access requires its separately provisioned IdP hash.",
      ),
    );
  return issues;
}

/**
 * Check bounded shared-resource identity configuration without logging its value.
 * @returns {ReturnType<typeof diagnostic>[]} Configuration diagnostics.
 */
function auditSharedResourceTargets() {
  const results = [];
  const reserved = new Set([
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
  const key = "AUTH_SHARED_RESOURCE_TARGETS";
  for (const file of [
    `${WORKER_DIR}/.env.auth-bff.example`,
    `${RUNTIME_DIR}/.env.auth-bff`,
  ]) {
    const env = parseEnvFile(file);
    if (!env.exists) continue;
    const entries = env.byKey.get(key);
    // Older deployments keep the exact already-deployed Office default until configured.
    if (!entries && file.endsWith(".example")) {
      results.push(
        diagnostic(
          "error",
          "env/shared-resource-targets",
          `${key} must be declared in the managed template.`,
          file,
        ),
      );
      continue;
    }
    if (!entries) continue;
    let valid = entries.length === 1;
    if (valid) {
      try {
        const raw = entries[0].value
          .trim()
          .replace(/^(?:"(.*)"|'(.*)')$/u, "$1$2");
        const targets = JSON.parse(raw);
        valid =
          raw.length <= 8192 && Array.isArray(targets) && targets.length <= 32;
        const seen = new Set();
        if (valid)
          for (const target of targets) {
            if (
              !target ||
              typeof target !== "object" ||
              Array.isArray(target) ||
              Object.keys(target).sort().join(",") !== "audience,mode,scope" ||
              typeof target.audience !== "string" ||
              !/^[a-z][a-z0-9-]{0,63}$/u.test(target.audience) ||
              target.mode !== "customer-obo" ||
              target.scope !== `tool:${target.audience}` ||
              reserved.has(target.audience) ||
              seen.has(target.audience)
            ) {
              valid = false;
              break;
            }
            seen.add(target.audience);
          }
      } catch {
        valid = false;
      }
    }
    if (!valid)
      results.push(
        diagnostic(
          "error",
          "env/shared-resource-targets",
          `${key} requires unique, bounded customer OBO resource identities with exact scopes.`,
          file,
        ),
      );
  }
  return results;
}

/** Collect all environment ownership and trust-policy diagnostics. */
function audit() {
  return [
    ...ENV_FILE_RULES.flatMap(auditEnvFileRule),
    ...auditRuntimeSecretFiles(),
    ...auditOfficeEnvironment(),
    ...auditSharedResourceTargets(),
    ...auditDeployBundleRealRuntimeFiles(),
    ...auditCompose(),
    ...auditWorkbenchDesktop(),
    ...auditGenerateEnvScript(),
    ...auditLegacyReferences(),
  ].sort((left, right) => {
    const severityDelta =
      SEVERITY_ORDER.get(left.severity) - SEVERITY_ORDER.get(right.severity);
    if (severityDelta !== 0) {
      return severityDelta;
    }
    return `${left.location ?? ""}${left.ruleId}`.localeCompare(
      `${right.location ?? ""}${right.ruleId}`,
    );
  });
}

/**
 * 打印审计结果�?
 *
 * @param {ReturnType<typeof diagnostic>[]} diagnostics - 诊断列表�?
 * @returns {void}
 */
function printResults(diagnostics) {
  if (diagnostics.length === 0) {
    console.log("[env-audit] OK");
    if (SHOW_OK) {
      console.log(
        `[env-audit] Runtime placeholder checks: ${STRICT_RUNTIME ? "enabled" : "disabled"}`,
      );
    }
    return;
  }

  console.error(`[env-audit] Found ${diagnostics.length} issue(s):`);
  for (const item of diagnostics) {
    const location = item.location ? ` ${item.location}` : "";
    console.error(
      `- ${item.severity.toUpperCase()} ${item.ruleId}${location}: ${item.message}`,
    );
  }
}

// ============================================================================
// Entrypoint
// ============================================================================

const auditArgs = process.argv.slice(2);
if (
  auditArgs.length &&
  (auditArgs.length !== 1 || auditArgs[0] !== "--desktop-only")
) {
  console.error("[env-audit] Unknown audit option.");
  process.exit(2);
}
const diagnostics =
  auditArgs[0] === "--desktop-only" ? auditWorkbenchDesktop() : audit();
printResults(diagnostics);

const hasErrors = diagnostics.some((item) => item.severity === "error");
process.exitCode = hasErrors ? 1 : 0;
