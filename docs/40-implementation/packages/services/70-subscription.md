# @vxture/service-subscription

> 跨域事实与事务归属见[服务层](../../../30-design/architecture/04-service-layer.md#ownership-across-transaction-boundaries)。

## 职责与读写入口

- **订阅与权益**由 Subscription 管理。工作区权益读模型从工作区归属、产品状态和有效权益计算。Console 和 Platform API 复用订阅域的计算，各自负责入口鉴权、请求范围和响应形状。读取失败与成功但无权益应由对应入口分别处理。
- **订单与履约**的支付状态、退款和权益生效由订单服务编排。适用的券账务和开通意图沿现有事务提交，外部投递由 Provisioning 接管。订单恢复依据已持久化的支付、履约和退款状态。独立账单结算见 [Billing](./10-billing.md)。
- **计量**包内实现原始用量扣减和五级汇总读写。汇总由被授权的调度进程按 UTC 窗口重算，用于看板和趋势。结算依赖原始用量和扣减事实。运行入口见 [Platform API](../bff/60-platform-api.md)。

## 实际调用与装配

| 事项           | 实现                                                                                                                                                                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 包公共接口     | [Subscription 公共出口](../../../../services/commerce/subscription/src/index.ts)                                                                                                                                                                             |
| 工作区权益计算 | [权益读取实现](../../../../services/commerce/subscription/src/repository/workspace-entitlement.read.ts) · [Console 装配](../../../../bff/console-bff/src/app.module.ts) · [Platform API 视图](../../../../bff/platform-api/src/platform/entitlement-view.ts) |
| 订单状态与履约 | [OrderService](../../../../services/commerce/subscription/src/service/order.service.ts) · [支付与结算](../../../30-design/product_321_order-payment-and-settlement.md)                                                                                       |
| 用量汇总       | [PgUsageRollupRepository](../../../../services/commerce/subscription/src/repository/pg-usage-rollup.repository.ts) · [计量数据设计](../../../30-design/data_commerce_200_metering.md)                                                                        |

包入口的 PostgreSQL 仓储供后端装配与作业注入连接，或承接已有事务。涉及订单、券、权益和开通意图的写入使用相应的领域操作，保持单次提交和重试语义。
