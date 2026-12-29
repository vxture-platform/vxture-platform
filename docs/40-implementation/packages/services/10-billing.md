# @vxture/service-billing

> 领域规则见[订单、支付与结算](../../../30-design/product_321_order-payment-and-settlement.md)，跨域事务见[服务层](../../../30-design/architecture/04-service-layer.md#ownership-across-transaction-boundaries)。

## 职责与事务

Billing 管理独立账单、账单收款及相关支付记录。Admin BFF 负责运营鉴权和用例装配。独立账单的人工确认或退回申报由 Billing 的 PostgreSQL 仓储执行，使用 Admin 装配的专用结算连接。确认时，申报支付腿、账单实收和收款流水在同一个事务内更新，失败一起回滚。

订阅订单的收退款和履约由订单流程协调。订单事务需要同时处理支付、券或余额时，调用各域公开的事务操作。券事实归 Promotion，账本事实由 Billing 的账本适配器持有，权益事实归 Subscription。独立账单结算入口只处理独立账单。

## 代码入口

| 事项                     | 实现                                                                                                                                                                                                                              |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 账单应用接口及仓储       | [Billing 公共出口](../../../../services/commerce/billing/src/index.ts)                                                                                                                                                            |
| 确认与退回申报的事务     | [PgBillingRepository](../../../../services/commerce/billing/src/repository/pg-billing.repository.ts)                                                                                                                              |
| 运营鉴权、连接隔离及装配 | [Payments 路由](../../../../bff/admin-bff/src/routers/payments.router.ts) · [连接池](../../../../bff/admin-bff/src/providers/pools.module.ts) · [商业装配](../../../../bff/admin-bff/src/providers/commerce-services.provider.ts) |
| 支付与退款真库回归       | [Admin PostgreSQL 集成测试](../../../../bff/admin-bff/src/routers/order-payment-e2e.itest.spec.ts)                                                                                                                                |

`PgBillingRepository` 由后端装配使用。页面通过 BFF 路由办理，领域规则和数据库映射分别留在服务与仓储。
