# Portal 层包文档

> Presentation 层。入口职责与 BFF 的对应关系见[架构总览](../../../30-design/architecture/00-overview.md#4-platform-entrances-and-product-integration)。

## 包列表

| 包与代码入口                                                                    | 职责                                                 | 设计与验收                                                                                                  |
| ------------------------------------------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [Accounts](./40-accounts.md)                                                    | 登录、账号与个人资料                                 | [账号设计](../../../30-design/identity/050-account.md)                                                      |
| [Website](./30-website.md)                                                      | 官网及公开产品入口                                   | [Website 规格](../../../20-specs/000-platform/website/00-index.md)                                          |
| [Console](./20-console.md)                                                      | 租户全面管理，包括订单、账单、用量和工单             | [Console 规格](../../../20-specs/000-platform/console/00-index.md)                                          |
| [Admin](./10-admin.md)                                                          | 平台运营，包括人工确认收退款                         | [Admin 规格](../../../20-specs/000-platform/admin/00-index.md)                                              |
| [@vxture/arche](../../../../portals/arche/src/app/layout.tsx)                   | 平台治理界面                                         | [Arche 规格](../../../20-specs/000-platform/arche/00-index.md)                                              |
| [@vxture/customer-portal](../../../../portals/customer-portal/src/app/page.tsx) | 已发布的租户定制界面，经 Tenant BFF 登录和访问工作区 | [平台入口设计](../../../30-design/architecture/00-overview.md#4-platform-entrances-and-product-integration) |
| [@vxture/opera](../../../../portals/opera/src/app/layout.tsx)                   | 产品运营、监测与成本报表界面                         | [Opera 监测设计](../../../20-specs/000-platform/opera/20-service-monitor.md)                                |
| [@vxture/workbench](../../../../portals/workbench/src/app/page.tsx)             | 日常工作入口，展示订阅、权益及可用产品               | [平台入口设计](../../../30-design/architecture/00-overview.md#4-platform-entrances-and-product-integration) |

## 共同约束

- Portal 经对应 BFF 调用服务端能力。客户端包依赖使用[包边界规定的公开入口](../../../30-design/architecture/02-package-boundaries.md#11-portal-public-core-entrypoints)。
- 页面使用设计系统原语，由平台维护可复用的布局与工作区组件。页面与包验收入口见[测试策略](../../../10-standards/160-testing.md)。
