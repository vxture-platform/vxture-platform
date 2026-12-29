# @vxture/core-database

## 包职责

[包脚本](../../../../packages/core/database/package.json)提供 `generate`，用包内保留的 [Prisma schema](../../../../packages/core/database/prisma/schema.prisma) 生成 Prisma Client。该 schema 是类型生成用的历史快照。现行 BFF 装配 PostgreSQL 连接池，领域仓储持有业务事实的读写。这个包没有可供 BFF 装配的 NestJS 数据库模块或仓储接口。

## 数据库权威入口

| 场景                   | 权威位置                                                                                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 新库结构、角色和列权限 | [SQL DDL](../../../../deploy/database/ddl/)                                                                                                       |
| 存量库升级             | [增量 SQL](../../../../deploy/database/migrations/) · [现行数据库操作入口](../../../50-deployment/09-deployment-scripts.md#现行数据库操作入口)    |
| 目录、角色与预置数据   | [部署 seed](../../../../deploy/database/seed/)                                                                                                    |
| 迁移与授权验收         | [数据库校验目录](../../../../deploy/database/verify/)                                                                                             |
| 数据模型依据           | [平台数据架构](../../../30-design/data_platform_100_architecture.md) · [SQL DDL 切换设计](../../../30-design/data_platform_320_target-cutover.md) |

编写迁移时对照新库 DDL 和存量库增量 SQL，并核对结构、权限和存量数据。应用发布、数据迁移、基线登记及复验的顺序以部署原文为准。[部署脚本说明](../../../50-deployment/09-deployment-scripts.md)

## 历史入口

[旧 Prisma 迁移快照](../../../../deploy/database/prisma/migrations/README.md)保留早期建库记录。`migrate:dev` 和 `migrate:deploy` 已退出本包与现行部署流程。保留生成工具的使用情况和历史文件的处置，按平台清理登记另行核查。
