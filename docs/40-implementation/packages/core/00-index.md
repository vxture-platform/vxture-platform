# Core 层包文档

> @layer `Infrastructure` | 框架无关，Node.js + 浏览器双端兼容（database 仅服务端）
> 架构层参考：[`docs/30-design/architecture/03-core-layer.md`](../../../30-design/architecture/03-core-layer.md)

---

## 包列表

| 包                                | 路径                      | 职责                                                 |
| --------------------------------- | ------------------------- | ---------------------------------------------------- |
| [`auth.md`](./20-auth.md)         | `packages/core/auth/`     | JWT 验证、session 工具、权限基础类型（不含业务逻辑） |
| [`api.md`](./10-api.md)           | `packages/core/api/`      | API 响应类型、NestJS 装饰器、错误码体系              |
| [`config.md`](./30-config.md)     | `packages/core/config/`   | 环境变量加载、配置验证（Zod schema）                 |
| [`database.md`](./40-database.md) | `packages/core/database/` | 从保留的 schema 快照生成 Prisma Client               |
| [`locale.md`](./50-locale.md)     | `packages/core/locale/`   | i18n 解析链、BCP47 语言标签、服务端翻译加载          |
| [`mail.md`](./60-mail.md)         | `packages/core/mail/`     | 邮件发送原语（SMTP 封装，模板渲染）                  |
| [`tenant.md`](./70-tenant.md)     | `packages/core/tenant/`   | 租户上下文提取、tenant-id 中间件、多租户隔离工具     |
| [`utils.md`](./80-utils.md)       | `packages/core/utils/`    | 服务端通用工具（加密、随机、分页等）                 |

---

## 门户会话工具

| 包与代码入口                                                                     | 职责                                                 | 设计与验收                                                                                             |
| -------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [@vxture/core-identity-sdk](../../../../packages/core/identity-sdk/src/index.ts) | 浏览器会话状态、空闲处理及跨标签同步，以及 Edge 入口 | [公开入口](../../../30-design/architecture/02-package-boundaries.md#11-portal-public-core-entrypoints) |

浏览器会话工具连接门户会话界面。中央会话与授权的归属见[会话设计](../../../30-design/identity/020-session.md#当前中央会话与-rp-会话)。

## 核心约束

- **禁止**引用任何上层包（services / bff / portals / agent-server）
- **禁止**包含业务逻辑（业务规则属于 service 层）
- `core-database` 例外：仅服务端使用，不可在浏览器端 import
- 变更频率极低（`Very Slow`），修改前需全面评估影响范围
