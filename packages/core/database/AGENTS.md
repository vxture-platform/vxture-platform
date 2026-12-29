# @vxture/core-database

> 上下文导航指针 | 完整文档在 `docs/` 体系

## 工作前必读

| 步骤            | 文档                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------- |
| 1. 全局规则     | 根目录 `AGENTS.md`（G1–G6）                                                                                           |
| 2. 任务路由     | [`docs/90-memory/10-agent.md`](../../../docs/90-memory/10-agent.md)                                                   |
| 3. 层架构规范   | [`docs/30-design/architecture/03-core-layer.md`](../../../docs/30-design/architecture/03-core-layer.md)               |
| 4. 包实现上下文 | [`docs/40-implementation/packages/core/40-database.md`](../../../docs/40-implementation/packages/core/40-database.md) |

> 职责：从保留的 schema 快照生成 Prisma Client。数据库结构及迁移见 [deploy/database](../../../deploy/database/)。
