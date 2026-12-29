# @vxture/service-provisioning

> 数据模型、事件种类和投递语义见[开通数据设计](../../../30-design/data_commerce_220_provisioning.md)。跨产品契约见[产品接入通则](https://vxturestudio.feishu.cn/wiki/BLiew6NUnix96zkmJrTcmUJ3nab)。

## 事务与恢复

Provisioning 管理已入队的开通及失效事件、投递领取、重试和终态。订阅或订单路径传入事务连接时，适用的开通意图和权益变更一同提交。共享撤销先提交 Sharing 的授权事实，再尽力入队。漏投恢复由 [Sharing](./95-sharing.md) 根据已提交的撤销记录负责。

Platform API 的派发作业调用 Provisioning 处理队列。仓储使用行锁领取可处理事件，队列记录的租约标识约束发送前检查、结果登记及告警。旧领取者失效后，新的领取者可以接管。投递为至少一次，重复投递由稳定事件键和接收方幂等处理。入队去重和投递重试分别处理。

## 代码入口

- [Provisioning 公共出口](../../../../services/commerce/provisioning/src/index.ts)
- [投递编排](../../../../services/commerce/provisioning/src/service/provisioning.service.ts)及[入队与租约仓储](../../../../services/commerce/provisioning/src/repository/pg-provisioning.repository.ts)
- [Platform API 派发作业](../../../../bff/platform-api/src/jobs/provisioning-dispatch.job.ts)
