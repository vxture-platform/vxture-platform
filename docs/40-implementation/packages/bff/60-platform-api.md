# @vxture/bff-platform-api

> 架构层参考：[`docs/30-design/architecture/05-bff-layer.md`](../../../30-design/architecture/05-bff-layer.md)

---

## 包信息

| 项     | 值                         |
| ------ | -------------------------- |
| 包名   | `@vxture/bff-platform-api` |
| 路径   | `bff/platform-api/`        |
| @layer | `Application`              |
| 框架   | NestJS                     |

| 服务对象 | 产品侧 S2S（arda 为首个消费方），非浏览器 |

## 职责

产品侧 C2／C3 的平台应用入口。Platform API 装配订阅权益、共享、计量和开通用例，领域服务负责各自的业务事实和数据库写入。

- **权益与共享**。`PlatformEntitlementsService` 组合订阅域的工作区权益读模型及 Platform API 响应。可见集由 Sharing 计算。 [权益视图](../../../../bff/platform-api/src/platform/entitlement-view.ts) · [订阅域](../services/70-subscription.md) · [共享域](../services/95-sharing.md)
- **计量与投递**。C3 路由提交原始用量和扣减，收款、扣减和原始用量事实与汇总投影各自有独立职责。派发及撤销补扫由 API 调度，领域操作由 Provisioning 和 Sharing 实现。 [计量设计](../../../30-design/data_commerce_200_metering.md) · [开通投递](../services/90-provisioning.md)
- **五级汇总**。`USAGE_ROLLUP_SCHEDULER=worker` 时 API 不注册该定时器，Compose 用同一 API 镜像启动独立进程，由专用连接写汇总。小时、日、周、月、年由同一个 PostgreSQL 事务重算。事务锁串行化汇总，两个受限函数记录当前运行的心跳，Opera 只读观察。`api` 是原调度模式，也用于回退。订单巡检、开通投递和作业告警仍在 API 进程。 [独立入口](../../../../bff/platform-api/src/jobs/usage-rollup.worker.ts) · [部署与回退](../../../50-deployment/09-deployment-scripts.md#五级用量汇总独立运行)
- **接入拓扑**。产品流量按现有内网代理进入 API，相关路由和监听约束见 [Nginx 配置](../../../../deploy/nginx/sites-enabled/platform-internal.conf)。浏览器请求通过对应 Portal BFF。

## 鉴权

### Runos 原始能力用量实现

`CapabilityUsageService` 通过现有 `COMMERCE_PG_POOL` 将原始事实写入独立的
`metering.capability_usage_events`，不调用现有扣减引擎。结构来自
`deploy/database/ddl/50_metering.sql` 及增量
`2026-12-06-capability-usage-facts.sql`；上线须先应用增量，不重建数据库。
跨仓接口以《产品接入通则》及《产品接入范本》原件为准。

入口沿用 `POST /usage/consume`，Runos delegated 服务票仅可访问原始能力用量
分支，其余形状和路由拒绝；Atlas 的现有路径保持。产品和工作区由接收方查库
确认，源事件键全局唯一；并发重放返回同一持久化回执，归属或事实变化返回冲突。
已接收事实在产品软删除后仍可重放原回执，新事实拒绝该产品。

账本由数据库触发器禁止改写，回执仅在事务提交后返回。`settlement=not_configured`
表示尚未配置商业结算，不代表额度或费用已扣减；不创建价格、客户商品或额度池。
没有用户原始 ID、假名、令牌或调用载荷。上线顺序为平台加表及接收端 → Runos
增量捕获 → 开启推送；回滚保留两端事实和待投递事件。

真实签名 HTTP 与 PostgreSQL 回归位于 `capability-usage.http.spec.ts`，CI 使用专用
`platform_usage_test` 库自动执行；最小父表夹具只模拟查询所需列，不等同全平台
数据库启动验收。生产验收待完成。

### 既有凭据与 Atlas 路径

三个业务端点统一走 `PlatformAuthGuard` 双凭证（迁移期并行，任一满足）：

1. **旧共享凭据**：`x-vxture-internal-auth` 使用 `AUTH_INTERNAL_TOKEN`，保留五类兼容路由。Auth BFF 的 `/internal/*` 管理面使用独立的 `IDP_INTERNAL_TOKEN`，由现有鉴权守卫校验。
2. **S2S bearer**（product_210 T1/T2）：`Authorization: Bearer <token>`，`aud=vxture`、`act.sub`=调用方产品码；经 `S2sTokenVerifier` 以 IdP JWKS（`${AUTH_BFF_URL}/oidc/jwks`，kid 缓存）验签——**签名私钥不出 auth-bff**（D13 凭证分权）。同一张 `aud=vxture` 票还有一种**代上报形态**（2026-10-04 决策 3 PR C）：`act.sub="atlas"`（L1 上报者，不是产品码）、`delegated:true`、**无 `workspace_id`**；guard 把 `delegated` 原样搬进 `s2sCaller`，`scopeToS2sCaller` 的第四个档位决定每个调用点收不收——只有 `GET /platform/entitlements` 与 `POST /usage/consume`（token 形态）是 `attribute-declared`（自报产品 = 归属产品、自报 workspace 照用），其余 403 `s2s_delegated_path_not_allowed`；登记在 `scripts/guardrails/s2s-legacy-scope.snapshot.json` 的 `delegatedAttributing`，只许减少。

口令比较用 `@vxture/core-auth` 的 `sharedSecretMatches`（与 auth-bff 的 `InternalAuthGuard` 同一个实现：fail-closed、字节长度、`timingSafeEqual`；guard 类仍分开）。

**E6 指标：谁还在走旧凭据（2026-10-04）**。四个 router 在 `scopeToS2sCaller` 之后、`s2sCaller` 为空（= 旧头进来）时调 `LegacyAuthUsageService.record({ route, productCode })`（`src/platform/legacy-auth-usage.service.ts`）：进程内 Map 聚合、每 60s 一次 HINCRBY 到 Redis hash `<REDIS_KEY_PREFIX>integration:legacy-auth:<YYYY-MM>`（UTC 月），field `<route>|<product>`，route ∈ `entitlements` / `usage.consume` / `usage.gauge` / `sharing.visible-set` / `provisioning.ack`，product = 请求自报的产品码（旧头没有身份，归因同 C2 信号），键 TTL 90 天；每 (route, product) 每小时至多一行日志 `legacy internal-auth: route=… product=… n=…`。永不改响应、永不抛；Redis 坏了一个 streak 一条 warn。Opera BFF 的 `GET /api/products/:id/integration-signals` 返回当月路由计数和统计状态，门户分别展示汇总缺失、汇总内无该产品记录及已有计数。有界、对**整个月**成立（2026-10-04 评审修正：第一版的上限判据是 pending Map 的 size，而它每分钟清一次，等于只对一个 60s 批次成立）：形状不对的产品码（`src/platform/product-code.ts` 的 `isProductCode`，与 entitlements / usage / sharing 同一条正则；`provisioning/ack` 的 `product` 也过它，不过 → 400 `invalid_product`）归 `<route>|__other__`；每月至多 512 个带名 field，判据是不随 flush 清空的本月 `seen` 集合，第 513 个新名字起归 `<route>|__other__`，本月已有名字的 field 继续按名计，首次溢出 warn 一行/月。`__other__` 在 opera-bff 里不归任何产品、产品页看不见——溢出的那个月，产品页上的 0 要先对照 platform-api 日志里有没有 `product=__other__`。进程退出：`main.ts` 开了 `app.enableShutdownHooks()`（整仓唯一一处），SIGTERM → `onModuleDestroy` 停表、写最后一批并等它落地（≤ 2s）再断开；容器里 node 是 PID 1、没有 init，**没有 handler 的 SIGTERM 会被内核直接忽略**（本机 docker 实测：旧 bundle 收到 SIGTERM 30s 不退、hash 为空；新 bundle 写回 `provisioning.ack|karda 1`、TTL 90 天、进程自然退出），所以此前每次 recreate 都是等 `stop_grace_period` 后被 SIGKILL、整批丢掉。看不见：`intent=reserve` 走旧头被 `deny` 的调用（在发射点之前 403）；等不到 2s 的 Redis；SIGKILL。

兼容退役按路由对账。旧凭据计数取自兼容鉴权后的记录点，可能包括业务拒绝，Redis 写入失败也会导致缺项。当前的 C2 信号区分产品直连与 Atlas 代读。普通用量、水位与无序号 ACK 等存储记录需要配合已部署调用方和实际请求回执核对。无序号 ACK 属于旧回执格式，Bearer 调用同样可以使用这一格式。共享可见集退役前需要资产提供方的读取及撤销结果。客户门户使用独立的登录客户端与发布链。

## 接口契约

《产品接入通则》和《产品接入范本》分别维护平台与产品侧的 C2／C3 现行要求。 [产品接入通则](https://vxturestudio.feishu.cn/wiki/BLiew6NUnix96zkmJrTcmUJ3nab) · [产品接入范本](https://vxturestudio.feishu.cn/wiki/VRi0wAooni0Kjnkj4PrcnHqNnlc)

### C2 成功调用的来源

`GET /platform/entitlements` 成功后，`IntegrationSignalService` 继续写入原有按产品汇总的 Redis 键 `integration:c2:<product>`，供接入检查和工作区关联使用。产品直连 Bearer 和 Atlas 委托代读另各写一个 30 天过期的键，分别为 `integration:c2:direct:<product>` 与 `integration:c2:atlas:<product>`。每个来源在单实例内最多每分钟采样一次，保存时间、工作区、请求号和已验证的来源。旧共享凭据仍计入原月度观察和汇总记录。权益读取失败时不写成功信号。Redis 写入异步且失败隔离，权益响应由原有读路径决定。 [写入器](../../../../bff/platform-api/src/platform/integration-signal.service.ts)

仓内[产品接入架构](../../../30-design/product_200_integration.md)说明三通道分工。[Arda 原交接资料](../../../20-specs/210-arda/30-arda_200_interface.md)记录当时的产品接入背景。

## 运行环境

- env：`/srv/vxture/runtime/.env.platform-api`（example 登记 + 39-audit-env 规则）；共享五键经 `secrets/platform.env`；DB 走 `platform_svc`（platform-app.env 覆盖层，TD-018 模式）；
- `ARDA_PROVISION_WEBHOOK_SECRET` 随派发作业自 .env.admin-bff 迁入本 env（placeholder-optional，不阻塞部署）；
- 作业节奏：`PROVISION_DISPATCH_INTERVAL_MS`（默认 10s）/ `SHARING_EXPIRY_SWEEP_INTERVAL_MS` / `TRIAL_EXPIRY_SWEEP_INTERVAL_MS` / `ORDER_PAYMENT_SWEEP_INTERVAL_MS` / `SUBSCRIPTION_RENEWAL_SWEEP_INTERVAL_MS`（默认 60s）；
- 公告推送（P2-h，`AnnouncementBroadcastJob`）：`ANNOUNCEMENT_BROADCAST_INTERVAL_MS`（默认 60s）；published 且到点的公告圈租户发站内（+ 按偏好邮件），`meta.broadcast_at` 打标。
- 续费引擎（product_330 P2-c，`SubscriptionRenewalJob`）：`SUBSCRIPTION_RENEW_LEAD_DAYS`（默认 3，到期前多少天开续订单；owner 2026-09-03 由 7 改 3）/ `SUBSCRIPTION_RENEW_GRACE_DAYS`（默认 3，续订单付款宽限）。
- 运营待办告警（#231，`OpsTodoAlertJob`，owner 2026-09-08 定档）：`OPS_TODO_ALERT_INTERVAL_MS`（默认 5min）/ `OPS_TODO_ALERT_MIN_AGE_MINUTES`（默认 15）/ `ADMIN_BASE_URL`（邮件深链，未配则不带链接）。**只发邮件**，收件人 = `admin.operator_account` 里 `status=active` 且 `email_verified` 的账号；每单 4h 静默窗口（投递失败退避 15min），窗口与去重依据都落在 `support.notification_logs`。告警两类订单态（`pending_verify` / `paid`）+ 自愈放弃一条；「部分收款尾款挂账」不告警（在等客户，不在等运营）。站内暂不可用——`support.inbox_messages` 是租户表，运营不是租户。**有待办却一个可达运营账号都没有时本轮记作业失败**（在 opera「任务调度」里显红），因为那正是「通知发不出去且没人知道」的状态。 2026-09-28 起待办不再由本作业自己扫订单：读 `@vxture/service-ops-todos`（与 admin 待办页同一份算法）。**邮件九类**（ALERT_KINDS：confirm_payment / reprovision / refund_audit / refund_execute / refund_processing_stuck / refund_failed / addon_pending_confirm / ticket_sla / maintenance_overdue），停留超过 min age 才发；升档（等待越过本类阈值）的待办另写一条 critical 运营通告，去重键 `{待办 id}:{级数}`，每跨一个阈值倍数一条。**2026-10-04（owner 裁定 3「通告尽量覆盖全」）**：十类有升档阈值，有阈值而邮件半未裁定的类别走 **NOTICE_ONLY_KINDS**（今天只有 verification）——另起一拼 `list`（两拼各 limit 50，避免 amber 行被 rose 挤没），只写通告不发邮件；两拼各自包在 try 里、拼内逐行再包一层（与 `OperatorSignalSweepJob` 同形）：一拼 / 一行坏了另一拼照跑，跑完把失败合成一条抛、心跳记失败；`verification` 那一段 SQL 已从 tenant_base 拆出，只碰 tenancy.\* 与 `kyc.tenant_verifications`（97 已授），**零授权变更**。阈值 env（十二个，页面读 admin-bff 的、本作业读 platform-api 的，两份 example 由 `check-ops-threshold-env-parity` 守逐行相等）：`OPS_ESCALATE_CONFIRM_PAYMENT_HOURS`（4）/ `OPS_ESCALATE_REFUND_AUDIT_HOURS`（24）/ `OPS_ESCALATE_REPROVISION_MINUTES`（30）/ `OPS_ESCALATE_VERIFICATION_DAYS`（3）/ `OPS_ESCALATE_REFUND_EXECUTE_HOURS`（24）/ `OPS_ESCALATE_REFUND_PROCESSING_HOURS`（24，从「成为卡住」即 updated_at + `OPS_REFUND_STUCK_HOURS` 起算）/ `OPS_ESCALATE_REFUND_FAILED_HOURS`（4）/ `OPS_ESCALATE_ADDON_CONFIRM_HOURS`（4，从申报腿起算，未申报不升档）/ `OPS_ESCALATE_TICKET_SLA_HOURS`（4，从首响破约时刻起算）/ `OPS_ESCALATE_MAINTENANCE_OVERDUE_MINUTES`（30）；成熟阈值 `OPS_ORDER_AGING_HOURS`（24）/ `OPS_REFUND_STUCK_HOURS`（4）。六个新默认值是设计提议，owner 可调。每个阈值在自己的单位里最大 20000（`MAX_OPS_TODO_THRESHOLD`，超过按 20000 算，不回兜底）：tail 里阈值按 `$n::int * 86400` 在 int4 里乘成秒，再大整条待办查询就 integer out of range，页面与作业一起倒。待 owner：ticket 的空闲升档（D6）、risk 的升档（D7，需碰 `admin.risk_records`）、`refund_processing_stuck` 今天全仓无写入方（D2：阈值已接好，等写入点或按 webhook_dead 先例摘类）。
- 运营侧信号巡检（2026-09-28 第二批，`OperatorSignalSweepJob`，owner「先把通知、信息、任务、提醒做全做多」）：`OPERATOR_SIGNAL_SWEEP_INTERVAL_MS`（默认 2min）/ `OPERATOR_SIGNAL_SWEEP_LOOKBACK_MINUTES`（默认 30）/ `OPERATOR_SIGNAL_SWEEP_LIMIT`（默认 200，每类每轮）。一个作业两段：① 业务事件 11 类各一条 SQL（注册 / 建组织租户 / 提交认证 / 下单待付款 / 加油包 / 申请开票 / 客户评价 / 优惠核销 / 申请注销 / 关自动续费 / 新工单），② 运营动作一条 SQL 扫 `support.audit_logs` 里白名单内的 42 个动作码（白名单外静默跳过）；两段逐行写 `admin.operator_notices` 的 system 来源通告，去重键 `business_event:{事件码}:{可视码或行 id}` / `operator_action:audit:{审计行 id}`，所以回看窗口重叠、重启重扫都只落成 `inserted: false`。**首轮把回看压到 10 分钟**（重启不重放历史，历史已由 `2026-11-22-backfill-operator-notices.sql` 补过）。两段各自包 try：一段坏不连坐另一段，但跑完必抛 → 心跳记 failed、在 opera「任务调度」显红。读面是逐表 SELECT 的最小授权（7 张表，见 `97_service_roles.sql` 末尾与 data_platform_330 §2）。`risk.flagged` 与审计通告里的运营者真名**有意缺席**：`admin.risk_records` / `admin.operator_account` 被 2026-11-21 那份迁移断言为 0 项权限，见作业与 `audit-event-signals.ts` 头注。
- 作业健康告警（#231 第二段，`JobHealthAlertJob`，owner 2026-09-08 定「失败 + 静默」）：`JOB_HEALTH_ALERT_INTERVAL_MS`（默认 5min）/ `OPERA_BASE_URL`（深链到 opera「任务调度」）。扫 `provisioning.background_jobs` 两种坏法——`failed`（上一轮出错，至少留下 `last_error`）与 **`stalled`**（那一行干脆不再前进：`run_count` 不涨、`failure_count` 也不涨，看上去和「最近没事干」一模一样，此前没有任何东西盯着）。静默阈值 `max(3 × interval_ms, 5min)`，进程启动 10 分钟内不判（`@Interval` 要过满一个周期才首次触发）。判定不看 `status`，所以「卡在某一轮出不来」的 `running` 也算静默。**边界**：本作业能报自己上一轮的失败，但报不了自己的静默（死了就没有下一轮）——那一层要靠外部探针。无人可达时只记 error 日志、不抛，否则它会把自己变成下一轮的告警对象。
