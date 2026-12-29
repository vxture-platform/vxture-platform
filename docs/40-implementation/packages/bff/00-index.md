# BFF 层包文档

> Application 层。各入口的应用职责见 [BFF 层设计](../../../30-design/architecture/05-bff-layer.md)。端口分配使用飞书[端口登记表](https://vxturestudio.feishu.cn/wiki/WKubwvAVUiS14RkcwUncla11nlj)。

## 公共能力入口

| 包                                   | 职责                      |
| ------------------------------------ | ------------------------- |
| [Auth BFF](./30-auth.md)             | 中央 OIDC、身份与会话恢复 |
| [Gateway BFF](./50-gateway.md)       | 浏览器 API 路由转发       |
| [Platform API](./60-platform-api.md) | 产品接入及领域作业装配    |

## 门户 OIDC RP 装配

各门户的本地会话与本次请求的业务授权由对应 BFF 负责。会话职责见[中央会话与 RP 会话](../../../30-design/identity/020-session.md#当前中央会话与-rp-会话)。

| 包与代码入口                                                       | 职责                                               | 设计与验收                                                                                                  |
| ------------------------------------------------------------------ | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [Website BFF](./80-website.md)                                     | 公开产品、官网会话和入口衔接                       | [Website 规格](../../../20-specs/000-platform/website/00-index.md)                                          |
| [Console BFF](./40-console.md)                                     | 租户管理、订阅、账单、配额、用量与工单             | [Console 规格](../../../20-specs/000-platform/console/00-index.md)                                          |
| [Admin BFF](./10-admin.md)                                         | 平台运营、人工收退款及运营订阅                     | [Admin 规格](../../../20-specs/000-platform/admin/00-index.md)                                              |
| [@vxture/bff-arche](../../../../bff/arche-bff/src/app.module.ts)   | 平台治理入口与运营鉴权                             | [Arche 规格](../../../20-specs/000-platform/arche/00-index.md)                                              |
| [@vxture/bff-opera](../../../../bff/opera-bff/src/app.module.ts)   | 产品运营入口、治理授权与状态聚合                   | [Opera 管理 API](../../../20-specs/000-platform/opera/30-management-api.md)                                 |
| [@vxture/bff-tenant](../../../../bff/tenant-bff/src/index.ts)      | 按主机名装配客户门户登录、会话与业务入口           | [平台入口设计](../../../30-design/architecture/00-overview.md#4-platform-entrances-and-product-integration) |
| [@vxture/bff-workbench](../../../../bff/workbench-bff/src/main.ts) | Workbench Web 与桌面端的工作区授权、订阅及资源响应 | [工作区会话验收](../../../30-design/identity/020-session.md#工作区成员关系撤销)                             |

Workbench 的 Web 和桌面适配由同一个 BFF 提供，使用各自的会话边界。[实现说明](../../../../bff/workbench-bff/README.md)

## 共同约束

应用层装配领域操作、连接和事务。数据访问及接口依赖分别见 [BFF 数据访问说明](../../ai/05-bff-data-access-guide.md)和[包边界](../../../30-design/architecture/02-package-boundaries.md)。

## 历史资料

Varda 和 Agent 模板随各自产品仓维护。保留[旧 Agent BFF 模板说明](./20-agent-template.md)供历史核查。
