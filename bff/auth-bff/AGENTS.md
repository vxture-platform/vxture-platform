# @vxture/auth-bff

> 上下文导航指针 | 完整文档在 `docs/` 体系

## 工作前必读

| 步骤            | 文档                                                                                                     |
| --------------- | -------------------------------------------------------------------------------------------------------- |
| 1. 全局规则     | 根目录 `AGENTS.md`（G1–G6）                                                                              |
| 2. 任务路由     | [`docs/90-memory/10-agent.md`](../../docs/90-memory/10-agent.md)                                         |
| 3. 层架构规范   | [`docs/30-design/architecture/05-bff-layer.md`](../../docs/30-design/architecture/05-bff-layer.md)       |
| 4. 包实现上下文 | [`docs/40-implementation/packages/bff/30-auth.md`](../../docs/40-implementation/packages/bff/30-auth.md) |

> Auth BFF 负责平台身份认证、OIDC、统一会话与令牌签发。设计入口见[身份认证](../../docs/30-design/identity/010-auth.md)和[会话](../../docs/30-design/identity/020-session.md)。

技术债状态以[登记表](../../docs/60-operations/10-tech-debt.md)为准。TD-012 和 TD-013 已销号。
