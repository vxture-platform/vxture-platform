# 测试策略

本页说明仓库的测试入口、隔离前提和 CI 如何选择测试。测试文件通常与源码放在同一目录。先查目标包的 `package.json` 和套件，再用实际执行的用例数判断覆盖。

## 选择测试入口

| 验收目标               | 执行方式                                                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 已声明的工作区测试     | 在仓库根目录运行 `pnpm test`。定向运行使用 `pnpm --filter <包名> test`。                                                                                            |
| 单元、组件及 HTTP 回归 | 在声明 `test` 的 Vitest 包内使用 `pnpm --filter <包名> test <测试文件>`。HTTP 回归按用例启动应用并检查认证、租户与工作区授权、响应和错误语义。                      |
| PostgreSQL／Redis 语义 | 使用套件要求的测试服务和开关。涉及 SQL、事务、授权、并发或会话恢复时，用真实测试服务验收这些行为。                                                                  |
| 浏览器验收             | 按关键用户路径选择 Playwright 或现有隔离交互脚本。准备入口、登录及数据前提，记录相应环境和结果。                                                                    |
| 文档和部署脚本         | 文档编号用 `pnpm lint:docs-numbering`，变更分类用 `node --test scripts/workflows/classify-changes.test.mjs`。部署脚本的本地入口见根 `package.json` 和 CI 对应步骤。 |

在仓库根目录按工作区锁文件安装依赖。首次运行依赖本地包构建产物的后端测试时，先执行 `pnpm build:backend-deps`。CI 同样先构建 Shared 与 Core，再让测试作业复用产物。以下命令可用于定向核验。

```sh
pnpm --filter @vxture-platform/shared test
pnpm --filter @vxture/bff-workbench test src/scope-service.spec.ts
pnpm --filter @vxture/admin test
```

纯函数测试直接验证输入输出。组件测试覆盖表单、键盘、焦点和错误状态等关键行为。需要验收鉴权时，走现有认证入口或用测试凭据触发实际守卫。数据库和 Redis 的测试替身可用于调用方单测，真库行为由隔离集成测试覆盖。

## 真库及故障验收

- 使用临时 PostgreSQL 数据库或容器，以及测试专用 Redis。按套件的声明准备现行 SQL DDL、历史迁移或最小夹具。用测试工厂或显式夹具构造数据，并按套件设计回滚事务或回收测试数据库。
- 商业数据库回归使用 `node scripts/tests/voucher-admin.mjs --commerce-db`。该入口创建、初始化和回收专用 PostgreSQL 容器，并向定向套件注入必要的开关和连接参数。详细前提见[商业回归入口](../../scripts/tests/voucher-admin.mjs)。
- Auth 与 Console 的持久会话及事件恢复，按 CI 步骤的 `IDENTITY_PG_ITEST_URL` 和 `REDIS_ITEST_URL` 配置隔离服务。Workbench 的真 Redis 会话套件需要 `WORKBENCH_ITEST=1` 及 `REDIS_ITEST_URL`。用量汇总专项需要 `SUBSCRIPTION_ITEST=1` 和按套件准备好的测试 `DATABASE_URL`。
- 运行后同时记录执行数、跳过数和环境。若目标套件等待开关、连接或其他前提，按跳过登记。事务验收还应对照失败后状态、重跑结果和幂等性。

## CI 执行口径

以 [CI 工作流](../../.github/workflows/ci.yml) 和[变更分类器](../../scripts/workflows/classify-changes.mjs)为准。

- 对 `main` 的 PR 和推送，CI 按变更分类。在常规代码变更中，执行改动包与其依赖方的 `test`，基线不可用时回退递归执行所有已声明入口。身份恢复和产品契约等专项按工作流条件执行，商业真库回归还会核对受影响镜像或文件路径。
- 纯文档批次仍执行格式、依赖审计、文档编号、公开仓卫生、分类器与现有部署脚本回归。构建和 `test-coverage` 检查使用纯文档分支，包构建、业务测试与 SonarQube 按条件跳过。密钥扫描使用[独立工作流](../../.github/workflows/secret-scan.yml)。
- `test-coverage` 是 CI 检查名。按作业步骤和测试输出确认本次执行范围及覆盖率产物。包缺少 `test` 脚本时，记录已有构建、专用回归或消费者测试证据，缺口单独登记。
