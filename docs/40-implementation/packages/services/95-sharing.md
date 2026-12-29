# @vxture/service-sharing

> 共享模型及真实事务边界见[共享数据设计](../../../30-design/data_sharing_200_schema.md)。

## 授权事实与补投

Sharing 管理共享授权及其可见集。撤销时，授权状态和有影响的可见性锚点在 Sharing 的事务内提交。随后尝试将对应失效事件写入 Provisioning 队列，本地撤销立即对可见集生效。

`SharingExpiryJob` 驱动到期处理和撤销漏投补扫。已提交的撤销记录是补扫来源，使用原事件键和原发生时间。当前有已登记端点且队列缺少对应事件时补入队。已有队列记录的领取、重试及终态由 [Provisioning](./90-provisioning.md) 处理。

Platform API 提供可见集读取并运行后台扫描。文中撤销描述的是领域操作与恢复边界。外部调用形状以[产品接入通则](https://vxturestudio.feishu.cn/wiki/BLiew6NUnix96zkmJrTcmUJ3nab)为准。

## 代码入口

- [Sharing 公共出口](../../../../services/platform/sharing/src/index.ts)
- [领域服务](../../../../services/platform/sharing/src/service/sharing.service.ts)及[授权仓储](../../../../services/platform/sharing/src/repository/pg-sharing.repository.ts)
- [到期与补投作业](../../../../bff/platform-api/src/jobs/sharing-expiry.job.ts)
