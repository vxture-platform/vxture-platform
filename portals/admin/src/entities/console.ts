import type { TicketStatus, UserKycStatus } from "@vxture-platform/shared";
import type {
  ModelState,
  ObjectState,
  PlanVersionStatus,
  SubscriptionStatus,
  Tier,
} from "@vxture-platform/shared";

export type Capability = string;

export interface ConsoleUser {
  id: string;
  name: string;
  roleRank?: number;
  /** Own email verified state (TD-017 §③) — false ⇒ needs self-service re-verify. */
  emailVerified?: boolean;
  displayName?: string;
  email: string;
  roleLabel: string;
  roleI18nKey?: string;
  roleNameEn?: string;
  username?: string;
  phone?: string | null;
}

export interface SessionSnapshot {
  isAuthenticated: boolean;
  user: ConsoleUser | null;
  capabilities: Capability[];
}

// PlatformGovernance*（审批中心 / 平台密钥）2026-08-31 随页面一起退役：
// admin.governance_record 从未建表，那两页永远为空。

export interface AiModelRecord {
  id: string;
  providerId: string | null;
  modelCode: string;
  modelName: string;
  provider: string;
  endpointUrl: string;
  protocol: string;
  /** 由哪一层契约服务：chat / embedding / rerank / parse。 */
  modelType: string;
  capabilities: string[];
  keyReference: {
    source: "env";
    name: string;
    configured: boolean;
  } | null;
  /**
   * **三值**。`deprecated` 仍可解析、只是不再推荐——admin 这侧尤其要小心：
   * 模型下拉喂的是价格规则与策略，**弃用模型必须还能选到**，它还在服务、还在计费。
   * 用 `isServing` 过滤，不要用 `isEnabled`。
   */
  state: ModelState;
  deprecatedAt: string | null;
  config: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export type DevServiceSource = "dev-tools" | "dev-panel";

export interface DevServiceHealthCheck {
  label: string;
  url: string;
  status: number | string | null;
  okStatuses: number[] | null;
  durationMs: number;
  ok: boolean;
}

export interface DevServiceSnapshot {
  id: string;
  name: string;
  port: number;
  priority: number;
  url: string;
  command: string;
  running: boolean;
  listening: boolean;
  healthy: boolean;
  health: DevServiceHealthCheck[];
  pid: number | null;
  startedAt: string | null;
  uptimeMs: number | null;
  uptime: string;
  stopping: boolean;
  logs: string[];
  source?: DevServiceSource;
}

export type ModelApplicationType =
  | "agent"
  | "workflow"
  | "api_client"
  | "internal_service";

export interface AiModelGrantRecord {
  id: string;
  modelId: string;
  tenantId: string;
  applicationId: string | null;
  applicationType: ModelApplicationType | null;
  agentId: string | null;
  taskProfile: string | null;
  priority: number;
  reason: string | null;
  expiresAt: string | null;
  state: ObjectState;
  createdAt: string;
  updatedAt: string;
}

export interface ModelProviderRecord {
  id: string;
  providerCode: string;
  providerType: string;
  providerName: string;
  description: string | null;
  homepageUrl: string | null;
  consoleUrl: string | null;
  billingUrl: string | null;
  /** 两值。此前声明的 `isActive` atlas 早已不发（product_251 M-B3）。 */
  state: ObjectState;
  config: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface ModelPriceRuleRecord {
  id: string;
  modelId: string;
  billingMode: string;
  currency: string;
  unitTokens: number;
  inputUnitPrice: string;
  outputUnitPrice: string;
  requestUnitPrice: string;
  /** atlas v0.3.0（TD-047）。缓存命中那部分输入 token 的单价 —— DeepSeek 上是未
   *  命中价的 1/30。**`null` 不是「免费」，是「没声明」**：算成本时回退到
   *  `inputUnitPrice`，只会高估不会低估。 */
  cachedInputUnitPrice: string | null;
  /** Undeclared 5-minute cache-write price falls back to the input price. */
  cacheWriteUnitPrice: string | null;
  /** Undeclared 1-hour price falls back to the 5-minute price, then input. */
  cacheWrite1hUnitPrice: string | null;
  state: ObjectState;
  effectiveAt: string;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * 限流策略。**整个形状换过一遍**——此前这里声明的是
 * `policyCode`/`policyName`/`policyType`/`dailyTokenLimit`/`monthlyTokenLimit`/
 * `dailyRequestLimit`/`monthlyRequestLimit`/`allowFallback`/`fallbackModelCodes`/
 * `config`，**atlas 一个都不发**。它现在给的是下面这些：速率维度（rpm/tpm/tpd）、
 * 并发上限、上下文上限，外加一个生效窗口。
 */
export interface ModelPolicyRecord {
  id: string;
  modelId: string;
  tenantId: string | null;
  name: string | null;
  priority: number;
  maxConcurrent: number | null;
  rateLimitRpm: number | null;
  /** decimal，字符串——不走 JS number 免得丢精度。 */
  rateLimitTpm: string | null;
  rateLimitTpd: string | null;
  maxContextTokens: number | null;
  state: ObjectState;
  effectiveAt: string;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * 租户配额。**整个形状换过一遍**，而且有一处语义变化要特别记住：
 * **atlas 的配额没有 `state` 也没有 `isActive`** —— 它生不生效完全由
 * `effectiveAt`/`expiresAt` 这个窗口决定，且是**读时判定**（没有定时清扫任务，
 * 因为定时改写会改掉它本该保全的记录）。所以问「有多少条生效中」要用
 * `isInForce()` 算窗口，不能去读一个上游从来没有过的布尔。
 *
 * 此前这里声明的 `periodStart`/`periodEnd`/`maxAgents`/`maxKnowledgeBases`/
 * `maxStorageGb`/`usedTokens`/`allowedModelIds`/`isActive`/`createdAt`/`updatedAt`
 * 全部不存在。
 */
export interface TenantQuotaRecord {
  id: string;
  tenantId: string;
  subscriptionId: string | null;
  maxUsers: number;
  maxApiKeys: number;
  maxWorkflows: number;
  maxConcurrent: number;
  rateLimitPerMinute: number;
  periodTokens: string;
  quotaCycle: string;
  allowedModels: string[];
  allowCustomModel: boolean;
  effectiveAt: string;
  expiresAt: string | null;
}

/**
 * 逐字段照 atlas `TenantUsageSummaryAdminRecord`（经 admin-bff 透传）。
 *
 * 2026-08-24 重写：此前这份声明整体是陈旧的——`id` / `statType` / `totalRequests` /
 * `successRequests` / `failedRequests` / `totalCostAmount` / `currency` / `updatedAt`
 * **上游一个都不发**。页面只读了 `totalTokens`（它恰好还在），所以没炸；换句话说
 * 这份类型早已不是契约，只是一段没人核对过的记忆。
 *
 * 聚合轴不在行上，在 `TenantUsageSummaryPage.dimension` 上（product_251 A-4）。
 */
export interface TenantUsageSummaryRecord {
  cycleMonth: string;
  tenantId: string | null;
  workspaceId: string | null;
  applicationId: string | null;
  applicationType: ModelApplicationType | null;
  providerCode: string | null;
  modelCode: string | null;
  endpointCode: string | null;
  productCode: string | null;
  requests: string;
  inputTokens: string;
  outputTokens: string;
  totalTokens: string;
  errors: string;
}

/** `/api/atlas/usage-summaries` 的信封（product_251 A-4）：轴由服务端解析，必须回显。 */
export interface TenantUsageSummaryPage {
  dimension: string;
  items: TenantUsageSummaryRecord[];
}

export interface ProductAgentRecord {
  id: string;
  agentCode: string;
  agentName: string;
  description: string;
  agentType: "chat" | "business";
  status: "active" | "inactive";
  visibility: "public" | "private" | "internal";
  defaultModelCode: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * 产品发布 = 「某产品的一次已发布套餐版本」（2026-08-31 去 mock 后的定义）。
 *
 * `product` schema 里没有 release 表，也不该有：能对客户"发布"出去的东西只有
 * `product.plan_versions` 里 `status='published'` 的那一行——它冻结了组件、配额与
 * 每周期价格。所以这里一条记录 = 一个已发布 plan_version，产品取该版本 `primary`
 * 组件所指的产品。原 mock 里的 `productRegion`（无此轴）与 `allowedAgents`（无来源）
 * 已删，不再返回。
 */
export type ProductReleasePeriodType =
  | "daily"
  | "weekly"
  | "monthly"
  | "yearly"
  | "perpetual";

export interface ProductReleasePrice {
  id: string;
  currency: string;
  price: number;
  /** plan_prices 没有划线价一列；保留字段形状，恒为 null。 */
  originalPrice: number | null;
  periodType: ProductReleasePeriodType;
  /** plan_prices.cycle_count（季付 = monthly × 3）。 */
  periodValue: number;
  /** 与 `/plans` 端点同一取法：月付优先，其次周期数最小的一条。 */
  isDefault: boolean;
  /** 已发布版本的价格即在售价；版本未发布不会出现在 releases 里。 */
  isActive: boolean;
}

export interface ProductReleaseFeature {
  /** 组件所指产品的 product_code。 */
  code: string;
  name: string;
  /** quota JSON 里有数值 → quota；否则是纯功能开关。 */
  type: "quota" | "function";
  /** quota 本身是单个数值时取它；对象形态（常态）为 null，明细看 `config`。 */
  quotaValue: number | null;
  /** quota 里任一值为 -1（无限哨兵，product_220 §2）。 */
  isUnlimited: boolean;
  /** 组件的 quota JSON 原样。 */
  config: Record<string, unknown> | null;
}

export interface ProductReleaseRecord {
  /** plan_version id（内部句柄，不展示）。 */
  id: string;
  productCode: string;
  productName: string;
  productStatus: ProductCapabilityStatus;
  /** `${plan_code}@v${version_no}`——人读的版本可视码。 */
  releaseCode: string;
  /** plan_name。 */
  releaseName: string;
  description: string;
  /** custom ⇔ products.origin = 'third_party'（三方接入），其余 standard。 */
  releaseType: "standard" | "custom";
  /** 该版本 primary 组件的档位（五档码）。 */
  versionLabels: string[];
  /** 有价格行且全部为 0。无价格行 = 不可售，不算免费。 */
  isFree: boolean;
  isPublic: boolean;
  /** 版本已发布 且 plan.status = 'active'。 */
  isActive: boolean;
  /** 是 plans.current_version_id 指向的那一版（被更新的旧发布版为 false）。 */
  isCurrent: boolean;
  prices: ProductReleasePrice[];
  features: ProductReleaseFeature[];
  /** 版本创建时间。 */
  createdAt: string;
  /** plan.updated_at——发布动作会推它。 */
  updatedAt: string;
}

export interface ProductPlanPrice {
  id: string;
  currency: string;
  price: number;
  originalPrice: number;
  periodType: "monthly" | "yearly";
  periodValue: number;
  isDefault: boolean;
  isActive: boolean;
}

export interface ProductPlanFeature {
  code: string;
  name: string;
  type: "quota" | "function";
  quotaValue: number | null;
  isUnlimited: boolean;
  config: Record<string, unknown> | null;
}

export interface ProductPlanAgent {
  id: string;
  agentCode: string;
  agentName: string;
  agentType: "chat" | "business";
  status: "active" | "inactive" | "draft";
}

export interface AnnouncementRecord {
  id: string;
  title: string;
  content: string;
  type: "system" | "maintenance" | "marketing" | "security";
  severity: "info" | "warning" | "critical";
  status: "draft" | "published" | "archived";
  targetScope: "all" | "trial" | "active" | "custom";
  targetPlans: string[];
  targetTenantTypes: string[];
  publishAt: string;
  publishedAt: string | null;
  expiresAt: string | null;
  /** 推送结果（P2-h：发布到点后作业推给目标租户 owner）；null = 还没推。 */
  broadcast: {
    at: string;
    tenants: number;
    inbox: number;
    emails: number;
    skipped: string | null;
  } | null;
  createdAt: string;
  updatedAt: string;
}

// ── TD-021 governance records（镜像 bff-admin console.types）──────────────

export interface NotificationLogRecord {
  id: string;
  tenantId: string | null;
  tenantName: string | null;
  accountId: string | null;
  channel: string;
  templateCode: string;
  status: string;
  referenceType: string | null;
  referenceId: string | null;
  recipient: string;
  subject: string | null;
  provider: string | null;
  providerMessageId: string | null;
  errorMessage: string | null;
  retryCount: number;
  deliveredAt: string | null;
  openedAt: string | null;
  createdAt: string;
}

/**
 * Runos 能力目录（admin「技能市场」的数据源，只读；owner 2026-08-30 裁定管理留在
 * opera「能力注册」）。逐字段照 runos prisma schema `registry.capability`，必有字段由
 * admin-bff `runos-contract.ts` 在入口守——这里的可选标记只反映上游列带默认值
 * （`displayName` 默认 `{}`、`tags` 默认 `[]`），不是"可能不发"。
 */
export interface RunosCapabilityRecord {
  capabilityId: string;
  /** `connector` / `executor` / `skill`。 */
  primitiveType: string;
  providerId: string;
  ownerRef: string;
  /** 运营名（身份）。 */
  title: string;
  /**
   * 面向最终用户的名字，**按 locale 分键**（`{"zh-CN": "…", "en": "…"}`）。
   * 是呈现不是身份：行标识、检索、审计一律认 `capabilityId`。
   */
  displayName?: Record<string, string>;
  /** `experimental` / `certified` / `official`。 */
  admissionTier: string;
  /** 15 选 1，v0.5.0 起必填。 */
  category?: string;
  tags?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface RunosCapabilityVersionRecord {
  capabilityId: string;
  version: string;
  state: string;
  contract: Record<string, unknown>;
  contentDigest: string;
  createdAt: string;
}

export interface RunosCapabilityAliasRecord {
  capabilityId: string;
  alias: string;
  version: string;
  updatedAt: string;
}

export interface RunosEndpointInstanceRecord {
  id: string;
  capabilityId: string;
  version: string;
  environment: string;
  baseUrl: string;
  state: string;
  createdAt: string;
}

/** 详情比列表多三组关联；列表上没有版本与端点（上游列表就是一句 `findMany`）。 */
export interface RunosCapabilityDetailRecord extends RunosCapabilityRecord {
  versions: RunosCapabilityVersionRecord[];
  aliases: RunosCapabilityAliasRecord[];
  endpoints: RunosEndpointInstanceRecord[];
}

export interface ProductPlanRecord {
  id: string;
  planCode: string;
  planName: string;
  description: string;
  planType: string;
  level: number;
  isFree: boolean;
  isPublic: boolean;
  isActive: boolean;
  subscriptionCount: number;
  prices: ProductPlanPrice[];
  features: ProductPlanFeature[];
  agents: ProductPlanAgent[];
  createdAt: string;
  updatedAt: string;
}

/* 与 admin-bff 的 console.types.ts 逐值对应（这份是门户侧的镜像）。
   `developing`（开发中）2026-09-24 接入：DDL 里 2026-10-29 就有了，而两侧都把它折进
   `archived`——一个还没建的产品被说成已归档。值域散成两份正是它漏了两年的原因。 */
export type ProductCapabilityStatus =
  | "active"
  | "developing"
  | "draft"
  | "archived";
export type ProductCapabilityVisibility = "public" | "internal";
export type ProductCapabilityType =
  | "platform"
  | "agent"
  | "model"
  | "data"
  | "service";
export type ProductCapabilitySource = "self" | "partner";
export type ProductCapabilityRegion = "domestic" | "international" | "global";
export type ProductCapabilityIntegrationStatus =
  | "connected"
  | "config_required"
  | "testing"
  | "not_required";
export type ProductCapabilityHealthStatus = "normal" | "warning" | "disabled";

export interface ProductCapabilityRelatedSolution {
  solutionCode: string;
  solutionName: string;
  role: string;
  status: ProductCapabilityStatus;
  tierNames: string[];
}

export interface ProductCapabilityRelease {
  releaseCode: string;
  releaseName: string;
  status: ProductCapabilityStatus;
  isActive: boolean;
  versionLabels: string[];
}

export interface ProductCapabilityIntegration {
  providerName: string;
  providerType: ProductCapabilitySource;
  status: ProductCapabilityIntegrationStatus;
  endpoint: string | null;
  protocol: string;
  authMode: string;
  settlementMode: string | null;
  lastCheckedAt: string | null;
}

export interface ProductCapabilityMetricRule {
  metricCode: string;
  /**
   * 中文名（`product_metrics.display_name`）。**可能是空串**——库里这两列
   * 2026-09-22 才加，存量 19 条待人工补录。空时界面回落显示 `metricCode`，
   * 平台不替产品编一个名字。
   */
  metricName: string;
  /** 一句话说明这个计量在数什么；同样可能是空串。 */
  metricDescription: string;
  unit: string;
  cycle: string;
  quotaBase: string;
  billingMode: string;
  /**
   * 成本档（`product_metrics.cost_class`）：这一笔会不会让我们付钱给谁。
   * `cost_bearing` ⇒ 硬限，额度用尽时平台拒绝产品的预留请求；`zero_cost` ⇒ 软限。
   *
   * **空串有两种意思，靠 `quotaBase` 分**：非 pool 档本来就没有这一项（库上也是
   * NULL）；pool 档却为空 = 还没声明，那是要显形的缺陷而不是「零成本」。
   * 录入面在运维台产品接入页，本侧只读。
   */
  costClass: string;
}

/** 套餐版本历史的一行（DS04）。 */
export interface ProductPlanVersionRecord {
  planCode: string;
  planName: string;
  versionNo: number;
  /** draft 可编辑待发布；published 已发布并随 is_locked 冻结。 */
  status: "draft" | "published";
  isLocked: boolean;
  /** 本产品在这个套餐版本里的角色：primary=套餐卖的就是它，bundled=搭售件。 */
  componentRole: "primary" | "bundled";
  /**
   * **创建时刻，不是发布时刻**：plan_versions 没有 published_at——发布这个动作
   * 冻结了版本（is_locked=true）却没记时刻。不拿 created_at 冒充发布时间。
   */
  createdAt: string;
}

export interface ProductCapabilityRecord {
  id: string;
  productCode: string;
  productName: string;
  description: string;
  productType: ProductCapabilityType;
  /**
   * 产品分层 L1/L2/L3（product_100_matrix §2）——定位轴，与 productType（类型轴）、
   * source（来源轴）正交。null = 未分层。原样透出**不加工**：productType 经
   * `mapProductCapabilityType` 收敛成本页展示枚举，而 layer 是绑定候选的判据，
   * 加工一次就没法拿来过滤了。
   */
  layer: string | null;
  source: ProductCapabilitySource;
  status: ProductCapabilityStatus;
  /** 成熟度轴 ga|beta|developing（产品目录录入,官网据此判三态）。 */
  releaseStage: string;
  /** 营销内容（双语富结构 jsonb）；未录入为 null。 */
  marketing: ProductMarketingContent | null;
  /** 客户端可见性（is_customer_visible）。 */
  visibility: ProductCapabilityVisibility;
  /** 运营端可见性（is_workforce_visible）。与客户端是两根轴。 */
  isWorkforceVisible: boolean;
  /**
   * 英文名。库列叫 `product_nick`（注释写「译名/副名」）**名不副实**：装的就是
   * 英文名（数据平台→Arda、模型平台→Atlas……）。与中文名同时给，不走 i18n
   * （owner 2026-09-21：「和中文同时提供，超越 i18n 范围」）。
   */
  productNameEn: string;
  /** 分类中文名（product_categories.name）；未分类为空串。 */
  categoryName: string;
  /** 合作方（origin_provider）。`origin='third_party'` 时必填，自建为空串。 */
  originProvider: string;
  /** 能否单独订阅（standalone_subscribable）。false = 只能随方案搭售。 */
  standaloneSubscribable: boolean;
  releaseVersion: string;
  releasedAt: string | null;
  /** 终端支持，opera 接入页写的 product_surfaces；没录为空数组。 */
  surfaces: string[];
  /** 该产品的套餐里对外开放自助购买的个数（plans.is_public）。 */
  publicPlanCount: number;
  /** 至少有一个 published 版本的套餐数（正式，不含只有草稿的）。 */
  publishedPlanCount: number;
  /** 套餐版本历史；产品级「发布历史」库里没有这个概念（见 ProductPlanVersionRecord）。 */
  planVersions: ProductPlanVersionRecord[];
  /**
   * 带理由跳过上线闸门的时刻；null = 正常过门。
   *
   * admin 这一页是运营**唯一**能看见「这个产品的接入门被绕过了」的地方——
   * 不显示，就会在不知情的情况下卖一个没验完的东西。理由本身在 audit_logs。
   */
  launchOverrideAt: string | null;
  /** 跳过当时尚未满足的 gate=launch 必填项；复验转满足后即不再出现。 */
  launchOverridePending: string[];
  tags: string[];
  meteringUnit: string;
  healthStatus: ProductCapabilityHealthStatus;
  integration: ProductCapabilityIntegration;
  metrics: ProductCapabilityMetricRule[];
  relatedSolutions: ProductCapabilityRelatedSolution[];
  releases: ProductCapabilityRelease[];
  solutionCount: number;
  planCount: number;
  releaseCount: number;
  modelPolicyCount: number;
  createdAt: string;
  updatedAt: string;
}

/** product.products.marketing jsonb 的单语部分（营销富字段,全部可缺）。 */
export interface ProductMarketingLocale {
  tagline?: string;
  value?: string;
  highlights?: string[];
  tags?: string[];
  industries?: string[];
  detail?: string;
}
/** 双语营销内容,官网据此渲染。 */
export interface ProductMarketingContent {
  zh?: ProductMarketingLocale;
  en?: ProductMarketingLocale;
  /** 推荐度 0–3(语言无关):官网未订阅产品卡右上角按数量画奖章;0/缺省不画。 */
  recommend?: number;
  /**
   * 预期发布日期(YYYY-MM-DD,语言无关):开发中的产品官网卡片底部显示「预期发布:日期」,
   * 运营手填;上线(ga/beta)后官网改用 products.released_at 自动显示,此字段忽略。
   */
  expectedReleaseAt?: string;
}
/** 产品目录:产品营销内容与呈现的写入体（业务字段,技术注册在 opera）。 */
export interface ProductContentWriteInput {
  marketing?: ProductMarketingContent | null;
  releaseStage?: string;
  isCustomerVisible?: boolean;
}

// ── 解决方案（product.solutions / solution_products / solution_plans）────────
// 设计：docs/20-specs/000-platform/admin/70-product-solutions.md（2026-08-31，TD-029 收口）。

/**
 * 与 products / plans 同一套生命周期值域，状态机同 product.products：
 * draft → active ⇄ inactive，任一 → deprecated（终态）。
 * 此前的 active/draft/archived 三态是 mock 口径，随去 mock 废止。
 */
export type ProductSolutionStatus =
  | "draft"
  | "active"
  | "inactive"
  | "deprecated";
/** 由 solutions.is_public 投影：public = 对外售卖开放，internal = 仅内部。 */
export type ProductSolutionVisibility = ProductCapabilityVisibility;
export type ProductSolutionCapabilityType = ProductCapabilityType;
export type ProductSolutionCapabilitySource = ProductCapabilitySource;
/**
 * 方案档位 = 五档商业阶梯本身（@vxture-platform/shared `TIERS`，product_220 §1）。
 *
 * 2026-07-08 曾裁定方案档位（free/pro/enterprise/custom）与商业阶梯是两个概念、不得
 * 合并——那是 mock 时代的展示轴。2026-08-30 owner 定案：服务套餐 = 既有 plan 绑到方案
 * 的一个档位，`product.solution_plans.tier` 的 CHECK 与 `plan_components.tier` 同源，
 * 两者就是同一个东西了。
 */
export type ProductSolutionTierCode = Tier;

export interface ProductSolutionCapability {
  /** product id（内部句柄，仅作 key，不展示）。 */
  id: string;
  productCode: string;
  productName: string;
  productType: ProductSolutionCapabilityType;
  source: ProductSolutionCapabilitySource;
  /** 该产品在方案里扮演的角色（solution_products.role，展示文案）。 */
  role: string;
  status: ProductCapabilityStatus;
  sort: number;
}

/** 方案的一个档位 = 绑在该档上的既有 plan 的投影。 */
export interface ProductSolutionTier {
  tierCode: ProductSolutionTierCode;
  /** plan_name。 */
  tierName: string;
  /** plan.description。 */
  summary: string;
  /** plan.status。 */
  status: ProductSolutionStatus;
  /** plan.is_public。 */
  isPublic: boolean;
  /** 绑定的 plan id（重绑时回送，不展示）。 */
  planId: string;
  planCode: string;
  /** 当前版本月付价的展示串；无价格行 → 「合同报价」。 */
  priceLabel: string;
  /** free = 价格为 0；contract = 无价格行；其余 paid。筛选用，不要拿 priceLabel 去匹配。 */
  priceKind: "free" | "paid" | "contract";
}

export interface ProductSolutionRecord {
  /** solution id（内部句柄，不展示；地址栏走 solutionCode）。 */
  id: string;
  solutionCode: string;
  solutionName: string;
  description: string;
  industry: string;
  scenario: string;
  customerSegment: string;
  status: ProductSolutionStatus;
  visibility: ProductSolutionVisibility;
  ownerTeam: string;
  /** 绑定 plan 的 active/trialing 订阅数（metering.subscriptions）。 */
  subscriptionCount: number;
  /** 上述订阅去重后的租户数。 */
  activeTenantCount: number;
  /** MRR，定义见 products.router `MRR_MONTHLY_EXPR` 注释。 */
  monthlyRevenue: number;
  tags: string[];
  products: ProductSolutionCapability[];
  tiers: ProductSolutionTier[];
  createdAt: string;
  updatedAt: string;
}

export type ProductSolutionServicePlanSummary = ProductSolutionTier;

export interface ProductSolutionDetailRecord extends ProductSolutionRecord {
  deliveryMode: string;
  deliveryBoundaries: string[];
  relatedServicePlans: ProductSolutionServicePlanSummary[];
}

/** POST /solutions（solutionCode 必填）与 PUT /solutions/:code（改字段）共用。 */
export interface ProductSolutionWriteInput {
  solutionCode?: string;
  solutionName?: string;
  description?: string | null;
  industry?: string | null;
  scenario?: string | null;
  customerSegment?: string | null;
  ownerTeam?: string | null;
  tags?: string[];
  deliveryMode?: string | null;
  deliveryBoundaries?: string[];
  isPublic?: boolean;
}

/** PUT /solutions/:code/products 的一项：productCode 或 productId 二选一。 */
export interface ProductSolutionProductInput {
  productId?: string;
  productCode?: string;
  role?: string | null;
  sort?: number;
}

/** PUT /solutions/:code/plans/:tier：planId 或 planCode 二选一。 */
export interface ProductSolutionPlanBindInput {
  planId?: string;
  planCode?: string;
}

export interface ProductServicePlanPrice {
  priceLabel: string;
  price: number | null;
  /** plan_prices 无划线价；恒 null。 */
  originalPrice: number | null;
  currency: string;
  /** cycle_unit month → monthly，year → yearly；其余周期或无价格行 → contract。 */
  periodType: ProductReleasePeriodType | "contract";
  periodValue: number;
}

export interface ProductServicePlanEntitlement {
  productCode: string;
  productName: string;
  productType: ProductSolutionCapabilityType;
  source: ProductSolutionCapabilitySource;
  /** 方案里的角色；不在方案产品清单里的组件用 component_role。 */
  role: string;
  /** true = 是该 plan 当前版本的组件；false = 在方案里但该套餐不含。 */
  included: boolean;
  /** 组件 quota JSON 的紧凑渲染（`key value` 以 · 连接；-1 → 不限）。 */
  quotaSummary: string;
  /** 组件开放的功能键（features）以 、 连接；不含时为空。 */
  note: string;
}

export interface ProductServicePlanDetailRecord {
  /** `${solutionCode}:${tierCode}`（合成键，不展示）。 */
  id: string;
  solutionCode: string;
  solutionName: string;
  industry: string;
  scenario: string;
  customerSegment: string;
  ownerTeam: string;
  tierCode: ProductSolutionTierCode;
  tierName: string;
  planCode: string;
  summary: string;
  status: ProductSolutionStatus;
  isPublic: boolean;
  /** 取价与权益所用的版本：优先 plans.current_version_id，否则最新版。 */
  versionNo: number | null;
  versionStatus: PlanVersionStatus | null;
  price: ProductServicePlanPrice;
  subscriptionCount: number;
  activeTenantCount: number;
  monthlyRevenue: number;
  deliveryMode: string;
  entitlements: ProductServicePlanEntitlement[];
  includedProductCount: number;
  excludedProductCount: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * 订阅记录上的档位：绑在方案上的 plan 用五档码；plan 组件没有可识别档位
 * （bundled 组件、越梯的 override）时为 custom——它是"谈出来的"，不在价目表上。
 */
export type SubscriptionTierCode = ProductSolutionTierCode | "custom";

export type TenantOperationStatus =
  | "trial"
  | "active"
  | "suspended"
  | "cancelled";
export type TenantOperationType = "company" | "individual";
export type TenantVerificationStatus =
  | "unverified"
  | "pending"
  | "verified"
  | "rejected";
export type TenantRiskLevel = "normal" | "follow_up" | "high";

/**
 * 租户成员（详情投影 `members[]`）。
 *
 * 值域照 `tenancy.tenant_memberships.status` CHECK（active/suspended/removed），
 * `removed` 在读取时过滤；库里**没有** `invited`——受邀未加入的人在
 * `tenancy.invitations`，不是成员，旧契约里那个档位从没有过来源（2026-08-30）。
 * `lastActiveAt/Ip` 来自 `session.auth_sessions`（realm=customer，最近一条），
 * 与账号页同一口径；没有会话就是 null，不用 updated_at 冒充。
 */
export interface TenantOperationMember {
  /** membership id，React key 用，不展示。 */
  id: string;

  /** 用户可视码（10 位 user_no）。上屏带 `U-`；没取到为 null。 */
  userNo: string | null;
  /**
   * 登录句柄 `account.users.account`（如 `stonesmoker`）。
   * **不是主体码，不加 U- 前缀。** 原来叫 accountCode，而 accounts.router
   * 里同名字段装的是 user_no——同名不同义，已按值改名。
   */
  account: string;
  name: string;
  email: string;
  /** 明文（运营者即管理员，不遮）；没取到为 null。 */
  phone: string | null;
  role: string;
  roleCode: string;
  status: "active" | "suspended";
  joinedAt: string;
  lastActiveAt: string | null;
  lastActiveIp: string | null;
}

/**
 * 租户视角的订阅（详情投影 `subscriptions[]`）。
 *
 * 状态值域直接用 `@vxture-platform/shared` 的七值（与订阅列表页同一份），
 * 不再自建 `trial/past_due` 那套——TD #33 记的契约漂移在这里收口（2026-08-30）。
 * 金额是 `subscriptions.pay_amount`（每期实付），不再折算「月收入」：折算是
 * 派生数，且旧页面拿它乘月数造出过一个「累计收入」。
 * `releaseName / seats` 库里没有来源，删除。
 */
export interface TenantOperationSubscription {
  /** 内部 id，React key 用，不展示。 */
  id: string;
  /** 购买单号（可视码）；trial/free/运营开通为 null。 */
  orderNo: string | null;
  /** 套餐 primary 组件的产品名，按 sort_order 排。 */
  productNames: string[];
  planName: string | null;
  planVersion: number | null;
  kind: "paid" | "trial" | "free";
  status: SubscriptionStatus;
  cycleUnit: "day" | "week" | "month" | "year" | "perpetual";
  cycleCount: number;
  payAmount: number | null;
  currency: string;
  autoRenew: boolean;
  startedAt: string;
  endsAt: string | null;
  nextRenewalAt: string | null;
}

/**
 * 租户当月用量（详情投影 `usage[]`），按 metric_key 跨 workspace/产品聚合。
 *
 * `monthUsage` 读 `metering.usage_summary_months`（当前自然月，看板口径，非计费依据）；
 * `quotaLimit/quotaUsed` 读活跃且未过期的 `metering.quota_pools`（权益水位，按订阅
 * 锚定周期推进），没有池就是 null。旧契约的 `label/trend/status` 没有来源
 * （趋势是编的、语气是派生的），删除；展示层按 used/limit 自己算百分比。
 */
export interface TenantOperationUsageMetric {
  metricKey: string;
  unit: string | null;
  monthUsage: number;
  quotaLimit: number | null;
  quotaUsed: number | null;
}

/**
 * 租户审计事件（详情投影 `auditEvents[]`），接 `support.audit_logs`（tenant_id 维度）。
 * `result` 直接是库的三值 CHECK（success/failure/denied），不再改写成语气词。
 */
export interface TenantOperationAuditEvent {
  id: string;
  action: string;
  actor: string;
  at: string;
  result: "success" | "failure" | "denied";
}

export interface TenantOperationTicket {
  id: string;
  title: string;
  status: "open" | "processing" | "blocked" | "closed";
  priority: "p0" | "p1" | "p2" | "p3";
  updatedAt: string;
}

export interface SupportTicketRecord extends TenantOperationTicket {
  tenantId: string;
  tenantCode: string;
  tenantName: string;
  tenantType: TenantOperationType;
  tenantStatus: TenantOperationStatus;
  tenantRiskLevel: TenantRiskLevel;
  region: string;
  industry: string;
  ownerName: string;
}

export interface TenantOperationRecord {
  /** 租户标识的内容哈希；null = 没传过，界面画平台默认图。 */
  logoHash: string | null;
  id: string;
  tenantCode: string;
  tenantName: string;
  displayName: string;
  tenantType: TenantOperationType;
  status: TenantOperationStatus;
  verifiedStatus: TenantVerificationStatus;
  verificationSubmittedAt?: string | null;
  verifiedAt?: string | null;
  riskLevel: TenantRiskLevel;
  region: string;
  industry: string;
  scale: string;
  ownerName: string;
  ownerEmail: string;
  contactName: string;
  contactPhone: string;
  createdAt: string;
  /** 成员在 customer realm 的最近会话活动（session.auth_sessions）；没有会话为 null。 */
  lastActiveAt: string | null;
  memberCount: number;
  activeMemberCount: number;
  /** 活跃成员里持 tenant 作用域 owner/manager 角色的人数。 */
  adminCount: number;
  /** 权益仍在的订阅数（active/expiring/trialing/overdue）。 */
  subscriptionCount: number;
  /** 上述订阅套餐 primary 组件去重后的产品数。 */
  productCount: number;
  /** 本自然月 billing.payments pay_status=paid 的实付合计（毛额，不扣退款），与首页看板同口径。 */
  monthlyRevenue: number;
  /** 全周期同口径实付合计。 */
  totalRevenue: number;
  /** support.tickets 未结（open/pending/in_progress/reopened）数。 */
  ticketOpenCount: number;
  /** support.tickets 总数（含已关闭，不含软删）——未结数的分母。 */
  ticketTotalCount: number;
  /** 租户**自己写的简介**（tenant_profiles.description）。不是运营备注。 */
  notes: string;
}

/**
 * 详情投影 = 列表投影 + 五段跨域明细。列表（500 行）不带这些数组：带了就得
 * 要么每行再打五条查询、要么放空数组冒充「没有」——后者正是 2026-08-30 拆掉的
 * 那批占位。与 SubscriptionOperationDetailRecord / OrderOperationDetailRecord 同一做法。
 */
/** 租户下的工作空间（tenancy.workspaces）。只随详情返回。 */
export interface TenantOperationWorkspace {
  id: string;
  /** 可视码 workspace_no（十位）——界面上不展示 UUID。 */
  workspaceCode: string;
  name: string;
  isDefault: boolean;
  status: string;
}

export interface TenantOperationDetailRecord extends TenantOperationRecord {
  members: TenantOperationMember[];
  subscriptions: TenantOperationSubscription[];
  usage: TenantOperationUsageMetric[];
  auditEvents: TenantOperationAuditEvent[];
  /** 未结工单（与 ticketOpenCount 同一过滤），按优先级再按更新时间。 */
  tickets: TenantOperationTicket[];
  /**
   * 运营内部备注（admin.tenant_operator_notes）。**租户看不到。**
   *
   * 与 `notes` 不是一回事：那一个是租户自己写的简介。2026-09-21 之前
   * 这一页把 `notes` 挂在「运营备注」标题下，同一段文字贴着两个含义相反的标签。
   * 只在详情上：列表查询不带它。
   */
  operatorNotes: {
    body: string;
    updatedAt: string | null;
    updatedBy: string | null;
  };
  /** 空数组 = 直属租户（没有工作空间），界面据此隐藏工作空间下拉。 */
  workspaces: TenantOperationWorkspace[];
}

// 工单时间线事件（评论 / 指派 / 状态变更），append-only 事件流。
export interface TicketCommentRecord {
  id: string;
  ticketId: string;
  eventType: string;
  actorType: string;
  actorId: string | null;
  actorName: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

// 租户成员（tenant_memberships join account.users + access.roles）。
export interface TenantMemberRecord {
  membershipId: string;
  userId: string;
  name: string;
  /** 用户可视码（10 位 user_no）。上屏带 `U-`。 */
  userNo: string | null;
  /** 登录句柄。**不是主体码，不加前缀。** */
  account: string;
  email: string;
  /** 明文（运营者即管理员，不遮）；没取到为 null。 */
  phone: string | null;
  userStatus: string;
  roleId: string;
  roleScope: string;
  roleCode: string;
  roleName: string;
  status: string; // active | suspended | removed
  title: string | null;
  department: string | null;
  createdAt: string;
  updatedAt: string;
  /** customer realm 最近会话活动（session.auth_sessions）；没有会话为 null，不用 updatedAt 冒充。 */
  lastActiveAt: string | null;
  lastActiveIp: string | null;
}

// 租户实名审核（kyc.tenant_verifications join tenancy.tenants）。
export interface TenantVerificationRecord {
  id: string;
  tenantId: string;
  tenantNo: string;
  tenantName: string;
  tenantType: string; // personal | organization
  tenantStatus: string; // active | suspended | deleted
  verificationType: string; // individual | enterprise
  /** 认证方式(2026-09-06):lite 简易 / face 法人扫脸 / documents 提交资料。 */
  verificationMethod: string;
  /** 申报的企业名称;历史行可能为 null。 */
  companyName: string | null;
  businessLicenseNo: string | null;
  businessLicenseImageRef: string | null;
  legalPersonName: string | null;
  status: TenantVerificationStatus; // unverified | pending | verified | rejected
  reviewerId: string | null;
  reviewedAt: string | null;
  rejectReason: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * 订阅态直接采用 `@vxture-platform/shared` 的六值，**不再自建一份**。
 *
 * 自建那份与权威差两个词，而其中一个是错译：admin 把库里的 `expired`（权益已终止）
 * 映射成 `overdue`（欠费宽限、权益仍在），两者含义正好相反；库里真正的 `overdue`
 * 反而没有分支，落进 `default` 显示成"正常"。声明里还有个 `expiring`（即将到期），
 * 没有任何 router 产出过它——幻影值，配了颜色但永远不出现。
 *
 * 值域权威在 @shared，DDL 与它对齐由 guardrail 校验；产品侧对齐它，不反向迁就。
 */
export type SubscriptionOperationStatus = SubscriptionStatus;
export type SubscriptionOperationCycle = "monthly" | "yearly" | "once";
export type SubscriptionOperationQuotaRisk = "normal" | "warning" | "danger";
export type SubscriptionOperationAction =
  | "renew"
  | "suspend"
  | "resume"
  | "cancel";
export type SubscriptionSolutionAssociationSource =
  | "solution"
  | "industry_rule"
  | "legacy_plan";

export interface SubscriptionOperationQuotaSnapshot {
  /**
   * 产品席位上限（主组件口径）。**null = 读不到**，界面显示「—」不显示 0——
   * 「一个人都不能用」和「没读到」不是一件事，而这个字段此前正是写死的 0。
   * -1 = 无限（目录哨兵）。
   */
  maxUsers: number | null;
  /** 当前占着这条订阅席位的人数。 */
  seatUsed: number;
  periodTokens: number;
  usedTokens: number;
  usageRate: number;
  quotaCycle: SubscriptionOperationCycle;
  allowedModelCount: number;
  allowCustomModel: boolean;
  risk: SubscriptionOperationQuotaRisk;
}

export interface SubscriptionSolutionAssociation {
  solutionCode: string | null;
  solutionName: string;
  tierCode: SubscriptionTierCode;
  tierName: string;
  source: SubscriptionSolutionAssociationSource;
  note: string;
}

export interface SubscriptionEntitlementSnapshot {
  productCode: string;
  productName: string;
  productType: ProductSolutionCapabilityType;
  source: ProductSolutionCapabilitySource;
  included: boolean;
  quotaSummary: string;
  note: string;
}

export interface SubscriptionOperationEvent {
  id: string;
  title: string;
  description: string;
  actor: string;
  at: string;
  tone: "success" | "warning" | "danger" | "neutral";
}

export interface SubscriptionOperationRecord {
  id: string;
  subscriptionCode: string;
  orderNo: string | null;
  tenantId: string;
  tenantCode: string;
  tenantName: string;
  tenantType: TenantOperationType;
  tenantStatus: TenantOperationStatus;
  region: string;
  industry: string;
  solutionCode: string | null;
  solutionName: string;
  servicePlanCode: string;
  servicePlanName: string;
  /** 机器可读的等级码。`tierName` 是展示名（已本地化），做不了映射。 */
  tierCode: SubscriptionTierCode;
  tierName: string;
  status: SubscriptionOperationStatus;
  rawStatus: string;
  cycleType: SubscriptionOperationCycle;
  autoRenew: boolean;
  currency: string;
  payAmount: number;
  monthlyRevenue: number;
  quota: SubscriptionOperationQuotaSnapshot;
  operatorName: string;
  operationHint: string;
  startAt: string;
  endAt: string | null;
  /**
   * **有效到期日** = `endAt` + 进行中那一次暂停已累计的时长（2026-09-25 步骤三）。
   *
   * 顺延在恢复时才结算进 `endAt`，所以冻结期间 `endAt` 仍是暂停前那个值。判「能不能恢复」
   * 要用这一个——照 `endAt` 判会把「停期间到期了」的订阅灰掉，而服务端已经放行。
   * 展示到期时间仍用 `endAt`（那是账上的事实）。
   */
  effectiveEndAt: string | null;
  trialEndAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * 进行中的那一次暂停（metering.subscription_suspensions，未闭合的一条）。
 *
 * `extendsTerm` 是这一次暂停开始时按原因定下的，**不是每次现算**：政策以后可能改，
 * 但已经发生的那一次暂停不该被改写。null = 没在暂停，或存量冻结行没有 episode
 * （原因轴是 2026-09-25 才加的）——界面显示「—」。
 */
export interface SubscriptionSuspensionSnapshot {
  reason: string;
  reasonNote: string | null;
  extendsTerm: boolean;
  pausedAt: string;
  /**
   * 运营填的预计恢复时间（选填）。客户界面据此倒计时；null = 没填，只显示已暂停多久。
   * **不是**用最长暂停期算出来的——那是内部处置阈值，不是对客户的承诺。
   */
  expectedResumeAt: string | null;
}

export interface SubscriptionOperationDetailRecord extends SubscriptionOperationRecord {
  solutionAssociation: SubscriptionSolutionAssociation;
  entitlementSnapshot: SubscriptionEntitlementSnapshot[];
  operationTimeline: SubscriptionOperationEvent[];
  /** 现在为什么停着；不在暂停中则为 null。 */
  suspension: SubscriptionSuspensionSnapshot | null;
}

export type OrderOperationStatus =
  | "pending"
  | "pending_verify"
  | "confirmed"
  | "overdue"
  | "closed"
  | "abnormal"
  // product_321 §4.2 — non-terminal money states surfaced to operators:
  | "paid_unprovisioned"
  | "partial_pending"
  // 收过钱又退了出去，与「未付就关掉」不是一档（此前两者都是 closed）。
  | "refunded";
export type OrderPaymentStatus =
  | "not_required"
  | "unpaid"
  | "pending"
  | "pending_verify"
  | "paid"
  | "partial"
  | "failed"
  | "closed"
  | "refunding";
export type OrderPaySource =
  | "online"
  | "offline"
  | "voucher"
  | "balance"
  | "none";
export type OrderOfflinePaymentType = "bank_transfer" | "cash" | "other";

export interface OrderInvoiceItemRecord {
  id: string;
  itemName: string;
  itemType: string;
  itemUnit: string | null;
  quantity: number;
  unitPrice: number;
  totalAmount: number;
  remark: string | null;
}

export interface OrderPaymentRecord {
  id: string;
  paymentNo: string;
  paySource: OrderPaySource;
  payMethod: string | null;
  offlinePayType: OrderOfflinePaymentType | null;
  offlinePayerName: string | null;
  paidAmount: number;
  currency: string;
  paymentStatus: OrderPaymentStatus;
  paidAt: string | null;
  operatorName: string;
  remark: string | null;
}

export interface OrderOperationEvent {
  id: string;
  /**
   * 事件种类：billing.order_events.event_type（created / payment_declared / payment_rejected /
   * payment_confirmed / fulfilled / cancelled / order_expired / restored / refund_requested /
   * refund_approved / refund_rejected / refunded / refund_failed）或履约后订阅变更的
   * subscription_histories.change_type。界面按它选人话句式（i18n），不再把机器词直出。
   */
  kind: string;
  /** order = 订单阶段事件；subscription = 履约后的订阅变更（时间线里单独一组）。 */
  group: "order" | "subscription";
  actorType: "customer" | "operator" | "system";
  /** 操作者显示名（客户显示名 / 运营账号名）；系统或查不到为 null。永不下发 UUID。 */
  actorName: string | null;
  at: string;
  fromStatus: string | null;
  toStatus: string | null;
  /** 原始备注（驳回原因、作废理由等），界面作为句式参数或折叠详情。 */
  remark: string | null;
  tone: "success" | "warning" | "danger" | "neutral";
  /** @deprecated 机器词标题（= kind）。2026-09-27 起界面按 kind 走 i18n；留给尚未改造的读者。 */
  title: string;
  /** @deprecated 「from → to」或 remark；同上。 */
  description: string;
  /** @deprecated actorType 的别名；同上。 */
  actor: string;
}

export interface OrderOperationRecord {
  id: string;
  orderNo: string;
  tenantId: string;
  tenantCode: string;
  tenantName: string;
  tenantType: TenantOperationType;
  region: string;
  industry: string;
  solutionCode: string | null;
  solutionName: string;
  servicePlanCode: string;
  servicePlanName: string;
  tierName: string;
  subscriptionId: string;
  subscriptionStatus: SubscriptionOperationStatus;
  cycleType: SubscriptionOperationCycle;
  orderStatus: OrderOperationStatus;
  /** True when this cancelled/expired order was never activated and can be undone via restoreOrder. */
  restorable: boolean;
  paymentStatus: OrderPaymentStatus;
  paySource: OrderPaySource;
  payMethod: string | null;
  billId: string | null;
  billNo: string | null;
  billStatus: string | null;
  paymentId: string | null;
  paymentNo: string | null;
  amount: number;
  paidAmount: number;
  currency: string;
  operatorName: string;
  operationHint: string;
  /** Customer payment declaration on the in-flight leg (product_321 P1). */
  declaredPayment: {
    channel: string | null;
    payerName: string | null;
    transactionNo: string | null;
    remark: string | null;
    amount: number;
    declaredAt: string;
  } | null;
  // ── 2026-09-27 订单详情页重构补的字段（owner：运营/客服要一眼看出「什么单、卡哪步、我做什么」）──
  /** 订单意图（billing.orders.intent）：new 新订 / upgrade 升级 / renew 续订。 */
  intent: "new" | "upgrade" | "renew";
  /** 客户下单时选的自动续费（billing.orders.auto_renew），履约时写进订阅。 */
  autoRenew: boolean;
  /** 金额构成：标价 / 升级折抵 / 折抵溢出进预付款（billing.orders 三列）；amount 是应付。 */
  listAmount: number;
  creditAmount: number;
  leftoverAmount: number;
  /** 关闭原因（customer_cancel / operator_void / ttl_expired / refunded / backfill）；未关闭 null。 */
  closeReason: string | null;
  /**
   * 付款截止：只在待付款态有 expireAt（greatest(created_at, 最近 payment_rejected) + TTL）；
   * 客户申报后时钟冻结（frozen=true、expireAt=null）；其余状态 null。
   */
  paymentDeadline: { expireAt: string | null; frozen: boolean } | null;
  /**
   * 申报人：申报腿的 actor → account.users（显示名 / 邮箱 / 手机）。客服要联系的人
   * （owner 2026-09-27：必须放）。没有申报腿或查不到为 null。永不下发 UUID。
   */
  declaredBy: {
    displayName: string | null;
    email: string | null;
    phone: string | null;
  } | null;
  /** 租户联系人：优先 tenant_contacts.billing，没有则 primary；都没有 null。 */
  billingContact: {
    contactType: string;
    name: string;
    email: string | null;
    phone: string | null;
  } | null;
  /**
   * 履约后的订阅（可视码就是本单订单号，界面不显示 subscriptionId）。未履约 null——
   * 此前 subscriptionStatus 在未履约时给 `suspended`，界面把「还没开通」画成「暂停」。
   */
  fulfilledSubscription: {
    status: string;
    startAt: string | null;
    endAt: string | null;
    autoRenew: boolean;
  } | null;
  /** 最近一张退款单（product_330 §5）；null = 没申请过。部署偏斜下可能缺字段。 */
  refund?: OrderRefundSummary | null;
  createdAt: string;
  confirmedAt: string | null;
  updatedAt: string;
}

export interface OrderRefundSummary {
  id: string;
  refundNo: string;
  amount: number;
  reason: string | null;
  auditStatus: "pending" | "approved" | "rejected";
  auditRemark: string | null;
  refundStatus: "pending" | "processing" | "success" | "failed";
  currency: string;
  transferChannel: "bank_transfer" | "alipay" | "legacy" | "balance" | null;
  transferReference: string | null;
  transferDate: string | null;
  transferAttempt: number;
  hasRecipient: boolean;
  paymentSource: "cash" | "balance" | null;
  requestedAt: string;
  auditedAt: string | null;
  refundedAt: string | null;
}

export interface OrderOperationDetailRecord extends OrderOperationRecord {
  invoiceItems: OrderInvoiceItemRecord[];
  paymentRecords: OrderPaymentRecord[];
  operationTimeline: OrderOperationEvent[];
}

export type PaymentReconciliationStatus =
  | "normal"
  | "pending_verify"
  | "partial"
  | "overpaid"
  | "bill_cancelled"
  | "failed"
  | "unlinked";

export interface PaymentOperationRecord {
  id: string;
  paymentNo: string;
  tenantId: string;
  tenantCode: string;
  tenantName: string;
  tenantType: TenantOperationType;
  region: string;
  industry: string;
  billId: string | null;
  billNo: string | null;
  billStatus: BillingBillStatus | null;
  billType: BillingBillType | null;
  billPayableAmount: number;
  billPaidAmount: number;
  subscriptionId: string | null;
  orderNo: string | null;
  servicePlanName: string | null;
  tierName: string | null;
  paySource: OrderPaySource;
  payChannel: string | null;
  payMethod: string | null;
  offlinePayType: OrderOfflinePaymentType | null;
  offlinePayerName: string | null;
  totalAmount: number;
  paidAmount: number;
  currency: string;
  paymentStatus: OrderPaymentStatus;
  reconciliationStatus: PaymentReconciliationStatus;
  transactionId: string | null;
  /** 交易流水的**可视码**（TXN-…）。上屏、导出一律用它；transactionId 是内部 uuid。 */
  transactionNo: string | null;
  channelOrderNo: string | null;
  channelTransactionNo: string | null;
  offlineEvidenceUrl: string | null;
  statusMessage: string | null;
  remark: string | null;
  operatorName: string;
  paidAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type UsageMeteringRisk = "normal" | "warning" | "danger" | "anomaly";

export interface UsageMeteringRecord {
  id: string;
  tenantId: string;
  tenantCode: string;
  tenantName: string;
  tenantType: TenantOperationType;
  region: string;
  industry: string;
  subscriptionId: string | null;
  orderNo: string | null;
  servicePlanName: string | null;
  productCode: string;
  productName: string;
  productType: string;
  metricCode: string;
  metricName: string;
  metricUnit: string;
  cycleMonth: string;
  usedValue: number;
  quotaValue: number;
  usageRate: number;
  // C15: no source at the usage_summary_months grain — tier is not surfaced on the
  // subscription join, and per-request/token breakdown (requestCount/inputTokens/
  // outputTokens) has no summary column (would need model-runtime usage, out of scope).
  risk: UsageMeteringRisk;
  lastSyncedAt: string;
  updatedAt: string;
}

export type PromotionOperationStatus =
  | "draft"
  | "archived"
  | "active"
  | "scheduled"
  | "expired"
  | "paused";
export type PromotionOperationType = "discount" | "coupon" | "campaign";

export interface PromotionOperationRecord {
  requiresCashFunding?: boolean;
  id: string;
  promotionCode: string;
  /** Explicit issuance prefix; promotionCode remains for older clients. */
  codePrefix?: string | null;
  /** Structured benefit data lets each client format its current language. */
  effect?: Record<string, unknown> | null;
  promotionName: string;
  promotionType: PromotionOperationType;
  /**
   * 原始券型（voucher_batches.kind）：discount / credit_voucher / invite /
   * redemption / extension / recharge_card。
   *
   * `promotionType` 是归并过的三型（把 invite / redemption / extension 一起算
   * campaign），分辨不出具体是哪种；发放弹窗要按券型改规则，所以留原值。
   */
  kind: string;
  batchStatus?: "draft" | "active" | "paused" | "archived";
  tenantId?: string | null;
  totalCount?: number;
  issuedCount?: number;
  status: PromotionOperationStatus;
  scopeLabel: string;
  discountLabel: string;
  redemptionCount: number;
  tenantCount: number;
  startsAt: string;
  endsAt: string | null;
  ownerName: string;
  description: string;
  updatedAt: string;
  // C15 removed (no clean source): planCode/planName/tierName (voucher_batches has
  // no plan linkage); originalPrice/salePrice/discountAmount/usedAmount (amounts
  // live per-kind in effect JSONB, not a uniform batch price — a proper voucher-
  // amount surface needs an effect-schema-aware design; registered TD-030).
}

export interface PromotionRedemptionRecord {
  id: string;
  redemptionNo: string;
  promotionCode: string;
  promotionName: string;
  kind: string;
  benefitLabel: string;
  walletTransactions: string[];
  subscriptionId: string | null;
  tenantId: string;
  tenantCode: string;
  tenantName: string;
  tenantType: TenantOperationType;
  orderNo: string | null;
  billId: string;
  billNo: string;
  billStatus: BillingBillStatus | null;
  servicePlanName: string | null;
  currency: string;
  orderAmount: number;
  discountAmount: number;
  payableAmount: number;
  // Redemptions are always customer self-service (voucher_redemptions.user_id is a
  // customer, not an operator) — "客户自助" is an honest constant, not a 0-stub.
  operatorName: string;
  redeemedAt: string;
  remark: string | null;
  // C15 removed (no source): status (voucher_redemptions has no status column — a
  // redemption row IS a completed redemption; the applied/reversed states never
  // existed in schema); tierName (not surfaced on the subscription join).
}

export interface CommerceOverviewMetric {
  key: string;
  label: string;
  /** 笔数。给了 `amount` 时它是"多少笔"，卡面把金额当读数、笔数当标。 */
  value: number;
  /** 金额型指标的金额。给了它，`value` 必须是对应的笔数。 */
  amount?: number;
  currency?: string;
  tone: "blue" | "green" | "amber" | "rose";
  /** 口径说明（表名 + 条件），落到 `MetricCard.help` 的 `?`，不进标。 */
  hint: string;
}

export interface CommerceOverviewRiskItem {
  id: string;
  title: string;
  detail: string;
  tone: "green" | "amber" | "rose";
  href: string;
}

export interface CommerceOverviewPlanRevenue {
  planName: string;
  subscriptionCount: number;
  revenueAmount: number;
  currency: string;
  // C15 removed (no source): tierName (not grouped by tier); paidAmount (was a dup
  // of revenueAmount = Σ subscriptions.pay_amount, misleading as "actually paid" —
  // real paid would need a payments join keyed by subscription); discountAmount
  // (never computed — hardcoded 0).
}

export interface CommerceOverviewSnapshot {
  generatedAt: string;
  metrics: CommerceOverviewMetric[];
  risks: CommerceOverviewRiskItem[];
  planRevenue: CommerceOverviewPlanRevenue[];
}

export type BillingBillStatus =
  | "unpaid"
  | "paying"
  | "paid"
  | "partial"
  | "cancelled"
  | "overdue";
export type BillingBillType = "normal" | "adjust" | "supplement" | "prepaid";
export type BillingBillAction =
  | "cancel"
  | "discount"
  | "mark_overdue"
  | "create_adjustment"
  | "create_supplement";
export type BillingInvoiceStatus =
  | "none"
  | "applying"
  | "auditing"
  | "issued"
  | "sending"
  | "finished"
  | "rejected"
  | "red";
export type BillingInvoiceType =
  | "special_vat"
  | "normal_vat"
  | "electronic"
  | "paper"
  | "other";
export type BillingInvoiceTaxType =
  | "enterprise"
  | "individual"
  | "government"
  | "other";
export type BillingInvoiceReceiptAction = "update_shipping" | "finish" | "red";

export interface BillingInvoiceReceiptRecord {
  bills?: { id: string; billNo: string; amount: string }[];
  companyInfo?: Record<string, unknown>;
  bankInfo?: Record<string, unknown> | null;
  addressInfo?: Record<string, unknown> | null;
  id: string;
  billId?: string;
  invoiceNo: string;
  invoiceType: BillingInvoiceType;
  invoiceTaxType: BillingInvoiceTaxType;
  invoiceTitle: string;
  taxNo: string | null;
  invoiceAmount: number;
  taxAmount: number;
  currency: string;
  invoiceStatus: BillingInvoiceStatus;
  statusRemark: string | null;
  invoiceCode: string | null;
  invoiceElectronicNo: string | null;
  invoiceFileUrl: string | null;
  issuedAt: string | null;
  expressCompany: string | null;
  expressNo: string | null;
  sendAt: string | null;
  auditorName: string;
  createdAt: string;
  updatedAt: string;
}

export interface BillingInvoiceLedgerRecord extends BillingInvoiceReceiptRecord {
  billId: string;
  billNo: string;
  billStatus: BillingBillStatus;
  billType: BillingBillType;
  billPayableAmount: number;
  billPaidAmount: number;
  tenantId: string;
  tenantCode: string;
  tenantName: string;
  tenantType: TenantOperationType;
  region: string;
  industry: string;
  subscriptionId: string | null;
  orderNo: string | null;
  servicePlanName: string | null;
  tierName: string | null;
  sourceLabel: "offline" | "invoice";
}

export interface BillingOperationEvent {
  id: string;
  title: string;
  description: string;
  actor: string;
  at: string;
  tone: "success" | "warning" | "danger" | "neutral";
}

export interface BillingRecord {
  id: string;
  billNo: string;
  tenantId: string;
  tenantCode: string;
  tenantName: string;
  tenantType: TenantOperationType;
  region: string;
  industry: string;
  subscriptionId: string | null;
  orderNo: string | null;
  servicePlanName: string | null;
  tierName: string | null;
  billCycle: string;
  cycleStartDate: string;
  cycleEndDate: string;
  billStatus: BillingBillStatus;
  billType: BillingBillType;
  invoiceStatus: BillingInvoiceStatus;
  invoiceNo: string | null;
  totalAmount: number;
  discountAmount: number;
  payableAmount: number;
  paidAmount: number;
  invoicedAmount: number;
  currency: string;
  paymentMethod: string | null;
  transactionNo: string | null;
  operationRemark: string | null;
  operatorName: string;
  paidAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BillingDetailRecord extends BillingRecord {
  invoiceItems: OrderInvoiceItemRecord[];
  paymentRecords: OrderPaymentRecord[];
  invoiceReceipts: BillingInvoiceReceiptRecord[];
  operationTimeline: BillingOperationEvent[];
}

export type AccountOperationStatus =
  | "active"
  | "invited"
  | "locked"
  | "disabled";

export interface AccountTenantBinding {
  tenantId: string;
  tenantCode: string;
  tenantName: string;
  tenantType: TenantOperationType;
  role: string;
  isPrimaryOwner: boolean;
}

export interface AccountOperationRecord {
  /** 用户头像的内容哈希；null = 没传过，界面画平台默认图。 */
  avatarHash: string | null;
  id: string;
  /**
   * 用户可视码：**这一条真的是 `user_no::text`**（accounts.router 的 SQL 别名），
   * 上屏带 `U-`。
   *
   * 与租户成员那边区分开：那里同名的字段曾经装的是**登录句柄**
   * （`stonesmoker`），加了 U- 前缀后显示成 `U-stonesmoker`（owner 2026-09-21
   * 走查抳到）；那一边已按值拆成 `userNo` 与 `account`。
   */
  accountCode: string;
  displayName: string;
  email: string;
  phone: string | null;
  status: AccountOperationStatus;
  primaryTenantId: string;
  primaryTenantCode: string;
  primaryTenantName: string;
  primaryTenantType: TenantOperationType;
  role: string;
  tenantCount: number;
  registeredAt: string;
  activatedAt: string | null;
  lastActiveAt: string;
  lastActiveIp: string | null;
  lastActiveLocation: string;
  loginCount30d: number;
  tenantBindings: AccountTenantBinding[];
  /** 此刻有没有未过期的活跃会话（realm=customer）。「强制下线」拿它当门。 */
  online: boolean;
  verifiedStatus: AccountVerifiedStatus;
}

/**
 * 实名认证四态。值域的**权威在 @shared 的 `USER_KYC_STATUSES`**（对着
 * `chk_user_kycs_status`）——这里只是个别名，不再另抄一份字面量。
 */
export type AccountVerifiedStatus = UserKycStatus;

/** 一次登录尝试。**含失败**——查登录史正是为了看失败与换 IP。 */
export interface AccountLoginAttempt {
  id: string;
  /** session.login_attempts.result：开放集（success / bad_credentials / locked / …）。 */
  result: string;
  /** password / sms / oauth …… */
  authMethod: string;
  ip: string;
  createdAt: string;
}

/** 这个人报的工单。 */
export interface AccountTicket {
  ticketNo: string;
  title: string;
  /**
   * `support.tickets.status` 存的那**七**值（TICKET_STATUSES），不是队列视图
   * 的粗四值。账号页列的是记录、含终态票，而粗四值里 `blocked` 库里没来源、
   * `cancelled` 无处安放。
   */
  status: TicketStatus;
  priority: "p0" | "p1" | "p2" | "p3";
  createdAt: string;
  updatedAt: string;
}

/**
 * 账号详情 = 列表标量 + 三段明细。与租户详情同形：主行判 404 在前，明细并发。
 */
export interface AccountOperationDetailRecord extends AccountOperationRecord {
  /**
   * 这个人能用到的产品名，**已按人去重**：同一个产品在他三个租户里各订一份，
   * 对「他能用什么」来说仍是一个。数量取 `.length`，不另给字段。
   */
  productNames: string[];
  tickets: AccountTicket[];
  ticketOpenCount: number;
  ticketTotalCount: number;
  /** 近 50 次登录尝试（倒序）；界面默认只展开近 10 条。 */
  loginHistory: AccountLoginAttempt[];
}

// ── 运营待办（admin-bff GET /api/ops/todos；算法只有 @vxture/service-ops-todos 一份）──

/**
 * 待办的种类。判据全在服务端 SQL 里，页面与告警作业读同一份（owner 2026-09-28：
 * 「页面和作业读同一份，尤其运营端收到的信息和客户侧要完整一致」）。
 *
 * 2026-09-28 批 3 把七类扩到十九类（owner：「先把通知，信息，任务，提醒这些信息
 * 做全，做多，后续再订阅选择上再做筛选」）。这里是**页面侧的镜像**，与
 * `@vxture/service-ops-todos` 的 `OPS_TODO_KINDS` 同一份值域；页面对镜像之外的值
 * 不崩（`OpsTodosPage` 的 `kindType` / `taskSentence` 都有兜底分支），但会退成
 * 一句笼统的话——所以两边加类别要同一批做。
 *
 * **没有 `webhook_dead`**：全仓没有任何一处把 `provisioning.webhook_deliveries.status`
 * 写成 `dead`（services/commerce、services/provisioning、bff/platform-api 零命中），
 * 那一类的判据**永远不会命中**。摆一个恒空的类别等于在运营台上摆一张永远是 0 的卡，
 * 不如不摆——等真有写者了再同时加服务端判据与这里的值域。
 */
export type OpsTodoKind =
  // 收款链：同一张订单在运营侧五步里的四种停顿。
  | "confirm_payment"
  | "reprovision"
  | "follow_up_balance"
  | "order_pending_payment_aging"
  // 退款链：申请待审 → 已批待打款 → 处理中卡住 → 打款失败。
  | "refund_audit"
  | "refund_execute"
  | "refund_processing_stuck"
  | "refund_failed"
  // 租户：认证待审、风险待复核。
  | "verification"
  | "risk"
  // 工单：未关闭、以及已超出响应时限的那些。
  | "ticket"
  | "ticket_sla"
  // 订阅 / 发票 / 加油包：钱与权益的另外三条线。
  | "subscription_overdue"
  | "invoice_applying"
  | "invoice_approved"
  | "addon_pending_confirm"
  // 账号注销时钟：待处理的注销申请、以及即将到达清除期的那些。
  | "deletion_pending"
  | "purge_imminent"
  // 维护窗口已过计划结束时间（处置面在 opera，不在 admin）。
  | "maintenance_overdue";

/** 紧急 / 关注 / 一般。 */
export type OpsTodoSeverity = "rose" | "amber" | "blue";

/**
 * 「进展」列的档位；订单类按运营侧五步报第几步，其余只报一个状态词。
 *
 * 批 3 新增的那些一律是 **kind 的 camelCase**（`refund_execute` → `refundExecute`）。
 * 取名是机械规则而不是各自起名：这份值域在服务端与页面各有一份，唯一不会漂的
 * 取名法就是从 kind 机械派生。页面读不到某个档位时显示「—」而不是空白
 * （`OpsTodosPage` 的 `progressText`）——读不到与没有进展是两件事。
 */
export type OpsTodoProgress =
  | "pendingVerify"
  | "paidUnprovisioned"
  | "partialPending"
  | "refundAudit"
  | "verification"
  | "risk"
  | "ticketOpen"
  | "ticketProcessing"
  | "ticketBlocked"
  | "orderAging"
  | "refundExecute"
  | "refundProcessing"
  | "refundFailed"
  | "ticketSla"
  | "subscriptionOverdue"
  | "invoiceApplying"
  | "invoiceApproved"
  | "addonPendingConfirm"
  | "deletionPending"
  | "purgeImminent"
  | "maintenanceOverdue";

export interface OpsTodo {
  /**
   * `${kind}:${身份}`，稳定，可作 React key。
   *
   * **只当键用，任何场景不上屏**：十九类里的十八类身份就是 `subject.no`（可视码），
   * 但 `maintenance_overdue` 的称呼是运营自己填的窗口标题、不唯一，所以那一类的身份是
   * 窗口主键（UUID）。要显示的号一律取 `subject.no`。
   */
  id: string;
  kind: OpsTodoKind;
  severity: OpsTodoSeverity;
  priority: number;
  /**
   * 只给可视码（order_no / refund_no / tenant_no / ticket_no / invoice_no / …），
   * **绝不给 UUID**。
   *
   * `type` 是服务端的主体口径。页面只对两种做前缀化（`tenant` → `T-`、
   * `account` → `U-`），其余原样上屏，所以这个联合里出现镜像之外的值也不会错
   * ——它只是少一个前缀，不会变成一个假的号。
   */
  subject: {
    type:
      | "order"
      | "refund"
      | "subscription"
      | "invoice"
      | "addon"
      | "tenant"
      | "user"
      | "ticket"
      | "maintenance";
    no: string;
  };
  /**
   * 租户的可视属性。`type` 是页面口径 `individual` / `company`；`status` 与
   * `riskLevel` 是库里的枚举原值（`active` / `suspended` / … · `normal` /
   * `follow_up` / `high`），文案由页面按界面语言取；`region` / `industry` /
   * `scale` 是租户自填的自由文本。读不到就是 null，页面显示「—」或整段不占位，
   * 不拿默认档冒充事实。
   */
  tenant: {
    no: string | null;
    name: string;
    type: string | null;
    status: string | null;
    riskLevel: string | null;
    region: string | null;
    industry: string | null;
    scale: string | null;
  } | null;
  /** 申报人 / 申请人 / 联系人，有就带。 */
  applicant: {
    name: string | null;
    email: string | null;
    phone: string | null;
  } | null;
  /**
   * 收款：应收；退款：退款额；其他 null。`value` / `paid` 都是十进制字符串
   * （不转浮点）。`paid` 只有部分收款的尾款待办带——「已收多少」是客服打电话时
   * 要说的那个数；读不到就是 null，句子退回只说应收的那一版。
   */
  amount: { value: string; currency: string; paid: string | null } | null;
  product: { code: string; name: string; planName: string | null } | null;
  progress: OpsTodoProgress;
  /** ISO；等待起点按各类的规则由服务端取（申报 / 确认收款 / 退款申请 / 认证提交 / …）。 */
  waitingSince: string;
  /**
   * 服务端判定的「这一条已经超过它该被处理的时限」。判据在服务端（各类的时限
   * 不同），页面只负责让它**看得见**：danger 语气的「已超时」标 + 同一紧急度里排最前。
   *
   * 契约里必给，这里仍写成可选：旧版 BFF 回的旧形状会让它是 undefined，那时该退回
   * 「没超时」而不是渲染出一个 undefined——**读不到不等于超时**。
   */
  escalated?: boolean;
  /**
   * 升了几级（服务端：等待 / 阈值，封顶 12；`escalated` 即 `>= 1`）。
   *
   * 页面**不展示这个数**：一行上「超时 3 级」对运营不构成任何不同的动作，而严重度
   * 已经把升档的后果算进去了。记在契约里是为了别人来看时知道那枚标从哪来。
   */
  escalationStep?: number;
  /**
   * admin 内相对路径：/orders/{order_no} · /subscriptions/{order_no} ·
   * /tenants/{tenant_no} · /tickets/{ticket_no} · /accounts/{user_no} ·
   * /verifications · /invoices · /addon-orders。
   *
   * **可以是 null**：`maintenance_overdue` 的处置面在运维平台，admin 里没有维护窗口
   * 这一页；href 是**平面内**相对路径，给一个别的平面的路径等于在 admin 里点开 404。
   * 页面另外还会把两种「像路径但不能跳」的挡掉（见 `OpsTodosPage` 的 `safeHref`）：
   * 不是站内相对路径的，以及路径里带 UUID 的（**任何链接都不许出现 UUID**）——
   * 那时退到该类别的列表页，而不是一个点开 404 的假动作。
   */
  href: string | null;
  ticket?: { title: string; priority: string; status: string };
}
