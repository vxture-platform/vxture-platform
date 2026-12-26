# Vxture Service Layer Architecture

**Version**: 1.4.0
**Last Updated**: 2026-05-14

## Overview

The **Service Layer** contains **shared platform domain services**.

Domain directories represent bounded contexts in the platform's
domain-driven architecture.

These are stable, reusable domain modules consumed by the BFF Layer and Agent Server Layer.
They represent business logic that has been **proven and promoted** from agent-server backends,
or platform capabilities that are shared across multiple consumers from the start.

Service directories are grouped by domain for organizational clarity,
but package names remain flat.

---

```
Example:

Directory:
services/commerce/billing

Package name:
@vxture/service-billing
```

---

# 1. Location

```
services/
├── commerce/               # Commerce domain
│   ├── billing/            # @vxture/service-billing
│   └── subscription/       # @vxture/service-subscription
├── identity/               # Identity domain
│   └── iam/                # @vxture/service-iam
├── notification/           # Notification domain
│   ├── mail/               # @vxture/service-mail
│   └── sms/                # @vxture/service-sms
├── support/                # Support domain
│   ├── ticket/             # @vxture/service-ticket
│   └── workers/            # @vxture/workers
└── tenant/                 # Tenant domain
    └── organization/       # @vxture/service-organization
```

Services live at the top level of the monorepo, not inside `packages/`,
because they are independent deployable domain modules rather than shared libraries.

The two-level structure `services/{domain}/{name}/` organizes services by business domain.
This makes domain ownership and navigability clear as the number of services grows.

---

# 2. Naming Convention

**Package names** follow a flat convention regardless of domain grouping:

```
@vxture/service-{name}
```

Examples:

```
@vxture/service-billing
@vxture/service-subscription
@vxture/service-iam
@vxture/service-mail
@vxture/service-sms
@vxture/service-ticket
@vxture/workers
@vxture/service-organization
```

The domain directory (`commerce/`, `support/`) is for **organization only**.
It does not appear in the package name. Consumers always import using `@vxture/service-{name}`.

---

# 3. Current Domain Groups

| Domain       | Directory                | Workspace packages                             |
| ------------ | ------------------------ | ---------------------------------------------- |
| Commerce     | `services/commerce/`     | Billing, Promotion, Provisioning, Subscription |
| Identity     | `services/identity/`     | Account, IAM, Organization                     |
| Notification | `services/notification/` | Dispatch, Mail, Notice, SMS                    |
| Operations   | `services/ops/`          | Ops Todos                                      |
| Platform     | `services/platform/`     | Customer Portal, Sharing                       |
| Support      | `services/support/`      | Review, Ticket, Workers                        |

**Adding a new service**:

1. Identify the appropriate business domain
2. Create `services/{domain}/{name}/`
3. Set `"name": "@vxture/service-{name}"` in `package.json`
4. No workspace config change needed — `services/*/*` already covers all domains

**Adding a new domain**:

1. Create `services/{new-domain}/` directory
2. Add first service inside it
3. No workspace config change needed

---

# 4. Internal Structure

```
services/{domain}/{name}/
├── package.json
├── tsconfig.json
└── src/
    ├── module/         # NestJS 模块定义 (*.module.ts)
    ├── service/        # Business logic and use cases (*.service.ts)
    ├── repository/     # Data access layer (*.repository.ts)
    ├── types/          # Domain types (*.types.ts)
    └── index.ts        # Single public export entry
```

---

# 5. Responsibilities

Service Layer handles:

- Shared business logic and domain rules
- Domain models and value objects
- Workflow orchestration within a domain
- Service APIs consumed by BFFs and agent backends

Service Layer must not handle:

- UI rendering or components
- Direct HTTP framework routing (belongs in BFF)
- AI model invocations (belongs in agent-server or ai-sdk)
- Cross-service orchestration (belongs in BFF aggregators)

---

# 6. Promotion Lifecycle

Service Layer packages originate in two ways:

**Promoted from agent-server**: Logic that starts in `agent-server/{agent}/` and proves
reusable across multiple agents or portals is extracted and promoted here.

```
Stage 1  agent-server/{agent}/              Agent-private, fast iteration
          ↓ proven reusable
Stage 2  services/{domain}/{name}/          Shared platform service with stability guarantees
          ↓ consumed via BFF
Stage 3  Any portal or agent accesses it through its own BFF
```

**Born shared**: Capabilities that are platform-wide from the start (billing, subscription, etc.)
are authored directly in `services/` without an agent-server stage.

---

# 7. Dependency Rules

Allowed:

```
@vxture/core-*
@vxture/shared
Database clients
External APIs
```

Forbidden:

```
Other @vxture/service-*   (no cross-service imports)
@vxture/bff-*
@vxture/model-runtime-client
@vxture/design-system
@vxture/platform-*
Any frontend code
```

Services must remain **isolated from each other**.
Cross-domain orchestration belongs in the BFF aggregator layer, not in services.

## Independent runtime acceptance

A domain package can be hosted by a BFF or a worker. Its public interface,
database grants, and business transaction remain separately reviewable.

| Chain    | Required evidence                                                                                                                                                                                                                                               |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity | Identify the owner of authorization records and the realm and workspace scopes. Prove grant, same-key replay, revocation, and RP recovery through existing sessions. A revoked workspace loses access while another authorized workspace remains usable.        |
| Commerce | Exercise Billing collection with its dedicated role. Verify atomic order, wallet, voucher, and refund allocation writes. Verify paid-order recovery, manual handover, and refund compensation across a process restart, with one effect per business operation. |
| Metering | Rebuild the five projections with the rollup role. Rehearse overlap, a missed run, transaction rollback, and catch-up. Confirm that the displayed heartbeat observes the current run and that Opera can detect silence and failure after a schedule transfer.   |

The rollout record identifies the current and candidate schedule owners, the
database role for each data path, and the component that reports health. It
also records how to stop the candidate and resume the previous schedule.
A rollback rehearsal proves that pending work can be resumed and durable
business effects remain idempotent. An independent rollup deployment remains a
candidate until those checks pass.

## Ownership across transaction boundaries

Record the service that owns each business fact, the state that survives a restart, and the caller responsible for resuming work. BFFs assemble the use case. A shared transaction is an explicit dependency when independent deployment is considered.

| Chain                   | Owned fact, commit and recovery                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity and visibility | Auth owns central sessions and RP logout delivery. Organization owns membership. Sharing commits the grant and invalidates the visibility anchor together. Provisioning receives the revocation notification after commit. Before enabling a new grant writer, verify which product consumes revocations and how a missed enqueue is recovered. Retain Customer Portal while its account and tenant flows and logout callback lack verified replacements or its usage is unknown.                                                  |
| Commerce                | Billing owns standalone invoice settlement. Order settlement commits payment, ledger, voucher and refund allocation facts under their existing transaction rules. The order domain resumes fulfillment and refunds from persisted state and events. Subscription owns entitlement changes. Fulfillment commits durable provisioning work with its entitlement change. Provisioning owns delivery attempts, leases and terminal state. Review other subscription writers against the same handoff before extracting either service. |
| Metering                | Token ingestion owns the raw event and its deduplication record. Quota deduction owns the commercial usage event. C3 returns the persisted commercial event ID when an already settled report is replayed. The independent rollup worker writes the five statistics projections using its dedicated role and records its own heartbeat. Provisioning stores heartbeat state, Opera reads it, and Platform API runs the alert check.                                                                                                |

[Session design](../identity/020-session.md) · [Sharing](../data_sharing_200_schema.md#4-invalidate-事件派生c3-42p43-实施) · [Order settlement](../product_321_order-payment-and-settlement.md) · [Metering](../data_commerce_200_metering.md)

### Existing inter-service dependencies

The inventory uses the signed `9f8f769` baseline. Each row identifies who owns the written facts and where a failure can be recovered.

| Dependency                      | Commit and recovery boundary                                                                                                                                                                                                                                                                                                         | Condition for changing the boundary                                                                                                                                                                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Subscription to Promotion       | The order transaction coordinates voucher reservations and redemptions with settlement. Promotion owns the voucher facts. Refund compensation consumes durable intents when required.                                                                                                                                                | Preserve the transaction for synchronous settlement effects. Verify rollback, same-key retry, and voucher compensation before changing the interface.                                                                                                                  |
| Subscription to Provisioning    | Subscription owns the entitlement. Fulfillment and other callers that supply a transaction commit the eligible provisioning intent with the entitlement. A compatibility branch can enqueue after commit. The reviewed active callers supply a transaction. Provisioning owns the queued delivery, lease, retry and terminal result. | Verify each caller against the point where its intent becomes durable. Exercise failure before enqueue, claim takeover and delivery deduplication before independent deployment.                                                                                       |
| Subscription to Notice          | Platform API resolves the tenant display identity and adapts the renewal alert to Notice. Subscription owns the alert input. Notice owns persistence and deduplication.                                                                                                                                                              | Verify the Admin and Opera audiences, the subscription and due-date key, and the effect of a notice write failure on renewal processing.                                                                                                                               |
| Notification Dispatch to Notice | Dispatch commits the first customer inbox row and the operator snapshot together. Platform API composes the queue and the Notice writer. Notice owns the published operator record and its deduplication. Account-security notifications stay outside mirroring.                                                                     | A bounded scheduler writes and acknowledges each notice in the same transaction. PostgreSQL releases uncommitted claims on disconnect. Retries keep the first snapshot and never invoke customer channels. A completed intent prevents republication after withdrawal. |
| Sharing to Provisioning         | Sharing commits revocation and visibility-anchor invalidation together, then attempts enqueue. A failed enqueue leaves the revocation effective. The expiry job processes expired grants and checks persisted revocations for missing delivery entries when an endpoint exists.                                                      | Verify active product consumers and their cache invalidation before enabling another grant writer. Verify same-key replay and consumer cache convergence.                                                                                                              |

[Order settlement](../../../services/commerce/subscription/src/service/order.service.ts) · [Entitlement and enqueue](../../../services/commerce/subscription/src/service/subscription.service.ts) · [Alert wiring](../../../bff/platform-api/src/notifications/operator-alerts.wiring.ts) · [Notification dispatch](../../../services/notification/dispatch/src/dispatcher.ts) · [Sharing revocation](../../../services/platform/sharing/src/service/sharing.service.ts)

---

# 8. Consumers

Services are consumed by:

| Consumer         | Access pattern                             |
| ---------------- | ------------------------------------------ |
| `bff/*`          | Direct package import inside BFF server    |
| `agent-server/*` | Direct package import inside agent backend |

Services are **never imported directly by frontend code** (`portals/`, `agent-studio/`).
Frontend layers access service data through their BFF over HTTP.

---

# 9. Example Usage

```ts
// Inside bff/* or agent-server/* only
import { createTicket } from "@vxture/service-ticket";
import { getBillingStatus } from "@vxture/service-billing";
import { getSubscription } from "@vxture/service-subscription";
```

Import paths use the package name `@vxture/service-{name}` only.
The domain directory path is never referenced in import statements.

---

# 10. Workspace Configuration

The `pnpm-workspace.yaml` entry for services:

```yaml
- services/*/*
```

This single glob covers all current and future domain subdirectories.
No workspace config change is needed when adding new services or domains.

---

# 11. AI Coding Rules

AI must:

- Keep services independent — no cross-service imports under any circumstance
- Never import from bff, ai-sdk, design-system, or platform packages
- Never expose services directly to frontend code
- Place cross-domain logic in BFF aggregators, not in services
- Promote agent-server logic to services only when it is proven reusable
- Place new services in `services/{domain}/{name}/` — identify the correct domain first
- Use `@vxture/service-{name}` as the package name — domain is directory-only
- Export all public APIs via `src/index.ts`
- Use domain-specific file naming: `*.types.ts`, `*.service.ts`, `*.repository.ts`
- No `any` types

---

# 12. Repository 层约束（数据访问隔离）

Repository 封装领域对数据库的访问与数据映射，使表结构变化止步于数据访问层。应用层装配连接和事务，业务入口通过领域操作读写业务事实。

## 12.1 分层职责

```
Handler（HTTP 入口，NestJS Controller）
    │  接收请求 → 调用 UseCase → 返回响应 DTO
    ▼
UseCase / Service（业务逻辑）
    │  编排规则 → 调用 Repository
    ▼
Repository（数据访问层）
    │  封装查询 → 映射到领域类型
    ▼
PostgreSQL
```

## 12.2 强制规则

**Repository 必须：**

- 封装聚合内查询和写入，将数据库行映射成领域类型或应用层所需的读模型。
- 在需要共享事务的路径接收同一个事务连接，由用例的事务所有者负责提交和回滚。
- 按聚合、读模型和事务职责设计接口，保留现有幂等、锁和补偿条件。

**Repository 禁止：**

- 包含任何业务逻辑（条件判断、规则计算）
- 跨聚合根做复杂联查——需要多聚合数据时，由 UseCase 多次调用不同 Repository 再合并
- 直接返回 Prisma 生成类型（`Prisma.XxxGetPayload<...>`）给 UseCase

**UseCase / Service 禁止：**

- `import { PrismaClient } from '@prisma/client'` 或任何 Prisma 类型
- 直接执行 `db.xxx.findMany(...)` 等 Prisma 调用
- 感知表名、字段名、`@@schema` 等数据库细节

## 12.3 领域类型与 Prisma 类型隔离

```ts
// ✅ Repository 输出领域类型（在 src/types/ 定义）
export interface Tenant {
  id: string;
  code: string;
  status: 'active' | 'suspended' | 'deleted';
  createdAt: Date;
}

// ✅ Repository 内部做映射
export class TenantRepository {
  async findById(id: string): Promise<Tenant | null> {
    const row = await this.db.tenant.findUnique({ where: { id } });
    if (!row) return null;
    return { id: row.id, code: row.tenantCode, status: row.status as Tenant['status'], createdAt: row.createdAt };
  }
}

// ❌ 禁止：UseCase 直接用 Prisma 类型
import type { Prisma } from '@prisma/client';               // 禁止
const tenant = await this.db.tenant.findUnique({ ... });   // 禁止
```

## 12.4 变更影响面规则

| 变化类型                      | 需要修改             | 止步层       | 前端感知 |
| ----------------------------- | -------------------- | ------------ | -------- |
| DB 列改名（`@map` 更新）      | Repository 映射逻辑  | Repository   | 无       |
| DB 表拆分 / 合并              | Repository 查询逻辑  | Repository   | 无       |
| 领域类型字段改名              | Repository + UseCase | Service 内部 | 无       |
| Service HTTP API 响应结构变更 | BFF 适配层           | BFF          | 无       |
| BFF 响应字段删除 / 改名       | 前端代码             | **前端**     | **有**   |

**验收**：Repository 和 UseCase 重构需验证 BFF 契约、授权、排序、幂等和可见性。涉及跨域资金或权益时，还需验证交易失败后各域状态一致。

## 12.5 仓储的包出口与事务所有者

默认由领域包装配自己的仓储。已有公共仓储出口保留给能指明具体调用点和职责的消费者。

| 当前消费者                         | 出口保留条件与验收                                                                                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Admin BFF 商业装配                 | 订单、订阅、账单与券由应用层选择各自连接并装配服务。迁移到领域工厂前，应验证同一连接或专用角色等价，覆盖结算、券核销和退款的回滚。                                             |
| Console 券兑换、订阅延期           | 当前使用开通仓储在商业事务内入队。`ProvisioningService.enqueue` 和 `enqueueEvent` 已支持接收事务连接。后续替换直接构造时需保留同一事务，并验证提交和回滚时权益与投递意图一致。 |
| Platform API 汇总装配和独立 worker | 汇总仓储由调度进程使用专用连接装配。保留出口期间核对两处调用与五级汇总、回滚、重算及作业交接。                                                                                 |
| Platform API 运营通告补投          | 作业通过 Dispatch 的领取事务调用 Notice 仓储，通告写入与确认同时提交。收窄出口前需覆盖领取接管、去重、Notice 故障回滚和撤回后的重放。                                          |

本机事务共享可通过领域操作或工厂表达。规划跨进程部署时，事务连接留在所有者进程，远端工作以已提交的意图、回执及同键重试交接。先核对实际调用、回滚、接管和生产可观测性，再调整公开出口。

[Admin 装配](../../../bff/admin-bff/src/providers/commerce-services.provider.ts) · [Console 券兑换](../../../bff/console-bff/src/lib/subscription-voucher-operation.ts) · [Console 延期](../../../bff/console-bff/src/lib/subscription-extension-operation.ts) · [独立汇总](../../../bff/platform-api/src/jobs/usage-rollup.worker.ts) · [通告补投](../../../bff/platform-api/src/jobs/operator-mirror-outbox.job.ts)

---

# 13. BFF 响应契约稳定性

BFF 是前端唯一可见的接口。BFF 响应字段一旦被前端消费，即构成**稳定契约**，不得在无通知的情况下删除或重命名。

## 13.1 契约演进规则

**允许（向后兼容）：**

- 新增响应字段（前端可选择消费）
- 将字段值范围扩大（如枚举新增值）
- 新增可选的请求参数

**不允许（破坏性变更）：**

- 删除响应字段
- 重命名响应字段
- 改变字段数据类型
- 缩小字段值范围（如移除枚举值）
- 将可选字段变为必填

## 13.2 破坏性变更的处理流程

```
1. 新旧字段并存（deprecation 期，≥ 1 个迭代周期）
       响应同时包含 oldField 和 newField
2. 前端迁移到 newField
3. 确认无调用方使用 oldField 后，移除
```

## 13.3 内部字段 vs 契约字段

BFF 响应中部分字段是内部实现细节，不应暴露为稳定契约。区分原则：

| 类型     | 特征                                         | 处理                                 |
| -------- | -------------------------------------------- | ------------------------------------ |
| 契约字段 | 前端业务逻辑依赖的字段（展示 / 判断 / 路由） | 按规则 13.1 保护                     |
| 内部字段 | 仅用于调试 / 运维的字段                      | 通过 `_debug` 前缀标识，前端不应依赖 |

## 13.4 跨层隔离的完整路径

```
DB schema 列改名
    ↓ 只改 Repository @map + 映射函数，领域类型不变
UseCase 调用 Repository，拿到领域类型
    ↓ 领域类型字段名变化只影响 UseCase 内部
Service HTTP API 响应（DTO）
    ↓ BFF 消费此响应，可做字段重命名 / 结构重组
BFF 响应（稳定契约）
    ↓ 前端只消费 BFF 响应
Frontend
```

每一层都有机会吸收下层的变化，前端只需关注 BFF 契约。

---

# 14. 数据库迁移安全规则

Repository 层配合以下迁移原则，保证线上零停机：

| 操作                          | 允许 | 注意                                      |
| ----------------------------- | ---- | ----------------------------------------- |
| 新增列（nullable 或有默认值） | ✅   | 存量数据自动兼容                          |
| 新增表                        | ✅   | 无影响                                    |
| 列改名（双写过渡）            | ⚠️   | 先新增列 → 双写 → 迁移数据 → 删旧列       |
| 删除列                        | ⚠️   | Repository 必须先停止读写该列，再发布迁移 |
| 新增非空列（无默认值）        | ❌   | 禁止直接操作，必须先设默认值或分步迁移    |
| Platform DB 锁表超过 1 秒     | ❌   | 必须使用 `CONCURRENTLY` 或分批操作        |

---

**Version**: 1.4.0
**Last Updated**: 2026-05-14
