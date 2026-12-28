-- ═══════════════════════════════════════════════════════════════════════════
-- 98_column_locks.sql — 锚点列列级不可变锁（TD-018，铁律八 §2.2.4 落地）
-- 权威依据：data_platform_100_architecture.md §2.2.4 铁律八 + §3.2.4 检测器 #4；
--   deploy/database/ddl/97_service_roles.sql（platform_svc 非-owner 角色，本文件
--   的 REVOKE/GRANT 只对它生效——对 owner `vxture` 无效，DDL/迁移仍以 owner 执行）。
--
-- 判定规则（按下列 4 类结构性规则 + 1 项显式标注特例，覆盖全部 106 张表）：
--   ① 主键列（含复合主键、1:1 子表 PK=FK，如 user_profiles.user_id）；
--   ② 任意 `_no` 后缀列（外部可视码，铁律二——可经受控/直连库改，但不可经应用
--      UPDATE 改写；含非严格"用户展示码"但同为一次写入不变的关联单号，如
--      billing.transactions.related_no）；
--   ③ `created_at`（一次写入，约定不再更新）；
--   ④ `created_by`（创建者，一次写入不变；后续变更走 updated_by，非本列）；
--   ⑤ 显式标注的安全语义列：目前仅 `admin.operator_role.rank`（见 80_admin.sql
--      列注释"锚点列：不可经 API 改写"）。
--   ②' 规则②的例外——"晚绑定 `_no`"：INSERT 之后才有值、那一次写是 UPDATE 的单号
--      （发票快递单号/电子发票号、网关单号）。清单在
--      scripts/guardrails/column-locks.shared.mjs LATE_BOUND_WRITABLE，两个守卫共用。
--      2026-09-02 生产实测：把它们当锚点会让整条业务动作 42501（确认收款事务因
--      invoices.transaction_no 整体回滚——那一列不列入例外，写侧改为不回写、读侧派生）。
--
-- ⚠ 列锁只对非-owner 角色生效：开发/CI 若以 owner 连库，锁在那里是摆设，代码里碰
--   锚点列的 UPDATE 只会在生产（platform_svc）炸。所以还有第二个守卫
--   scripts/guardrails/check-anchor-writes.mjs 静态扫应用代码里的 UPDATE 语句。
-- append-only 表（billing.transactions/support.audit_logs/safety.moderation_logs
-- 等）已有 95_triggers.sql 的 BEFORE UPDATE/DELETE 硬阻断（对 owner 也生效，触发
-- 器与 GRANT 机制正交）；本文件仍按统一规则加列锁，双重防御、不特例化。
--
-- 生成方式：规则化脚本解析 10_*.sql..80_*.sql 的 CREATE TABLE 块（含 PARTITION BY
-- 分区父表），逐表输出 REVOKE UPDATE + GRANT UPDATE(可写列白名单)；输出经人工逐条
-- 核对（含分区父表/复合主键的脚本 bug 修复）后落此文件，非脚本直接落库。
-- 幂等：REVOKE/GRANT 每次 apply 重新执行（--reset 重建 18 schema 后表是新的，
-- 权限需重新授予）。仅覆盖非空 GRANT——若某表全部列均为锚点则只 REVOKE（本次无
-- 此情形，106 表均保留 ≥1 可写列；2026-09-27 起有一张：admin.maintenance_window_products
-- 两列都是复合主键，只 REVOKE）。
-- ═══════════════════════════════════════════════════════════════════════════

-- Health watcher anchors remain immutable under the shared application role.
REVOKE UPDATE ON provisioning.health_watch_state FROM platform_svc;
GRANT UPDATE (event_cursor, initialized, consecutive_failures, updated_at) ON provisioning.health_watch_state TO platform_svc;
REVOKE UPDATE ON provisioning.health_watch_events FROM platform_svc;
REVOKE UPDATE ON provisioning.health_watch_subjects FROM platform_svc;
GRANT UPDATE (fingerprint, state, episode, notice_reference, last_source, updated_at) ON provisioning.health_watch_subjects TO platform_svc;

-- account.users  [anchor: id, user_no, level_no, created_at]
REVOKE UPDATE ON account.users FROM platform_svc;
GRANT UPDATE (account, email, email_verified_at, phone, phone_verified_at, account_changed_at, account_login_disabled, email_login_disabled, status, source, updated_at, deleted_at, deletion_requested_at, profile_completed_at) ON account.users TO platform_svc;

-- account.user_profiles  [anchor: user_id, created_at]
REVOKE UPDATE ON account.user_profiles FROM platform_svc;
GRANT UPDATE (display_name, avatar_url, avatar_hash, gender, birthday, bio, language, timezone, theme, preferences, extra, updated_at) ON account.user_profiles TO platform_svc;

-- account.user_avatars  [anchor: user_id]
REVOKE UPDATE ON account.user_avatars FROM platform_svc;
GRANT UPDATE (data, content_type, hash, source, updated_at) ON account.user_avatars TO platform_svc;

-- account.user_product_favorites  [anchor: user_id, product_id, created_at]（全锚：只 REVOKE）
REVOKE UPDATE ON account.user_product_favorites FROM platform_svc;

-- Account activity identity columns remain immutable.
REVOKE UPDATE ON account.user_app_launches FROM platform_svc;
GRANT UPDATE (product_id, occurred_at) ON account.user_app_launches TO platform_svc;
REVOKE UPDATE ON account.user_app_views FROM platform_svc;
GRANT UPDATE (view) ON account.user_app_views TO platform_svc;

-- identity.identities  [anchor: id, created_at]
REVOKE UPDATE ON identity.identities FROM platform_svc;
GRANT UPDATE (user_id, provider, provider_subject, metadata, updated_at) ON identity.identities TO platform_svc;

-- identity.oauth_providers  [anchor: id, created_at]
REVOKE UPDATE ON identity.oauth_providers FROM platform_svc;
GRANT UPDATE (code, name, client_id, client_secret, scope, auth_url, token_url, account_info_url, redirect_uri, field_mapping, is_enabled, sort, name_key, is_customer_visible, is_workforce_visible, updated_at) ON identity.oauth_providers TO platform_svc;

-- identity.oauth_states  [anchor: id, created_at]
REVOKE UPDATE ON identity.oauth_states FROM platform_svc;
GRANT UPDATE (provider_code, state, redirect_uri, code_verifier, nonce, ip_address, expires_at) ON identity.oauth_states TO platform_svc;

-- credential.user_credentials  [anchor: user_id, created_at]
REVOKE UPDATE ON credential.user_credentials FROM platform_svc;
GRANT UPDATE (password_hash, password_changed_at, force_password_change, updated_at) ON credential.user_credentials TO platform_svc;

-- credential.user_mfas  [anchor: user_id, created_at]
REVOKE UPDATE ON credential.user_mfas FROM platform_svc;
GRANT UPDATE (policy, totp_secret, totp_enabled, version, last_counter, webauthn_required, updated_at) ON credential.user_mfas TO platform_svc;

-- credential.user_webauthn_credentials  [anchor: id, created_at]
REVOKE UPDATE ON credential.user_webauthn_credentials FROM platform_svc;
GRANT UPDATE (user_id, credential_id, public_key, sign_count, transports, device_name, last_used_at) ON credential.user_webauthn_credentials TO platform_svc;

-- credential.user_recovery_codes  [anchor: id, created_at]
REVOKE UPDATE ON credential.user_recovery_codes FROM platform_svc;
GRANT UPDATE (user_id, code_hash, used_at) ON credential.user_recovery_codes TO platform_svc;

-- kyc.user_kycs  [anchor: user_id, created_at]
REVOKE UPDATE ON kyc.user_kycs FROM platform_svc;
GRANT UPDATE (real_name, id_type, id_no_encrypted, status, verified_at, reviewer_id, reject_reason, updated_at) ON kyc.user_kycs TO platform_svc;

-- kyc.tenant_verifications  [anchor: id, business_license_no, created_at]
REVOKE UPDATE ON kyc.tenant_verifications FROM platform_svc;
GRANT UPDATE (tenant_id, verification_type, verification_method, company_name, business_license_image_ref, legal_person_name, status, reviewer_id, reviewed_at, reject_reason, updated_at) ON kyc.tenant_verifications TO platform_svc;

-- kyc.verification_policies  [anchor: id, created_at]
REVOKE UPDATE ON kyc.verification_policies FROM platform_svc;
GRANT UPDATE (product_id, tenant_type, require_verification, required_type, updated_at) ON kyc.verification_policies TO platform_svc;

-- access.roles  [anchor: id, created_by, created_at]
REVOKE UPDATE ON access.roles FROM platform_svc;
GRANT UPDATE (role_code, scope, role_name, role_name_key, description, description_key, is_system, status, sort, updated_by, is_customer_visible, is_workforce_visible, updated_at) ON access.roles TO platform_svc;

-- access.permissions  [anchor: id, created_by, created_at]
REVOKE UPDATE ON access.permissions FROM platform_svc;
GRANT UPDATE (parent_id, perm_code, perm_name, perm_name_key, perm_type, route_path, component, icon, category, description, is_active, is_system, sort, updated_by, description_key, is_customer_visible, is_workforce_visible, updated_at) ON access.permissions TO platform_svc;

-- access.role_permissions  [anchor: role_id, permission_id, created_by, created_at]
REVOKE UPDATE ON access.role_permissions FROM platform_svc;
GRANT UPDATE (is_system) ON access.role_permissions TO platform_svc;

-- tenancy.tenants  [anchor: id, tenant_no, created_at]
REVOKE UPDATE ON tenancy.tenants FROM platform_svc;
GRANT UPDATE (name, display_name, type, owner_user_id, status, verification_status, verification_type, member_limit, workspace_limit, updated_at, deleted_at) ON tenancy.tenants TO platform_svc;  -- workspace_counter 随 §11 v4 解耦退役(2026-09-05);member_limit/workspace_limit = 防滥用闸的单租户覆盖,运营可改(2026-09-22)

-- tenancy.tenant_profiles  [anchor: tenant_id, created_at]
REVOKE UPDATE ON tenancy.tenant_profiles FROM platform_svc;
GRANT UPDATE (description, industry, scale, website, country_code, address, address2, postal_code, is_billing_recipient, timezone, language, currency, updated_at) ON tenancy.tenant_profiles TO platform_svc;

-- tenancy.tenant_contacts  [anchor: id, created_at]
REVOKE UPDATE ON tenancy.tenant_contacts FROM platform_svc;
GRANT UPDATE (tenant_id, contact_type, name, title, email, phone, user_id, gender, updated_at) ON tenancy.tenant_contacts TO platform_svc;

-- tenancy.tenant_logos  [anchor: tenant_id, kind]
REVOKE UPDATE ON tenancy.tenant_logos FROM platform_svc;
GRANT UPDATE (data, content_type, hash, source, updated_at) ON tenancy.tenant_logos TO platform_svc;

-- tenancy.tenant_branding  [anchor: tenant_id, created_at]
REVOKE UPDATE ON tenancy.tenant_branding FROM platform_svc;
GRANT UPDATE (logo_url, logo_dark_url, icon_url, favicon_url, email_logo_url, brand_color, brand_color_dark, updated_by, updated_at) ON tenancy.tenant_branding TO platform_svc;

-- tenancy.workspaces  [anchor: id, workspace_no, created_at]
REVOKE UPDATE ON tenancy.workspaces FROM platform_svc;
GRANT UPDATE (tenant_id, name, is_default, description, icon, status, updated_at, deleted_at) ON tenancy.workspaces TO platform_svc;

-- tenancy.tenant_memberships  [anchor: id, employee_no, created_at]
REVOKE UPDATE ON tenancy.tenant_memberships FROM platform_svc;
GRANT UPDATE (tenant_id, user_id, role_id, role_scope, status, default_workspace_id, is_default, title, department, job_level, member_extra, updated_at) ON tenancy.tenant_memberships TO platform_svc;

-- tenancy.workspace_memberships  [anchor: id, created_at]
REVOKE UPDATE ON tenancy.workspace_memberships FROM platform_svc;
GRANT UPDATE (workspace_id, tenant_id, user_id, role_id, role_scope, status, updated_at) ON tenancy.workspace_memberships TO platform_svc;

-- tenancy.invitations  [anchor: id, created_by, created_at, recipient_user_id, last_sent_at]
-- The invitation trigger maintains recipient binding and resend timing without direct application updates.
REVOKE UPDATE ON tenancy.invitations FROM platform_svc;
GRANT UPDATE (scope, tenant_id, workspace_id, target_type, target, role_id, role_scope, status, token_hash, expires_at, accepted_at, updated_at) ON tenancy.invitations TO platform_svc;

-- appoidc.oidc_clients  [anchor: id, created_at]
REVOKE UPDATE ON appoidc.oidc_clients FROM platform_svc;
GRANT UPDATE (client_id, client_secret_hash, realm, product_id, client_kind, release_channel, name, display_name, logo_url, redirect_uris, post_logout_redirect_uris, allowed_scopes, access_token_ttl, refresh_token_ttl, pkce_required, token_endpoint_auth_method, slo_participation, back_channel_logout_uri, status, updated_at) ON appoidc.oidc_clients TO platform_svc;

-- appoidc.signing_keys  [anchor: kid, created_at]
REVOKE UPDATE ON appoidc.signing_keys FROM platform_svc;
GRANT UPDATE (algorithm, public_jwk, status, activated_at, retiring_at, retired_at) ON appoidc.signing_keys TO platform_svc;

-- appoidc.oidc_consents  [anchor: id, created_at]
REVOKE UPDATE ON appoidc.oidc_consents FROM platform_svc;
GRANT UPDATE (user_id, client_id, scopes, granted_at, revoked_at, updated_at) ON appoidc.oidc_consents TO platform_svc;

-- session.auth_sessions  [anchor: id, created_at]
REVOKE UPDATE ON session.auth_sessions FROM platform_svc;
GRANT UPDATE (sid, user_id, realm, auth_method, ip_address, user_agent, status, last_active_at, expires_at, revoked_at, active_org_id, active_workspace_id, context_version) ON session.auth_sessions TO platform_svc;

-- session.refresh_tokens  [anchor: id, created_at]
REVOKE UPDATE ON session.refresh_tokens FROM platform_svc;
GRANT UPDATE (user_id, session_id, client_id, token_hash, rotated_from, status, expires_at) ON session.refresh_tokens TO platform_svc;

-- session.user_verifications  [anchor: id, created_at]
REVOKE UPDATE ON session.user_verifications FROM platform_svc;
GRANT UPDATE (user_id, target_type, target, purpose, code_hash, attempt_count, expires_at, used_at) ON session.user_verifications TO platform_svc;

-- session.password_reset_tokens  [anchor: id, created_at]
REVOKE UPDATE ON session.password_reset_tokens FROM platform_svc;
GRANT UPDATE (user_id, token_hash, expires_at, used_at) ON session.password_reset_tokens TO platform_svc;

-- session.login_attempts  [anchor: id, created_at]
REVOKE UPDATE ON session.login_attempts FROM platform_svc;
GRANT UPDATE (user_id, identifier, auth_method, result, ip_address, country_code, user_agent) ON session.login_attempts TO platform_svc;

-- loyalty.level_policies  [anchor: level_no]
REVOKE UPDATE ON loyalty.level_policies FROM platform_svc;
GRANT UPDATE (max_owned_org_tenant, base_discount_percent, description, level_name, level_name_key, description_key, is_customer_visible, is_workforce_visible) ON loyalty.level_policies TO platform_svc;

-- loyalty.level_thresholds  [anchor: level_no]
REVOKE UPDATE ON loyalty.level_thresholds FROM platform_svc;
GRANT UPDATE (min_points) ON loyalty.level_thresholds TO platform_svc;

-- loyalty.user_points  [anchor: user_id]
REVOKE UPDATE ON loyalty.user_points FROM platform_svc;
GRANT UPDATE (total_points, updated_at) ON loyalty.user_points TO platform_svc;

-- loyalty.point_ledgers  [anchor: id, created_at]
REVOKE UPDATE ON loyalty.point_ledgers FROM platform_svc;
GRANT UPDATE (user_id, source_type, source_ref_id, points_delta, balance_after, remark) ON loyalty.point_ledgers TO platform_svc;

-- loyalty.task_progresses  [anchor: id, created_at]
REVOKE UPDATE ON loyalty.task_progresses FROM platform_svc;
GRANT UPDATE (user_id, progress_type, current_value, target_value, last_updated_at, reset_at) ON loyalty.task_progresses TO platform_svc;

-- loyalty.user_tags  [anchor: id, created_at]
REVOKE UPDATE ON loyalty.user_tags FROM platform_svc;
GRANT UPDATE (user_id, tag, source) ON loyalty.user_tags TO platform_svc;

-- product.product_categories  [anchor: id, created_at]
REVOKE UPDATE ON product.product_categories FROM platform_svc;
GRANT UPDATE (parent_id, code, name, sort, name_key, is_customer_visible, is_workforce_visible) ON product.product_categories TO platform_svc;

-- product.products  [anchor: id, created_by, created_at]
REVOKE UPDATE ON product.products FROM platform_svc;
GRANT UPDATE (product_code, product_type, layer, category_id, product_name, product_nick, description, capability_keys, tags, standalone_subscribable, icon_url, sort, config, release_version, build_number, released_at, status, updated_by, description_key, is_customer_visible, is_workforce_visible, origin, origin_provider, integration_mode, release_stage, marketing, launch_override_at, launch_override_by, launch_override_pending, maintenance_window_id, maintenance_until, updated_at, deleted_at, integration_requirements) ON product.products TO platform_svc;

-- product.product_metrics  [anchor: id, created_at]
REVOKE UPDATE ON product.product_metrics FROM platform_svc;
GRANT UPDATE (product_id, metric_key, merge_strategy, consume_mode, metric_unit, reset_period, cost_class) ON product.product_metrics TO platform_svc;

-- product.platform_metrics  [anchor: metric_key, created_at]
REVOKE UPDATE ON product.platform_metrics FROM platform_svc;
GRANT UPDATE (kind, consume_mode, metric_unit, reset_period, status, quota_policy, provider_audience) ON product.platform_metrics TO platform_svc;

-- product.metric_catalog  [anchor: metric_key, created_by, created_at]
REVOKE UPDATE ON product.metric_catalog FROM platform_svc;
GRANT UPDATE (display_name, description, updated_by, updated_at) ON product.metric_catalog TO platform_svc;

-- product.addon_packs  [anchor: id, created_by, created_at]
REVOKE UPDATE ON product.addon_packs FROM platform_svc;
GRANT UPDATE (pack_code, pack_name, metric_key, amount, validity_days, price, currency, status, sort, updated_by, updated_at) ON product.addon_packs TO platform_svc;

-- metering.addon_purchases  [anchor: id, order_no, created_at]  (快照列一次写入靠写路径纪律,列锁按统一规则)
REVOKE UPDATE ON metering.addon_purchases FROM platform_svc;
GRANT UPDATE (tenant_id, workspace_id, pack_id, pack_code, pack_name, metric_key, amount, validity_days, price, currency, status, payment_ttl_minutes, invoice_id, quota_pool_id, activated_at, cancelled_at, cancel_reason, created_by_type, created_by_id, updated_at) ON metering.addon_purchases TO platform_svc;

-- metering.subscription_suspensions  [anchor: id, subscription_id, tenant_id, reason, extends_term, paused_at, actor_*, created_at]
--   一次暂停的「是什么、谁的错、什么时候开始、谁做的」写下就不改；可变的只有收尾那几列：
--   resumed_at（结束时刻）、granted_seconds（恢复时结算的顺延秒数）、updated_at，以及两个可改的估计 /
--   归属：expected_resume_at（预计恢复，维护拖长了要能改）、maintenance_window_id（产品级维护窗口，
--   2026-09-27；与 expected_resume_at 同类，不进锚点）。
--   reason 与 extends_term 锁住是有意的——改政策不该改写已经发生的那一次暂停。
REVOKE UPDATE ON metering.subscription_suspensions FROM platform_svc;
GRANT UPDATE (reason_note, expected_resume_at, resumed_at, granted_seconds, maintenance_window_id, updated_at) ON metering.subscription_suspensions TO platform_svc;

-- metering.resource_sharing_policies  [anchor: id, created_at]  (a policy row is add/remove, not mutate)
REVOKE UPDATE ON metering.resource_sharing_policies FROM platform_svc;
GRANT UPDATE (workspace_id, tenant_id, metric_key, product_id, created_by_type, created_by_id) ON metering.resource_sharing_policies TO platform_svc;

-- metering.usage_gauges  [anchor: id, created_at]  (水位表:LWW upsert 实写 value/observed_at/updated_at;身份列不变)
REVOKE UPDATE ON metering.usage_gauges FROM platform_svc;
GRANT UPDATE (value, observed_at, updated_at) ON metering.usage_gauges TO platform_svc;

-- product.plans  [anchor: id, created_by, created_at]
REVOKE UPDATE ON product.plans FROM platform_svc;
GRANT UPDATE (plan_code, plan_name, description, current_version_id, is_public, status, updated_by, plan_name_key, description_key, is_customer_visible, is_workforce_visible, updated_at, deleted_at) ON product.plans TO platform_svc;

-- product.plan_versions  [anchor: id, version_no, created_by, created_at]
-- status = publish lifecycle (draft|published, product_320); the admin publish
-- flow flips it alongside is_locked, so it is writable (not an anchor).
REVOKE UPDATE ON product.plan_versions FROM platform_svc;
GRANT UPDATE (plan_id, status, is_locked, trial_cycle_unit, trial_cycle_count, published_at) ON product.plan_versions TO platform_svc;

-- product.plan_prices  [anchor: id, created_at]
REVOKE UPDATE ON product.plan_prices FROM platform_svc;
GRANT UPDATE (plan_version_id, cycle_unit, cycle_count, price, currency) ON product.plan_prices TO platform_svc;

-- product.plan_components  [anchor: id, created_at]
REVOKE UPDATE ON product.plan_components FROM platform_svc;
GRANT UPDATE (plan_version_id, product_id, tier, component_role, source_profile_code, priority, features, quota, sort_order) ON product.plan_components TO platform_svc;

-- product.solutions  [anchor: id, created_by, created_at]（2026-08-31 admin 解决方案）
REVOKE UPDATE ON product.solutions FROM platform_svc;
GRANT UPDATE (solution_code, solution_name, description, industry, scenario, customer_segment, owner_team, tags, delivery_mode, delivery_boundaries, status, is_public, is_customer_visible, is_workforce_visible, sort, updated_by, updated_at, deleted_at) ON product.solutions TO platform_svc;

-- product.solution_products  [anchor: solution_id, product_id, created_at]
REVOKE UPDATE ON product.solution_products FROM platform_svc;
GRANT UPDATE (role, sort) ON product.solution_products TO platform_svc;

-- product.solution_plans  [anchor: solution_id, tier, created_at]
REVOKE UPDATE ON product.solution_plans FROM platform_svc;
GRANT UPDATE (plan_id) ON product.solution_plans TO platform_svc;

-- product.product_webhooks  [anchor: product_id, created_at]
REVOKE UPDATE ON product.product_webhooks FROM platform_svc;
GRANT UPDATE (home_url, webhook_url, webhook_secret_ref, edge_upstream, webhook_secret_enc, edge_domain, updated_at) ON product.product_webhooks TO platform_svc;

-- product.product_surfaces  [只增删不改:两列都是主键的一半,created_at 是锚点]
-- product.product_icons  [anchor: product_id]
-- 换图是覆盖同一行的内容，不是把这一行改挂到另一个产品上——product_id 不进白名单。
REVOKE UPDATE ON product.product_icons FROM platform_svc;
GRANT UPDATE (mime_type, bytes, byte_size, checksum, updated_at) ON product.product_icons TO platform_svc;

REVOKE UPDATE ON product.product_surfaces FROM platform_svc;

-- product.launch_checklist_items  [anchor: item_code, created_at]
REVOKE UPDATE ON product.launch_checklist_items FROM platform_svc;
GRANT UPDATE (item_name, description, is_required, owner, gate, sort, item_name_key, description_key) ON product.launch_checklist_items TO platform_svc;

-- product.product_launch_statuses  [anchor: product_id, item_code, created_at]
REVOKE UPDATE ON product.product_launch_statuses FROM platform_svc;
GRANT UPDATE (is_satisfied, checked_at, checked_by, remark, updated_at) ON product.product_launch_statuses TO platform_svc;

-- product.certification_runs  [anchor: id, product_id, created_at]
-- product_id 进锚点是本表特有的：一条认证台账**换个产品就不是同一件事**，改它等于
-- 把 A 产品的认证结论挪给 B，而发布门只读结论、不看来历。
REVOKE UPDATE ON product.certification_runs FROM platform_svc;
GRANT UPDATE (contract_version, sandbox_workspace_id, plan_version_id, component_fingerprint, segments, verdict, stale_reason, certified_at, stale_at, run_by, updated_at) ON product.certification_runs TO platform_svc;

-- metering.subscriptions  [anchor: id, created_at]
REVOKE UPDATE ON metering.subscriptions FROM platform_svc;
GRANT UPDATE (tenant_id, workspace_id, plan_version_id, subscription_kind, cycle_unit, cycle_count, start_at, end_at, trial_end_at, had_trial_at, status, auto_renew, activation_method, next_renewal_at, renewal_source, payment_mandate_id, pay_amount, product_id, paid_amount, current_order_id, currency, created_by_type, created_by_id, updated_at, deleted_at) ON metering.subscriptions TO platform_svc;

-- metering.subscription_histories  [anchor: id, created_at]
REVOKE UPDATE ON metering.subscription_histories FROM platform_svc;
GRANT UPDATE (tenant_id, subscription_id, change_type, from_plan_version_id, to_plan_version_id, from_status, to_status, actor_type, actor_id, remark, client_ip) ON metering.subscription_histories TO platform_svc;

-- metering.subscription_renewals  [anchor: id, created_at]
REVOKE UPDATE ON metering.subscription_renewals FROM platform_svc;
GRANT UPDATE (subscription_id, tenant_id, cycle_seq, scheduled_at, renewal_source, status, attempt_count, max_attempts, next_retry_at, dunning_stage, amount, result_transaction_id, result_invoice_id, new_period_end, failure_reason, updated_at) ON metering.subscription_renewals TO platform_svc;

-- metering.subscription_entitlement_overrides  [anchor: id, created_at]
REVOKE UPDATE ON metering.subscription_entitlement_overrides FROM platform_svc;
GRANT UPDATE (subscription_id, product_id, override_tier_code, operator_id, reason, expires_at, updated_at) ON metering.subscription_entitlement_overrides TO platform_svc;

-- metering.quota_pools  [anchor: id, created_at]
REVOKE UPDATE ON metering.quota_pools FROM platform_svc;
GRANT UPDATE (workspace_id, subscription_id, product_id, metric_key, quota_limit, quota_used, priority, component_role, pool_source, reset_period, period_anchor, current_period_start, status, retired_at, granted_by, grant_reason, effective_at, expires_at, updated_at) ON metering.quota_pools TO platform_svc;

-- metering.product_seats  [anchor: id, workspace_id, user_id, product_id, subscription_id, granted_by, granted_at]
-- 一行席位的**出生事实全是锚点**：谁、在哪个工作区、用哪个产品、由哪条订阅授予、谁授予的、何时。
-- 改其中任何一个都不是「修正」，是把这个席位换成另一个席位（而占用数不变、没有异常）。
-- 可写的只有撤销那两列——见 column-locks.shared.mjs 的 EXTRA_ANCHOR。
REVOKE UPDATE ON metering.product_seats FROM platform_svc;
GRANT UPDATE (revoked_at, revoked_by) ON metering.product_seats TO platform_svc;

-- metering.quota_pool_resets  [anchor: id]
REVOKE UPDATE ON metering.quota_pool_resets FROM platform_svc;
GRANT UPDATE (pool_id, period_start, used_before_reset, reset_at) ON metering.quota_pool_resets TO platform_svc;

-- metering.usage_events  [anchor: id, created_at]
REVOKE UPDATE ON metering.usage_events FROM platform_svc;
GRANT UPDATE (workspace_id, product_id, metric_key, total_amount, requested_amount, idempotency_key, request_id, end_user_id) ON metering.usage_events TO platform_svc;

-- metering.usage_event_pools  [anchor: event_id, event_created_at, quota_pool_id]
REVOKE UPDATE ON metering.usage_event_pools FROM platform_svc;
GRANT UPDATE (took) ON metering.usage_event_pools TO platform_svc;

-- metering.usage_idempotencies  [anchor: workspace_id, product_id, idempotency_key, created_at]
REVOKE UPDATE ON metering.usage_idempotencies FROM platform_svc;
GRANT UPDATE (event_id, event_created_at, consumed, per_pool) ON metering.usage_idempotencies TO platform_svc;

-- metering.usage_idempotencies_orphaned  [anchor: 全列（七列在 column-locks.shared.mjs 的 EXTRA_ANCHOR，created_at 由规则②自动算）]
-- 归档位：写一次（2026-11-30 换主键时移进来）之后**不该有任何更新**，所以 REVOKE 之后
-- 一列都不 GRANT（同 account.user_product_favorites / product.product_surfaces 的做法）。
REVOKE UPDATE ON metering.usage_idempotencies_orphaned FROM platform_svc;

-- metering.token_usage_events  [anchor: id, created_at]
-- Raw facts are immutable by trigger, matching the existing token ledger policy.
REVOKE UPDATE ON metering.capability_usage_events FROM platform_svc;
GRANT UPDATE (reported_by, source_event_id, workspace_id, product_id, call_id, capability_id, metric_key, amount, unit, occurred_at) ON metering.capability_usage_events TO platform_svc;
-- #547 原始 token 用量。与 usage_events 同款：95 的 append-only 触发器才是真守卫，这里的白名单
-- 只是让 check-column-locks 认得出「哪些列形状上可写」。
REVOKE UPDATE ON metering.token_usage_events FROM platform_svc;
GRANT UPDATE (workspace_id, product_id, request_id, attempt_index, outcome, occurred_at, model_code, provider_code, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, reasoning_tokens, rerank_candidates, parse_pages, credits_micro, credit_skip_reason, rate_id) ON metering.token_usage_events TO platform_svc;

-- metering.token_credit_rates  [anchor: id, created_at + 六个单价列与生效起点（column-locks.shared EXTRA_ANCHOR）]
-- 费率行不可改：改价 = 关旧行的窗口 + 插新行。能动的只有关窗与备注。
REVOKE UPDATE ON metering.token_credit_rates FROM platform_svc;
GRANT UPDATE (effective_to, note) ON metering.token_credit_rates TO platform_svc;

-- metering.token_credit_carry  [anchor: workspace_id, product_id]
REVOKE UPDATE ON metering.token_credit_carry FROM platform_svc;
GRANT UPDATE (carry_micro, updated_at) ON metering.token_credit_carry TO platform_svc;

-- metering.credit_pricing_config  [anchor: singleton（单例键）]
--   可调的全局推导基准（ADR-014）：锚价 / 目标毛利 / 谁改的 / 何时。singleton 是单例 PK，不可改。
REVOKE UPDATE ON metering.credit_pricing_config FROM platform_svc;
GRANT UPDATE (anchor_micro_cny_per_credit, target_margin_bps, updated_by, updated_at) ON metering.credit_pricing_config TO platform_svc;

-- metering.token_usage_idempotencies  [anchor: end_user_id, workspace_id, product_id, request_id, attempt_index, created_at]
REVOKE UPDATE ON metering.token_usage_idempotencies FROM platform_svc;
GRANT UPDATE (token_event_id, token_event_created_at, credits_micro, credit_skip_reason, whole_due, usage_event_id) ON metering.token_usage_idempotencies TO platform_svc;

-- metering.usage_summary_hours  [anchor: id, created_at]
REVOKE UPDATE ON metering.usage_summary_hours FROM platform_svc;
GRANT UPDATE (workspace_id, product_id, metric_key, period_hour, total_amount, updated_at) ON metering.usage_summary_hours TO platform_svc;

-- metering.usage_summary_days  [anchor: id, created_at]
REVOKE UPDATE ON metering.usage_summary_days FROM platform_svc;
GRANT UPDATE (workspace_id, product_id, metric_key, period_day, total_amount, updated_at) ON metering.usage_summary_days TO platform_svc;

-- metering.usage_summary_weeks  [anchor: id, created_at]
REVOKE UPDATE ON metering.usage_summary_weeks FROM platform_svc;
GRANT UPDATE (workspace_id, product_id, metric_key, period_week, total_amount, updated_at) ON metering.usage_summary_weeks TO platform_svc;

-- metering.usage_summary_months  [anchor: id, created_at]
REVOKE UPDATE ON metering.usage_summary_months FROM platform_svc;
GRANT UPDATE (workspace_id, product_id, metric_key, period_month, total_amount, updated_at) ON metering.usage_summary_months TO platform_svc;

-- metering.usage_summary_years  [anchor: id, created_at]
REVOKE UPDATE ON metering.usage_summary_years FROM platform_svc;
GRANT UPDATE (workspace_id, product_id, metric_key, period_year, total_amount, updated_at) ON metering.usage_summary_years TO platform_svc;

-- metering.entitlement_caches  [anchor: id]
REVOKE UPDATE ON metering.entitlement_caches FROM platform_svc;
GRANT UPDATE (workspace_id, product_id, payload, resolved_at, expires_at) ON metering.entitlement_caches TO platform_svc;

-- billing.transactions  [anchor: id, transaction_no, related_no, created_at]
REVOKE UPDATE ON billing.transactions FROM platform_svc;
GRANT UPDATE (tenant_id, bill_id, trade_type, source_method, amount, currency, balance_before, balance_after, trade_status, remark, actor_type, actor_id, client_ip) ON billing.transactions TO platform_svc;

-- billing.credits  [anchor: id, created_at]
REVOKE UPDATE ON billing.credits FROM platform_svc;
GRANT UPDATE (tenant_id, billing_mode, currency, balance, total_granted, total_consumed, version, updated_at) ON billing.credits TO platform_svc;

-- billing.billing_addresses  [anchor: id, created_by, created_at]
-- tax_no 是客户可编辑的抬头资料（纳税人识别号），不是系统签发的码——规则②' 例外，可写。
REVOKE UPDATE ON billing.billing_addresses FROM platform_svc;
GRANT UPDATE (tenant_id, invoice_tax_type, title, tax_no, phone, address, bank_name, bank_account, is_default, updated_by, updated_at, deleted_at) ON billing.billing_addresses TO platform_svc;

-- billing.payment_methods  [anchor: id, created_by, created_at]
REVOKE UPDATE ON billing.payment_methods FROM platform_svc;
GRANT UPDATE (tenant_id, method_type, status, display_name, external_id, is_default, last_used_at, updated_by, updated_at, deleted_at) ON billing.payment_methods TO platform_svc;

-- billing.payment_mandates  [anchor: id, gateway_agreement_no, created_at]
REVOKE UPDATE ON billing.payment_mandates FROM platform_svc;
GRANT UPDATE (tenant_id, user_id, payment_method_id, status, signed_at, expires_at, max_amount_per_cycle, updated_at, deleted_at) ON billing.payment_mandates TO platform_svc;

-- billing.invoices  [anchor: id, bill_no, transaction_no, created_at]
REVOKE UPDATE ON billing.invoices FROM platform_svc;
GRANT UPDATE (tenant_id, subscription_id, order_id, bill_cycle, cycle_start_date, cycle_end_date, total_amount, discount_amount, payable_amount, paid_amount, currency, bill_status, bill_type, paid_at, payment_method, created_by_type, created_by_id, operate_remark, updated_at, deleted_at) ON billing.invoices TO platform_svc;

-- billing.invoice_items  [anchor: id, created_at]
REVOKE UPDATE ON billing.invoice_items FROM platform_svc;
GRANT UPDATE (bill_id, tenant_id, workspace_id, subscription_id, product_id, metric_key, item_name, item_type, item_unit, quantity, unit_price, total_amount, usage_cycle_start, usage_cycle_end, remark, updated_at, deleted_at) ON billing.invoice_items TO platform_svc;

-- billing.invoice_receipts  [anchor: id, invoice_no, tax_no, created_at]
-- invoice_electronic_no / express_no 是晚绑定 `_no`（开具 / 寄出时才有值，那一次写是
-- UPDATE）——列入 scripts/guardrails/column-locks.shared.mjs LATE_BOUND_WRITABLE，可写。
REVOKE UPDATE ON billing.invoice_receipts FROM platform_svc;
GRANT UPDATE (tenant_id, bill_id, invoice_type, invoice_tax_type, invoice_title, company_info, bank_info, address_info, invoice_amount, tax_amount, currency, invoice_status, status_remark, invoice_code, invoice_electronic_no, invoice_file_url, issued_at, express_company, express_no, send_at, created_by_type, created_by_id, auditor_id, audit_at, updated_at, deleted_at) ON billing.invoice_receipts TO platform_svc;

-- billing.payments  [anchor: id, pay_order_no, created_at, receive_account_id, receive_account_label]
-- channel_order_no / channel_transaction_no 是晚绑定 `_no`（网关回调时才有值），同上可写。
-- receive_account_* 是申报那一刻的平台收款账户快照（2026-12-01）：INSERT 写、之后不改，规则⑤显式锚点
-- （column-locks.shared.mjs EXTRA_ANCHOR），有意不进白名单。
REVOKE UPDATE ON billing.payments FROM platform_svc;
GRANT UPDATE (tenant_id, bill_id, transaction_id, pay_source, pay_channel, pay_method, offline_pay_type, offline_payer_name, offline_pay_time, offline_evidence_url, total_amount, paid_amount, currency, pay_status, status_msg, channel_order_no, channel_transaction_no, channel_raw_data, pay_expire_at, paid_at, closed_at, actor_type, actor_id, operate_remark, updated_at) ON billing.payments TO platform_svc;

-- billing.refunds  [anchor: id, refund_no, channel_refund_no, created_at]
-- transfer_* / payout_account_* / recipient_* 十一列（2026-12-01 退款转账段）都可写：流水号在
-- 「失败 → 再发起」时换号、收款账号在发起前可改正，所以有意不带 `_no` 后缀、不当锚点。
REVOKE UPDATE ON billing.refunds FROM platform_svc;
GRANT UPDATE (tenant_id, bill_id, pay_record_id, transaction_id, order_id, refund_amount, currency, refund_reason, refund_type, audit_status, audit_remark, auditor_id, audit_at, refund_status, refund_at, transfer_channel, transfer_reference, transfer_initiated_at, transfer_initiated_by, transfer_date, transfer_attempt, payout_account_id, payout_account_label, recipient_account_name, recipient_bank_name, recipient_bank_account, created_by_type, created_by_id, updated_at) ON billing.refunds TO platform_svc;

-- billing.order_events  [anchor: id, created_at]  (product_330 P1-b2：订单阶段 append-only 审计)
REVOKE UPDATE ON billing.order_events FROM platform_svc;
GRANT UPDATE (order_id, event_type, from_status, to_status, actor_type, actor_id, remark, client_ip) ON billing.order_events TO platform_svc;

-- billing.orders  [anchor: id, order_no, created_at]  (product_330：订单实体；状态/金额/履约由 OrderService 单一入口改)
REVOKE UPDATE ON billing.orders FROM platform_svc;
GRANT UPDATE (tenant_id, workspace_id, product_id, plan_version_id, intent, cycle_unit, cycle_count, from_subscription_id, subscription_id, list_amount, credit_amount, payable_amount, leftover_amount, currency, proration, status, payment_ttl_minutes, auto_renew, declared_at, paid_at, fulfilled_at, closed_at, close_reason, created_by_type, created_by_id, operator_remark, updated_at) ON billing.orders TO platform_svc;

-- billing.prepaid_charges  [anchor: id, created_at]
REVOKE UPDATE ON billing.prepaid_charges FROM platform_svc;
GRANT UPDATE (tenant_id, workspace_id, window_start, window_end, idempotency_key, amount, currency, breakdown, transaction_id, status) ON billing.prepaid_charges TO platform_svc;

-- provisioning.provisionings  [anchor: id, created_at]
REVOKE UPDATE ON provisioning.provisionings FROM platform_svc;
GRANT UPDATE (workspace_id, tenant_id, product_id, status, version, provisioned_at, deprovisioned_at, metadata, updated_at) ON provisioning.provisionings TO platform_svc;

-- provisioning.webhook_deliveries  [anchor: id, created_at]
REVOKE UPDATE ON provisioning.webhook_deliveries FROM platform_svc;
GRANT UPDATE (idempotency_key, provisioning_id, provisioning_version, workspace_id, tenant_id, product_id, event_type, payload, status, attempts, max_attempts, response_code, last_error, signature, leased_by, leased_until, last_attempt_at, next_retry_at, delivered_at, updated_at) ON provisioning.webhook_deliveries TO platform_svc;

-- provisioning.background_jobs  [anchor: job_name]
-- 主键即业务名（job_name），不是代理键——所以锚只有它一列，其余全部可写。
REVOKE UPDATE ON provisioning.background_jobs FROM platform_svc;
GRANT UPDATE (status, interval_ms, last_started_at, last_finished_at, last_duration_ms, last_items_processed, last_error, run_count, failure_count, updated_at) ON provisioning.background_jobs TO platform_svc;

-- promotion.voucher_batches  [anchor: id, created_by, created_at]
REVOKE UPDATE ON promotion.voucher_batches FROM platform_svc;
GRANT UPDATE (tenant_id, kind, name, code_prefix, effect, total_count, issued_count, per_user_limit, valid_from, valid_until, status, updated_at, policy_snapshot, claim_until, use_valid_days, per_workspace_limit, per_tenant_limit, reviewed_by, reviewed_at, frozen_at) ON promotion.voucher_batches TO platform_svc;

-- promotion.vouchers  [anchor: id, created_at]
REVOKE UPDATE ON promotion.vouchers FROM platform_svc;
GRANT UPDATE (batch_id, code, status, max_uses, used_count, assigned_workspace_id, assigned_user_id, expires_at, redeemed_at, assigned_tenant_id, claimed_at, claim_token_digest, claim_key_version, replacement_of_redemption_id, funding_order_id, funding_payment_id) ON promotion.vouchers TO platform_svc;

-- promotion.voucher_redemptions  [anchor: id, redemption_no]
REVOKE UPDATE ON promotion.voucher_redemptions FROM platform_svc;
GRANT UPDATE (voucher_id, tenant_id, workspace_id, user_id, kind, effect_snapshot, transaction_id, subscription_id, invoice_item_id, payment_id, redeemed_at, reservation_id, order_id, operation_id) ON promotion.voucher_redemptions TO platform_svc;

-- ===========================================================================
-- Promotion ownership and audit permissions, including future service roles.
-- ===========================================================================
REVOKE UPDATE ON promotion.voucher_operations FROM platform_svc;
REVOKE UPDATE ON promotion.voucher_events FROM platform_svc;
REVOKE UPDATE ON promotion.voucher_reservations FROM platform_svc;
REVOKE DELETE ON promotion.voucher_operations, promotion.voucher_events, promotion.voucher_reservations FROM platform_svc;
REVOKE UPDATE, DELETE ON promotion.voucher_operations, promotion.voucher_events, promotion.voucher_reservations FROM svc_admin_bff, svc_console_bff, svc_platform_api;
GRANT UPDATE (status, consumed_at, released_at, release_reason) ON promotion.voucher_reservations TO platform_svc;
GRANT UPDATE (status, consumed_at, released_at, release_reason) ON promotion.voucher_reservations TO svc_admin_bff, svc_console_bff, svc_platform_api;





-- safety.moderation_policies  [anchor: id, created_by, created_at]
REVOKE UPDATE ON safety.moderation_policies FROM platform_svc;
GRANT UPDATE (tenant_id, rules, is_active, updated_at) ON safety.moderation_policies TO platform_svc;

-- safety.moderation_logs  [anchor: id, created_at]
REVOKE UPDATE ON safety.moderation_logs FROM platform_svc;
GRANT UPDATE (request_id, direction, result, detail) ON safety.moderation_logs TO platform_svc;

-- support.tickets  [anchor: id, ticket_no, created_at]
REVOKE UPDATE ON support.tickets FROM platform_svc;
GRANT UPDATE (tenant_id, account_id, category, priority, source, status, title, description, reporter_name, assignee_id, assignee_name, tags, satisfaction_score, satisfaction_comment, sla_breach_at, first_response_at, due_at, resolved_at, closed_at, updated_at, deleted_at) ON support.tickets TO platform_svc;

-- support.product_reviews  [anchor: id, created_at]
-- 锚点只有 id 与 created_at（规则①③），其余列**全部**授权——本文件表达的是
-- 「锚点列不可变」这一条结构性规则，不是业务上的「不该改」。
-- 归属列（tenant_id / product_id / subscription_id / ticket_id）业务上确实是一次
-- 写入的事实，但那要由写侧与唯一索引保证；在这里少授权换不来保护，只会让任何一次
-- 带上它们的 UPDATE 整条 42501 回滚（同 invoices.transaction_no 那次实测）。
REVOKE UPDATE ON support.product_reviews FROM platform_svc;
GRANT UPDATE (tenant_id, account_id, product_id, subscription_id, ticket_id, product_score, price_score, service_score, comment, updated_at, deleted_at) ON support.product_reviews TO platform_svc;

-- support.ticket_comments  [anchor: id, created_at]
REVOKE UPDATE ON support.ticket_comments FROM platform_svc;
GRANT UPDATE (ticket_id, event_type, actor_type, actor_id, actor_name, payload) ON support.ticket_comments TO platform_svc;

-- support.audit_logs  [anchor: id, created_at]
REVOKE UPDATE ON support.audit_logs FROM platform_svc;
GRANT UPDATE (actor_type, actor_id, actor_console, tenant_id, action, result, resource_type, resource_id, error_code, before, after, request_id, duration_ms, ip_address, user_agent) ON support.audit_logs TO platform_svc;

-- support.notification_logs  [anchor: id, created_at]
REVOKE UPDATE ON support.notification_logs FROM platform_svc;
GRANT UPDATE (tenant_id, account_id, channel, template_code, status, reference_type, reference_id, recipient, subject, provider, provider_message_id, error_message, retry_count, delivered_at, opened_at) ON support.notification_logs TO platform_svc;

-- support.operator_mirror_outbox: snapshots are write-once, delivery fields are mutable.
-- The customer applications can append mirrors. Only the scheduler consumes them.
REVOKE ALL ON support.operator_mirror_outbox
    FROM svc_auth_bff, svc_admin_bff, svc_console_bff, svc_platform_api;
GRANT USAGE ON SCHEMA support TO svc_platform_api;
GRANT SELECT ON support.operator_mirror_outbox TO reporting_ro, svc_platform_api;
GRANT INSERT (reference_id, severity, title, body, link, expires_at)
    ON support.operator_mirror_outbox TO svc_admin_bff, svc_console_bff, svc_platform_api;
REVOKE UPDATE ON support.operator_mirror_outbox FROM platform_svc;
REVOKE INSERT, DELETE ON support.operator_mirror_outbox FROM platform_svc;
GRANT SELECT ON support.operator_mirror_outbox TO platform_svc;
GRANT INSERT (reference_id, severity, title, body, link, expires_at)
    ON support.operator_mirror_outbox TO platform_svc;
GRANT UPDATE (available_at, attempt_count, completed_at) ON support.operator_mirror_outbox TO platform_svc;
GRANT UPDATE (available_at, attempt_count, completed_at) ON support.operator_mirror_outbox TO svc_platform_api;

-- support.inbox_messages  [anchor: id, created_at]
REVOKE UPDATE ON support.inbox_messages FROM platform_svc;
GRANT UPDATE (tenant_id, account_id, template_code, title, body, link, reference_type, reference_id, read_at, deleted_at) ON support.inbox_messages TO platform_svc;

-- admin.operator_role  [anchor: id, rank, created_by, created_at]
REVOKE UPDATE ON admin.operator_role FROM platform_svc;
GRANT UPDATE (role_code, status, role_name, role_name_key, description, description_key, is_system, sort, mfa_min_level, updated_by, is_customer_visible, is_workforce_visible, updated_at) ON admin.operator_role TO platform_svc;

-- admin.operator_permission  [anchor: id, created_by, created_at]
REVOKE UPDATE ON admin.operator_permission FROM platform_svc;
GRANT UPDATE (parent_id, perm_code, perm_name, perm_name_key, perm_type, route_path, component, icon, category, description, is_active, is_system, sort, updated_by, description_key, is_customer_visible, is_workforce_visible, requires_step_up, updated_at) ON admin.operator_permission TO platform_svc;

-- admin.operator_account  [anchor: id, created_by, created_at]
REVOKE UPDATE ON admin.operator_account FROM platform_svc;
GRANT UPDATE (role_id, username, email, email_verified, phone, phone_verified, display_name, status, account_type, sort, last_login_at, last_login_ip, remark, updated_by, is_customer_visible, is_workforce_visible, updated_at, deleted_at) ON admin.operator_account TO platform_svc;

-- admin.operator_avatar  [anchor: operator_id]
REVOKE ALL ON admin.operator_avatar FROM PUBLIC, reporting_ro, svc_admin_bff,
    svc_console_bff, svc_opera_bff, svc_platform_api;
REVOKE UPDATE ON admin.operator_avatar FROM platform_svc;
REVOKE UPDATE ON admin.operator_avatar FROM svc_auth_bff;
GRANT SELECT, INSERT, DELETE ON admin.operator_avatar TO svc_auth_bff, platform_svc;
GRANT UPDATE (public_id, content_type, bytes, updated_at) ON admin.operator_avatar TO platform_svc;
GRANT UPDATE (public_id, content_type, bytes, updated_at) ON admin.operator_avatar TO svc_auth_bff;

-- admin.operator_credential  [anchor: operator_id, created_at]
REVOKE UPDATE ON admin.operator_credential FROM platform_svc;
GRANT UPDATE (password_hash, password_changed_at, force_password_change, failed_attempts, locked_until, updated_at) ON admin.operator_credential TO platform_svc;

-- admin.operator_mfa  [anchor: operator_id, created_at]
REVOKE UPDATE ON admin.operator_mfa FROM platform_svc;
GRANT UPDATE (policy, totp_secret, totp_enabled, totp_confirmed_at, webauthn_required, enrolled_at, updated_at) ON admin.operator_mfa TO platform_svc;

-- admin.operator_webauthn_credential  [anchor: id, created_at]
REVOKE UPDATE ON admin.operator_webauthn_credential FROM platform_svc;
GRANT UPDATE (operator_id, credential_id, public_key, sign_count, aaguid, transports, label, last_used_at) ON admin.operator_webauthn_credential TO platform_svc;

-- admin.operator_recovery_code  [anchor: id, created_at]
REVOKE UPDATE ON admin.operator_recovery_code FROM platform_svc;
GRANT UPDATE (operator_id, code_hash, used_at) ON admin.operator_recovery_code TO platform_svc;

-- admin.operator_verification  [anchor: id, created_at]
REVOKE UPDATE ON admin.operator_verification FROM platform_svc;
GRANT UPDATE (operator_id, target_type, target, purpose, code_hash, attempt_count, expires_at, used_at) ON admin.operator_verification TO platform_svc;

-- admin.operator_login_attempt  [anchor: id, created_at]
REVOKE UPDATE ON admin.operator_login_attempt FROM platform_svc;
GRANT UPDATE (operator_id, identifier, auth_method, result, ip_address, user_agent) ON admin.operator_login_attempt TO platform_svc;

-- admin.operator_refresh_token  [anchor: id, created_at]
REVOKE UPDATE ON admin.operator_refresh_token FROM platform_svc;
GRANT UPDATE (operator_id, session_id, client_id, token_hash, rotated_from, status, expires_at) ON admin.operator_refresh_token TO platform_svc;

-- admin.operator_role_permission  [anchor: role_id, permission_id, created_by, created_at]
REVOKE UPDATE ON admin.operator_role_permission FROM platform_svc;
GRANT UPDATE (is_system) ON admin.operator_role_permission TO platform_svc;

-- admin.settings  [anchor: id, created_by, created_at]
REVOKE UPDATE ON admin.settings FROM platform_svc;
GRANT UPDATE (config_group, config_key, value_type, config_value, is_sensitive, is_encrypted, is_readonly, validation_rule, description, updated_by, description_key, updated_at) ON admin.settings TO platform_svc;

-- admin.feature_flags  [anchor: id, created_by, created_at]
REVOKE UPDATE ON admin.feature_flags FROM platform_svc;
GRANT UPDATE (flag_key, category, environment, description, is_globally_enabled, is_archived, rollout_percentage, tenant_overrides, expires_at, updated_by, description_key, updated_at) ON admin.feature_flags TO platform_svc;

-- admin.announcements  [anchor: id, created_by, created_at]
REVOKE UPDATE ON admin.announcements FROM platform_svc;
GRANT UPDATE (announcement_type, severity, status, lang, title, content, cta_label, cta_url, target_plans, target_tenant_types, is_dismissible, publish_at, expires_at, meta, updated_at, deleted_at) ON admin.announcements TO platform_svc;

-- admin.tenant_operator_notes  [anchor: tenant_id, created_at]
REVOKE UPDATE ON admin.tenant_operator_notes FROM platform_svc;
GRANT UPDATE (body, updated_by, updated_at) ON admin.tenant_operator_notes TO platform_svc;

-- admin.operator_notices  [anchor: id, created_by, created_at]
REVOKE UPDATE ON admin.operator_notices FROM platform_svc;
GRANT UPDATE (target_planes, severity, title, body, link, source, reference_type, reference_id, published_at, expires_at, updated_at, deleted_at) ON admin.operator_notices TO platform_svc;

-- admin.operator_notice_reads  [anchor: notice_id, operator_id]
-- 只剩 read_at 可改：这张表就是「谁在什么时候读的」，两个主键列是它的身份。
REVOKE UPDATE ON admin.operator_notice_reads FROM platform_svc;
GRANT UPDATE (read_at) ON admin.operator_notice_reads TO platform_svc;

-- admin.maintenance_windows  [anchor: id, created_by, created_at]
REVOKE UPDATE ON admin.maintenance_windows FROM platform_svc;
GRANT UPDATE (severity, status, title, description, impact_description, affected_services, start_at, end_at, actual_end_at, updated_by, updated_at) ON admin.maintenance_windows TO platform_svc;

-- admin.maintenance_window_products  [anchor: window_id, product_id]
--   全部列都是复合主键：绑定关系改了就是另一条绑定（DELETE + INSERT），没有可 UPDATE 的列 → 只 REVOKE。
REVOKE UPDATE ON admin.maintenance_window_products FROM platform_svc;

-- admin.risk_records  [anchor: id, created_at]
REVOKE UPDATE ON admin.risk_records FROM platform_svc;
GRANT UPDATE (tenant_id, risk_level, risk_score, scope, reason, reviewer_id, tags, source_table, source_id, updated_at, deleted_at) ON admin.risk_records TO platform_svc;

-- admin.compliance_events  [anchor: id, created_at]
REVOKE UPDATE ON admin.compliance_events FROM platform_svc;
GRANT UPDATE (tenant_id, event_type, status, regulation_code, evidence_url, handler_id, detail, tags, updated_at, deleted_at) ON admin.compliance_events TO platform_svc;


-- sharing.grants  [anchor: id, created_at]
REVOKE UPDATE ON sharing.grants FROM platform_svc;
GRANT UPDATE (tenant_id, resource_type, resource_product_id, resource_workspace_id, resource_ref, grantee_type, grantee_workspace_id, grantee_product_id, scope, status, expires_at, created_by_type, created_by_id, revoked_at, revoked_by_type, revoked_by_id, updated_at) ON sharing.grants TO platform_svc;

-- sharing.visible_set_current  [anchor: id]
REVOKE UPDATE ON sharing.visible_set_current FROM platform_svc;
GRANT UPDATE (tenant_id, workspace_id, product_id, resource_type, resource_product_id, resource_workspace_id, resource_ref, scope, expires_at, refreshed_at) ON sharing.visible_set_current TO platform_svc;

-- sharing.visible_set_refresh  [anchor: id, created_at]
REVOKE UPDATE ON sharing.visible_set_refresh FROM platform_svc;
GRANT UPDATE (tenant_id, workspace_id, product_id, refreshed_at, updated_at) ON sharing.visible_set_refresh TO platform_svc;

-- billing.invoice_receipt_bills [anchor: receipt_id, bill_id]
REVOKE UPDATE ON billing.invoice_receipt_bills FROM platform_svc;
GRANT UPDATE (amount) ON billing.invoice_receipt_bills TO platform_svc;

-- account.lifecycle_operations [anchor: id, user_id, deletion_requested_at, created_at]
REVOKE UPDATE ON account.lifecycle_operations FROM platform_svc;
GRANT UPDATE (status,payload,attempts,next_attempt_at,last_error,updated_at) ON account.lifecycle_operations TO platform_svc;

-- ===========================================================================
-- Dedicated customer portal anchors
-- Snapshot triggers additionally reject edits to submitted data and audit facts.
-- These grants affect platform_svc only; svc_customer_portal remains read-only.
-- ===========================================================================

-- tenancy.customer_portals [anchor: id]
REVOKE UPDATE ON tenancy.customer_portals FROM platform_svc;
GRANT UPDATE (tenant_id, hostname, workspace_id, self_service, enabled, revision, draft, published_version_id, updated_at, updated_by, updated_surface) ON tenancy.customer_portals TO platform_svc;

-- tenancy.customer_portal_versions [anchor: id]
REVOKE UPDATE ON tenancy.customer_portal_versions FROM platform_svc;
GRANT UPDATE (portal_id, version, configuration, status, note, submitted_by, submitted_surface, submitted_at, review_note, reviewed_by, reviewed_at) ON tenancy.customer_portal_versions TO platform_svc;

-- tenancy.customer_portal_assets [anchor: portal_id, hash]
REVOKE UPDATE ON tenancy.customer_portal_assets FROM platform_svc;
GRANT UPDATE (mime, bytes) ON tenancy.customer_portal_assets TO platform_svc;

-- tenancy.customer_portal_events [anchor: id, created_at]
REVOKE UPDATE ON tenancy.customer_portal_events FROM platform_svc;
GRANT UPDATE (portal_id, actor_id, surface, action, version_id) ON tenancy.customer_portal_events TO platform_svc;
-- Refund allocation and compensation facts cannot be rewritten by service roles.
REVOKE UPDATE, DELETE ON billing.refund_allocations, promotion.voucher_compensations
    FROM svc_admin_bff, svc_console_bff, svc_platform_api;
REVOKE UPDATE ON billing.refund_allocations FROM platform_svc;
REVOKE UPDATE ON promotion.voucher_compensations FROM platform_svc;
REVOKE DELETE ON billing.refund_allocations, promotion.voucher_compensations FROM platform_svc;
GRANT UPDATE (status, updated_at) ON billing.refund_allocations TO platform_svc;
GRANT UPDATE (status, updated_at) ON billing.refund_allocations TO svc_admin_bff, svc_console_bff, svc_platform_api;
GRANT UPDATE (replacement_voucher_id, status, reason, updated_at) ON promotion.voucher_compensations TO platform_svc;
GRANT UPDATE (replacement_voucher_id, status, reason, updated_at) ON promotion.voucher_compensations TO svc_admin_bff, svc_console_bff, svc_platform_api;

-- Match the existing refund update whitelist; calculation snapshots are insert-only.
REVOKE UPDATE ON billing.refunds FROM svc_admin_bff, svc_console_bff, svc_platform_api;
GRANT UPDATE (tenant_id, bill_id, pay_record_id, transaction_id, order_id, refund_amount, currency, refund_reason, refund_type, audit_status, audit_remark, auditor_id, audit_at, refund_status, refund_at, transfer_channel, transfer_reference, transfer_initiated_at, transfer_initiated_by, transfer_date, transfer_attempt, payout_account_id, payout_account_label, recipient_account_name, recipient_bank_name, recipient_bank_account, created_by_type, created_by_id, updated_at) ON billing.refunds TO svc_admin_bff, svc_console_bff, svc_platform_api;

-- Wallet evidence is insert-only; role permissions match trigger protection.
REVOKE UPDATE, DELETE ON billing.wallet_accounts FROM platform_svc, svc_admin_bff, svc_console_bff, svc_platform_api;
REVOKE UPDATE ON billing.wallet_accounts FROM platform_svc;
REVOKE UPDATE, DELETE ON billing.wallet_operations FROM platform_svc, svc_admin_bff, svc_console_bff, svc_platform_api;
REVOKE UPDATE ON billing.wallet_operations FROM platform_svc;
REVOKE UPDATE, DELETE ON billing.wallet_lots FROM platform_svc, svc_admin_bff, svc_console_bff, svc_platform_api;
REVOKE UPDATE ON billing.wallet_lots FROM platform_svc;
REVOKE UPDATE, DELETE ON billing.wallet_entries FROM platform_svc, svc_admin_bff, svc_console_bff, svc_platform_api;
REVOKE UPDATE ON billing.wallet_entries FROM platform_svc;
GRANT SELECT ON billing.wallet_accounts,billing.wallet_operations,billing.wallet_lots,billing.wallet_entries TO svc_auth_bff;
-- Card source facts are immutable; only the terminal conversion can be written.
REVOKE UPDATE, DELETE ON billing.wallet_card_allocations FROM platform_svc, svc_admin_bff, svc_console_bff, svc_platform_api;
REVOKE UPDATE ON billing.wallet_card_allocations FROM platform_svc;
GRANT UPDATE (status, principal_lot_id, updated_at) ON billing.wallet_card_allocations TO platform_svc;
GRANT UPDATE (status, principal_lot_id, updated_at) ON billing.wallet_card_allocations TO svc_admin_bff, svc_console_bff, svc_platform_api;
GRANT SELECT ON billing.wallet_card_allocations TO svc_auth_bff, reporting_ro;

-- Restrict operations records after the legacy schema-wide role grants.
REVOKE ALL ON admin.product_operations,admin.product_operations_members,admin.product_operations_events,admin.product_operations_commands FROM svc_console_bff,svc_admin_bff;
REVOKE DELETE,TRUNCATE ON admin.product_operations,admin.product_operations_members FROM platform_svc,svc_auth_bff;
REVOKE UPDATE,DELETE,TRUNCATE ON admin.product_operations_events,admin.product_operations_commands FROM platform_svc,svc_auth_bff;
GRANT SELECT,INSERT,UPDATE ON admin.product_operations,admin.product_operations_members TO platform_svc,svc_auth_bff;
GRANT SELECT,INSERT ON admin.product_operations_events,admin.product_operations_commands TO platform_svc,svc_auth_bff;

-- Product operations configuration is exclusive to Opera governance.
REVOKE ALL ON metering.cost_accounts,metering.cost_subjects,metering.cost_subject_account_bindings,metering.operations_quota_settings,metering.operations_quota_versions,metering.operations_cost_events,metering.operations_cost_commands FROM PUBLIC,svc_console_bff,svc_admin_bff,svc_auth_bff,svc_platform_api;
GRANT SELECT,INSERT ON metering.cost_accounts,metering.cost_subjects,metering.cost_subject_account_bindings,metering.operations_quota_settings,metering.operations_quota_versions,metering.operations_cost_events,metering.operations_cost_commands TO platform_svc;
REVOKE UPDATE,DELETE,TRUNCATE ON metering.cost_accounts,metering.cost_subjects,metering.cost_subject_account_bindings,metering.operations_quota_settings,metering.operations_quota_versions,metering.operations_cost_events,metering.operations_cost_commands FROM platform_svc;
GRANT UPDATE(enabled,revision,updated_at) ON metering.cost_subjects TO platform_svc;
GRANT UPDATE(effective_to) ON metering.cost_subject_account_bindings TO platform_svc;
GRANT UPDATE(revision) ON metering.operations_quota_settings TO platform_svc;
GRANT UPDATE(superseded_at) ON metering.operations_quota_versions TO platform_svc;
REVOKE ALL ON metering.operations_cost_cursor_key FROM PUBLIC,reporting_ro,svc_console_bff,svc_admin_bff,svc_auth_bff,svc_platform_api;
REVOKE UPDATE,DELETE,TRUNCATE ON metering.operations_cost_cursor_key FROM platform_svc;
GRANT SELECT,INSERT ON metering.operations_cost_cursor_key TO platform_svc;

-- Profiles are explicit governance configuration, never enabled by migration.
REVOKE ALL ON admin.operations_execution_profiles,admin.operations_provider_profiles,admin.operations_task_grants,admin.operations_execution_events,admin.operations_execution_commands,metering.operations_executions FROM PUBLIC,svc_console_bff,svc_admin_bff,svc_platform_api;
REVOKE ALL ON admin.operations_execution_profiles,admin.operations_provider_profiles,admin.operations_task_grants,admin.operations_execution_events,admin.operations_execution_commands,metering.operations_executions FROM platform_svc,svc_auth_bff;
GRANT SELECT ON admin.operations_execution_profiles,admin.operations_provider_profiles TO svc_auth_bff;
GRANT SELECT,INSERT ON admin.operations_task_grants,admin.operations_execution_events,admin.operations_execution_commands,metering.operations_executions TO svc_auth_bff;
GRANT UPDATE(revoked_at,revision) ON admin.operations_task_grants TO svc_auth_bff;
GRANT SELECT,INSERT ON admin.operations_execution_profiles,admin.operations_provider_profiles TO platform_svc;
GRANT UPDATE(enabled,audiences,revision,updated_at) ON admin.operations_execution_profiles TO platform_svc;
GRANT UPDATE(enabled,revision) ON admin.operations_provider_profiles TO platform_svc;
GRANT SELECT ON admin.operations_task_grants,admin.operations_execution_events,metering.operations_executions TO platform_svc;
GRANT UPDATE(revoked_at,revision) ON admin.operations_task_grants TO platform_svc;
GRANT SELECT ON metering.cost_subjects,metering.cost_accounts,metering.cost_subject_account_bindings,metering.operations_quota_settings,metering.operations_quota_versions TO svc_auth_bff;

REVOKE ALL ON metering.operations_quota_periods,metering.operations_attempts,metering.operations_attempt_items,metering.operations_attempt_facts,metering.operations_attempt_commands,metering.operations_attempt_events,metering.operations_dispatch_outbox,metering.operations_settlements,metering.operations_cost_entries,metering.operations_cost_evidence FROM PUBLIC,svc_console_bff,svc_admin_bff,svc_auth_bff,svc_platform_api;
GRANT SELECT,INSERT ON metering.operations_quota_periods,metering.operations_attempts,metering.operations_attempt_items,metering.operations_attempt_facts,metering.operations_attempt_commands,metering.operations_attempt_events,metering.operations_dispatch_outbox,metering.operations_settlements,metering.operations_cost_entries TO svc_platform_api;
GRANT UPDATE(reserved,config_revision) ON metering.operations_quota_periods TO svc_platform_api;
GRANT UPDATE(state,revision,dispatched_at) ON metering.operations_attempts TO svc_platform_api;
GRANT SELECT ON metering.cost_subjects,metering.cost_accounts,metering.cost_subject_account_bindings,metering.operations_quota_settings,metering.operations_quota_versions,metering.operations_executions,metering.operations_cost_evidence TO svc_platform_api;
GRANT SELECT ON metering.operations_quota_periods,metering.operations_attempts,metering.operations_attempt_items,metering.operations_attempt_facts,metering.operations_attempt_events,metering.operations_settlements,metering.operations_cost_entries,metering.operations_cost_evidence TO platform_svc;
GRANT INSERT ON metering.operations_cost_evidence TO platform_svc;
REVOKE ALL ON metering.operations_attempt_rates FROM PUBLIC,svc_console_bff,svc_admin_bff,svc_auth_bff;
REVOKE UPDATE,DELETE,TRUNCATE ON metering.operations_attempt_rates FROM svc_platform_api,platform_svc;
GRANT SELECT,INSERT ON metering.operations_attempt_rates TO svc_platform_api;
GRANT SELECT ON metering.operations_attempt_rates TO platform_svc;
REVOKE ALL ON FUNCTION admin.lock_operations_execution(uuid) FROM PUBLIC,svc_auth_bff,svc_console_bff,svc_admin_bff,platform_svc;
GRANT USAGE ON SCHEMA admin TO svc_platform_api;
GRANT EXECUTE ON FUNCTION admin.lock_operations_execution(uuid) TO svc_platform_api;
-- Product self-queries are scoped by live IAM authorization in Auth.
GRANT SELECT ON metering.operations_attempts,metering.operations_attempt_items,
  metering.operations_attempt_facts,metering.operations_attempt_events,
  metering.operations_settlements,metering.operations_cost_entries,
  metering.usage_events,metering.operations_quota_periods,metering.quota_pools TO svc_auth_bff;
GRANT SELECT,INSERT ON metering.operations_cost_cursor_key TO svc_auth_bff;
GRANT SELECT,INSERT ON admin.operations_execution_commands TO platform_svc;
GRANT INSERT ON admin.operations_execution_events TO platform_svc;

REVOKE ALL ON metering.operations_evidence_reviews FROM PUBLIC,svc_console_bff,svc_admin_bff,svc_auth_bff,svc_platform_api;
REVOKE UPDATE,DELETE,TRUNCATE ON metering.operations_evidence_reviews FROM platform_svc;
GRANT SELECT,INSERT ON metering.operations_evidence_reviews TO platform_svc;

-- Override inherited/default broad grants on the new accounting tables.
REVOKE ALL ON metering.operations_quota_periods,metering.operations_attempts,metering.operations_attempt_items,metering.operations_attempt_facts,metering.operations_attempt_commands,metering.operations_attempt_events,metering.operations_dispatch_outbox,metering.operations_settlements,metering.operations_cost_entries,metering.operations_cost_evidence,metering.operations_attempt_rates FROM platform_svc;
GRANT SELECT ON metering.operations_quota_periods,metering.operations_attempts,metering.operations_attempt_items,metering.operations_attempt_facts,metering.operations_attempt_events,metering.operations_settlements,metering.operations_cost_entries,metering.operations_cost_evidence,metering.operations_attempt_rates TO platform_svc;
GRANT INSERT ON metering.operations_cost_evidence TO platform_svc;
REVOKE ALL ON metering.cost_accounts,metering.cost_subjects,metering.cost_subject_account_bindings,metering.operations_quota_settings,metering.operations_quota_versions,metering.operations_cost_events,metering.operations_cost_commands,metering.operations_cost_cursor_key,metering.operations_executions,metering.operations_quota_periods,metering.operations_attempts,metering.operations_attempt_items,metering.operations_attempt_facts,metering.operations_attempt_commands,metering.operations_attempt_events,metering.operations_dispatch_outbox,metering.operations_settlements,metering.operations_cost_entries,metering.operations_cost_evidence,metering.operations_attempt_rates,metering.operations_evidence_reviews,admin.operations_execution_commands,admin.operations_execution_events,admin.operations_execution_profiles,admin.operations_provider_profiles,admin.operations_task_grants FROM reporting_ro;

-- Inventory maintenance cannot alter identity keys or execute capability attempts.
REVOKE ALL ON admin.operations_metering_profiles FROM PUBLIC,reporting_ro,svc_console_bff,svc_admin_bff,svc_auth_bff,svc_platform_api,platform_svc;
GRANT SELECT ON admin.operations_metering_profiles TO svc_auth_bff,svc_platform_api;
GRANT SELECT,INSERT ON admin.operations_metering_profiles TO platform_svc;
GRANT UPDATE(enabled,metrics,revision,updated_at) ON admin.operations_metering_profiles TO platform_svc;
REVOKE UPDATE ON metering.usage_gauges FROM platform_svc,svc_platform_api;
GRANT SELECT,INSERT ON metering.usage_gauges TO svc_platform_api;
GRANT SELECT ON metering.usage_gauges TO svc_auth_bff;
GRANT UPDATE(value,observed_at,received_at,updated_at) ON metering.usage_gauges TO platform_svc,svc_platform_api;
GRANT SELECT(client_id,product_id,realm,client_kind,release_channel,status,token_endpoint_auth_method) ON appoidc.oidc_clients TO svc_platform_api;
GRANT EXECUTE ON FUNCTION admin.lock_inventory_reporter(text,uuid,text,uuid,bigint) TO svc_auth_bff,svc_platform_api;
GRANT EXECUTE ON FUNCTION admin.inventory_admission(uuid,text) TO platform_svc,svc_auth_bff,svc_platform_api;

-- Product-edge identities and control policy are infrastructure-only, not API writes.
REVOKE INSERT,UPDATE,DELETE ON product.edge_route_control,product.edge_route_nodes FROM platform_svc,svc_opera_bff,svc_admin_bff,svc_console_bff,svc_platform_api,svc_auth_bff;
REVOKE UPDATE ON product.edge_route_control FROM platform_svc;
REVOKE UPDATE ON product.edge_route_nodes FROM platform_svc;
GRANT UPDATE(applied_revision,applied_digest,status,error_code,heartbeat_at,probe_ok,probe_at,updated_at) ON product.edge_route_nodes TO svc_product_edge;

-- Admin records the snapshot. The worker may only advance the delivery state.
REVOKE UPDATE ON metering.operator_subscription_notices FROM platform_svc;
REVOKE DELETE ON metering.operator_subscription_notices FROM platform_svc;
REVOKE ALL ON metering.operator_subscription_notices
  FROM svc_auth_bff, svc_console_bff, svc_admin_bff, svc_platform_api;
REVOKE ALL ON SEQUENCE metering.operator_subscription_notices_position_seq
  FROM svc_auth_bff, svc_console_bff, svc_admin_bff, svc_platform_api, platform_svc;
GRANT SELECT, INSERT ON metering.operator_subscription_notices TO platform_svc;
GRANT INSERT ON metering.operator_subscription_notices TO svc_admin_bff;
GRANT SELECT ON metering.operator_subscription_notices TO svc_platform_api, reporting_ro;
GRANT UPDATE (available_at, attempt_count, outcome, completed_at) ON metering.operator_subscription_notices TO platform_svc;
GRANT UPDATE (available_at, attempt_count, outcome, completed_at) ON metering.operator_subscription_notices TO svc_platform_api;

-- Keep the cancellation inputs immutable. Only the recovery worker advances the record.
REVOKE UPDATE, DELETE ON billing.subscription_cancellation_settlements
  FROM platform_svc, svc_platform_api, svc_admin_bff, svc_console_bff;
GRANT SELECT, INSERT ON billing.subscription_cancellation_settlements
  TO platform_svc, svc_admin_bff, svc_console_bff;
REVOKE INSERT ON billing.subscription_cancellation_settlements FROM svc_platform_api;
GRANT SELECT ON billing.subscription_cancellation_settlements TO svc_platform_api, reporting_ro;
GRANT UPDATE (outcome, refund_id, failure_code, retry_at, settled_at, notification_attempted_at)
  ON billing.subscription_cancellation_settlements TO platform_svc, svc_platform_api;

-- Dedicated runtime roles carry no password or role membership. Provision credentials separately.
DO $bounded_roles$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['svc_billing_settlement', 'svc_usage_rollup']
  LOOP
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format(
        'CREATE ROLE %I LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
        role_name
      );
    END IF;
    IF EXISTS (
      SELECT FROM pg_roles
      WHERE rolname = role_name
        AND (NOT rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
    ) OR EXISTS (
      SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
      WHERE r.rolname = role_name
    ) THEN
      RAISE EXCEPTION '% must be an isolated unprivileged login role', role_name;
    END IF;
  END LOOP;
END
$bounded_roles$;

-- Independent invoice payment commands need reads to keep orders and add-ons in their own flows.
GRANT USAGE ON SCHEMA billing, metering TO svc_billing_settlement;
GRANT SELECT (id, tenant_id, bill_id, pay_status, pay_source, pay_channel, total_amount,
              paid_amount, currency, pay_order_no, operate_remark, status_msg)
  ON billing.payments TO svc_billing_settlement;
GRANT UPDATE (pay_status, paid_amount, paid_at, transaction_id, actor_type, actor_id,
              operate_remark, status_msg, closed_at, updated_at)
  ON billing.payments TO svc_billing_settlement;
GRANT SELECT (id, order_id, deleted_at, payable_amount, paid_amount, bill_status, paid_at)
  ON billing.invoices TO svc_billing_settlement;
GRANT UPDATE (paid_amount, bill_status, paid_at, updated_at)
  ON billing.invoices TO svc_billing_settlement;
GRANT SELECT (id, order_no, status) ON billing.orders TO svc_billing_settlement;
GRANT SELECT (invoice_id, order_no) ON metering.addon_purchases TO svc_billing_settlement;
GRANT SELECT (tenant_id, balance) ON billing.credits TO svc_billing_settlement;
GRANT INSERT (tenant_id, bill_id, transaction_no, trade_type, source_method, amount,
              currency, balance_before, balance_after, trade_status,
              related_no, remark, actor_type, actor_id), SELECT (id)
  ON billing.transactions TO svc_billing_settlement;

-- The job reads raw facts and writes only the derived projection.
GRANT USAGE ON SCHEMA metering TO svc_usage_rollup;
GRANT SELECT (workspace_id, product_id, metric_key, total_amount, created_at)
  ON metering.usage_events TO svc_usage_rollup;
GRANT SELECT (workspace_id, product_id, metric_key, period_hour, total_amount),
  INSERT (workspace_id, product_id, metric_key, period_hour, total_amount, created_at, updated_at),
  UPDATE (total_amount, updated_at)
  ON metering.usage_summary_hours TO svc_usage_rollup;
GRANT SELECT (workspace_id, product_id, metric_key, period_day, total_amount),
  INSERT (workspace_id, product_id, metric_key, period_day, total_amount, created_at, updated_at),
  UPDATE (total_amount, updated_at)
  ON metering.usage_summary_days TO svc_usage_rollup;
GRANT SELECT (workspace_id, product_id, metric_key, period_week, total_amount),
  INSERT (workspace_id, product_id, metric_key, period_week, total_amount, created_at, updated_at),
  UPDATE (total_amount, updated_at)
  ON metering.usage_summary_weeks TO svc_usage_rollup;
GRANT SELECT (workspace_id, product_id, metric_key, period_month, total_amount),
  INSERT (workspace_id, product_id, metric_key, period_month, total_amount, created_at, updated_at),
  UPDATE (total_amount, updated_at)
  ON metering.usage_summary_months TO svc_usage_rollup;
GRANT SELECT (workspace_id, product_id, metric_key, period_year, total_amount),
  INSERT (workspace_id, product_id, metric_key, period_year, total_amount, created_at, updated_at),
  UPDATE (total_amount, updated_at)
  ON metering.usage_summary_years TO svc_usage_rollup;

-- The worker can report only usage-rollup. It has no grants on the heartbeat table.
CREATE OR REPLACE FUNCTION metering.start_usage_rollup_run(interval_value integer)
RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $rollup$
  INSERT INTO provisioning.background_jobs (job_name, status, interval_ms, last_started_at, updated_at)
  VALUES ('usage-rollup', 'running', interval_value, clock_timestamp(), clock_timestamp())
  ON CONFLICT (job_name) DO UPDATE SET
    status = 'running',
    interval_ms = excluded.interval_ms,
    last_started_at = greatest(
      excluded.last_started_at,
      provisioning.background_jobs.last_started_at + interval '1 microsecond'
    ),
    updated_at = clock_timestamp()
  RETURNING last_started_at::text
$rollup$;

CREATE OR REPLACE FUNCTION metering.finish_usage_rollup_run(
  run_started timestamptz, duration_ms integer, processed integer, failure text
)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $rollup$
  WITH finished AS (
    UPDATE provisioning.background_jobs SET
      status = CASE WHEN failure IS NULL THEN 'success' ELSE 'failed' END,
      last_finished_at = clock_timestamp(),
      last_duration_ms = duration_ms,
      last_items_processed = CASE WHEN failure IS NULL THEN processed ELSE last_items_processed END,
      last_error = left(failure, 1024),
      run_count = run_count + (failure IS NULL)::integer,
      failure_count = failure_count + (failure IS NOT NULL)::integer,
      updated_at = clock_timestamp()
    WHERE job_name = 'usage-rollup' AND last_started_at = run_started AND status = 'running'
    RETURNING 1
  )
  SELECT EXISTS (SELECT FROM finished)
$rollup$;

REVOKE ALL ON FUNCTION metering.start_usage_rollup_run(integer),
  metering.finish_usage_rollup_run(timestamptz, integer, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION metering.start_usage_rollup_run(integer),
  metering.finish_usage_rollup_run(timestamptz, integer, integer, text) TO svc_usage_rollup;

-- Auth operations consumes the facts below through its own connection.
-- The owning Billing, Metering, and Provisioning paths retain their existing writers.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE
  billing.orders, billing.invoices, billing.invoice_items, billing.order_events,
  metering.usage_events, metering.usage_event_pools,
  metering.usage_summary_hours, metering.usage_summary_days,
  metering.usage_summary_weeks, metering.usage_summary_months,
  metering.usage_summary_years, provisioning.background_jobs
  FROM svc_auth_bff;
REVOKE UPDATE (status, closed_at, close_reason, updated_at)
  ON billing.orders FROM svc_auth_bff;
REVOKE UPDATE (bill_status, updated_at)
  ON billing.invoices FROM svc_auth_bff;
REVOKE UPDATE (deleted_at, updated_at)
  ON billing.invoice_items FROM svc_auth_bff;

-- The legacy schema grants also reach existing partitions directly.
DO $auth_operations_partitions$
DECLARE
  child regclass;
BEGIN
  FOR child IN
    SELECT relid FROM pg_partition_tree('metering.usage_events')
      WHERE level > 0
    UNION ALL
    SELECT relid FROM pg_partition_tree('metering.usage_event_pools')
      WHERE level > 0
  LOOP
    EXECUTE format(
      'REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE %s FROM svc_auth_bff', child
    );
  END LOOP;
END
$auth_operations_partitions$;

-- New metering and provisioning relations must opt in to Auth operations writes.
ALTER DEFAULT PRIVILEGES IN SCHEMA metering, provisioning
  REVOKE INSERT, UPDATE, DELETE ON TABLES FROM svc_auth_bff;
