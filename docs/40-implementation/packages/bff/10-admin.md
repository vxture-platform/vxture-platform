# @vxture/bff-admin

> 架构层参考：[`docs/30-design/architecture/05-bff-layer.md`](../../../30-design/architecture/05-bff-layer.md)

---

## 包信息

| 项     | 值                  |
| ------ | ------------------- |
| 包名   | `@vxture/bff-admin` |
| 路径   | `bff/admin-bff/`    |
| @layer | `Application`       |
| 框架   | NestJS              |

| 服务对象 | `portals/admin` |

## 职责

平台运营后台 BFF，覆盖租户管理、账单、订阅、产品、Model Platform、运营人员权限等域。
middleware 顺序：`auth → capabilities → router`

**不签发 JWT**。登录流程：IP+账号限速 → Cloudflare Turnstile admin surface 校验 → DB 密码校验 → 委托 `auth-bff POST /auth/internal/sign` 签发 Cookie。

通用约束见 [bff/index.md](./00-index.md)。

---

## 接口契约

> 所有接口（auth 类除外）均需携带 Cookie `vx_admin_access_token`。
> 各路由根据 `req.capabilities` 做能力守卫，缺少能力返回 403。
> 错误响应格式：`{ code: string; message: string; requestId?: string }`

---

### `/api/auth` — 运营认证

**POST `/api/auth/captcha/challenge`** — 获取滑块验证码挑战（遗留兼容，无鉴权）

```typescript
// Response 200：CaptchaChallengeDto
{
  token: string; /* 遗留滑块挑战令牌，当前登录页不再使用 */
}
```

**POST `/api/auth/send-phone-code`** — 发送手机验证码（无鉴权）

```typescript
// Request
{
  phone: string;
  turnstileToken?: string; // Cloudflare Turnstile admin token
}
// Response 200
{
  message: "验证码已发送，请在 10 分钟内输入";
}
// 手机号未绑定运营账号时静默成功（不暴露账号状态）
```

**POST `/api/auth/login`** — 密码 + Cloudflare Turnstile 登录（无鉴权）

```typescript
// Request
{
  identifier: string; // 用户名或邮箱
  password: string;
  turnstileToken?: string; // Cloudflare Turnstile admin token
}

// Response 200（Set-Cookie: vx_admin_access_token）
{
  userId: string;
  status: "authenticated";
}

// Error
// 429：登录频率超限（IP + 账号双维度限速）
// 401：人机验证未通过
// 401：用户名或密码错误
```

**POST `/api/auth/login-with-phone`** — 手机验证码登录（无鉴权）

```typescript
// Request
{
  phone: string;
  code: string;
  turnstileToken?: string; // Cloudflare Turnstile admin token
} // code 为 6 位数字

// Response 200（Set-Cookie: vx_admin_access_token）
{
  userId: string;
  status: "authenticated";
}

// Error 400：手机号格式错误 / 验证码格式错误 / 验证码错误或过期
// Error 401：手机号未绑定运营账号
```

**POST `/api/auth/logout`** — 登出

```typescript
// Request：无 body，读取 Cookie
// Response 200（代理 auth-bff，清除 Cookie）
```

**GET `/api/auth/session`** — 会话状态（本地，不代理）

```typescript
// Response 200
{
  status: "active";
  userId: string;
}
// Response 401
{
  code: "UNAUTHORIZED";
}
```

---

### `/api/me` — 当前运营账号

**GET `/api/me`** — 当前运营账号信息

```typescript
// Response 200：运营账号基本信息（username、displayName、roleCode 等）
```

---

### `/api/tenants` — 租户运营管理

**需要能力（2026-10-03 按细码拆门，逐入口不同）**

| 入口                                   | 能力码                       |
| -------------------------------------- | ---------------------------- |
| 列表 / 详情 / logo 读 / 成员列表       | `tenant:profile.read`        |
| 改资料 / 运营备注 / 成员角色·停用·移除 | `tenant:profile.manage`      |
| 实名审核列表 / 批准 / 驳回             | `tenant:verification.review` |
| logo 重置（+ step-up）                 | `tenant:brand.reset`         |
| 停用 / 恢复租户（+ step-up）           | `tenant:lifecycle.suspend`   |

此前整个路由判一个遗留扁平码 `platform.tenant.manage`。成员那三个写入判 `profile.manage`
是因为目录里今天没有 `tenant:member.*` 这一档，不是因为它们和改资料同一类。

**GET `/api/tenants`** — 租户列表（全量聚合）

```typescript
// Response 200：TenantOperationRecord[]
// 每条记录包含：
{
  id, tenantCode, tenantName, tenantType, status, verifiedStatus,
  riskLevel,                  // 'normal' | 'follow_up' | 'high'
  region, industry, scale,
  ownerName, ownerEmail, contactName, contactPhone,
  memberCount, activeMemberCount, adminCount,
  subscriptionCount, productCount,
  monthlyRevenue, monthlyCost, grossMarginRate,
  tokenUsed, tokenQuota,
  members: TenantOperationMember[],
  subscriptions: TenantOperationSubscription[],
  usage: TenantOperationUsageMetric[],   // tokens + seats
  modelPolicies: TenantOperationModelPolicy[],
  auditEvents: TenantOperationAuditEvent[],
  tags: string[],
}
```

---

### `/api/accounts` — 账号运营管理

**需要能力（2026-10-04 按细码拆门）：`user:profile.read`**（列表 / 详情 / 头像读这三个；
头像重置判 `user:avatar.reset`，停用 / 启用 / 强制下线判 `user:account.manage`）。
此前三个读入口判遗留扁平码 `platform.tenant.manage`（旧桥从 `tenant:profile.manage` 合成）：
目录里持 `user:profile.read` 的 finance / support / auditor 侧栏闭包里有账号页，点进来却 403。

**GET `/api/accounts`** — 账号列表（含租户绑定关系）

```typescript
// Response 200：AccountOperationRecord[]
// 每条记录包含账号基本信息 + tenantBindings（租户角色列表）+ 最后登录信息
```

---

### `/api/subscriptions` — 订阅运营管理

**需要能力：读 `commerce:subscription.read` | `.manage`，写 `commerce:subscription.manage`**（TD-027 按域收口；此前借 `platform.pricing.manage` / `platform.tenant.manage`）

**GET `/api/subscriptions`** — 订阅列表

```typescript
// Response 200：SubscriptionOperationRecord[]
// 按状态排序：trial → active → suspended → overdue → cancelled
// 包含：租户信息、套餐信息、配额（席位+Token）、用量、月收入
```

**GET `/api/subscriptions/:subscriptionId`** — 订阅详情

```typescript
// Response 200：SubscriptionOperationDetailRecord
// 在列表记录基础上额外包含：
// - solutionAssociation：关联业务方案（按行业规则推断）
// - entitlementSnapshot：权益快照
// - operationTimeline：操作历史时间线
```

**POST `/api/subscriptions/:subscriptionId/actions`** — 订阅操作

```typescript
// Request
{
  action: "renew" | "suspend" | "resume" | "cancel";
  reason?: string;
  renewalRequestId?: string;
  suspendReason?: string;
  expectedResumeAt?: string;
}
```

成功响应为 HTTP 201，返回 `SubscriptionOperationDetailRecord`。暂停需提供有效的 `suspendReason`，预计恢复时间使用 ISO 格式。

`renewalRequestId` 是代客续期确认的可选 UUID。Admin 列表与详情在同一次确认重试时复用该值。对同一订阅和运营者，已提交的标识与相同的原因再次到达时，只返回当前详情。原因比较前去掉首尾空白。相同标识带不同原因返回 HTTP 409，新的标识可提交下一次续期。现有调用方可继续省略标识。

服务期、`metering.subscription_histories` 中的请求记录和权益变更事件在同一事务提交。客户通知沿用提交后的发送路径。上线顺序为数据库迁移、Admin BFF、Admin 门户。

---

### `/api/billing` — 账单运营管理

**需要能力：读 `commerce:billing.read` | `.manage`；写按动作分 `commerce:billing.manage` / `billing.discount` / `invoice.manage` / `invoice.void`**（TD-027 按域收口；此前借 `platform.pricing.manage` / `platform.tenant.manage`）

**GET `/api/billing`** — 账单列表

```typescript
// Response 200：BillingRecord[]
// 按状态排序：overdue → unpaid → partial → paying → paid → cancelled
// 包含：账单号、租户信息、账期、金额（总额/减免/应收/已收）、发票状态
```

**GET `/api/billing/:billId`** — 账单详情

```typescript
// Response 200：BillingDetailRecord
// 额外包含：invoiceItems（账单明细）、paymentRecords（收款记录）、
//           invoiceReceipts（发票领取记录）、operationTimeline（时间线）
```

**POST `/api/billing/:billId/offline-invoice-sync`** — 登记线下发票

```typescript
// Request
{
  invoiceNo: string;          // 发票号码（唯一键）
  invoiceType: 'special_vat' | 'normal_vat' | 'electronic' | 'paper' | 'other';
  invoiceTaxType: 'enterprise' | 'individual' | 'government' | 'other';
  invoiceTitle: string;       // 发票抬头
  taxNo?: string;             // 税号
  invoiceAmount: number;      // 发票金额（> 0）
  taxAmount?: number;         // 税额（≥ 0）
  invoiceStatus: 'issued' | 'sending' | 'finished';
  statusRemark: string;       // 登记说明（≥ 4 字符）
  invoiceCode?: string;
  invoiceElectronicNo?: string;
  invoiceFileUrl?: string;    // 电子发票文件 URL
  issuedAt?: string;          // ISO 开票时间
  expressCompany?: string;    // 快递公司
  expressNo?: string;         // 快递单号
  sendAt?: string;
}

// Response 200：BillingDetailRecord
// 冲突处理：同一 invoiceNo 已存在时更新（UPSERT）
```

**POST `/api/billing/:billId/actions`** — 账单处理操作

```typescript
// Request
{
  action: 'cancel' | 'discount' | 'mark_overdue' | 'create_adjustment' | 'create_supplement';
  reason: string;          // 处理说明（≥ 4 字符）
  discountAmount?: number; // action=discount 必填（> 0）
  amount?: number;         // action=create_adjustment/create_supplement 必填（> 0）
  itemName?: string;       // 账单项目名（2-128 字符）
  cycleStartDate?: string; // 账期开始
  cycleEndDate?: string;   // 账期结束（≥ cycleStartDate）
}

// Response 200：BillingDetailRecord（create_* 操作返回新账单详情）
// Error 400：金额校验失败、已取消账单继续操作、减免超过应收等
```

**POST `/api/billing/:billId/invoice-receipts/:receiptId/actions`** — 发票后续操作

```typescript
// Request
{
  action: 'update_shipping' | 'finish' | 'red';
  statusRemark: string;     // 操作说明（≥ 4 字符）
  expressCompany?: string;  // update_shipping 必填
  expressNo?: string;       // update_shipping 必填
  sendAt?: string;
}

// Response 200：BillingDetailRecord
```

---

### `/api/products` — 产品目录管理

**需要能力（2026-10-04 按细码拆门，逐线不同；此前 32 个入口全判遗留扁平码
`platform.product.manage`，由旧桥从 `product:plan.manage` 合成）**

| 线       | 读（`.read` \| `.manage`）                                                                                                                                | 写（`.manage`）                                                                                                                                                                                                                                          |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 产品目录 | `product:capability.*`：capabilities / capabilities/:code / agents                                                                                        | `product:capability.manage`：capabilities/:code/move · /content（step-up）                                                                                                                                                                               |
| 解决方案 | `product:solution.*`：solutions / solutions/:code / service-plans/:s/:t                                                                                   | `product:solution.manage`：七个写入口（全部 step-up）                                                                                                                                                                                                    |
| 套餐     | `product:plan.*`：releases / plans / plans/:id/versions / plan-versions/:id / deletable / plan-matrix / products/:code/metric-options（套餐页取度量定义） | `product:plan.manage`：建 / 改 / 可见性 / 退役 / 删 / 发布 / 捆绑组件 / 草稿 PATCH                                                                                                                                                                       |
| 定价     | 无独立读入口（价格随套餐详情下发）                                                                                                                        | 草稿 `PATCH plan-versions/:id` 里任一周期的价格**与已存不同**时另判 `product:price.manage`（第二道门，事务内 `FOR UPDATE` 之后、任何写之前按分比；编辑器每次保存原样回送已存价格，原样回送与不带 prices 都只要 plan.manage——判字段存在与否会把门拆成墙） |

**GET `/api/products/plans`** — 套餐计划列表（读 DB）

```typescript
// Response 200：ProductPlanRecord[]
// 含：planCode、planType、prices、features（配额项）、agents（可访问 Agent）
```

**GET `/api/products/capabilities`** — 能力目录（读 DB：`product.products` + `product_metrics` + `product_webhooks`）

**GET `/api/products/capabilities/:productCode`** — 能力详情

**GET `/api/products/releases`** — 产品发布列表（读 DB，2026-08-31 起 = 已发布的套餐版本：一条 = 一个 `plan_versions.status='published'`，产品取 primary 组件；见 `docs/20-specs/000-platform/admin/70-product-solutions.md` §6）

**GET `/api/products/solutions`** — 解决方案列表（读 DB：`product.solutions` + `solution_products` + `solution_plans`；订阅数 / 租户数 / MRR 从 `metering.subscriptions` 按绑定 plan 归集）

**GET `/api/products/solutions/:solutionCode`** — 解决方案详情（+ 交付模式 / 交付边界 / 关联套餐）

**POST `/api/products/solutions`** — 新建方案（草稿；`solutionCode` kebab 唯一）

**PUT `/api/products/solutions/:solutionCode`** — 改字段（只更新送来的键）

**PATCH `/api/products/solutions/:solutionCode/state`** — 状态迁移（draft→active⇄inactive，任一→deprecated 终态；`FOR UPDATE` + 非法迁移 409）

**PUT `/api/products/solutions/:solutionCode/products`** — 整体替换产品清单 `[{productId|productCode, role?, sort?}]`

**PUT `/api/products/solutions/:solutionCode/plans/:tier`** — 绑定 / 换绑既有 plan 到档位（`tier ∈ TIERS`；plan 已绑别处 409）

**DELETE `/api/products/solutions/:solutionCode/plans/:tier`** — 解绑

> 写路径：RW 池 + 事务 + `support.audit_logs`（`product.solution.*`，resource_id = solution_code），全部返回最新 `ProductSolutionDetailRecord`。

**GET `/api/products/service-plans/:solutionCode/:tierCode`** — 服务套餐详情（读 DB：方案档位上绑的 plan 的当前版本）

```typescript
// Path：solutionCode='flood-regulation', tierCode='pro'（tierCode ∈ free/starter/pro/business/enterprise）
// Response 200：ProductServicePlanDetailRecord
// 含：价格（当前版本月付优先）、版本号 / 版本状态、权益快照（entitlements：组件=included、方案里有但组件里没有=excluded）、计数
```

**PUT `/api/products/plan-versions/:versionId/bundled-components`** — 整体替换草稿版本的 bundled 组件集 `{components: [{productCode, quota, features?, priority?}]}`（`@RequireStepUp`；已发布 / 已锁 409、产品不存在 404 带 `field`、primary 产品当捆绑件 / 同码重复 / priority ≥ primary 400；`tier = NULL`；审计 `product.plan_version.bundled.replace`，resource_id = `plan_code@vN`；返回 `PlanVersionDetail`——见 `docs/20-specs/000-platform/admin/80-plan-bundled-components.md`）

**GET `/api/products/plan-matrix`** — 套餐发布矩阵读模型（`PlanMatrixProduct[]`：每个 `standalone_subscribable` 产品一行，其 plans 落在五档阶梯上；套餐轴 = 当前版本 primary 组件（未发布骨架回退最新版本），带当前发布版价格 / 在途草稿 / 版本计数——见 `docs/20-specs/000-platform/admin/90-plan-publishing.md`）

**POST `/api/products/plans`** — 空档新建套餐骨架 `{planCode, planName, description?, productCode, tier}`（plan + v1 草稿 + primary 组件一个事务；tier ∈ TIERS；产品不存在 404 带 `field`、非 standalone_subscribable 400、档位被占 / plan_code 重复 409；审计 `product.plan.create`；返回 `PlanVersionDetail`）

**POST `/api/products/plans/:planId/versions`** — 开下一个草稿版本（自当前发布版克隆 components + prices + trial，version_no = max+1；已有在途草稿 409——每套餐同时至多一个草稿；审计 `product.plan_version.create`，resource_id = `plan_code@vN`；返回 `PlanVersionDetail`）

**DELETE `/api/products/plan-versions/:versionId`** — 删除草稿版本（`@RequireStepUp`；只放行 `status='draft' AND NOT is_locked`，已发布 / 已锁 → 409。`plan_versions` **没有 `deleted_at`**，所以这是**物理删**；已发布版本被 §7 三条触发器钉死，要删得先拆「已发布不可变」这条地基，不做。并发下指针可能刚被挪过来，所以「恰好是 current」在事务内 `FOR UPDATE` 之后**复核**一次 → 409；审计 `product.plan_version.delete`，resource_id = `plan_code@vN`）

**GET `/api/products/plans/:planId/deletable`** — 可删性预检（只读，**不 gate step-up**）：`{deletable, blockers[], subscriptions, orders, solutionBindings}`。形状对齐 opera 的 `deletion-preview`，门户据此决定「删除」按钮出不出现，而不是让人点下去才吃一个 409

**DELETE `/api/products/plans/:planId`** — 软删套餐（`@RequireStepUp`；`body.confirm !== true` → 400——两步删除的第二步不该被一个漏参的 DELETE 顶穿。事务内 `FOR UPDATE` 之后**再复核一次判据**，挡预检与执行之间新产生的订阅（TOCTOU）。三条判据落在真实引用上：`metering.subscriptions.plan_version_id` / `billing.orders.plan_version_id` / `product.solution_plans.plan_id`，前两条经该套餐**全部版本**反查（只看 `current_version_id` 会把「卖过 v1、又开了 v2」误判成可删）且**不滤 `deleted_at`**（软删一条订阅不等于它没卖过）；任一非零 → 409 带 `blockers`；子行 `plan_prices` / `plan_components` 是 CASCADE，不构成阻挡；审计 `product.plan.delete`）

**POST `/api/products/plans/:planId/deprecate`** — 退役套餐（`@RequireStepUp`；已 deprecated → 400；`status = 'deprecated'`，同时让开档位——`PLAN_TIER_AXIS_OCCUPANCY_SQL` 写着 `p.status <> 'deprecated'`；审计 `product.plan.deprecate`）

> **退役与软删的分工**：退役 = 可见的终态（曾合法售卖、现下线，老订阅照付）；软删 = 「本不该在册」。所以**卖过就不能删，只能退役**——这也是上面那三条判据存在的理由。

**GET `/api/products/products/:productCode/metric-options`** — 配额候选（`platform_metrics` 与该产品的 `product_metrics` 归一成一份带归属的清单：`{metricKey, scope, kind, mergeStrategy, consumeMode, metricUnit, resetPeriod, reserved}`，`scope` ASC 排序）。草稿编辑器那两列穿梭选择器的数据源，为的是不再让运营手写 JSON。两组必须分开标，而这条边界是库强制的：`trg_product_metrics_no_platform_shadow` 不许产品声明平台已有的键；`reserved` 的平台键照回但标出来——藏起来会让人以为键不存在，转去产品侧另造一个同名的，那会被触发器拒

> 路径里 `products` 出现两次不是笔误：控制器前缀是 `@Controller("api/products")`，路由段是 `products/:productCode/metric-options`。别「顺手修掉」。

> `POST /plan-versions/:versionId/publish` 自 2026-09-01 起带**档位占用守卫**：同产品同档已有其他套餐的当前发布版 → 409（先退役 / 弃用旧套餐）。同套餐 v2 覆盖 v1 不受影响。

**GET `/api/products/agents`** — Agent 目录

~~**GET `/api/products/model-policies`**~~ — 已退役（2026-08-31）：模型策略是 Atlas 的，走 `GET /api/atlas/policies`

---

### `/api/model-platform` — Model Platform 模型管理

> 2026-07-29 起路由文件是 `atlas.router.ts`、控制器前缀是 **`/api/atlas`**（`@Controller("api/atlas")`）；下面这组 `/api/model-platform/*` 是改名前的记录。admin 侧今天只有 17 条：providers / models / grants / quotas / usage-summaries **只读**，price-rules / policies 增删改——provider / model / grant 的写入口不在 admin-bff 上。

**需要能力：读 `pricing:model.read`；写按资源拆码（`pricing:price_rule.*` / `pricing:policy.*`，见 `atlas.router.ts` 的 `assertOperation`）。`platform.model.manage` 是 2026-09-14 前经旧桥合成的粗码，桥已删、目录里没有这个码——治理台授它等于什么都没授。**

> 所有接口透传到 Model Platform HTTP API（`MODEL_PLATFORM_URL`），不直接操作数据库。
> 上游业务错误按原 HTTP 状态码和结构化错误体返回；只有上游不可达才返回 502。

**GET `/api/model-platform/providers?includeInactive=true`** — Provider 列表

**POST `/api/model-platform/providers`** — 创建 Provider

**PUT `/api/model-platform/providers/:providerId`** — 更新 Provider

**POST `/api/model-platform/providers/:providerId/activate`** — 激活 Provider

**POST `/api/model-platform/providers/:providerId/deactivate`** — 停用 Provider

**DELETE `/api/model-platform/providers/:providerId`** — 删除 Provider（软删除）

**GET `/api/model-platform/models?includeInactive=true`** — 模型列表

**POST `/api/model-platform/models`** — 创建模型

**PUT `/api/model-platform/models/:modelId`** — 更新模型

**POST `/api/model-platform/models/:modelId/activate`** — 激活模型

**POST `/api/model-platform/models/:modelId/deactivate`** — 停用模型

**DELETE `/api/model-platform/models/:modelId`** — 删除模型

**GET `/api/model-platform/grants?tenantId=&modelId=&applicationId=&applicationType=`** — 模型授权列表

**POST `/api/model-platform/grants`** — 创建授权

**PUT `/api/model-platform/grants/:grantId`** — 更新授权

**POST `/api/model-platform/grants/:grantId/activate`** — 激活授权

**DELETE `/api/model-platform/grants/:grantId`** — 停用/删除授权

**GET `/api/model-platform/price-rules?modelId=&includeInactive=`** — Provider 成本价格规则列表

**POST `/api/model-platform/price-rules`** — 创建 Provider 成本价格规则

**PUT `/api/model-platform/price-rules/:priceRuleId`** — 更新 Provider 成本价格规则

**POST `/api/model-platform/price-rules/:priceRuleId/activate`** — 激活价格规则

**POST `/api/model-platform/price-rules/:priceRuleId/deactivate`** — 停用价格规则

**GET `/api/model-platform/policies?tenantId=&modelId=&includeInactive=`** — 模型策略列表

**POST `/api/model-platform/policies`** — 创建模型策略

**PUT `/api/model-platform/policies/:policyId`** — 更新模型策略

**POST `/api/model-platform/policies/:policyId/activate`** — 激活模型策略

**POST `/api/model-platform/policies/:policyId/deactivate`** — 停用模型策略

**GET `/api/model-platform/quotas?tenantId=&includeExpired=`** — 租户模型配额列表

**GET `/api/model-platform/usage-summaries?tenantId=&applicationId=&applicationType=&cycleMonth=&statType=`** — 租户模型用量汇总列表

---

### `/api/runos` — Runos 能力目录（只读）

**需要能力：`product:capability.read`（admin 平面的码；2026-09-14 三平面拆分起，`capability:runos.*` 是 opera 平面的码，admin-bff 不再认它——治理台给 admin 角色授 `capability:runos.read` 开不了这一页）**

> admin「技能市场」（`/skills`）的数据源。所有接口透传到 Runos 的 `/capability/*` HTTP 面（`RUNOS_API_URL`，外部主机 worker-02），认证走 operator-OBO（product_250 M-1：会话 access token 换成 aud=runos 的短时管理令牌再转发，BFF 从不以自己的身份调上游）。
> **只读**：owner 2026-08-30 裁定 admin 只看目录，注册 / 晋升 / 退役 / 认证留在 opera「能力注册」（opera-bff 自己的 `runos.router.ts`，两个 BFF 零交叉引用）。本路由刻意不留写路由骨架。
> 每条读在出口按 `runos-contract.ts` 校验必有字段，缺了直接 502 `RUNOS_CONTRACT_FIELD_MISSING` 并点名字段（同 atlas 的 `atlas-contract.ts`）；上游业务错误按原状态码与错误体透传；上游不可达 502 `Runos is unavailable`。
> 此前的 `/api/skills`（`skills.router.ts`）是返回字面量 `[]` 的空桩，2026-08-30 随本路由接入一并删除。

**GET `/api/runos/capabilities?category=&tag=&tag=`** — 能力目录列表（`registry.capability` 整行：`capabilityId` / `primitiveType` / `providerId` / `ownerRef` / `title` / `displayName` / `admissionTier` / `category` / `tags` / `createdAt` / `updatedAt`）。`category` 精确匹配；`tag` 可重复、全部命中（AND），透传时保留重复参数。上游没有分页与关键字检索，页面在前端过滤。

**GET `/api/runos/capabilities/:capabilityId`** — 单条详情，在列表字段之上多 `versions[]` / `aliases[]` / `endpoints[]` 三组关联（`versions[]` 带上游全量 include 的 `embedding`，本层不裁剪）。

**GET `/api/runos/management-entry`** — `{ url }`：「去 opera 能力注册管理」的链接（`OPERA_BASE_URL` + `/capability/registry`）。不读上游，只回配置；与目录读同一道能力门。

**运行时配置**：`RUNOS_API_URL`、`OPERA_BASE_URL` 两个键在 `deploy/.env.admin-bff.example` 登记，并被 `deploy/guardrails/39-audit-env.mjs` 列为 admin-bff 必填——不填则落回 zod 默认 `localhost`，前者让本路由全部 502，后者让链接指向 `localhost:3040`。

---

### `/api/platform-admins` — 运营账号管理

**需要能力：`platform.admin.manage`**

**GET `/api/platform-admins`** — 运营账号列表

```typescript
// Response 200：PlatformAdminRecord[]
// 含：username、displayName、roleCode、statusCode、lastLoginAt、lastLoginIp
```

---

### `/api/admin-roles` — 运营角色管理

**本路由已随 2026-09-14 三平面拆分迁往治理平台 arche（`bff/arche-bff/src/routers/admin-roles.router.ts`），admin-bff 不再提供；下面的形状保留作历史参考。**

**GET `/api/admin-roles`** — 运营角色列表（含权限明细）

```typescript
// Response 200：PlatformRoleRecord[]
// 每条含：roleCode、adminCount、permissionCount 统计、permissions[]
```

**PUT `/api/admin-roles/:roleId/permissions`** — 全量替换角色权限

```typescript
// Request
{ permissionIds: string[] }  // 权限 ID 列表（最多 1000 个）

// Response 200：PlatformRoleRecord（更新后）
// Error 400：包含无效 / 禁用 / 缺少父级的权限 ID
// Error 403：不能从当前操作者自身角色移除 platform.admin.manage
```

---

### `/api/tickets` — 工单管理

**需要能力（2026-10-03 按细码拆门）**：读（列表 / 详情 / 评论列表）判
`support:ticket.read`；写（代客建单 / 内部备注 / 客户可见回复 / 分派 / 改状态 / 关闭）判
`support:ticket.manage`。此前十个入口全判遗留扁平码 `platform.tenant.manage`。

**GET `/api/tickets`** — 工单列表（按优先级排序）

```typescript
// Response 200：SupportTicketRecord[]
// 含：title、status、priority（p0-p3）、tenantId、tenantRiskLevel
// 注意：support.ticket 表不存在时返回 502
```

---

### `/api/audit-logs` — 操作审计日志

**GET `/api/audit-logs`** — 审计日志（占位，暂返回 `[]`）

---

### `/health` — 健康检查

**GET `/health`** — 无鉴权

```typescript
// Response 200
{
  status: "ok";
}
```

---

## 能力守卫汇总

| 能力 code                                                          | 保护范围                                                                                                                                  |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `user:profile.read`                                                | accounts（3 个读，2026-10-04 起）                                                                                                         |
| 运营待办                                                           | 进门 = 任一类别的门（tenant:profile / verification / support:ticket / user:profile.read / commerce:order.read），每类按点开那一页的码剪裁 |
| 全局搜索                                                           | 租户源 `tenant:profile.read` \| `.manage`，订单源 `commerce:order.read`，缺码少一源不 403                                                 |
| `tenant:profile.read` / `.manage`                                  | tenants 读 / 写                                                                                                                           |
| `tenant:verification.review`                                       | 实名审核列表 / 批准 / 驳回                                                                                                                |
| `support:ticket.read` / `.manage`                                  | tickets 读 / 写                                                                                                                           |
| `commerce:*`                                                       | subscriptions / billing / orders / payments（TD-027 按域收口）                                                                            |
| `product:capability.*` / `solution.*` / `plan.*` / `price.manage`  | products（2026-10-04 逐线拆门，见上；`price.manage` 只在草稿 PATCH 改了已存价格时判）                                                     |
| `pricing:model.read` / `pricing:price_rule.*` / `pricing:policy.*` | model-platform（`atlas.router.ts`：读一个码，写按资源拆）                                                                                 |
| `product:capability.read`                                          | runos（只读目录 `/skills`；同一个码也是 products 产品目录的读门）                                                                         |
| （已迁 arche）                                                     | platform-admins / admin-roles —— 2026-09-14 起由治理平台提供                                                                              |

---

## 依赖约束

**允许：**

- `@vxture/core-auth` / `@vxture/core-tenant` / `@vxture/core-config` / `@vxture/shared`
- `@vxture/service-sms`（手机验证码发送）
- NestJS / class-validator / pg（直连 DB 聚合查询）
- auth-bff（HTTP internal，登录时委托签发 Cookie）

**禁止：** `@vxture/model-runtime-client` / `design-system` / `platform-*` / 跨 BFF 导入 / 直接签发 JWT / 业务逻辑
