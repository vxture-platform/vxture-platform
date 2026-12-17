-- ═══════════════════════════════════════════════════════════════════════════
-- 30_metering.sql — schema metering（订阅 / 配额 / 用量计量内核）
-- 设计权威：docs/design/data_commerce_200_metering.md（§1–§10）
-- 上级：data_platform_100_architecture.md §2.2.4 七条铁律
-- 域内 FK（含复合）内联；跨 schema FK（→tenancy / product / billing）见 90_cross_schema_fk.sql（铁律一）。
-- 跨 realm 身份引用（actor_id / created_by_id / operator_id / granted_by）一律裸 UUID，不建 FK（边界#2，铁律七）。
-- append-only（usage_events / usage_event_pools / subscription_histories）BEFORE UPDATE OR DELETE RAISE 触发器见 95_triggers.sql（禁 DO INSTEAD NOTHING RULE）。
-- 分区表（usage_events / usage_event_pools）RANGE 按月，分区键进复合 PK；预建 96 月分区 + DEFAULT 由部署编排另建。
-- 表序 = 域内依赖序：subscriptions → subscription_histories / subscription_renewals /
--   subscription_entitlement_overrides → quota_pools → quota_pool_resets →
--   usage_events → usage_event_pools → usage_idempotencies →
--   token_usage_events / token_credit_rates / token_credit_carry / token_usage_idempotencies（§6b–§8b，#547）→
--   usage_summary_hours/days/weeks/months/years → entitlement_caches。
-- ═══════════════════════════════════════════════════════════════════════════

-- ── §1 订阅（workspace 化成本中心，指向不可变 plan_version）。周期锚定 start_at（非日历）。
--   product_330（2026-09-03）：订单拆到 billing.orders；升级 / 续订由订单履约**改本行**（tier/周期/到期/实付），
--   不再新增行；一个 workspace × product 至多一条当前订阅（uidx_subscriptions_live_per_product）。
--   更新轨迹见 subscription_histories（故本表不设 updated_by）。
--   跨 schema：tenant_id→tenancy.tenants、workspace_id→tenancy.workspaces、plan_version_id→product.plan_versions、
--   payment_mandate_id→billing.payment_mandates（均见 90）。created_by_id 裸 UUID（边界#2）。
CREATE TABLE metering.subscriptions (
    id                  uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           uuid          NOT NULL,                     -- 跨 schema→tenancy.tenants（90），账单 rollup 反查 org
    workspace_id        uuid          NOT NULL,                     -- 跨 schema→tenancy.workspaces（90），真实主体
    plan_version_id     uuid          NOT NULL,                     -- 跨 schema→product.plan_versions（90），不可变版本
    subscription_kind   varchar(16)   NOT NULL,                     -- paid / trial / free
    cycle_unit          varchar(16)   NOT NULL,                     -- day/week/month/year/perpetual（替代旧 cycle_type）
    cycle_count         int           NOT NULL DEFAULT 1,           -- 周期倍数（7天=day×7、季=month×3、perpetual 无意义）
    start_at            timestamptz   NOT NULL,                     -- 周期锚点，投影为 quota_pools.period_anchor
    end_at              timestamptz,                                -- NULL = 永久 / 开放式滚动
    trial_end_at        timestamptz,                                -- kind=trial 试用到期（仅人工延期）
    had_trial_at        timestamptz,                                -- 曾试用标记（防重复领）
    status              varchar(32)   NOT NULL DEFAULT 'active',
    auto_renew          boolean       NOT NULL DEFAULT false,       -- owner 2026-09-03：默认关，客户在订单确认页显式开启（orders.auto_renew 履约时写入）
    activation_method   varchar(24)   NOT NULL DEFAULT 'online_purchase',  -- 开通方式（可追溯来源）
    next_renewal_at     timestamptz,                                -- 下次续订触发（≈ end_at 提前量）；auto_renew=false/perpetual 时 NULL
    renewal_source      varchar(16),                                -- mandate / balance / manual
    payment_mandate_id  uuid,                                       -- 跨 schema→billing.payment_mandates（90），renewal_source=mandate 时
    pay_amount          numeric(12,2),                              -- 与 plan_version.price 分离
    product_id          uuid,                                       -- 主组件产品（冗余；BEFORE INSERT/UPDATE 触发器自 plan_components 填，95；跨 schema→product.products，90）product_330
    paid_amount         numeric(12,2),                              -- 本周期实付（升级折抵输入 P_old；product_330 §4.1）
    current_order_id    uuid,                                       -- 最近一次履约本行的订单（跨 schema→billing.orders，90）product_330
    currency            varchar(16)   DEFAULT 'CNY',
    created_by_type     varchar(16)   NOT NULL,                     -- §0.1 actor：system/customer/operator
    created_by_id       uuid,                                       -- 裸值，按 type 解引用 account.users / admin.operator_accounts（边界#2）
    created_at          timestamptz   NOT NULL DEFAULT now(),
    updated_at          timestamptz   NOT NULL DEFAULT now(),
    deleted_at          timestamptz,
    CONSTRAINT chk_subscriptions_kind            CHECK (subscription_kind IN ('paid','trial','free')),
    CONSTRAINT chk_subscriptions_cycle_unit      CHECK (cycle_unit IN ('day','week','month','year','perpetual')),
    CONSTRAINT chk_subscriptions_cycle_count     CHECK (cycle_count >= 1),
    -- 值域权威 = @vxture-platform/shared catalog-domains SUBSCRIPTION_STATUSES(lint:catalog-domains 强制一致)。
    CONSTRAINT chk_subscriptions_status          CHECK (status IN ('active','expiring','trialing','overdue','suspended','expired','cancelled')),
    CONSTRAINT chk_subscriptions_activation      CHECK (activation_method IN ('online_purchase','offline_purchase','redemption','operator_grant','trial','free')),
    CONSTRAINT chk_subscriptions_renewal_source  CHECK (renewal_source IS NULL OR renewal_source IN ('mandate','balance','manual')),
    CONSTRAINT chk_subscriptions_created_by_type CHECK (created_by_type IN ('system','customer','operator')),
    -- 结构不变量（§1.1，须落 DDL CHECK）
    CONSTRAINT chk_subscriptions_perpetual_open  CHECK (cycle_unit <> 'perpetual' OR end_at IS NULL),
    CONSTRAINT chk_subscriptions_trial_no_renew  CHECK (subscription_kind <> 'trial' OR auto_renew = false)
);
CREATE INDEX idx_subscriptions_workspace_id    ON metering.subscriptions (workspace_id);
CREATE INDEX idx_subscriptions_tenant_id       ON metering.subscriptions (tenant_id);
CREATE INDEX idx_subscriptions_plan_version_id ON metering.subscriptions (plan_version_id);
CREATE INDEX idx_subscriptions_status          ON metering.subscriptions (status);
CREATE INDEX idx_subscriptions_next_renewal_at ON metering.subscriptions (next_renewal_at);  -- 续订 Job 扫描
CREATE INDEX idx_subscriptions_deleted_at      ON metering.subscriptions (deleted_at);
CREATE INDEX idx_subscriptions_product_id      ON metering.subscriptions (product_id);
-- product_330 §8 不变式 1：一个 workspace × product 至多一条"当前"订阅（同档不同档都不能并存）
-- 「占位」不等于「在服务」（2026-09-26）：`suspended` 也占着这个槽位。
--   被冻结的订阅没有权益、产品不给服务——但它**还在**，恢复后要回到原地。谓词里漏掉它，
--   客户就能在冻结期间把同一个产品再买一份（官网卡片当时还会显示「订阅」），而运营随后
--   点「恢复」会撞 23505：两条在用行同时存在，那条冻结的订阅从此恢复不了。
--   权益侧的「在用」集合（C2 / 用量 / 消费）仍不含 suspended，那是另一个问题的答案。
CREATE UNIQUE INDEX uidx_subscriptions_live_per_product ON metering.subscriptions (workspace_id, product_id)
  WHERE status IN ('active','trialing','expiring','overdue','suspended') AND deleted_at IS NULL;

-- ── §2 订阅变更审计（append-only）。触发器见 95。tenant_id 跨 schema→tenancy.tenants（90）；
--   subscription_id 域内 FK→subscriptions（内联）。actor_id 裸 UUID（边界#2）。仅 created_at（不可变）。
CREATE TABLE metering.subscription_histories (
    id                   uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id            uuid          NOT NULL,                    -- 跨 schema→tenancy.tenants（90）
    subscription_id      uuid          NOT NULL REFERENCES metering.subscriptions(id) ON DELETE CASCADE,  -- 域内 FK
    change_type          varchar(32)   NOT NULL,                   -- created/renewed/upgraded/downgraded/cancelled（开放）
    from_plan_version_id uuid,                                     -- 历史快照（product.plan_versions 不可变；快照不建 FK，§12 未列）
    to_plan_version_id   uuid,
    from_status          varchar(32),
    to_status            varchar(32),
    actor_type           varchar(16)   NOT NULL DEFAULT 'system',  -- §0.1：system/customer/operator（原 operator_type）
    actor_id             uuid,                                     -- 裸值，按 actor_type 解引用（边界#2；原 operator_id）
    remark               varchar(512),                             -- 原 operator_remark，去前缀
    client_ip            varchar(64),
    created_at           timestamptz   NOT NULL DEFAULT now(),
    renewal_request_id   uuid,
    CONSTRAINT chk_subscription_histories_actor_type CHECK (actor_type IN ('system','customer','operator')),
    CONSTRAINT chk_subscription_histories_renewal_request CHECK (renewal_request_id IS NULL OR (actor_type = 'operator' AND change_type = 'renewed' AND actor_id IS NOT NULL))
);
CREATE INDEX idx_subscription_histories_change_type ON metering.subscription_histories (change_type);
CREATE INDEX idx_subscription_histories_created_at  ON metering.subscription_histories (created_at);
CREATE INDEX idx_subscription_histories_subscription ON metering.subscription_histories (subscription_id);
CREATE INDEX idx_subscription_histories_tenant_id   ON metering.subscription_histories (tenant_id);
CREATE UNIQUE INDEX uidx_subscription_histories_renewal_request
    ON metering.subscription_histories (subscription_id, actor_id, renewal_request_id)
    WHERE renewal_request_id IS NOT NULL;

-- Operator subscription notices contain the immutable snapshot and worker state.
CREATE TABLE metering.operator_subscription_notices (
    history_id          uuid PRIMARY KEY REFERENCES metering.subscription_histories(id) ON DELETE CASCADE,
    position            bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
    subscription_id     uuid NOT NULL,
    tenant_id           uuid NOT NULL,
    action              varchar(16) NOT NULL CHECK (action IN ('renewed', 'suspended', 'resumed')),
    product_name        text NOT NULL,
    plan_name           text NOT NULL,
    end_at              timestamptz,
    created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
    available_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
    attempt_count       integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    outcome             varchar(24) NOT NULL DEFAULT 'pending' CHECK (
        outcome IN ('pending', 'delivered', 'preference_skipped', 'no_recipients')
    ),
    completed_at        timestamptz,
    CONSTRAINT chk_operator_subscription_notice_result CHECK (
        (outcome = 'pending') = (completed_at IS NULL)
    ),
    CONSTRAINT chk_operator_subscription_notice_term CHECK (action <> 'renewed' OR end_at IS NOT NULL)
);
CREATE INDEX idx_operator_subscription_notices_due
    ON metering.operator_subscription_notices (available_at, position) WHERE outcome = 'pending';
CREATE INDEX idx_operator_subscription_notices_order
    ON metering.operator_subscription_notices (subscription_id, position) WHERE outcome = 'pending';

-- ── §2.1 自动续订执行 + 催款/重试（可变工作队列，非 append-only）。成功续订同写一条 §2 history。
--   subscription_id 域内 FK→subscriptions（内联）；tenant_id 跨 schema→tenancy.tenants（90）；
--   result_transaction_id→billing.transactions、result_invoice_id→billing.invoices（均见 90）。
CREATE TABLE metering.subscription_renewals (
    id                    uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    subscription_id       uuid          NOT NULL REFERENCES metering.subscriptions(id) ON DELETE CASCADE,  -- 域内 FK
    tenant_id             uuid          NOT NULL,                  -- 跨 schema→tenancy.tenants（90）
    cycle_seq             int           NOT NULL,                  -- 第几个续订周期（幂等键之一）
    scheduled_at          timestamptz   NOT NULL,
    renewal_source        varchar(16)   NOT NULL,                  -- mandate/balance/manual（快照自订阅）
    status                varchar(16)   NOT NULL DEFAULT 'pending',
    attempt_count         int           NOT NULL DEFAULT 0,
    max_attempts          int           NOT NULL DEFAULT 4,        -- 超过转 abandoned
    next_retry_at         timestamptz,                             -- 指数退避
    dunning_stage         int,                                     -- 催款阶段（提醒/降级/停服）
    amount                numeric(12,2),                           -- 本期应扣额
    result_transaction_id uuid,                                    -- 跨 schema→billing.transactions（90）
    result_invoice_id     uuid,                                    -- 跨 schema→billing.invoices（90）
    new_period_end        timestamptz,                             -- 续订后新周期末（回写 subscriptions.end_at）
    failure_reason        varchar(256),
    created_at            timestamptz   NOT NULL DEFAULT now(),
    updated_at            timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT uq_subscription_renewals_sub_cycle   UNIQUE (subscription_id, cycle_seq),   -- 每期幂等，防重复续订
    CONSTRAINT chk_subscription_renewals_source     CHECK (renewal_source IN ('mandate','balance','manual')),
    CONSTRAINT chk_subscription_renewals_status     CHECK (status IN ('pending','processing','succeeded','failed','dunning','abandoned')),
    CONSTRAINT chk_subscription_renewals_attempt    CHECK (attempt_count >= 0)
);
CREATE INDEX idx_subscription_renewals_queue     ON metering.subscription_renewals (status, next_retry_at);  -- 队列领取
CREATE INDEX idx_subscription_renewals_tenant_id ON metering.subscription_renewals (tenant_id);

-- ── §2.2 暂停 episode（2026-09-25，owner 定「暂停是平台动作 + 客户不承担暂停期间的代价」）。
--
--   为什么是一张表而不是 subscriptions 上加两列：**原因是「一次暂停」的属性，不是订阅的
--   属性**。挂在订阅行上只存得住最近一次，同一条订阅先后因两种原因被暂停就丢了信息；而
--   「本周期累计顺延了多少天」「顺不顺延要看那一次是谁的错」都要按次聚合。
--
--   extends_term 落库而不是每次从 reason 现算：政策以后可能改（比如 owner 改主意说争议
--   审查也顺延），但**已经发生的那一次暂停不该被改写**。同 plan_versions 不可变的道理。
--
--   subscription_id 域内 FK→subscriptions（内联）；tenant_id 跨 schema→tenancy.tenants（90）；
--   actor_id 裸 UUID（边界#2，按 actor_type 解引用）。
CREATE TABLE metering.subscription_suspensions (
    id                uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    subscription_id   uuid          NOT NULL REFERENCES metering.subscriptions(id) ON DELETE CASCADE,  -- 域内 FK
    tenant_id         uuid          NOT NULL,                     -- 跨 schema→tenancy.tenants（90）
    -- 谁的错决定顺不顺延：平台自身 → 顺延；客户违规 → 不顺延；争议审查 → 按结论补。
    reason            varchar(32)   NOT NULL,
    reason_note       text,                                       -- reason='other' 时应用层要求必填
    /* 本次暂停是否顺延服务期。由 reason 派生但落库——见上方注释。 */
    extends_term      boolean       NOT NULL,
    paused_at         timestamptz   NOT NULL DEFAULT now(),
    resumed_at        timestamptz,                                -- NULL = 进行中
    /* 恢复时结算的顺延秒数；被最长暂停期截断时小于实际时长。NULL = 还没结算。 */
    granted_seconds   bigint,
    /* 预计恢复时间（选填，2026-09-26）。运营暂停时填，客户界面据此倒计时；没填就只显示
       已暂停了多久——**拿最长暂停期当倒计时终点是错的**，那是内部处置阈值，不是对客户的
       承诺。本列**可改**（不进锚点）：维护拖长了运营该能改它，一个改不了的估计比没有更糟。 */
    expected_resume_at timestamptz,
    /* 暂停前 auto_renew 的值。暂停会把它关掉（不该在冻结期间自动续上一期），恢复时要
       还原——而「还原成什么」只有暂停那一刻知道：无脑置 true 会给一条本来就关着自动
       续费的订阅悄悄打开它。NULL = 存量 episode（本列 2026-09-25 后加）→ 恢复时不动。 */
    auto_renew_before boolean,
    -- 产品级维护窗口（2026-09-27，owner 定「窗口进行中该产品所有已订阅租户给时间补偿」）：这一次
    -- 暂停是哪一个窗口批量开的。裸值→admin.maintenance_windows（跨 schema 不建 FK，边界#2）。
    -- NULL = 个例暂停（运营对单条订阅手工做的），本趟对账不碰它。platform-api 作业按它对账：
    -- 产品上的 products.maintenance_window_id 不再等于它 → 出窗口恢复；窗口顺延 → 同窗口未闭合
    -- episode 的 expected_resume_at 跟着改。可改（同 expected_resume_at，不进锚点）。
    maintenance_window_id uuid,
    actor_type        varchar(16)   NOT NULL DEFAULT 'operator',   -- §0.1：system/customer/operator
    actor_id          uuid,                                       -- 裸值（边界#2）
    client_ip         varchar(64),
    created_at        timestamptz   NOT NULL DEFAULT now(),
    updated_at        timestamptz   NOT NULL DEFAULT now(),
    -- 值域权威 = @vxture-platform/shared catalog-domains SUSPENSION_REASONS（lint:catalog-domains 强制一致）。
    --   顺不顺延由原因派生，派生表也在那里：两个消费方（写 extends_term 的 admin-bff、
    --   告诉运营「这一次算不算顺延」的 admin 界面）必须同口径。
    CONSTRAINT chk_subscription_suspensions_reason      CHECK (reason IN ('platform_ops','dispute_review','customer_violation','other')),
    CONSTRAINT chk_subscription_suspensions_actor_type
      CHECK (actor_type IN ('system','customer','operator')),
    -- 结束时刻不能早于开始时刻；顺延秒数非负。
    CONSTRAINT chk_subscription_suspensions_window
      CHECK (resumed_at IS NULL OR resumed_at >= paused_at),
    CONSTRAINT chk_subscription_suspensions_granted
      CHECK (granted_seconds IS NULL OR granted_seconds >= 0),
    -- 还没结束的那一次不可能已经结算出顺延秒数。
    CONSTRAINT chk_subscription_suspensions_settle_order
      CHECK (resumed_at IS NOT NULL OR granted_seconds IS NULL)
);
CREATE INDEX idx_subscription_suspensions_subscription ON metering.subscription_suspensions (subscription_id);
CREATE INDEX idx_subscription_suspensions_tenant_id    ON metering.subscription_suspensions (tenant_id);
-- 一条订阅同时只能有一次「进行中」的暂停。两次并存会让有效到期日算两遍。
CREATE UNIQUE INDEX uidx_subscription_suspensions_open ON metering.subscription_suspensions (subscription_id)
  WHERE resumed_at IS NULL;
-- 产品级维护窗口的对账索引（2026-09-27）：出窗口 / 顺延同步都按「未闭合 + 带窗口 id」捞，部分索引即可。
CREATE INDEX idx_subscription_suspensions_maintenance_open ON metering.subscription_suspensions (maintenance_window_id)
  WHERE resumed_at IS NULL AND maintenance_window_id IS NOT NULL;

-- ── §3 运营手工权益覆盖。subscription_id 域内 FK→subscriptions（内联）；product_id 跨 schema→product.products（90）。
--   operator_id：权益覆盖 realm 确定=operator，逻辑引用 admin.operator_accounts，裸 UUID（边界#2）。
CREATE TABLE metering.subscription_entitlement_overrides (
    id                uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    subscription_id   uuid          NOT NULL REFERENCES metering.subscriptions(id) ON DELETE CASCADE,  -- 域内 FK
    product_id        uuid          NOT NULL,                     -- 跨 schema→product.products（90）
    override_tier_code varchar(32)  NOT NULL,                     -- 可视码，非 FK 目标（铁律二）
    operator_id       uuid,                                       -- 裸值→admin.operator_accounts（边界#2，不建 FK）
    reason            text,
    expires_at        timestamptz,                                -- NULL = 长期有效
    created_at        timestamptz   NOT NULL DEFAULT now(),
    updated_at        timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT uq_subscription_entitlement_overrides UNIQUE (subscription_id, product_id)
);
CREATE INDEX idx_subscription_overrides_product ON metering.subscription_entitlement_overrides (product_id);

-- ── §4 实时余量 SoT（瀑布定序扣减，软退役不硬删）。禁裸读 quota_used（§4.1 周期感知表达式）。
--   subscription_id 域内 FK→subscriptions（内联，可空 manual_override）；
--   workspace_id 跨 schema→tenancy.workspaces、product_id→product.products（90）；granted_by 裸 UUID（边界#2）。
--   period_anchor = 订阅 start_at；周期从此点按 reset_period **整段推进**（15 号订即每月
--   15 号刷新，非月初）。这是 data_commerce_200_metering.md 的**铁律五**。
--
--   2026-09-26：此前代码并没有这么做——重置按 `date_trunc` 日历对齐，`period_anchor`
--   全仓只有写入方、没有读者。本批把它落地：算式收在 `@vxture-platform/shared` 的
--   `quota-period.utils`（`needsQuotaReset` / `anchoredPeriodStart`），**三个消费方都引
--   同一份**——consume 写路径、platform-api 读时投影、metering-read（那一处原本是 SQL 里
--   的 case 表达式，已改成查原值、由 TS 判）。
--
--   月末夹取：31 号锚定的池 2 月落当月最后一天，**3 月仍回到 31 号**——每步都从原始锚点
--   加 k 个月算，不在上次结果上再加一个月（后者会把刷新日一年往前拖三天）。
--
--   口径是 UTC，与本列 timestamptz 的存储一致；与「界面按 Asia/Shanghai 显示」
--   （PLATFORM_TIME_ZONE）是两件事：一个是周期什么时候翻篇，一个是把时刻写给人看成哪一天。
CREATE TABLE metering.quota_pools (
    id                   uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id         uuid          NOT NULL,                   -- 跨 schema→tenancy.workspaces（90）
    subscription_id      uuid          REFERENCES metering.subscriptions(id),  -- 域内 FK，可空（manual_override / WS 级池）
    product_id           uuid,                                     -- 跨 schema→product.products（90）；NULL = WS 级池（ws_base/addon_purchase，product_220 §4.4：池属 workspace 本身、全产品可烧，不参与共享策略路由）
    metric_key           varchar(64)   NOT NULL,
    quota_limit          bigint        NOT NULL,
    quota_used           bigint        NOT NULL DEFAULT 0,         -- 禁裸读（§4.1）
    priority             int           NOT NULL DEFAULT 100,       -- 投影自 plan_component.priority，同键可重复
    component_role       varchar(16)   NOT NULL DEFAULT 'primary', -- 贡献组件的角色 primary/bundled（D6，原 billing_kind）；manual_override/加油包按 primary 记
    pool_source          varchar(32)   NOT NULL DEFAULT 'subscription',  -- subscription / manual_override / ws_base（WS 默认底量,Job 物化,策略可配）/ addon_purchase（加油包/扩展包购买 grant,product_220 §4.2）
    reset_period         varchar(16)   NOT NULL DEFAULT 'none',    -- none/day/month（按订阅锚定推进，非日历）
    period_anchor        timestamptz,                              -- 周期锚点（= 订阅 start_at / manual_override effective_at）
    current_period_start timestamptz,                              -- = period_anchor + k×reset_period ≤ now()（锚定推进）
    status               varchar(32)   NOT NULL DEFAULT 'active',  -- active / retired（软退役绝不硬删）
    retired_at           timestamptz,
    granted_by           uuid,                                     -- 逻辑引用（边界#2，不建 FK）
    grant_reason         varchar(256),
    effective_at         timestamptz   NOT NULL DEFAULT now(),
    expires_at           timestamptz,
    created_at           timestamptz   NOT NULL DEFAULT now(),
    updated_at           timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT chk_quota_pools_component_role CHECK (component_role IN ('primary','bundled')),
    -- ws_base / addon_purchase = WS 级来源（2026-08-20，用量配额线）；entitlement_grant / voucher 登记预留（product_220 §4.4），落码时再入值域
    CONSTRAINT chk_quota_pools_pool_source  CHECK (pool_source IN ('subscription','manual_override','ws_base','addon_purchase')),
    CONSTRAINT chk_quota_pools_reset_period CHECK (reset_period IN ('none','day','month')),
    CONSTRAINT chk_quota_pools_status       CHECK (status IN ('active','retired')),
    -- subscription 型池必须挂 subscription_id（§4）；其余来源可空
    CONSTRAINT chk_quota_pools_source_sub    CHECK (pool_source <> 'subscription' OR subscription_id IS NOT NULL),
    -- 仅 WS 级来源允许无产品归属（NULL product_id）
    CONSTRAINT chk_quota_pools_ws_level      CHECK (product_id IS NOT NULL OR pool_source IN ('ws_base','addon_purchase')),
    -- 周期池强制非空锚点 + 当前周期起点（§4）
    CONSTRAINT chk_quota_pools_period_anchor CHECK (reset_period = 'none' OR (current_period_start IS NOT NULL AND period_anchor IS NOT NULL))
);
-- 瀑布路由 / 加锁顺序（§4）。不设"活跃池 priority 唯一"——两 plan 默认 priority=100 须共存。
CREATE INDEX idx_quota_pools_route ON metering.quota_pools (workspace_id, product_id, metric_key, priority);

-- ── §5 配额归零审计。pool_id 域内 FK→quota_pools（内联）。使 quota_used=SUM(命中池 took) 可重建，归零可审计。
CREATE TABLE metering.quota_pool_resets (
    id                uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    pool_id           uuid          NOT NULL REFERENCES metering.quota_pools(id) ON DELETE CASCADE,  -- 域内 FK
    period_start      timestamptz,
    used_before_reset bigint        NOT NULL,
    reset_at          timestamptz   NOT NULL DEFAULT now()
);
CREATE INDEX idx_quota_pool_resets_pool ON metering.quota_pool_resets (pool_id, reset_at);

-- ── §6 用量事件头（append-only，月分区）。分区键 created_at 进复合 PK。触发器见 95。
--   workspace_id 跨 schema→tenancy.workspaces、product_id→product.products（90，见 90 对分区父 ADD）。
--   idempotency_key / request_id 普通索引（全局唯一在 usage_idempotencies）。
CREATE TABLE metering.usage_events (
    id               uuid          NOT NULL DEFAULT gen_random_uuid(),
    workspace_id     uuid          NOT NULL,                       -- 跨 schema→tenancy.workspaces（90）
    product_id       uuid          NOT NULL,                       -- 跨 schema→product.products（90）
    metric_key       varchar(64)   NOT NULL,
    total_amount     bigint        NOT NULL,                       -- 实扣 = SUM(明细.took)
    requested_amount bigint,                                       -- 409 审计用，可空
    idempotency_key  varchar(128),
    request_id       varchar(128),
    end_user_id      uuid,                                         -- 终端用户归因（产品侧可选上报,2026-08-20 用量配额线）；裸 UUID→account.users（边界#2 不建 FK）；NULL = 未归集用户（容错桶,产品未上报即空缺）
    created_at       timestamptz   NOT NULL DEFAULT now(),
    PRIMARY KEY (id, created_at)                                   -- 分区键必须进 PK
) PARTITION BY RANGE (created_at);
CREATE INDEX idx_usage_events_route          ON metering.usage_events (workspace_id, product_id, metric_key);
CREATE INDEX idx_usage_events_idempotency    ON metering.usage_events (idempotency_key);
CREATE INDEX idx_usage_events_request_id     ON metering.usage_events (request_id);
CREATE INDEX idx_usage_events_end_user       ON metering.usage_events (workspace_id, end_user_id) WHERE end_user_id IS NOT NULL;  -- 商业版按成员统计（部分索引,未归集行不占）

-- ── §7 用量明细（append-only，与头同步月分区）。每命中池一行。触发器见 95。
--   复合 FK (event_id,event_created_at)→usage_events(id,created_at)、quota_pool_id→quota_pools（均域内内联，
--   池软退役不硬删故 FK 永远可解）。分区键 event_created_at 进复合 PK。
CREATE TABLE metering.usage_event_pools (
    event_id         uuid          NOT NULL,
    event_created_at timestamptz   NOT NULL,
    quota_pool_id    uuid          NOT NULL REFERENCES metering.quota_pools(id),  -- 域内 FK
    took             bigint        NOT NULL,
    PRIMARY KEY (event_id, event_created_at, quota_pool_id),
    CONSTRAINT fk_usage_event_pools_event
        FOREIGN KEY (event_id, event_created_at)
        REFERENCES metering.usage_events (id, created_at)          -- 域内复合 FK → 分区头
) PARTITION BY RANGE (event_created_at);
CREATE INDEX idx_usage_event_pools_quota_pool ON metering.usage_event_pools (quota_pool_id);

-- ── §8 幂等权威（非分区）。跨月重试不双扣；重放/并发重复键经 ON CONFLICT 返回先前结果。
--   主键 = (workspace_id, product_id, idempotency_key)（owner 2026-10-02）。**key 由产品侧自选**
--   （校验只是可打印 ASCII ≤128，`"1"` 合法），所以键里必须带归属：原来是全局单列主键，两家撞键时
--   replay 分支会不扣减就回 ok+replayed（静默漏扣）并把上一次的 per_pool 回给复用者（跨租户读）。
--   product_id 也进键：同一空间下两个产品用同一个业务键是正当的，它们是两件事、各自都该扣。
--   同一修正仓里已为 provisioning 的幂等表记过一次（data_commerce_220 §57），usage 这边补齐。
CREATE TABLE metering.usage_idempotencies (
    workspace_id     uuid          NOT NULL,                       -- 跨 schema→tenancy.workspaces（不建 FK：占位发生在校验之前）
    product_id       uuid          NOT NULL,                       -- 跨 schema→product.products（同上）
    idempotency_key  varchar(128)  NOT NULL,                       -- 产品侧自选；只在 (workspace, product) 内唯一
    event_id         uuid,
    event_created_at timestamptz,
    consumed         bigint,
    per_pool         jsonb,                                        -- 重放直接返回
    created_at       timestamptz   NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, product_id, idempotency_key)
);
CREATE INDEX idx_usage_idempotencies_key ON metering.usage_idempotencies (idempotency_key);  -- 对账时手上只有 key 的那条路

-- ── §8b 幂等权威的归档位（2026-11-30 换主键时从上表移出来的行）。
--   「占了键但解不出归属」的行：event_id 在 usage_events 里找不到对应行（事件没了或从未写成），
--   记录的用量为零（consumed/per_pool 都没回填过），但它们挡着 workspace_id 的 NOT NULL。
--   **移而不删**：删是不可逆的判断，而这里没有必须立刻判的理由；要删另起一条迁移、带着查过的结论删。
--   本表在新库上是空的（新库走 DDL+seed 不跑迁移，没有历史残留）——它必须在 DDL 里，
--   因为 30-verify 断言「活库表数 == DDL 表数」，只写在迁移里会让生产比 DDL 多一张表。
CREATE TABLE metering.usage_idempotencies_orphaned (
    idempotency_key  varchar(128) NOT NULL,
    event_id         uuid,
    event_created_at timestamptz,
    consumed         bigint,
    per_pool         jsonb,
    created_at       timestamptz,
    archived_at      timestamptz  NOT NULL DEFAULT now(),
    archived_reason  text         NOT NULL
);

-- ── §6b 原始 token 用量（append-only，月分区）—— vxture-platform#547 / atlas ADR-010 ──
--   Atlas 替各产品上报的推理用量，**按调用方产品归属**（product_id = S2S 令牌里的 act.sub，
--   不是 atlas —— L1 不在产品目录里，owner 2026-09-30）。一行 = 一次上游尝试的原始事实：
--   四维 token 互不重叠（input / output / 写缓存 / 读缓存），外加 rerank 候选数、parse 页数。
--   **原始事实与额度扣减分两层**：本表只记事实；换算成 ai.credit 后经 §11 的 consume 引擎
--   扣池、写 usage_events（单一计量入口不破）。换算规则（§6c）随时会改，原始事实都在，可重算。
--   occurred_at = 调用发生时刻（Atlas 的 started_at），不是上报时刻 —— 补报历史靠它。
--   分区键仍是 created_at（上报时刻）：补报的行落在上报那个月的分区里，按 occurred_at 查有索引。
--   跨 schema：workspace_id→tenancy.workspaces、product_id→product.products（均见 90）。
--   幂等权威在 §8b（分区表不能对不含分区键的列建 UNIQUE）。
CREATE TABLE metering.token_usage_events (
    id                 uuid          NOT NULL DEFAULT gen_random_uuid(),
    workspace_id       uuid          NOT NULL,                     -- 跨 schema→tenancy.workspaces（90）
    product_id         uuid          NOT NULL,                     -- 调用方产品；跨 schema→product.products（90）
    request_id         varchar(128)  NOT NULL,                     -- Atlas 一次逻辑请求一个；与 reqlog.request_records.request_id 同值
    attempt_index      smallint      NOT NULL DEFAULT 0,           -- 故障转移里第几次尝试；同一 request_id 的多行靠它区分
    outcome            varchar(16)   NOT NULL DEFAULT 'served',    -- served=客户拿到了结果 / failed=尝试失败（上游收了钱、客户没拿到）
    occurred_at        timestamptz   NOT NULL,                     -- 调用发生时刻，不是上报时刻
    model_code         varchar(128),
    provider_code      varchar(64),
    input_tokens       bigint        NOT NULL DEFAULT 0,           -- 未命中缓存的 input（四维互不重叠，相加即总量）
    output_tokens      bigint        NOT NULL DEFAULT 0,
    cache_write_tokens bigint        NOT NULL DEFAULT 0,
    cache_read_tokens  bigint        NOT NULL DEFAULT 0,
    reasoning_tokens   bigint,                                     -- output 的子集，只列不加；NULL=上游没拆分
    rerank_candidates  int,                                        -- rerank 按候选数计，不按 token
    parse_pages        int,                                        -- parse 按页数计
    credits_micro      bigint,                                     -- 换算结果，微 credit（1 credit = 1,000,000）；NULL=没换算
    credit_skip_reason varchar(24),                                -- 没换算的原因：pre_cutover / failed_attempt / no_rate；NULL 且 credits_micro 非空=已入扣减
    rate_id            uuid,                                       -- 用的哪条费率（§6c，域内引用不建 FK：费率行不删只关窗）
    created_at         timestamptz   NOT NULL DEFAULT now(),
    PRIMARY KEY (id, created_at),                                  -- 分区键必须进 PK
    CONSTRAINT chk_token_usage_events_outcome CHECK (outcome IN ('served','failed')),
    CONSTRAINT chk_token_usage_events_skip CHECK (credit_skip_reason IS NULL OR credit_skip_reason IN ('pre_cutover','failed_attempt','no_rate')),
    CONSTRAINT chk_token_usage_events_tokens CHECK (input_tokens >= 0 AND output_tokens >= 0 AND cache_write_tokens >= 0 AND cache_read_tokens >= 0),
    -- 二选一不能都有：换算了就没有跳过原因，跳过了就没有换算结果
    CONSTRAINT chk_token_usage_events_credit_xor CHECK ((credits_micro IS NULL) <> (credit_skip_reason IS NULL))
) PARTITION BY RANGE (created_at);
CREATE INDEX idx_token_usage_events_route    ON metering.token_usage_events (workspace_id, product_id, occurred_at);
CREATE INDEX idx_token_usage_events_request  ON metering.token_usage_events (request_id);
CREATE INDEX idx_token_usage_events_occurred ON metering.token_usage_events (occurred_at);

-- ── §6c token→credit 费率（运营可改的数据，不是代码）────────────────────────────
--   「token 换算成 credit 的规则由运营随时调整，Atlas 不做换算」（owner 2026-09-30）。
--   一行 = 一段生效窗口内、某供应商/某模型（NULL=任意）的四维单价，单位：每 1K token 多少微 credit；
--   rerank 按候选、parse 按页另给单价。选行：模型精确 > 供应商 > 默认，按 occurred_at 落在窗口内。
--   **费率行不可改**（单价列是锚点，见 column-locks.shared EXTRA_ANCHOR）：改价 = 关掉旧行的窗口
--   （effective_to）+ 插一行新的。已换算的事件记着 rate_id，事后能复算。
--   种子只有一行默认档：2K tokens = 1 credit（product_220 §4.2「换算基线 1 credit ≈ 2K tokens」），
--   四维同价 —— 缓存读写要不要折价是商业判断，不在种子里替 owner 定。
CREATE TABLE metering.token_credit_rates (
    id                         uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    provider_code              varchar(64),                        -- NULL=任意供应商
    model_code                 varchar(128),                       -- NULL=任意模型
    input_micro_per_1k         bigint        NOT NULL,
    output_micro_per_1k        bigint        NOT NULL,
    cache_write_micro_per_1k   bigint        NOT NULL,
    cache_read_micro_per_1k    bigint        NOT NULL,
    rerank_micro_per_candidate bigint        NOT NULL DEFAULT 0,
    parse_micro_per_page       bigint        NOT NULL DEFAULT 0,
    effective_from             timestamptz   NOT NULL DEFAULT now(),
    effective_to               timestamptz,                        -- NULL=仍在生效
    note                       varchar(256),
    created_by                 uuid,                               -- 裸 UUID→admin.operator_accounts（边界#2）
    created_at                 timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT chk_token_credit_rates_window CHECK (effective_to IS NULL OR effective_to > effective_from),
    CONSTRAINT chk_token_credit_rates_nonneg CHECK (input_micro_per_1k >= 0 AND output_micro_per_1k >= 0 AND cache_write_micro_per_1k >= 0 AND cache_read_micro_per_1k >= 0 AND rerank_micro_per_candidate >= 0 AND parse_micro_per_page >= 0)
);
-- 同一（供应商, 模型, 起点）只能有一行：seed 的 on conflict 靠它（NULL 用 '' 折叠，否则 NULL≠NULL 永不冲突）
CREATE UNIQUE INDEX uidx_token_credit_rates_scope_from ON metering.token_credit_rates ((coalesce(provider_code, '')), (coalesce(model_code, '')), effective_from);
CREATE INDEX idx_token_credit_rates_lookup ON metering.token_credit_rates (provider_code, model_code, effective_from);

-- ── §6d 小数 credit 的结转（owner 2026-10-03「按工作区累计小数」）────────────────
--   池里的 ai.credit 是整数，而 2K tokens = 1 credit 意味着一次 500-token 调用是 0.25 credit。
--   每个（工作空间 × 调用方产品）留一个微 credit 余额：本次换算结果加上余额，整数部分走 consume
--   扣池，小数部分留下。键带 product_id 而不只 workspace_id：usage_events 永远记录「花钱方」
--   （product_220 §4.2），A 产品攒的小数不该在 B 产品那一次被扣成整数。
--   carry_micro 恒在 [0, 1e6)：由应用在同一事务里 FOR UPDATE 推进，CHECK 兜住算错的方向。
CREATE TABLE metering.token_credit_carry (
    workspace_id uuid          NOT NULL,                           -- 跨 schema→tenancy.workspaces（90）
    product_id   uuid          NOT NULL,                           -- 跨 schema→product.products（90）
    carry_micro  bigint        NOT NULL DEFAULT 0,
    updated_at   timestamptz   NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, product_id),
    CONSTRAINT chk_token_credit_carry_range CHECK (carry_micro >= 0 AND carry_micro < 1000000)
);

-- ── §6e 积分换算配置（ADR-014）：锚价 + 目标毛利，单例一行、可调 ──────────────────
--   anchor_micro_cny_per_credit = 1 credit 值多少钱，以 micro-CNY（¥/1e6）计（¥0.20 = 200000）。
--   target_margin_bps = 目标毛利基点（0–9999，70% = 7000）。admin 换算面按
--   「每模型成本 ÷ ((1−毛利)×锚价)」逐维反推 token_credit_rates，使各模型毛利趋同（ADR-014）。
--   与 token_credit_rates 的**不可改**行相反，这张是**可调**的全局推导基准（改一行即改基准），
--   所以它的列不入 column-locks 的 EXTRA_ANCHOR。单例靠主键 + CHECK 锁成一行。
CREATE TABLE metering.credit_pricing_config (
    singleton                   boolean       NOT NULL DEFAULT true,
    anchor_micro_cny_per_credit bigint        NOT NULL,
    target_margin_bps           integer       NOT NULL,
    updated_by                  uuid,                               -- 裸值→admin.operator_accounts（谁改的）
    updated_at                  timestamptz   NOT NULL DEFAULT now(),
    PRIMARY KEY (singleton),
    CONSTRAINT chk_credit_pricing_config_singleton CHECK (singleton),
    CONSTRAINT chk_credit_pricing_config_anchor CHECK (anchor_micro_cny_per_credit > 0),
    CONSTRAINT chk_credit_pricing_config_margin CHECK (target_margin_bps >= 0 AND target_margin_bps < 10000)
);

-- ── §8b 原始 token 用量的幂等权威（非分区）────────────────────────────────────
--   键 = (workspace, 调用方产品, request_id, attempt_index)。与 §8 同一个理由：键由 Atlas 自选
--   （request_id），归属必须进键。重放回先前结果（token_event_id / credits / usage_event_id）。
--   usage_event_id 记在这里而不记在 §6b 的行上：§6b 是 append-only，而扣减是 §6b 落库**之后**
--   另一个事务做的（consume 引擎自开连接），回填只能落在可更新的这张表。
--   whole_due = 这次该扣的整数 credit；usage_event_id 仍为 NULL 而 whole_due > 0 = 扣减那一步
--   没做成（引擎不可达等），下一次同键重放会再试一次 —— 自愈，不必人工 replay。
CREATE TABLE metering.token_usage_idempotencies (
    end_user_id            uuid, -- Immutable attribution from the first report; NULL remains unknown.
    workspace_id           uuid          NOT NULL,
    product_id             uuid          NOT NULL,
    request_id             varchar(128)  NOT NULL,
    attempt_index          smallint      NOT NULL DEFAULT 0,
    token_event_id         uuid,
    token_event_created_at timestamptz,
    credits_micro          bigint,
    credit_skip_reason     varchar(24),
    whole_due              bigint        NOT NULL DEFAULT 0,       -- 这次该扣的整数 credit（结转后）
    usage_event_id         uuid,                                   -- 扣减那一行 usage_events.id；NULL 且 whole_due>0 = 待重放
    created_at             timestamptz   NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, product_id, request_id, attempt_index)
);
CREATE INDEX idx_token_usage_idempotencies_request ON metering.token_usage_idempotencies (request_id);
CREATE INDEX idx_token_usage_idempotencies_pending ON metering.token_usage_idempotencies (created_at) WHERE usage_event_id IS NULL AND whole_due > 0;

-- ── §9 多维降采样汇总（纯统计/看板，永不作计费依据）。五档：时/天/周/月/年。
--   workspace_id 跨 schema→tenancy.workspaces、product_id→product.products（均见 90）。
--   计费读 usage_events 按订阅锚定周期窗口求和，实时读 quota_pools（§4.1）——本组不承担。
CREATE TABLE metering.usage_summary_hours (
    id           uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid          NOT NULL,                           -- 跨 schema→tenancy.workspaces（90）
    product_id   uuid          NOT NULL,                           -- 跨 schema→product.products（90）
    metric_key   varchar(64)   NOT NULL,
    period_hour  timestamptz   NOT NULL,
    total_amount bigint        NOT NULL DEFAULT 0,
    created_at   timestamptz   NOT NULL DEFAULT now(),
    updated_at   timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT uq_usage_summary_hours UNIQUE (workspace_id, product_id, metric_key, period_hour)
);

CREATE TABLE metering.usage_summary_days (
    id           uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid          NOT NULL,                           -- 跨 schema→tenancy.workspaces（90）
    product_id   uuid          NOT NULL,                           -- 跨 schema→product.products（90）
    metric_key   varchar(64)   NOT NULL,
    period_day   date          NOT NULL,
    total_amount bigint        NOT NULL DEFAULT 0,
    created_at   timestamptz   NOT NULL DEFAULT now(),
    updated_at   timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT uq_usage_summary_days UNIQUE (workspace_id, product_id, metric_key, period_day)
);

CREATE TABLE metering.usage_summary_weeks (
    id           uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid          NOT NULL,                           -- 跨 schema→tenancy.workspaces（90）
    product_id   uuid          NOT NULL,                           -- 跨 schema→product.products（90）
    metric_key   varchar(64)   NOT NULL,
    period_week  date          NOT NULL,                           -- ISO 周一
    total_amount bigint        NOT NULL DEFAULT 0,
    created_at   timestamptz   NOT NULL DEFAULT now(),
    updated_at   timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT uq_usage_summary_weeks UNIQUE (workspace_id, product_id, metric_key, period_week)
);

CREATE TABLE metering.usage_summary_months (
    id           uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid          NOT NULL,                           -- 跨 schema→tenancy.workspaces（90）
    product_id   uuid          NOT NULL,                           -- 跨 schema→product.products（90）
    metric_key   varchar(64)   NOT NULL,
    period_month varchar(8)    NOT NULL,                           -- YYYYMM
    total_amount bigint        NOT NULL DEFAULT 0,
    created_at   timestamptz   NOT NULL DEFAULT now(),
    updated_at   timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT uq_usage_summary_months UNIQUE (workspace_id, product_id, metric_key, period_month)
);

CREATE TABLE metering.usage_summary_years (
    id           uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid          NOT NULL,                           -- 跨 schema→tenancy.workspaces（90）
    product_id   uuid          NOT NULL,                           -- 跨 schema→product.products（90）
    metric_key   varchar(64)   NOT NULL,
    period_year  varchar(4)    NOT NULL,                           -- YYYY
    total_amount bigint        NOT NULL DEFAULT 0,
    created_at   timestamptz   NOT NULL DEFAULT now(),
    updated_at   timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT uq_usage_summary_years UNIQUE (workspace_id, product_id, metric_key, period_year)
);

-- ── §10 权益短 TTL 缓存（非 SoT）。门控走实时 resolve，不读此表；仅供展示/调试加速。
--   workspace_id 跨 schema→tenancy.workspaces、product_id→product.products（均见 90）。
CREATE TABLE metering.entitlement_caches (
    id           uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id uuid          NOT NULL,                           -- 跨 schema→tenancy.workspaces（90）
    product_id   uuid          NOT NULL,                           -- 跨 schema→product.products（90）
    payload      jsonb         NOT NULL,
    resolved_at  timestamptz   NOT NULL DEFAULT now(),
    expires_at   timestamptz   NOT NULL,
    CONSTRAINT uq_entitlement_caches_ws_product UNIQUE (workspace_id, product_id)
);
CREATE INDEX idx_entitlement_caches_expires_at ON metering.entitlement_caches (expires_at);

-- 资源共享路由策略（D8，product_220 §4.3）：workspace 级"哪些产品参与共享某平台 metric"。
-- 一行 = 一个参与产品;空(某 workspace×metric 无行) = 全保留(安全默认,不熄火)。改的是消费
-- 路由(哪些池互相开放),不是 plan 授予额度(授予随版本锁死,§6)。仅平台 metric(platform_metrics)
-- 可入策略;产品级 metric 恒保留。租户管理员设定(配置面 API/UI 后置)。
CREATE TABLE metering.resource_sharing_policies (
    id            uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  uuid          NOT NULL,                             -- 跨 schema→tenancy.workspaces（90）
    tenant_id     uuid          NOT NULL,                             -- 跨 schema→tenancy.tenants（90）；rollup/一致性
    metric_key    varchar(64)   NOT NULL,                             -- 平台 metric（product.platform_metrics.metric_key，loose 引用）
    product_id    uuid          NOT NULL,                             -- 参与共享的产品；跨 schema→product.products（90）
    created_by_type varchar(16) NOT NULL,                            -- §0.1 actor（管理员/运营/系统预设）
    created_by_id uuid,
    created_at    timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT uq_resource_sharing_policies_row UNIQUE (workspace_id, metric_key, product_id),
    CONSTRAINT chk_resource_sharing_policies_actor CHECK (created_by_type IN ('system','customer','operator'))
);
CREATE INDEX idx_resource_sharing_policies_lookup ON metering.resource_sharing_policies (workspace_id, metric_key);

-- gauge(存量)水位表(D5,data_commerce_240)：kind='gauge' 的平台 metric(storage.bytes)
-- 按 (workspace, product, metric) 存最新绝对水位,PUT /usage/gauge 覆盖式 upsert(observed_at
-- last-write-wins)。不进 append-only 的 usage_events(gauge 不入扣减账);读侧 C2 用 Σ 水位算
-- remaining。为什么独立表而非 quota_pools.quota_used:池是每订阅一行,水位是每 (ws,product) 一个。
CREATE TABLE metering.usage_gauges (
    id            uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  uuid          NOT NULL,                             -- 跨 schema→tenancy.workspaces（90）
    product_id    uuid          NOT NULL,                             -- 跨 schema→product.products（90）
    metric_key    varchar(64)   NOT NULL,                             -- 必为 product.platform_metrics.kind='gauge'
    value         bigint        NOT NULL,                             -- 当前绝对水位;允许 0
    observed_at   timestamptz   NOT NULL,                             -- arda 侧观测时刻;LWW 排序键
    updated_at    timestamptz   NOT NULL DEFAULT now(),
    created_at    timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT uq_usage_gauges_row UNIQUE (workspace_id, product_id, metric_key),
    CONSTRAINT chk_usage_gauges_value CHECK (value >= 0)
);
CREATE INDEX idx_usage_gauges_lookup ON metering.usage_gauges (workspace_id, metric_key);

-- 加油包购买单(owner 2026-08-20 用量配额线):自助购买闭环——下单(pending_payment)→
-- 线下对公申报→运营核销→结算生成 WS 级 quota_pool grant(pool_source='addon_purchase',
-- product_id NULL,priority 200 后于订阅池烧,expires_at = 开通 + validity_days)。
-- 目录字段快照拷贝(改 product.addon_packs 不影响已售单);账单 = billing.invoices
-- bill_type='one_off'(invoice_id 跨 schema→90)。quota_pool_id 域内 FK,结算后回填。
-- 0 元不适用(目录 price>0);券/抵扣暂不进加油包流(登记)。
CREATE TABLE metering.addon_purchases (
    id                  uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           uuid          NOT NULL,                       -- 跨 schema→tenancy.tenants（90）
    workspace_id        uuid          NOT NULL,                       -- 跨 schema→tenancy.workspaces（90）
    pack_id             uuid          NOT NULL,                       -- 跨 schema→product.addon_packs（90,溯源;字段以快照为准）
    pack_code           varchar(64)   NOT NULL,                       -- 快照
    pack_name           varchar(128)  NOT NULL,                       -- 快照
    metric_key          varchar(64)   NOT NULL,                       -- 快照
    amount              bigint        NOT NULL,                       -- 快照(授予量)
    validity_days       int           NOT NULL,                       -- 快照
    price               numeric(12,2) NOT NULL,                       -- 快照(应付)
    currency            varchar(16)   NOT NULL DEFAULT 'CNY',
    order_no            varchar(128)  NOT NULL,                       -- 可视码 ORD-{YYYYMM}-{10hex}(铁律二,不作 FK)
    status              varchar(32)   NOT NULL DEFAULT 'pending_payment',
    payment_ttl_minutes int,                                          -- 付款时效(同订阅单口径:个人 30 / 组织 2880)
    invoice_id          uuid,                                         -- 跨 schema→billing.invoices（90）
    quota_pool_id       uuid          REFERENCES metering.quota_pools(id),  -- 域内 FK,结算后授予的池
    activated_at        timestamptz,
    cancelled_at        timestamptz,
    cancel_reason       varchar(256),
    created_by_type     varchar(16)   NOT NULL,                       -- §0.1 actor
    created_by_id       uuid,                                         -- 裸值(边界#2)
    created_at          timestamptz   NOT NULL DEFAULT now(),
    updated_at          timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT uq_addon_purchases_order_no UNIQUE (order_no),
    CONSTRAINT chk_addon_purchases_status CHECK (status IN ('pending_payment','completed','cancelled')),
    CONSTRAINT chk_addon_purchases_actor  CHECK (created_by_type IN ('system','customer','operator')),
    CONSTRAINT chk_addon_purchases_ttl    CHECK (payment_ttl_minutes IS NULL OR payment_ttl_minutes >= 1),
    CONSTRAINT chk_addon_purchases_amount CHECK (amount > 0),
    -- 结算完成必须已回填池与开通时刻
    CONSTRAINT chk_addon_purchases_completed CHECK (status <> 'completed' OR (quota_pool_id IS NOT NULL AND activated_at IS NOT NULL))
);
CREATE INDEX idx_addon_purchases_workspace ON metering.addon_purchases (workspace_id, status);
CREATE INDEX idx_addon_purchases_tenant    ON metering.addon_purchases (tenant_id);
CREATE INDEX idx_addon_purchases_status    ON metering.addon_purchases (status, created_at);
CREATE INDEX idx_addon_purchases_pack      ON metering.addon_purchases (pack_id);
CREATE INDEX idx_addon_purchases_invoice   ON metering.addon_purchases (invoice_id);
CREATE INDEX idx_addon_purchases_pool      ON metering.addon_purchases (quota_pool_id);

-- ── §11 产品席位占用（2026-09-27，owner 四条裁定之①「要明细表，每个产品清楚谁在当前使用」）。
--   设计权威：data_commerce_250_member-cap-and-seats.md §2/§3。
--
--   席位 = 某个**产品**在某个工作区里，允许哪些自然人使用。数量上限是目录侧的
--   `seat.max`（`product_metrics`/`plan_components.quota`，`merge_strategy='max'`），
--   本表是**占用明细**——上限有了地方存，占用此前全库无处可查：`usage_events.end_user_id`
--   回答的是「谁用过」（事后日志），不是「谁被授权」。
--
--   为什么同时挂 subscription_id 与 (workspace_id, product_id)：与 quota_pools 同形。
--   席位是订阅权益的一部分，所以要知道是哪条订阅授予的（退订即释放，见 95 的
--   trg_subscriptions_revoke_seats_on_cancel）；而**套餐可以捆多个产品**，
--   `subscriptions.product_id` 只是主组件，所以被授权的那个产品必须自己一列。
--   升级不动本表：product_330「升级/续订改本行、不新增行」⇒ subscription_id 稳定。
--
--   软撤销（revoked_at）而非硬删：回收要留痕，否则查不出谁占过。
--   **一个已知缺口**：下方 90 那条指向 workspace_memberships 的级联外键是**硬删**——
--   成员被移出工作区时，他的席位行连同痕迹一起消失。两者取舍是有意的：
--   「人走席位不自动释放」是席位模型最容易漏、后果最直接的一条（席位被占满、
--   新人加不进来），由库兜住比留痕重要；而那种情况下「谁用过」仍可查 usage_events。
--
--   跨 schema：(workspace_id, user_id) 复合→tenancy.workspace_memberships（90，CASCADE）、
--   product_id→product.products（90）。granted_by / revoked_by 裸 UUID（边界#2）。
--   不设 created_at/updated_at：一行席位一生只有两个事件（授予、撤销），已各有各的时刻列，
--   再加两列只是它们的副本（同 quota_pool_resets / usage_event_pools 的做法）。
CREATE TABLE metering.product_seats (
    id              uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id    uuid         NOT NULL,                     -- 复合跨 schema→tenancy.workspace_memberships(workspace_id,user_id)（90，CASCADE）
    user_id         uuid         NOT NULL,                     -- 同上复合；占席位者必须先是本工作区成员
    product_id      uuid         NOT NULL,                     -- 跨 schema→product.products（90），被授权的产品（可为捆绑组件）
    subscription_id uuid         NOT NULL REFERENCES metering.subscriptions(id),  -- 域内 FK：授予这个席位的订阅
    granted_by      uuid,                                      -- 裸值（边界#2）；NULL = 系统随订阅开通自动授予
    granted_at      timestamptz  NOT NULL DEFAULT now(),
    revoked_at      timestamptz,                               -- 软撤销；NULL = 当前占用中
    revoked_by      uuid,                                      -- 裸值（边界#2）；NULL = 系统撤销（退订/降档）
    -- 没撤销就不该有撤销人：否则「谁回收的」这一列会在还占着的行上给出答案
    CONSTRAINT chk_product_seats_revoked_by CHECK (revoked_at IS NOT NULL OR revoked_by IS NULL)
);
-- 占用数 = 该 (workspace_id, product_id) 下 revoked_at IS NULL 的行数。部分唯一 ⇒
-- 同一人在同一产品上不能重复占位，但撤销后可以再次授予（历史行不挡）。
CREATE UNIQUE INDEX uidx_product_seats_live ON metering.product_seats (workspace_id, product_id, user_id) WHERE revoked_at IS NULL;
CREATE INDEX idx_product_seats_member       ON metering.product_seats (workspace_id, user_id);   -- 复合 FK 支撑（级联删要走它）+「这个人占了哪些产品」
CREATE INDEX idx_product_seats_subscription ON metering.product_seats (subscription_id);
CREATE INDEX idx_product_seats_product      ON metering.product_seats (product_id);              -- FK 支撑

-- Raw capability facts are neither priced usage nor a copy of caller audit data.
CREATE TABLE metering.capability_usage_events (
    id uuid PRIMARY KEY,
    reported_by text NOT NULL CHECK (reported_by = 'runos'),
    source_event_id uuid NOT NULL,
    workspace_id uuid NOT NULL,
    product_id uuid NOT NULL,
    call_id text NOT NULL,
    capability_id text NOT NULL,
    metric_key text NOT NULL,
    amount bigint NOT NULL CHECK (amount >= 0),
    unit text NOT NULL,
    occurred_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_capability_usage_source UNIQUE (reported_by, source_event_id),
    CONSTRAINT chk_capability_usage_measure CHECK (
      (metric_key = 'runos.call' AND unit = 'call' AND amount = 1) OR
      (metric_key = 'runos.sandbox_mb_ms' AND unit = 'mb_ms'))
);
CREATE INDEX idx_capability_usage_workspace ON metering.capability_usage_events (workspace_id, occurred_at);
CREATE INDEX idx_capability_usage_product ON metering.capability_usage_events (product_id, occurred_at);

-- ── FK 支撑索引(2026-08-19 全库体检 P2 补齐;audit 类 created_by/updated_by 引用有意不建,父行不删)──
CREATE INDEX idx_subscriptions_payment_mandate     ON metering.subscriptions (payment_mandate_id);
CREATE INDEX idx_quota_pools_subscription          ON metering.quota_pools (subscription_id);
CREATE INDEX idx_quota_pools_product               ON metering.quota_pools (product_id);
CREATE INDEX idx_entitlement_caches_product        ON metering.entitlement_caches (product_id);
CREATE INDEX idx_resource_sharing_policies_tenant  ON metering.resource_sharing_policies (tenant_id);
CREATE INDEX idx_resource_sharing_policies_product ON metering.resource_sharing_policies (product_id);
CREATE INDEX idx_subscription_renewals_txn         ON metering.subscription_renewals (result_transaction_id);
CREATE INDEX idx_subscription_renewals_invoice     ON metering.subscription_renewals (result_invoice_id);
CREATE INDEX idx_usage_events_product              ON metering.usage_events (product_id);
CREATE INDEX idx_usage_gauges_product              ON metering.usage_gauges (product_id);
CREATE INDEX idx_usage_summary_days_product        ON metering.usage_summary_days (product_id);
CREATE INDEX idx_usage_summary_hours_product       ON metering.usage_summary_hours (product_id);
CREATE INDEX idx_usage_summary_weeks_product       ON metering.usage_summary_weeks (product_id);
CREATE INDEX idx_usage_summary_months_product      ON metering.usage_summary_months (product_id);
CREATE INDEX idx_usage_summary_years_product       ON metering.usage_summary_years (product_id);

-- Product operations cost configuration (P2).
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Configuration tables also form the clean baseline extension in 50_metering.sql.
CREATE TABLE IF NOT EXISTS metering.cost_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_type varchar(16) NOT NULL CHECK (account_type IN ('platform','partner')),
  display_name varchar(128) NOT NULL CHECK (length(trim(display_name)) > 0),
  external_reference varchar(128),
  enabled boolean NOT NULL DEFAULT true,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cost_account_external ON metering.cost_accounts(account_type,external_reference) WHERE external_reference IS NOT NULL;
CREATE TABLE IF NOT EXISTS metering.cost_subjects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind varchar(32) NOT NULL,
  workspace_id uuid,
  product_id uuid,
  environment varchar(16),
  enabled boolean NOT NULL DEFAULT false,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_cost_subject_variant CHECK (
    (kind='workspace' AND workspace_id IS NOT NULL AND product_id IS NULL AND environment IS NULL)
    OR (kind='product_operations' AND workspace_id IS NULL AND product_id IS NOT NULL AND environment IS NOT NULL AND environment IN ('stable','beta'))
  ),
  UNIQUE(product_id,environment), UNIQUE(workspace_id)
);
CREATE TABLE IF NOT EXISTS metering.cost_subject_account_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES metering.cost_subjects(id),
  account_id uuid NOT NULL REFERENCES metering.cost_accounts(id),
  effective_from timestamptz NOT NULL,
  effective_to timestamptz,
  actor_id uuid NOT NULL,
  reason varchar(500) NOT NULL,
  CHECK (effective_to IS NULL OR effective_to > effective_from),
  EXCLUDE USING gist(subject_id WITH =, tstzrange(effective_from,effective_to,'[)') WITH &&)
);
CREATE TABLE IF NOT EXISTS metering.operations_quota_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES metering.cost_subjects(id),
  metric_key varchar(64) NOT NULL,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  UNIQUE(subject_id,metric_key)
);
CREATE TABLE IF NOT EXISTS metering.operations_quota_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  setting_id uuid NOT NULL REFERENCES metering.operations_quota_settings(id),
  revision bigint NOT NULL CHECK (revision > 0),
  quota_limit bigint NOT NULL CHECK (quota_limit >= 0),
  amount_scale smallint NOT NULL CHECK (amount_scale IN (0,6)),
  reset_period varchar(16) NOT NULL CHECK (reset_period IN ('none','day','month')),
  effective_from timestamptz NOT NULL,
  superseded_at timestamptz,
  actor_id uuid NOT NULL,
  reason varchar(500) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(setting_id,revision)
);
CREATE TABLE IF NOT EXISTS metering.operations_cost_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource varchar(256) NOT NULL,
  revision bigint NOT NULL,
  actor_id uuid NOT NULL,
  reason varchar(500) NOT NULL,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(resource,revision)
);
CREATE TABLE IF NOT EXISTS metering.operations_cost_commands (
  actor_id uuid NOT NULL,
  resource varchar(256) NOT NULL,
  idempotency_key varchar(128) NOT NULL,
  request_hash varchar(64) NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(actor_id,resource,idempotency_key)
);

-- Existing tenant rows retain their original routing and integer scaling.
ALTER TABLE metering.quota_pools ADD COLUMN IF NOT EXISTS cost_subject_id uuid REFERENCES metering.cost_subjects(id);
ALTER TABLE metering.quota_pools ADD COLUMN IF NOT EXISTS amount_scale smallint NOT NULL DEFAULT 0;
ALTER TABLE metering.quota_pools ALTER COLUMN workspace_id DROP NOT NULL;
ALTER TABLE metering.quota_pools DROP CONSTRAINT IF EXISTS chk_quota_pools_pool_source;
ALTER TABLE metering.quota_pools ADD CONSTRAINT chk_quota_pools_pool_source CHECK(pool_source IN ('subscription','manual_override','ws_base','addon_purchase','operations_config')) NOT VALID;
DO $$ BEGIN
  ALTER TABLE metering.quota_pools ADD CONSTRAINT chk_quota_pools_cost_subject CHECK (
    (pool_source='operations_config' AND cost_subject_id IS NOT NULL AND workspace_id IS NULL AND subscription_id IS NULL AND product_id IS NOT NULL AND amount_scale IN (0,6) AND quota_limit >= 0)
    OR (pool_source<>'operations_config' AND workspace_id IS NOT NULL AND cost_subject_id IS NULL AND amount_scale=0)
  ) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;


-- Shared cursor authentication survives process restarts and multiple replicas.
CREATE TABLE IF NOT EXISTS metering.operations_cost_cursor_key (
  id smallint PRIMARY KEY CHECK(id=1),
  secret varchar(64) NOT NULL CHECK(secret ~ '^[0-9a-f]{64}$')
);

-- Keep operations pools pinned to the same product as their independent subject.
CREATE UNIQUE INDEX IF NOT EXISTS uq_cost_subject_id_product ON metering.cost_subjects(id,product_id);
DO $$ BEGIN
  ALTER TABLE metering.quota_pools ADD CONSTRAINT fk_quota_pool_cost_product
    FOREIGN KEY(cost_subject_id,product_id) REFERENCES metering.cost_subjects(id,product_id) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Configuration history can only be closed prospectively, never rewritten.
CREATE OR REPLACE FUNCTION metering.guard_operations_cost_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'operations cost history is immutable' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME='cost_subject_account_bindings' THEN
    IF (to_jsonb(NEW)-'effective_to') IS DISTINCT FROM (to_jsonb(OLD)-'effective_to')
      OR OLD.effective_to IS NOT NULL OR NEW.effective_to IS NULL
      OR NEW.effective_to < transaction_timestamp() OR NEW.effective_to <= OLD.effective_from
    THEN RAISE EXCEPTION 'historical responsibility cannot be rewritten' USING ERRCODE='23514'; END IF;
  ELSIF TG_TABLE_NAME='operations_quota_versions' THEN
    IF (to_jsonb(NEW)-'superseded_at') IS DISTINCT FROM (to_jsonb(OLD)-'superseded_at')
      OR OLD.superseded_at IS NOT NULL OR NEW.superseded_at IS NULL
      OR OLD.effective_from <= transaction_timestamp() OR NEW.superseded_at < transaction_timestamp()
    THEN RAISE EXCEPTION 'historical quota cannot be rewritten' USING ERRCODE='23514'; END IF;
  ELSE RAISE EXCEPTION 'operations cost record is append-only' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
DO $$ DECLARE tab text; BEGIN
  FOREACH tab IN ARRAY ARRAY['cost_subject_account_bindings','operations_quota_versions','operations_cost_events','operations_cost_commands'] LOOP
    IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid=('metering.'||tab)::regclass AND tgname='trg_operations_cost_history') THEN
      EXECUTE format('CREATE TRIGGER trg_operations_cost_history BEFORE UPDATE OR DELETE ON metering.%I FOR EACH ROW EXECUTE FUNCTION metering.guard_operations_cost_history()',tab);
    END IF;
  END LOOP;
END $$;
