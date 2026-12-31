# 部署脚本设计

> 更新：2026-06-07
> 范围：仅覆盖 `vxture` 仓库负责的 平台控制面部署脚本。业务 worker 脚本由外部业务仓库维护。

本文档定义 部署脚本的命名、职责边界、执行顺序和审计验证关系。脚本是运维动作入口，不是规则本身；规则沉淀在文档、env 模板和 guardrail 脚本中。

---

## 一、设计原则

1. **动词开头**：脚本名必须表达动作，例如 `bootstrap`、`generate`、`sync`、`deploy`、`verify`、`backup`。
2. **对象明确**：脚本名必须表达作用对象，例如 `host`、`env-files`、`nginx-config`、`platform-stack`。
3. **kebab-case**：脚本名使用小写字母、数字和连字符，避免 shell、CI、SSH、日志检索中的歧义。
4. **数字前缀表达分组和顺序**：前缀先表达脚本类型，再表达该类型内的人工执行顺序；文件名主体仍必须说明意图。
5. **动作、审计、验证分离**：部署脚本执行动作，审计脚本检查配置规则，验证脚本检查运行态结果。
6. **不打印 secret**：任何脚本不得输出真实 env 值、token、password、provider key。
7. **幂等优先**：初始化和 env 生成脚本必须尽量幂等；已有真实 env 文件不得被无提示覆盖。
8. **Linux 换行**：`.sh` 文件必须保持 LF 换行，仓库通过 `.gitattributes` 固定，避免 Windows 工作区导致服务器 bash 解析失败。

---

## 二、编号段规则

VXTURE_DEPLOY_HOST 脚本编号采用两位数字段，不使用连续 `01-06` 小流水号。这样做的目的不是追求形式，而是让运维动作先按风险和用途分类，再进入 runbook。

| 编号段  | 类型                       | 说明                                                       | 当前状态                                                                      |
| ------- | -------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `10-19` | 加载环境 / 公共准备        | 主机初始化、env/secret 文件生成、通用前置准备              | 已使用 `10`、`11`、`12`、`13`、`15`、`19`                                     |
| `20-49` | 部署主链路                 | Nginx 同步、数据库检查、首次部署、常规升级、发布后验证     | 已使用 `20`、`21`、`22`、`23`、`24`、`25`、`30`、`31`、`33`、`35`、`39`、`40` |
| `50-59` | 运维动作                   | 备份、常态检查、非发布但可重复执行的安全操作               | 已使用 `50`、`51`、`52`、`53`                                                 |
| `60-89` | 故障恢复 / 重置            | 回滚、恢复、重建、清理、重置类动作                         | 已使用 `60`、`61`、`62`                                                       |
| `90-99` | 人工诊断 / 临时工具 / 保留 | 一次性诊断、人工排障、临时检查工具；默认不进入常规发布链路 | 已使用 `90`                                                                   |

编号使用规则：

- 同一编号段内保留间隔，优先使用 `10`、`20`、`30` 这类整十号，方便插入后续脚本。
- 新脚本必须先判断动作类型，再选择编号段；不能因为“下一个数字可用”就顺延。
- `60-89` 和 `90-99` 默认不进入新服务器部署或常规发布 runbook，除非文档明确说明触发条件。
- 临时脚本如果需要提交到仓库，优先放在 `90-99`；任务结束后应沉淀为正式脚本、文档或删除。

---

## 三、脚本清单规划

部署资产按职责拆分为三类：

```text
deploy-manual-init/bootstrap/ # 一次性手动初始化包，不进入 CI/CD 自动传送
deploy/maintenance/           # 手动维护 / 迁移 / 灾备脚本，可随部署包传送但不自动执行
deploy/scripts/               # 正式部署链路脚本，由 CI/CD 传送并执行
runtime/                           # 本地开发真实 env / secrets，不提交、不上传
```

服务器运行目录：

```text
~/vxture-bootstrap/             # 从 deploy-manual-init 上传，一次性使用后删除
/srv/vxture/deploy/   # 从 deploy/ 同步，CI/CD 维护的正式部署包目录
/srv/vxture/runtime/            # 真实运行参数目录，不按 VXTURE_DEPLOY_HOST 再分层
/srv/vxture/data/               # 运行数据与 Nginx 挂载目录，不按 VXTURE_DEPLOY_HOST 再分层
/srv/vxture/backups/VXTURE_DEPLOY_HOST/  # 部署服务器的部署参数、运行配置备份目录
```

连接命名约定：

```text
vxture-VXTURE_DEPLOY_HOST # 保留的 SSH Host alias / 逻辑节点名 / 外部管理识别名，用于 ssh/scp/rsync 连接
VXTURE_DEPLOY_HOST     # 服务器 Linux hostname / Tailscale hostname，用于 hostnamectl 和 tailscale up
```

| 编号 | 脚本                                                          | 分组           | 状态   | 职责                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 频率                             | 是否需要 sudo |
| ---- | ------------------------------------------------------------- | -------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ------------- |
| 10   | `deploy-manual-init/bootstrap/10-restore-connection-env.sh`   | 手动初始化     | 已落地 | 恢复新服务器连接环境中的 Tailscale 配置；SSH 由云厂商或人工先恢复，脚本不覆盖 SSH                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 新服务器一次性 / 连接恢复        | 是或 sudo     |
| 11   | `deploy-manual-init/bootstrap/11-bootstrap-host.sh`           | 手动初始化     | 已落地 | 初始化 ECS 主机：DNS、hostname、数据盘挂载、Docker、Node、pnpm、UFW、Tailscale、数据目录、部署包目录；不拉取源码仓库                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 新服务器一次性 / 基线升级        | 是            |
| 15   | `deploy-manual-init/bootstrap/15-reset-app-layer.sh`          | 手动初始化     | 已落地 | 原服务器应用层 reset：清理平台容器、镜像、deploy bundle、runtime、平台数据和 Nginx 非证书配置；保留 SSH、Tailscale、Docker、UFW、磁盘挂载                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 原服务器应用层重置               | 是            |
| 12   | `scripts/12-generate-env-files.sh`                            | 公共准备       | 已落地 | 从 `.example` 模板生成或安全补齐 `.env`、`.env.<service>`（含 opera / arche）、`secrets/platform.env`、`secrets/platform-mail.env`、`secrets/platform-idp-internal.env`（只落 CHANGEME 占位，真值由 34 铸），并初始化原始密码文件占位                                                                                                                                                                                                                                                                                                                                                                                                           | 首次部署 / env 重建 / 模板变更后 | 否            |
| 13   | `scripts/13-prepare-runtime-env.sh`                           | 公共准备       | 已落地 | 准备 `/srv/vxture/runtime` 目录、owner 和权限，并调用 `12-generate-env-files.sh` 同步运行参数模板；常规升级聚合脚本会调用此脚本                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 首次部署 / 每次发布前            | 否或 sudo     |
| 19   | `deploy-manual-init/bootstrap/19-check-bootstrap-status.sh`   | 手动初始化检查 | 已落地 | 只读检查 10 / 11 / 15 / 90 的手动配置结果：系统、用户、权限、DNS、apt、磁盘、Docker、Node、pnpm、UFW、Tailscale、目录文件                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 手动初始化后                     | 否或 sudo     |
| 20   | `scripts/20-sync-nginx-config.sh`                             | 部署主链路     | 已落地 | 同步部署包 `nginx/` 配置到 `/srv/vxture/data/nginx/conf/`；`compose.nginx.yml` 落为主机 `compose.yml` 时**按现场决定带不带 tailnet :8081 的 IdP 别名发布**——auth-bff 还直接发布着 :8081 → 去掉那一行落盘（31 的 `up -d` 因此不会重建 nginx 去撞口），交接留给 30；没人占 / nginx 已占 → 终态；别的容器或宿主进程占着 → 报错停，不跳过（`lib/nginx-idp-port.sh`）；容器运行中时 `nginx -t` + reload                                                                                                                                                                                                                                              | Nginx 配置变更                   | docker 权限   |
| 21   | `scripts/21-prepare-platform-database.sh`                     | 部署主链路     | 已落地 | 执行 strict env audit，并验证 `DATABASE_URL` 可登录阿里云 RDS（2026-08-19 起库在 RDS，本地 pg 容器退役）；不执行 migration / seed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 首次部署 / 每次发布前            | docker 权限   |
| 22   | `scripts/22-run-platform-migrations.sh`                       | 历史           | 保留   | 旧 Prisma `db push` 基线，先后执行引导和补充 SQL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 早期部署记录                     | —             |
| 23   | `scripts/23-seed-platform-database.sh`                        | 历史           | 保留   | 从旧 Prisma 种子目录执行初始化                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 早期部署记录                     | —             |
| 24   | `scripts/24-first-deploy-platform.sh`                         | 历史           | 保留   | 聚合旧首次部署，依次调用 `21 → 22 → 27 → 23 → 25 → 30 → 40`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 早期部署记录                     | —             |
| 25   | `scripts/25-provision-signing-key.sh`                         | 部署主链路     | 已落地 | provision IdP RS256 签名密钥（公钥入 `iam.signing_key`，打印私钥 + KID 供手动填 `secrets/platform-identity.env`），要求 `CONFIRM_PROVISION_KEY=yes`；幂等（已有 active key 不轮换）；私钥未填时打印后 `exit 1` 挡住后续 `30`                                                                                                                                                                                                                                                                                                                                                                                                                    | 首次部署 / 密钥轮换              | docker 权限   |
| 30   | `scripts/30-deploy-platform-stack.sh`                         | 部署主链路     | 已落地 | 读取镜像源配置、pull 镜像、逐服务 `up -d --no-deps`（内部面四服务钉在最前）、收尾 `up -d --remove-orphans`；**auth-bff `up -d` 之后立刻把 tailnet :8081 交接给 nginx**（重落终态 nginx compose + 重建 nginx 一次，断言发布者恰是 vxture-nginx；auth-bff 仍占 / 别人占 / 宿主进程在听 / up 后没接上 → 中止，零 compose 动作，不静默跳过——`lib/nginx-idp-port.sh`，离线证明 `lib/nginx-idp-port.test.sh`）；私有 registry 登录由人工或 CI 在脚本外完成                                                                                                                                                                                            | 每次发布                         | docker 权限   |
| 31   | `scripts/31-regular-upgrade-platform.sh`                      | 部署主链路     | 已落地 | 聚合常规升级链路：`13 -> preview -> 20 -> 21 -> 30 -> 40`；不执行 migration / seed。回滚到 PR D 之前的 tag 也走它、不要单跑旧 30：旧 20 裸 cp 的旧 nginx compose 让「启动或更新 Nginx」重建 nginx 摘掉 :8081，旧 30 再把它还给带 `ports:` 的 auth-bff；单跑旧 30 会在 nginx 还发布着 :8081 时撞口（`15-idp-internal-token-cutover.md` §3）                                                                                                                                                                                                                                                                                                      | 每次发布 / CI/CD                 | docker 权限   |
| 33   | `scripts/33-recreate-service.sh`                              | 运维动作       | 已落地 | 只重建一个或多个**在跑**平台服务以重载其 env（不走全量部署）：每个目标读 `docker inspect` 的 `Config.Image`，原样写进一份 pinned 覆盖（tag 形态 / `@sha256:` 形态都认——30 钉 digest 后容器上只有后者，与 30 的 `compose.pinned.yml` 同机制），`--pull never --no-deps --force-recreate`；容器不在或镜像本地不存在即拒绝；**不换代码**（换代码走 31 → 30）。db-init 的 `provision-secrets` / `sync-env` 两步也经它重建。auth-bff 在目标里时先核 tailnet :8081 现场：auth-bff 还直接发布着且 compose 已无 `ports:`（切换中的主机）→ 拒绝、指向 31，否则重建会把口放掉而没人接（`lib/nginx-idp-port.sh`）。离线证明 `lib/recreate-service.test.sh` | 改 secrets / `.env.<svc>` 后重载 | docker 权限   |
| 34   | `scripts/34-provision-idp-internal-secret.sh`                 | 运维动作       | 已落地 | 在主机上铸 IdP 内部面钥匙 `secrets/platform-idp-internal.env`（`IDP_INTERNAL_TOKEN`，32 位 hex、0600）；断言值 ≠ `AUTH_INTERNAL_TOKEN`，只打印路径不打印值；已有真值即拒绝、**12 落的 CHANGEME 占位视同不存在直接铸**（`lib/provision-idp-internal.test.sh` 钉三格），`FORCE_PROVISION_IDP_INTERNAL=1` 轮换；要求 `CONFIRM_PROVISION_IDP_INTERNAL=yes`。不进 12（12 禁含随机生成命令）。脚本只随 deploy / db-init bundle 上机。见 `15-idp-internal-token-cutover.md`                                                                                                                                                                            | 切换日一次 / 轮换                | 否            |
| 35   | `scripts/35-site-takeover.sh`                                 | 运维动作       | 已落地 | 切换某个域的站点接管档位（`off` / `maintenance` / `portal`）：写 `runtime/site-takeover.state` + 重渲 map + 投放接管页 + `nginx -s reload`；秒级，不重建容器。不带参数 = 查看当前档位。说明见 `14-site-takeover.md`                                                                                                                                                                                                                                                                                                                                                                                                                             | 开合维护窗口 / 上下门户页        | docker 权限   |
| 39   | `guardrails/39-audit-env.mjs`                                 | 部署主链路     | 已落地 | 审计 VXTURE_DEPLOY_HOST env 文件归属、Compose 注入和旧变量残留；含 `secrets/platform-idp-internal.env` 规则（占位严格、`IDP_INTERNAL_TOKEN` 不许复制进七份 `.env.<service>` 中任何一份——`arche-bff env` 规则 2026-10-04 补上，此前 arche 的 env 根本不审）与跨文件断言 `IDP_INTERNAL_TOKEN ≠ AUTH_INTERNAL_TOKEN`（只在严格运行模式）。CI 副本 `scripts/guardrails/audit-env.mjs` 没有 opera / arche / platform-api 规则，那是旧债                                                                                                                                                                                                              | 每次发布前 / 30 部署前闸内调用   | 否            |
| 40   | `scripts/40-verify-platform-runtime.sh`                       | 部署主链路     | 已落地 | 验证必需文件（清单与 30 / 51 三处一致，由 `lib/runtime-file-lists.test.sh` 钉住）、Compose 配置、容器状态、健康检查（含 arche-bff）、Nginx、tailnet 别名（:8080 / :8081 `/healthz` 200；:8081 `/internal/` **必须是 nginx 的 404**，401 = auth-bff 又被直接发布；:8081 发布者恰是 vxture-nginx）、TLS、公网 HTTPS（env 审计由 30 部署前闸独占，不在此重复）                                                                                                                                                                                                                                                                                     | 每次发布后                       | docker 权限   |
| 41   | `scripts/41-verify-internal-face.sh`                          | 运维动作       | 已落地 | 切换后的运行态证明：八条探针只打印状态码与错误码——容器网（内部面真正住的地方）旧值 401 / 新值 200 / 无头 401、旧值打产品面非 401、新值打产品面 401、公网边缘 404、tailnet 别名 `/internal/` 带真钥匙 404（nginx 的 404，不是 auth-bff 的 401）、tailnet 别名 `/oidc/jwks` 200；口令经 `-H @file` / `-H @-` 传递不进 argv；两值非空且不等否则拒跑。**不接进 31**（它读 secrets 值）                                                                                                                                                                                                                                                              | 切换日 / 每次轮换后 owner 手跑   | docker 权限   |
| 50   | `scripts/50-backup-runtime-env.sh`                            | 运维动作       | 已落地 | 备份真实 `.env*`、`secrets/platform.env`、`platform-mail.env`、`platform-sms.env`、`platform-identity.env`、`platform-idp-internal.env`、`platform-app.env`、RDS/Tair 原始密码文件、Nginx 配置快照                                                                                                                                                                                                                                                                                                                                                                                                                                              | 改 env 前 / 发布前               | 否或读权限    |
| 51   | `scripts/51-check-platform-alerts.sh`                         | 常态巡检       | 已落地 | 常态检查版本基线、运行配置、Docker 网络、容器健康、证书、Nginx、UFW 历史端口和部署包状态，输出 HIGH / LOW 告警；由 `platform-alerts` 定时 workflow 每日执行，不在部署链内                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 定时（platform-alerts）/ 可手动  | docker 权限   |
| 52   | `maintenance/52-backup-connection-env.sh`                     | 手动维护       | 已落地 | 备份 SSH / Docker / UFW 等连接与基础环境配置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 迁移 / 灾备前                    | 手动          |
| 53   | `maintenance/53-backup-deploy-params.sh`                      | 手动维护       | 已落地 | 备份 `.env*`、`secrets`、Nginx 配置、TLS 证书                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 重装 / 迁移前                    | 手动          |
| 60   | `maintenance/60-restore-connection-env.sh`                    | 手动恢复       | 已落地 | 恢复连接类配置中非 Tailscale 的维护项                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 迁移 / 灾备恢复                  | 手动          |
| 61   | `maintenance/61-restore-deploy-params.sh`                     | 手动恢复       | 已落地 | 恢复 `.env*`（含 opera / arche / platform-api）、`secrets`（与 53 的清单对称：sms 必需；identity / app / idp-internal 三份主机铸的在备份里没有时只打印去哪重铸——25 / 32 / 34——不卡恢复）、Nginx 配置、TLS 证书，要求 `CONFIRM_RESTORE=yes`。53 ⇄ 61 的对称由 `lib/runtime-file-lists.test.sh` 钉住                                                                                                                                                                                                                                                                                                                                              | 新服务器恢复 / 灾备              | 手动          |
| 90   | `deploy-manual-init/bootstrap/90-disable-windterm-osc3008.sh` | 临时工具       | 已落地 | 可选禁用 WindTerm OSC 3008 输出，便于新服务器交互排障                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 新服务器一次性 / 可选            | 是            |

当前 部署脚本以 `scripts/` 中的正式部署链路为基线；`maintenance/` 只随部署包传送，不由 CI/CD 自动执行；`deploy-manual-init/` 只用于服务器初始化或应用层 reset 手动执行。暂不新增 `rollback` 脚本，原因是当前回滚主要依赖镜像 tag 与 GitHub Actions 产物；在镜像 tag 策略未完全固定前，写自动 rollback 容易制造误操作风险。

---

## 四、职责边界

### 11-bootstrap-host.sh

负责服务器级初始化：

- 安装 Docker CE 与 Compose plugin
- 安装或升级 Node.js 与 pnpm 到版本基线
- 配置基础 UFW 规则
- 安装或提示配置 Tailscale
- 挂载已格式化数据盘到 `/srv/vxture/data`，并写入 `/etc/fstab`
- 创建 `/srv/vxture/data/*` 数据目录
- 创建 `/srv/vxture/runtime` 运行参数目录
- 创建 `/srv/vxture/deploy` 部署包目录
- 创建 `/srv/vxture/backups/VXTURE_DEPLOY_HOST` 备份目录

禁止：

- 拉取或更新完整源码仓库
- 部署平台业务栈
- 修改生产 `.env*` 真实值
- 写入 Provider Key、OAuth Secret、Turnstile Secret

### 15-reset-app-layer.sh

负责原服务器应用层 reset：

- 停止并删除 平台容器和 Nginx 容器
- 可选删除这些容器曾使用的镜像，默认 `RESET_IMAGES=1`
- 归档 `/srv/vxture/deploy`
- 归档 `/srv/vxture/runtime`
- 归档 `/srv/vxture/data/platform-pg`
- 归档 `/srv/vxture/data/platform-redis`
- 归档 `/srv/vxture/data/nginx/conf`
- 归档 `/srv/vxture/data/nginx/logs`
- 归档 `/srv/vxture/data/nginx/compose.yml`
- 保留 `/srv/vxture/data/nginx/ssl`
- 重建空应用层目录
- 将 `/srv/vxture/data/platform-pg` owner 设置为 PostgreSQL Alpine 容器用户 `70:70`
- 确保 `vxture-prod` / `vxture-beta` Docker 网络存在

禁止：

- 修改 SSH / authorized_keys / sshd 配置
- 修改 Tailscale state
- 重新安装 Docker / Node / pnpm
- 修改 UFW
- 修改 `/etc/fstab` 或磁盘挂载
- 自动触发 CI/CD 或应用部署

### 12-generate-env-files.sh

负责以 deploy bundle 中的 `.example` 为唯一模板源，同步 runtime env 文件：

- 不存在的 runtime env 文件：从对应 `.example` 复制创建
- 已存在的 runtime env 文件：只追加 `.example` 中新增但 runtime 缺失的 key
- 已存在的真实值：保留，不覆盖、不清空
- 已从 `.example` 删除但 runtime 仍存在的 key：追加明显 WARN 注释，标记“可以删除 / 已废弃待删除”
- RDS/Tair 凭据（`rds-owner.env` / `rds-pw-*` / `tair-pw-default`）由 owner 在云实例开通时置备，不由本脚本生成

禁止：

- 覆盖已有真实 env 文件
- 打印 secret 值
- 启动或重启容器

### 13-prepare-runtime-env.sh

负责 runtime 目录准备和 env 模板同步入口：

- 创建 `/srv/vxture/runtime` 与 `/srv/vxture/runtime/secrets`
- 必要时通过 `sudo -n` 执行目录创建和权限修复
- 将 runtime owner 固定为当前部署用户，例如 `ecs-user:ecs-user`
- 调用 `12-generate-env-files.sh` 从 `.example` 模板同步运行参数文件

禁止：

- 填写真实密码、token、OAuth 凭据或第三方密钥
- 启动或重启容器
- 修改 `/srv/vxture/data` 数据卷
- 代替 `40-verify-platform-runtime.sh` 做严格运行态验证

### 20-sync-nginx-config.sh

负责 Nginx 配置同步：

- 写入前用 [共用发布门禁](#product-edge-发布门禁)核对本机代理实际应用的路由
- 从部署包 `nginx/` 同步到 `/srv/vxture/data/nginx/conf`
- 将 `compose.nginx.yml` 落为 `/srv/vxture/data/nginx/compose.yml`——**不是裸 cp**：仓内文件是终态（nginx 发布 tailnet :8081 作 IdP 换票别名，那一行带 `# @vx-idp-alias-8081` 标记）；按 `docker inspect` 的端口绑定（`NetworkSettings.Ports`，**不是** `docker ps` 的 PORTS 列——那一列把 nginx 的 `8080:8080` + `8081:8081` 折成 `8080-8081->8080-8081/tcp` 一个区间，按子串找 `:8081->` 会把已交接的主机判成没人发布）判现场：auth-bff 还直接发布着 :8081 → 去掉那一行落盘，交接留给 30；没人占 / vxture-nginx 已占 → 原样落；别的容器或宿主进程（`ss`）占着 → 报错退出。理由：31 紧接着就 `compose up -d` nginx，带着 :8081 发布去重建一个口还被占着的 nginx，compose 先停旧再起新，新的起不来 → 全站下线。见 `lib/nginx-idp-port.sh` 头注
- 容器运行中时执行 `nginx -t`
- 配置测试通过后 reload

禁止：

- 修改平台 `.env*`
- 重启平台业务容器
- 自动申请或替换证书

### Product Edge 发布门禁

主栈的 20 步、`sync-product-edge` 和 `product-edge-deploy` 共用宿主机发布锁。前两者从 `product-edge-current` 读取当前部署，网关工作流从本次候选读取。校验先核对常驻控制器正在运行且镜像摘要匹配，再以相同镜像启动一次性 `product-edge-verifier`。校验容器使用独立的 96 MiB 和 0.25 CPU 限额，无状态卷、无对外端口、使用只读数据库会话。Compose 使用已拉取的镜像，校验完成后移除容器。

校验日志包含数据库连接、路由快照、编译、节点心跳和代理配置的耗时，失败输出阶段及错误码。快照版本、摘要、30 秒内的节点心跳和 Traefik 实际配置都通过后，入口同步才能写盘。网关候选失败时走原有恢复路径。控制器的产品 `/api/ready` 探针继续独立记录上游就绪结果。应用的公开入口、登录与业务流程使用各自的发布验收。

上线时先运行 `product-edge-build`，再用验签候选运行 `product-edge-deploy`。核对新控制器和包含校验服务的 Compose 已登记为当前版本，再发布依赖新门禁的主栈或运行入口同步。若回退到没有校验服务的网关 Compose，应同时使用仍与它兼容的入口发布版本。

### 21-prepare-platform-database.sh

负责平台数据库准备：

- 启动 PostgreSQL 容器并等待健康
- 调用 `VX_ENV_AUDIT_STRICT_RUNTIME=1 node guardrails/39-audit-env.mjs`，检查 `DATABASE_URL` 与 `secrets/rds-pw-platform_svc` 等 runtime 参数一致性
- 使用 `DATABASE_URL` 验证能登录 `vx-platform-pg`
- 作为首次部署、常规升级和手动迁移的共同数据库前置检查

禁止：

- 修改 env 文件
- 修改 `secrets/pg-password`
- 重置或删除 PostgreSQL 数据目录
- 执行 `prisma migrate deploy`
- 执行 seed
- 输出数据库密码

### 现行数据库操作入口

平台新库的权威结构在 [手写 SQL DDL](../../deploy/database/ddl/)，存量升级使用 [增量 SQL](../../deploy/database/migrations/)。使用 [db-init 工作流](../../.github/workflows/db-init.yml) 的对应入口，按当前工作流输入核对目标和计划。

| 场景               | 工作流入口                      | 运行边界                                                                                                         |
| ------------------ | ------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 新库基线与预置数据 | `migrate-seed`                  | 应用 DDL，使用现行种子目录，再核对结构和种子。                                                                   |
| 存量升级预览       | `migration-plan`                | 生成并查看所选 SQL 计划。                                                                                        |
| 存量升级执行       | `migrate`                       | 由 [28d](../../deploy/scripts/28d-apply-migrations.sh)按已审核的计划执行增量 SQL。核对工作流要求的部署证据。     |
| 已登记的维护窗口   | 工作流中对应的 `*-cutover` 入口 | [28e](../../deploy/scripts/28e-n05-cutover.sh)按该入口登记的范围备份、隔离恢复、核对数据和权限，执行后恢复服务。 |
| 结构与权限复核     | `verify`                        | 只读审计。只有核对完成的结构才按对应入口登记 DDL 基线。                                                          |

### 历史 Prisma 部署链路

22、23 和 24 仍可在仓内查到，用于理解早期 Prisma 首次部署。部署前按上节选择现行工作流。旧 Prisma 迁移文件的位置和退役原因见[历史迁移目录](../../deploy/database/prisma/migrations/README.md)。

### 22-run-platform-migrations.sh

旧链路通过 Prisma `db push` 建基线，在前后执行引导和补充 SQL。保留[脚本原件](../../deploy/scripts/22-run-platform-migrations.sh)供历史核查。

### 23-seed-platform-database.sh

旧链路从部署包的 Prisma 目录执行种子。保留[脚本原件](../../deploy/scripts/23-seed-platform-database.sh)供历史核查。

### 24-first-deploy-platform.sh

[旧首次部署聚合脚本](../../deploy/scripts/24-first-deploy-platform.sh)依次调用 `21 → 22 → 27 → 23 → 25 → 30 → 40`。现行首次部署见[工作流入口](#首次部署)。

### 25-provision-signing-key.sh

负责 IdP RS256 签名密钥 provision（首次部署 migrate 之后、deploy 之前）：

- 要求 `CONFIRM_PROVISION_KEY=yes`
- 复用 `21-prepare-platform-database.sh` 完成数据库健康和登录检查
- 执行部署包 `database/prisma/provision-signing-key.mjs`：生成 RS256 keypair，公钥 JWK 写入 `iam.signing_key`（status=active，经 `/oidc/jwks` 暴露），打印 `OIDC_ACTIVE_KID` + `OIDC_SIGNING_PRIVATE_KEY`
- 幂等：已存在 active key 时跳过（不轮换；`provision-signing-key.mjs --force` 才轮换）
- gate：`secrets/platform-identity.env` 的私钥仍为占位（`CHANGEME`/空）时，打印后 `exit 1` 中止，挡住 `30` 启动无密钥的 `auth-bff`；人工粘贴真值后重跑（`24` 聚合幂等）

运行方式：

```bash
CONFIRM_PROVISION_KEY=yes bash scripts/25-provision-signing-key.sh
```

禁止：

- 由常规 CI/CD 发布自动执行
- 绕过 `CONFIRM_PROVISION_KEY=yes`
- 把打印的私钥留进 CI 日志或聊天记录（首发由人工在交互式终端执行）
- 修改 env 文件或数据库密码

### 30-deploy-platform-stack.sh

负责平台栈部署动作：

- 调用 `VX_ENV_AUDIT_STRICT_RUNTIME=1 node guardrails/39-audit-env.mjs`，在拉镜像和平台启动前拦截 runtime env 不一致
- 读取镜像 registry / namespace / tag
- 提示私有 registry 需在脚本外完成登录
- 使用 `--preview` 只读解析目标镜像摘要并运行 Compose `--dry-run`，同时检查镜像和配置差异；镜像未变但 env/标签等变化也会显示重建计划。pin 覆盖和原始输出仅写临时目录，完成后清理，不覆盖正式 `compose.pinned.yml`、不拉镜像、不重建容器、不更新发布标记。输出带 `[preview]`，只显示资源动作，不打印完整配置或失败细节。
- 默认部署也先执行相同预览；Compose 不支持 `--dry-run`、镜像解析或预览失败时停止，不能绕过预检继续替换服务。预览是当时的计划，不能替代当次发布授权或保证后续环境不会变化。
- `docker compose pull`
- 逐服务 `docker compose up -d --no-deps <svc>`（内部面四服务钉在最前、相邻），收尾 `up -d --remove-orphans`
- **auth-bff `up -d` 之后立刻做 tailnet :8081 交接**（`idp_alias_handover`，`lib/nginx-idp-port.sh`）：新 auth-bff 不发布宿主口，旧容器一停 :8081 就空出；此刻重落终态 nginx compose、`compose up -d` 重建 nginx 一次（80/443/8080 同时闪断数秒）、再读现场断言发布者恰是 vxture-nginx。往后每次 deploy 判到「nginx 已占」→ up -d 无变化。auth-bff 重建后仍占着（主机 compose.platform.yml 过旧）/ 别人占着 / 宿主进程在听 / up 后没接上 → 退出 1 中止部署，零 compose 动作——**不静默跳过**（产品的换票口此刻无人服务，必须有人看见）
- 输出 compose 服务状态

禁止：

- 读取或保存 registry credential
- 生成或修改 env 文件
- 修改 Nginx **配置**（conf 树归 20；:8081 交接只重落 nginx 的 compose 并重建容器，不碰任何 conf）
- 执行数据库 migration / seed
- 执行数据库破坏性操作

### 31-regular-upgrade-platform.sh

负责常规升级聚合链路：

```text
13 -> preview -> 20 -> 21 -> 30 -> 40
```

执行内容：

- 准备 runtime 目录和 `.example` 差异补齐
- 检查 Auth runtime 契约，避免登录链路关键 env 缺失
- 在任何 Nginx/容器动作前调用30的只读预览，失败立即停止后续路由同步。执行 `bash scripts/31-regular-upgrade-platform.sh --preview` 则直接转交30预览，跳过13及全部部署步骤，已有运行配置必须齐备。
- 同步 Nginx 配置并启动或更新 Nginx
- 检查 PostgreSQL 健康和 `DATABASE_URL` 登录能力
- 拉取镜像并重启平台栈
- 执行部署后运行态验证和常态告警检查

禁止：

- 执行 `prisma migrate deploy`
- 执行 seed
- 修改真实 env 值
- 重置或删除 PostgreSQL 数据目录

### 39-audit-env.mjs

负责 VXTURE_DEPLOY_HOST 运行参数审计：

- 检查 `/srv/vxture/runtime/.env*` 与模板结构
- 检查 `/srv/vxture/runtime/secrets/*` 必需文件
- 检查 Compose 是否从 `/srv/vxture/runtime` 注入 env 与 Docker secret
- 检查旧变量残留、跨服务重复变量和 secret 归属

禁止：

- 修改 env 文件
- 输出 secret 内容
- 启动、停止或重启容器
- 代替 `40-verify-platform-runtime.sh` 检查容器运行态

### 40-verify-platform-runtime.sh

负责部署后验证：

- 调用 `VX_ENV_AUDIT_STRICT_RUNTIME=1 node guardrails/39-audit-env.mjs`
- 执行 `docker compose config --quiet`
- 检查关键容器 `docker compose ps`
- 检查内部健康接口
- 检查 Nginx 配置 `nginx -t`
- 检查 tailnet 别名：`:8080/healthz` 与 `:8081/healthz` 200；`:8081/internal/operator/sessions` **必须是 404**（nginx 的；401 = auth-bff 又被直接发布或 nginx 转了 `/internal/`，000 = 别名没起来）；宿主口 :8081 的发布者恰是 vxture-nginx
- 检查公网域名 HTTPS 响应

禁止：

- 修改 env 文件
- 自动修复配置
- 自动重启服务

验证脚本只回答“当前是否健康”，不负责“如何修复”。

### 50-backup-runtime-env.sh

负责生产运行配置快照：

- 备份 `/srv/vxture/runtime/.env`
- 备份 `/srv/vxture/runtime/.env.*`
- 备份 `/srv/vxture/runtime/secrets/platform.env`
- 备份 `/srv/vxture/runtime/secrets/platform-mail.env`
- 备份 `/srv/vxture/runtime/secrets/rds-owner.env` / `rds-pw-*` / `tair-pw-default`
- 备份 `/srv/vxture/data/nginx/conf`

备份目录建议：

```text
/srv/vxture/backups/VXTURE_DEPLOY_HOST/runtime-env/YYYYMMDDHHMMSS/
```

禁止：

- 输出备份文件内容
- 压缩包上传到公网
- 删除旧备份

### 51-check-platform-alerts.sh

> 由 `platform-alerts` 定时 workflow（每日）SSH 到 VXTURE_DEPLOY_HOST 执行，**不再嵌入部署链（30/40）**；基线、证书、防火墙等漂移本就不随单次部署变化，定时巡检更及时，也避免每次部署重复执行。仍可在部署服务器手动运行。

负责常态只读检查：

- 检查 Ubuntu / Node / pnpm / Docker / Compose 是否满足 `10-version-baseline.md`
- 检查 Docker daemon、`vxture-prod` 网络、平台 env / secret / SSL 文件是否存在
- 检查 env 是否存在跨文件残留变量
- 检查 Docker Compose 配置、关键容器健康状态、PostgreSQL / Redis 健康状态
- 检查 Nginx 配置和公网 HTTPS
- 检查 UFW 是否开放历史业务端口
- 检查部署包关键文件是否存在

告警规则：

- `[HIGH]`：影响部署可靠性、安全边界或运行健康，脚本退出非 0
- `[LOW]`：需要维护计划处理，但不立即阻断运行，脚本退出 0

禁止：

- 修改文件
- 重启服务
- 输出 secret 内容
- 自动修复告警

---

## 五、审计与验证关系

### 配置规则审计

跨环境审计脚本位于：

```bash
scripts/guardrails/audit-env.mjs
deploy/guardrails/39-audit-env.mjs
```

用途：

- 检查 env 文件结构
- 检查共享密钥重复
- 检查 Turnstile / OAuth / Provider Key 归属
- 检查 Compose env_file 注入
- 检查 env 模板和生成脚本同步
- 检查旧变量残留

本机使用：

```bash
pnpm audit:env
```

VXTURE_DEPLOY_HOST 使用：

```bash
cd /srv/vxture/deploy
VX_ENV_AUDIT_STRICT_RUNTIME=1 VX_WORKER_DIR=/srv/vxture/deploy VX_RUNTIME_DIR=/srv/vxture/runtime node guardrails/39-audit-env.mjs
```

### 运行态验证

运行态验证由 `40-verify-platform-runtime.sh` 承担。它可以调用 env 审计脚本，但不能把 env 审计规则复制到 shell 内。

原因：

- env 审计规则需要和代码/文档一起维护，适合放在仓库级 guardrail 脚本。
- shell 验证脚本只负责服务器运行态：容器、端口、健康接口、Nginx、TLS。
- 两者分离后，CI、本地、服务器可以复用同一套 env 审计规则。

---

## 六、推荐执行顺序

### 全新服务器初始化

```bash
cd ~/vxture-bootstrap

bash 10-restore-connection-env.sh
sudo bash 11-bootstrap-host.sh
bash 19-check-bootstrap-status.sh
```

完成后进入 CI/CD：

```text
prepare deploy bundle -> 生成 runtime 框架 -> 人工补齐 runtime env -> strict env audit -> deploy-production
```

### 原服务器应用层 reset

```bash
cd ~/vxture-bootstrap

sudo CONFIRM_RESET_APP=yes bash 15-reset-app-layer.sh
bash 19-check-bootstrap-status.sh
```

完成后直接进入 CI/CD。此流程保留 SSH、Tailscale、Docker、UFW、磁盘挂载等系统级配置，只清理应用层。

### CI/CD 应用部署

```text
1. 同步 deploy bundle 到 /srv/vxture/deploy
2. 运行 scripts/31-regular-upgrade-platform.sh，进入常规升级聚合链路
3. 若 runtime env 未完成或存在 CHANGEME，停止，不启动 PostgreSQL
4. 人工补齐 /srv/vxture/runtime 下的真实 env / secrets
5. strict env audit 通过后，继续 Nginx 同步、数据库可用性检查、平台栈部署、运行态验证和常态告警检查
6. 常规 CI/CD 不执行 migration / seed
```

### 首次部署

先完成运行环境和数据库目标核对，从[现行数据库操作入口](#现行数据库操作入口)建立并验收新库基线。应用使用 GitHub 发布流程部署并核验运行态。

### 常规发布

```bash
cd /srv/vxture/deploy
bash scripts/50-backup-runtime-env.sh
bash scripts/31-regular-upgrade-platform.sh
```

该聚合脚本严格执行：

```text
13 -> 20 -> 21 -> 30 -> 40
```

常规发布只检查数据库可用性，不执行 migration / seed。

### 五级用量汇总独立运行

平台发布默认由 Platform API 调度五级汇总。启用独立进程时，计量域仍负责汇总事务，开通域保留作业心跳，Opera 通过只读连接查看，Platform API 持续执行其余作业和告警。

1. 先以签名版本部署编排并保持 `USAGE_ROLLUP_SCHEDULER=api`。核对 Platform API 健康和当前调度心跳。这样正式交接时，旧 API 容器已具备 120 秒退出宽限。
2. 以验签主线提交发起 `db-init` 的 `n08-rollup-cutover`，核准单文件计划和生产目标。现有流程停止写入、备份并在隔离库恢复，核对存量表行数和所有心跳。迁移只安装两个作用于 `usage-rollup` 的函数。验收比对隔离与生产的函数定义，确认 worker 通过函数登记心跳且没有心跳表写权限。生产变更核验后登记 DDL 基线，再运行只读审计。
3. 在 `.env.platform-api` 设置 `USAGE_ROLLUP_SCHEDULER=worker`，使用现有部署入口。前置检查校验计量角色和 Opera 只读连接。部署先让 Platform API 以新模式达到健康，再启同镜像 worker。启动验收需要当前容器实际完成一轮汇总，并检查镜像与平台 API 一致。回读 Opera 状态，核对原始用量与五级结果。
4. 回退时将模式改回 `api`，用同一部署入口先停止 worker，再恢复 API 定时器。等待回退后的首轮成功，复核五级汇总和告警。若要退回不含编排的旧发布，先完成调度回退和验收，再降版本。两条心跳函数可保留。

独立进程只收到专用数据库连接、调度模式和周期。失败与静默仍由 Platform API 按 Opera 的同一作业行判断。发布预览只解析配置并展示容器动作。生产邮件送达、首轮汇总与停机时间纳入切换验收。

### 用量汇总补算

确定受影响的 UTC 小时。仅处理 35 天重算范围内已结束的小时，起点包含、终点排除。用已构建的 Platform API 入口和现有 `USAGE_ROLLUP_DATABASE_URL` 专用连接运行。

```bash
node main.cjs usage-rollup-repair 2026-12-30T08:00:00Z 2026-12-30T10:00:00Z
```

预览输出原始用量桶数、待修正桶数、没有原始来源的汇总桶数及已写行数。确认月份分区完整、缺失来源为零后，依生产流程批准同一范围并追加 `--apply`。补算由计量角色在与常驻 worker 共用的事务锁内执行，只更新五级投影。验证原始账本与五级合计，并重跑预览确认差异归零。超过 35 天或原始分区缺失时，先走归档取证和固定范围的恢复验收。

### 运营通告持久补投上线

1. 用验签主线提交发起 `db-init` 的 `n08-notice-mirror-cutover`。该入口固定选择 `2027-01-19-operator-notice-mirror-outbox.sql`，核对评审过的计划摘要和数据库目标，经 `production` 放行后执行。
2. 编排停止写入服务及正在运行的独立汇总 worker，做一次快照备份并恢复到无网络的 PostgreSQL。以同一数据库所有者在恢复库预演，检查队列为空、索引和列权限准确，并逐表核对存量行数。生产应用同一迁移后，比对队列目录、授权和存量行数，再恢复原服务。若验收失败，使用保存的证据定位偏差，并检查原服务恢复状态。
3. 核对迁移证据后登记 DDL 基线并执行正式只读审计，再发布应用。确认 Platform API 的 `operator-mirror-outbox` 首轮心跳成功，Admin 和 Opera 可读取运营通告，客户收件箱和邮件、短信沿原投递入口运行。旧版应用可与新增的空队列表同时运行。回退应用前核对已提交的待投递记录，保留队列表和去重键。

### 员工头像与账号中心上线

1. 从已验签的主线提交发起 `db-init` 的 `n09-workforce-avatar-cutover`。该入口固定选择 `2027-01-20-workforce-avatar.sql`，核对单文件计划、数据库目标、既有 DDL 基线和头像表尚未创建的状态。运行须经 GitHub `production` 放行。
2. 在同一维护窗口停止数据库写入服务，备份一个一致快照并恢复到无网络的 PostgreSQL。以生产数据库所有者身份预演迁移。核对其余表行数一致，新增头像表为空，外键、索引、列权限与恢复结果一致。生产执行后对照目录证据并恢复原服务。
3. 核对证据后登记 DDL 基线并通过只读审计，再部署 Accounts、Auth BFF 和同版本的其余平台镜像。在 Accounts 真实登录验收员工头像上传、替换、重置，以及姓名和联系方式展示，用 Opera 验收成本报表筛选与翻页。应用回退时保留头像表和已上传图片。

### 修改生产 env 前

```bash
cd /srv/vxture/deploy

bash scripts/50-backup-runtime-env.sh
bash scripts/13-prepare-runtime-env.sh

VX_ENV_AUDIT_STRICT_RUNTIME=1 VX_WORKER_DIR=/srv/vxture/deploy VX_RUNTIME_DIR=/srv/vxture/runtime node guardrails/39-audit-env.mjs
```

### 数据库无法登录时（RDS）

如果 `scripts/21-prepare-platform-database.sh` 提示 `DATABASE_URL` 无法登录 RDS：先查 RDS 白名单是否放行本机内网 IP，再核对 `secrets/platform.env` 密码与 `secrets/rds-pw-platform_svc` 及 RDS 侧是否一致（密码对齐用 `CONFIRM_PROVISION_SVC_ROLES=yes bash scripts/32-provision-service-db-roles.sh`，FORCE_ROTATE=yes 强制）。排障期间保留库内容，核对连接、权限和目标后再选择对应处理。

---

## 七、迁移说明

旧脚本名已迁移为当前编号段模型：

| 旧脚本 / 过渡脚本                              | 新脚本                                                      |
| ---------------------------------------------- | ----------------------------------------------------------- |
| `10-restore-tailscale-env.sh`                  | `deploy-manual-init/bootstrap/10-restore-connection-env.sh` |
| `01-init.sh` / `01-bootstrap-host.sh`          | `deploy-manual-init/bootstrap/11-bootstrap-host.sh`         |
| 原服务器应用层手动清理                         | `deploy-manual-init/bootstrap/15-reset-app-layer.sh`        |
| `setup-env.sh` / `02-generate-env-files.sh`    | `12-generate-env-files.sh`                                  |
| `02-sync-nginx.sh` / `03-sync-nginx-config.sh` | `20-sync-nginx-config.sh`                                   |
| `03-up.sh` / `04-deploy-platform-stack.sh`     | `30-deploy-platform-stack.sh`                               |
| `05-verify-platform-runtime.sh`                | `40-verify-platform-runtime.sh`                             |
| `06-backup-runtime-env.sh`                     | `50-backup-runtime-env.sh`                                  |

发布到服务器后，CI/CD 只同步 `deploy` 正式 deploy bundle 到 `/srv/vxture/deploy`。真实 `.env*`、`secrets/*`、证书和运行数据保留在 VXTURE_DEPLOY_HOST 本机，不由部署包覆盖。`deploy-manual-init/bootstrap` 不进入 CI/CD 自动传送；新服务器首次初始化时手动上传到 `~/vxture-bootstrap`，执行完成后删除。
