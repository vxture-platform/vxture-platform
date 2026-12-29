# Vxture Agent Context

> 这是仓内任务路由入口。先读[根目录 AGENTS.md](../../AGENTS.md)，再按任务进入目标包的导航指针和设计原件。

## 平台范围

本仓是 Vxture 企业 SaaS 平台的 pnpm workspace monorepo。门户经 BFF 使用平台服务，领域服务持有业务事实。各入口与 BFF 的对应关系见[平台架构总览](../30-design/architecture/00-overview.md#4-platform-entrances-and-product-integration)。

- Accounts 负责个人账号和资料。Console 面向租户的产品、订单、费用、配额、用量与工单管理。Workbench 面向 ruyin.work 和桌面端的日常订阅与产品访问。
- Website 承担公开产品展示。Admin 面向平台运营，Opera 和 Arche 分别承担产品运营与平台治理。Customer Portal 保留独立客户入口。
- Varda、Agent 模板及 Ruyin 的产品实现位于独立仓库。平台与产品通过接入契约对接，入口见[产品接入通则](https://vxturestudio.feishu.cn/wiki/BLiew6NUnix96zkmJrTcmUJ3nab)和[产品接入范本](https://vxturestudio.feishu.cn/wiki/VRi0wAooni0Kjnkj4PrcnHqNnlc)。

## 任务路由

| 任务                      | 入口                                                                                                                                                                                                                                                                                                                                      |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 平台当前状态和技术债      | [项目状态](../00-meta/30-status.md) · [技术债登记](../60-operations/10-tech-debt.md)                                                                                                                                                                                                                                                      |
| 术语和架构决策            | [术语表](../00-meta/20-glossary.md) · [架构决策](../30-design/decisions/00-index.md)                                                                                                                                                                                                                                                      |
| 层职责和包依赖            | [架构索引](../30-design/architecture/00-index.md) · [包边界](../30-design/architecture/02-package-boundaries.md) · [包实现索引](../40-implementation/packages/00-index.md)                                                                                                                                                                |
| 门户规格                  | [产品规格索引](../20-specs/00-index.md)                                                                                                                                                                                                                                                                                                   |
| 修改 BFF、Core 或领域服务 | [BFF 层](../30-design/architecture/05-bff-layer.md) · [Core 层](../30-design/architecture/03-core-layer.md) · [Service 层](../30-design/architecture/04-service-layer.md) · 目标包级导航                                                                                                                                                  |
| 账号、OIDC 与会话         | [身份认证](../30-design/identity/010-auth.md) · [会话](../30-design/identity/020-session.md) · [账号](../30-design/identity/050-account.md) · [Auth BFF 实现](../40-implementation/packages/bff/30-auth.md)                                                                                                                               |
| 租户、工作区和授权        | [租户与工作区](../30-design/identity/030-tenant.md) · [授权](../30-design/identity/060-authorization.md) · [Console 权限目录](../30-design/identity/070-tenant-console-permission-catalog.md)                                                                                                                                             |
| 订单、付款和计量          | [订单、支付和结算](../30-design/product_321_order-payment-and-settlement.md) · [计量数据模型](../30-design/data_commerce_200_metering.md)                                                                                                                                                                                                 |
| 产品登记、接入和权益      | [产品登记](../20-specs/000-platform/opera/40-product-registry.md) · [平台接入架构](../30-design/product_200_integration.md) · [产品接入通则](https://vxturestudio.feishu.cn/wiki/BLiew6NUnix96zkmJrTcmUJ3nab) · [产品目录与资源模型](../30-design/product_220_catalog-resource-model.md) · [产品矩阵](../30-design/product_100_matrix.md) |
| Opera 管理 API 和监测     | [管理 API](../20-specs/000-platform/opera/30-management-api.md) · [服务监测](../20-specs/000-platform/opera/20-service-monitor.md)                                                                                                                                                                                                        |
| Locale 与多语言           | [Locale 设计](../30-design/design_locale_100_overview.md) · [Core Locale 实现](../40-implementation/packages/core/50-locale.md)                                                                                                                                                                                                           |
| 数据库结构和迁移          | [数据库设计](../30-design/db/00-index.md) · [部署数据库目录](../../deploy/database/)                                                                                                                                                                                                                                                      |
| 部署和端口分配            | [部署索引](../50-deployment/00-index.md) · [端口登记表](https://vxturestudio.feishu.cn/wiki/WKubwvAVUiS14RkcwUncla11nlj)                                                                                                                                                                                                                  |
| 本地开发、测试和安全      | [开发环境](../40-implementation/development/10-setup.md) · [测试规范](../10-standards/160-testing.md) · [安全规范](../10-standards/150-security.md)                                                                                                                                                                                       |
| 合规及设计系统检查        | [合规审计](../60-operations/audit/00-index.md) · [Core 检查](../60-operations/audit/10-checklist-core.md) · [设计系统检查](../60-operations/audit/20-checklist-ds.md)                                                                                                                                                                     |

## 编码规范

- [编码规则](../40-implementation/ai/01-coding-rules.md)
- [代码风格](../40-implementation/ai/02-coding-style.md)
- [注释规范](../40-implementation/ai/03-coding-comments.md)
- [BFF 数据访问](../40-implementation/ai/05-bff-data-access-guide.md)
