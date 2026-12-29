# Service 层包文档

> @layer `Domain` | 框架：NestJS | 按领域分组，由 BFF 或作业入口装配
> 架构层参考：[`docs/30-design/architecture/04-service-layer.md`](../../../30-design/architecture/04-service-layer.md)

---

## 包列表

### Model 域

**已退役**（2026-07-28，拆仓至 `vxture-atlas`）：见 [`model-platform.md`](./40-model-platform.md)。所有 agent-server 的 LLM 调用仍必须经过 Atlas，只是它不再是本仓的一个包。

### Identity 域

| 包                                        | 路径                              | 职责                                       |
| ----------------------------------------- | --------------------------------- | ------------------------------------------ |
| [`iam.md`](./20-iam.md)                   | `services/identity/iam/`          | 账号隔离管理、账户生命周期、跨租户身份查询 |
| [`organization.md`](./50-organization.md) | `services/identity/organization/` | 组织结构、部门、成员关系                   |

### Commerce 域

| 包与代码入口                                                                            | 职责                           | 设计与验收                                                        |
| --------------------------------------------------------------------------------------- | ------------------------------ | ----------------------------------------------------------------- |
| [@vxture/service-billing](../../../../services/commerce/billing/src/index.ts)           | 独立账单及支付账本             | [账单事务](./10-billing.md)                                       |
| [@vxture/service-subscription](../../../../services/commerce/subscription/src/index.ts) | 订阅、权益、订单与计量         | [订阅权益](./70-subscription.md)                                  |
| [@vxture/service-provisioning](../../../../services/commerce/provisioning/src/index.ts) | 开通及失效事件队列、投递与重试 | [开通投递](./90-provisioning.md)                                  |
| [@vxture/service-promotion](../../../../services/commerce/promotion/src/index.ts)       | 券事实、预留和核销操作         | [优惠数据设计](../../../30-design/data_commerce_230_promotion.md) |

### Platform 域

| 包与代码入口                                                                                  | 职责                                 | 设计与验收                                                                                                  |
| --------------------------------------------------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| [@vxture/service-sharing](../../../../services/platform/sharing/src/index.ts)                 | 共享授权事实、可见集与撤销补投       | [共享授权](./95-sharing.md)                                                                                 |
| [@vxture/service-customer-portal](../../../../services/platform/customer-portal/src/index.ts) | 已发布配置、域名绑定与工作区成员访问 | [平台入口设计](../../../30-design/architecture/00-overview.md#4-platform-entrances-and-product-integration) |

### Operations 域

| 包与代码入口                                                             | 职责                                              | 设计与验收                                                        |
| ------------------------------------------------------------------------ | ------------------------------------------------- | ----------------------------------------------------------------- |
| [@vxture/service-ops-todos](../../../../services/ops/todos/src/index.ts) | 从业务状态派生待办，供 Admin 和 Platform API 复用 | [服务层设计](../../../30-design/architecture/04-service-layer.md) |

### Notification 域

| 包                        | 路径                          | 职责                                   |
| ------------------------- | ----------------------------- | -------------------------------------- |
| [`mail.md`](./30-mail.md) | `services/notification/mail/` | 邮件发送服务（验证码、通知、重置密码） |
| [`sms.md`](./60-sms.md)   | `services/notification/sms/`  | 短信发送服务（验证码、告警）           |

### Support 域

| 包                            | 路径                       | 职责                                 |
| ----------------------------- | -------------------------- | ------------------------------------ |
| [`ticket.md`](./80-ticket.md) | `services/support/ticket/` | 工单管理：创建、分配、状态流转、消息 |

---

## 核心约束

- BFF 按用例装配公开领域操作。按[服务层的事务边界](../../../30-design/architecture/04-service-layer.md#ownership-across-transaction-boundaries)处理现有事务和已登记依赖。
- 领域包遵循[架构包边界](../../../30-design/architecture/02-package-boundaries.md)。
- 领域仓储封装 PostgreSQL 写入与映射。BFF 装配连接、事务与已限定用途的只读查询。表结构见[数据库实现入口](../core/40-database.md)。
- Atlas 是所有 LLM 调用的唯一入口，禁止绕过直连 provider SDK
