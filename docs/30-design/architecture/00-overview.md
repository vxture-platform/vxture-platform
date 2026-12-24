# Vxture Platform Architecture Overview

**Version**: 1.4.0
**Last Updated**: 2026-12-22
**TypeScript**: 5.9.3
**ECMAScript**: ES2023

This document provides a **complete architectural overview** of the Vxture platform.

It is the entry point for understanding how the system is structured, how layers relate
to each other, and what principles govern the entire platform.

Read this document first. Refer to layer-specific documents for deeper detail.

---

# 1. What is Vxture

Vxture Platform is a TypeScript SaaS platform built as a pnpm workspace monorepo.
It supplies public entry points, tenant administration, daily product access, and
platform operations. Product teams own applications and private backends in their
own repositories and integrate through the existing product contracts.

---

# 2. Architectural Layers at a Glance

```text
Platform portals                       External product backends
       │ HTTP                                 │ Product integration contracts
       ▼                                      ▼
Portal BFFs                            Auth BFF / Platform API
       │                                      │
       └───────────► Domain services ◄────────┘
                     │   Business rules, transactions, and repositories
                     ▼
                  Core Infrastructure and Shared
```

Portal BFFs use the central identity service over HTTP. PostgreSQL stores domain facts and audit records. Redis supports session and other
runtime state. The [platform stack](../../../deploy/compose.platform.yml) shows
the application processes that host domain services and background jobs. Portal
dependencies on UI libraries and browser SDKs follow the
[package boundary rules](./02-package-boundaries.md).

---

# 3. Layer Summary

| Layer          | Location                                                                     | Responsibility                                             |
| -------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Presentation   | `portals/*`                                                                  | Platform web interfaces                                    |
| Application    | `bff/*`                                                                      | Consumer contracts, request authorization, and aggregation |
| Domain         | `services/*/*`                                                               | Business rules, state transitions, and repositories        |
| Infrastructure | `packages/core/*`, `packages/platform/*`, `packages/ai/model-runtime-client` | Server primitives, browser SDKs, and Model Runtime client  |
| Shared         | `packages/shared/*`                                                          | Utilities and types                                        |
| Design System  | `@vxture/design-*` registry packages                                         | UI primitives maintained in the design repository          |

---

# 4. Platform Entrances and Product Integration

| Entrance             | Application entry                                  | Responsibility                                                                                    |
| -------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Website and Accounts | `website-bff` and identity endpoints in `auth-bff` | Public product discovery and central sign-in                                                      |
| Console              | `console-bff`                                      | Tenant management across products, orders, billing, invoicing, quotas, usage, and support tickets |
| Workbench            | `workbench-bff`                                    | Daily subscription and product access for ruyin.work and the Ruyin desktop client                 |
| Admin                | `admin-bff`                                        | Platform operations, including manual collection, refunds, and operator-assisted subscriptions    |
| Opera and Arche      | `opera-bff` and `arche-bff`                        | Product operations and platform governance                                                        |
| Customer Portal      | `tenant-bff`                                       | Published tenant branding, host-bound sign-in, and member access to the tenant's bound workspace  |

Console and Workbench can both display subscriptions and entitlements. Their views
use common domain facts, and each application enforces its own scope and permissions.
Customer Portal serves the approved configuration for an exact tenant hostname.
Tenant BFF verifies current organization and workspace membership before returning
the workspace and its available applications. Console exposes configuration and
submission to authorized tenant users. Admin handles configuration and approval.
Auth owns the central session, and Tenant BFF owns the host-bound RP session.

A retirement decision requires evidence of actual consumers, an available replacement,
and a verified rollback path. For Customer Portal, verify the published hostname,
member access, sign-in and logout callbacks, and continuity of the published
configuration. Recent sign-in counts cover only one part of actual use.

External products integrate through Auth BFF and Platform API. Interface details
are maintained in the [product integration rules](https://vxturestudio.feishu.cn/wiki/BLiew6NUnix96zkmJrTcmUJ3nab)
and the [product integration template](https://vxturestudio.feishu.cn/wiki/VRi0wAooni0Kjnkj4PrcnHqNnlc).

---

# 5. BFF — The Central Bridge

The BFF (Backend For Frontend) layer is the **only communication path** between
frontend applications and backend services.

Portal BFFs serve their application surfaces and use shared identity or product
services where required.

What the BFF does:

- Validates authentication tokens and manages sessions
- Resolves and propagates tenant context
- Aggregates domain reads and infrastructure responses
- Shapes responses for the specific needs of its frontend consumer
- Routes requests to domain-specific router modules internally

What the BFF does not do:

- Own domain state transitions and transaction rules
- Import UI or platform SDK packages
- Execute product-specific model workflows
- Import implementation code from other BFFs

---

# 6. External Product Backends

Product-private backends own model workflows, product storage, and agent-specific
integrations in their respective repositories. They use platform identity, entitlements,
and metering through the published product integration contracts. See
[Agent Server architecture](./06-agent-server.md) for product-side design context.

---

# 7. Service Layer

The **Service Layer** contains the platform's **shared domain capabilities**.

Services implement reusable business logic that can be consumed by
multiple BFFs and exposed to portal and product consumers through application APIs.

While the **Core Layer** provides technical infrastructure
(configuration, tenant resolution, API primitives),
the **Service Layer** represents **business-level functionality**.

Examples include billing, subscriptions, support tickets, and
other domain services that are shared across the platform.

The three business chains each record a fact owner, a permitted writer, a
transaction or publication boundary, and a recovery owner. The deployed N08
baseline uses the following boundaries.

| Chain    | Domain facts and transaction boundary                                                                                                                                                                                                | Runtime boundary                                                                                                                                                     |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity | Account and organization services own account and membership facts. Auth owns central sessions and revocation. Each relying party owns its local session and recovery.                                                               | Auth BFF runs the central entry point. Its operations pool uses `svc_auth_bff` for the allowed authorization operations.                                             |
| Commerce | Billing owns independent invoice collection. Order-funded money, wallet entries, voucher changes, and related allocations keep their existing atomic transaction. The order domain records fulfillment failures and manual handover. | Admin BFF handles operator entry points. Platform API runs automatic order and refund recovery against the persisted facts.                                          |
| Metering | Raw usage and quota deductions retain their write and recovery paths. The five usage summaries are projections that can be rebuilt from raw events.                                                                                  | The summaries use `svc_usage_rollup`. Platform API still schedules the rollup and writes job status through its provisioning connection. Opera reads the job status. |

A separately deployed component requires a verified consumer contract, a
database role limited to its operation, and a record of its recovery and
rollback responsibilities. Before transferring a schedule, verify who starts
each run, how concurrent or late completions affect the reported state, and
how the previous owner resumes without losing pending work. Usage rollup is the
first candidate for this exercise. See the [service layer](./04-service-layer.md#independent-runtime-acceptance)
and [data access design](../platform/30-data-access.md).

---

Services are organized by **business domain** and live in the
top-level `services/` directory.

```
services/
  commerce/
    billing
    subscription

  support/
    ticket
```

Each service is published internally using the naming convention:

```
@vxture/service-{name}
```

Examples:

```
@vxture/service-billing
@vxture/service-subscription
@vxture/service-ticket
```

---

The Service Layer sits **between application layers and platform infrastructure**.

Typical dependency flow:

```
Frontend
   │
   ▼
BFF
   │
   ▼
Services
   │
   ▼
Core
```

Services depend only on **Core** and **Shared** packages and must remain
independent from application-specific code.

---

# 8. Package Architecture

All shared code lives in `packages/` under a consistent two-level structure:

```
packages/{group}/{name}/   →   @vxture/{group}-{name}
```

| Group                  | Purpose                                         | Key packages                                                                                                     |
| ---------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `shared`               | Cross-cutting utilities and types               | `@vxture/shared`                                                                                                 |
| `core`                 | Platform infrastructure primitives              | `core-api`, `core-auth`, `core-tenant`, `core-locale`, `core-config`, `core-utils`, `core-mail`, `core-database` |
| `model-runtime-client` | Shared Model Runtime capabilities (server-side) | `@vxture/model-runtime-client` (llm, rag, embedding, workflow)                                                   |
| `platform`             | 3rd-party client SDK wrappers                   | `platform-amap`, `platform-cesium`, `platform-browser`                                                           |
| `design`               | UI design system                                | `@vxture/design-system`                                                                                          |

Dependency direction within packages is strict:

```
design-system  →  shared
platform-*     →  shared
core-*         →  shared
model-runtime-client → shared
```

---

# 9. Dependency Rules

完整依赖边界规则见 [`02-package-boundaries.md`](./02-package-boundaries.md)。

---

# 10. Agent Lifecycle

Agent-server 逻辑遵循"成熟后晋升"路径：`agent-server/{agent}/` → `services/{domain}/{name}/`，经 BFF 后供全平台使用。AI 能力成熟后作为模块加入 `@vxture/model-runtime-client`。

详见 [`04-service-layer.md`](./04-service-layer.md)。

---

# 11. Agent Deployment Modes

Agent frontends support two deployment modes without changing their codebase:

**Standalone** — deployed as an independent web application with its own URL and routing.
Suitable for agents marketed as separate products.

**Embedded** — loaded inside `portals/admin` or `portals/console` as a micro-frontend module,
sharing the portal's shell, auth session, and theme.
Suitable for agents that are integral features of a portal experience.

Varda's earlier embedded deployment is historical. Current product builds and deployment
are owned by their respective repositories.

---

# 12. Infrastructure Decisions

**Monorepo**: pnpm workspace. Unified dependency management, shared build tooling,
cross-package TypeScript path aliases.

Nginx and the CDN handle static assets and reverse proxying. Gateway BFF routes
platform traffic in the deployed stack, and application BFFs enforce consumer-specific access.

**TypeScript**: Strict mode enforced across all packages. Two-level tsconfig inheritance
(`tsconfig.base.json` → per-package `tsconfig.json`).
Path aliases aligned with `packages/{group}/{name}/` structure.

**Type Imports/Exports**:

- Always use `import type` for type-only imports
- Always use `export type` for type-only exports in index files
- Never use `export *` for type-only files; explicitly list exports
- Value exports (functions, constants, classes) use regular `export`

---

# 13. Architecture Principles

**Separation of concerns** — each layer has one clear job. Business logic in services,
infrastructure in core, Model Runtime Client in packages/ai/model-runtime-client, UI in design-system.

**Dependency direction is law** — lower layers never depend on higher layers.
Violations break the architecture regardless of short-term convenience.

**BFF is the only door** — no frontend code reaches services or core directly.
The BFF is the enforced boundary between frontend and backend.

**Proven before shared** — agent-server logic is private until it proves reusable.
Premature promotion creates false stability guarantees.

**Agent independence** — each agent team owns its full stack. One agent's failure
must not affect other agents or the platform.

**Frontend/backend separation for agents** — `agent-studio/` and `agent-server/`
are kept apart by design. Different governance, deployment cadence, and dependency rules.

---

# 14. Document Map

| File                       | Contents                                |
| -------------------------- | --------------------------------------- |
| `00-overview.md`           | 本文档 — 平台架构总览                   |
| `01-monorepo.md`           | Monorepo 结构、工作区配置、各层目录规范 |
| `02-package-boundaries.md` | 各层依赖边界的权威参考                  |
| `03-core-layer.md`         | Core 层架构与职责                       |
| `04-service-layer.md`      | Service 层架构与晋升生命周期            |
| `05-bff-layer.md`          | BFF 层架构                              |
| `06-agent-server.md`       | Agent Server 层架构                     |
| `07-tech-stack.md`         | 技术栈选型与版本基线                    |

包级实现约束见 `docs/40-implementation/packages/`，其中 Design System 说明见 [`docs/40-implementation/packages/design/design-system.md`](../../40-implementation/packages/design/10-design-system.md)。编码和 TypeScript 规范见 `docs/40-implementation/ai/`，能力域设计见 `docs/30-design/`，工程合规审计见 `docs/60-operations/audit/`。

---

## Appendix: Portal Internal Architecture Notes

portals/website v2.0 架构要点（Content Registry、路由分组、Middleware 策略）见 [`docs/40-implementation/packages/portals/website.md`](../../40-implementation/packages/portals/30-website.md)。

---

End of document.
