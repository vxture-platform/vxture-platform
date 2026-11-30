# 产品运营成本：工程实施与发布进度

更新：2026-11-30。**平台 v0.33.23、Atlas v0.10.3、Runos v0.29.2 已部署；生产迁移、基线及健康检查通过。Karda stable 成本配置和 Atlas 执行通道已启用，产品实时就绪与查询联调通过；真实模型调用因 Karda 单库授权目录问题 #427 尚未验收。**

本文只记录工程任务、验证范围和发布待办。外部产品应遵循飞书中的架构与接口规范；本页不构成另一份接入标准。

## M2/M4 最新发布状态（2026-11-30，优先于下方历史记录）

- PR #765 已合并，固定版本 `615ef15027bd500a117267a736a3bb60b0d946c5`；主干 CI `46412733624` 通过。M2 后端与 M4 页面代码已入主干，新应用尚未发布。
- 只读迁移计划 `46412814904` 和正式迁移 `46420942471` 成功，只执行 `2027-01-03-operations-inventory.sql`。生产备份已在无网络隔离容器中恢复；实际核对 283 个表／分区，282 个业务表行数不变，指标目录新增 2 个 Runos 指标，新维护授权表为空。此前“566”是查询文本与结果的合计行数，不是表数。
- 生产完整结构比对 `equivalent=true,differences=[]`，240 项库存相关有效列／函数权限一致，库存唯一索引有效且原租户唯一约束保留。隔离干净基线验证了生产原已验证的用量身份约束后对比，未改生产既有约束。
- 用户批准后，工作流 `46421833906` 已重签基线为 `0361350d02f0fd216d544c1a93e32b7a`，但标准列权限校验失败；不得将该运行记为成功。原因是 `98_column_locks.sql` 的旧 gauge 声明包含 3 个身份列，后段已撤销这些权限，而校验器把两段授权合并读取。生产有效权限正确，未为消除报错扩大授权。
- 独立只读核验确认基线指纹、205 个顶层表及目录地板、UTC 默认时区、完整结构和有效权限均符合预期，身份列不可更新。10 个暂停服务已按原镜像恢复，全部健康；未发布新应用、未启用新维护授权、未自动赋额。
- 本次从旧 gauge 声明删除随后已被撤销的 `workspace_id/product_id/metric_key` 更新授权；用户另批准在共享 `EXTRA_ANCHOR` 判据中补齐这 3 个不可变身份列，使静态护栏与数据库最终权限一致，不改变校验器逻辑或生产有效权限。相同策略预览已通过生产只读标准列权限检查；仓内修正将验证后提交 PR/CI。正式基线重签／工作流复验与应用发布仍须后续审批。
- 备份与核验证据保留于服务器受保护目录 `operations-inventory-615ef150`。本地测试产物 `output/` 与 `.playwright-cli/` 未纳入提交，也未配置为仓库忽略；后文“产物忽略”应理解为未提交，不能作为仓库忽略规则已生效的证据。

## 规范入口

- [架构设计](https://vxturestudio.feishu.cn/wiki/J5oWwxdovifcP1ka8QPcSZUanhh)
- [独立接口文档](https://vxturestudio.feishu.cn/wiki/H1SswJnHyitBhgk6egVcV0Rxngc)
- [平台接口总目录](https://vxturestudio.feishu.cn/wiki/BMqTwyzRbilVphkYuotc7RE0nwd)
- [产品接入通则](https://vxturestudio.feishu.cn/wiki/BLiew6NUnix96zkmJrTcmUJ3nab)
- [产品接入范本](https://vxturestudio.feishu.cn/wiki/VRi0wAooni0Kjnkj4PrcnHqNnlc)

通则与范本迁移已核对；本轮已成对补充未发布运营扩展，架构、API 与目录已更新多产品、重启补报及窄屏验证状态，并校正执行票产品标识为act.sub产品码。用户已归还浏览器控制，但 Claude 原会话仍显示账号验证限制，旧两页替换为迁移地址尚未完成。这项迁移收尾单列，不把文档更新视为接口发布。

## 总体状态

| 工作板块               | 已有成果                                                                    | 当前状态                                                                           |
| ---------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| P1 架构与契约          | 用户已确认产品×环境独立成本主体、共享权益、实名 owner/member 与显式额度配置 | 已确认；实现细化需同步飞书                                                         |
| P2 配置与治理          | 成本账户、主体、责任历史、配额；产品管理摘要与配置抽屉；显式执行通道        | 本地实现与窄屏视觉检查完成；等待平台部署与在线验收                                 |
| P3 执行授权            | 员工与自动任务授权、实时撤权检查、短期执行票、签名任务/调用绑定             | 两产品×两环境真实会话及供给 HTTP 链路通过；交互登录留待在线验收                    |
| P4 计量与成本          | 原子预留/派发/结算，共用用量账本，unknown 保留占用，金额调整及证据校验      | 已补独立证据核验入口；真库验证核验→原 reporter 追加费用事实，原 measurement 不覆盖 |
| Atlas / Runos 通用适配 | 复用产品权益与执行内核，运营意图/事实持久队列，补报与租户队列隔离           | 已发布 Atlas v0.10.3、Runos v0.29.2；默认关闭，等待平台与产品配置                  |
| 单次整体发布           | L1 两仓已完成；平台备份恢复、结构及权限对比完成，最后修正已推送 PR #764     | 平台 CI、迁移计划审批、生产凭据配置及正式迁移/发布待完成                           |

## 当前发布事实与下一步（优先于下方历史候选记录）

### 最新线上验收（2026-11-30，优先于后续发布准备历史）

- 平台 PR #764 已合并至 `5c3d343e457e65347576a6d140962894a3f729b5`；最终 CI `46350984390` 全部通过，包含 SonarCloud。v0.33.23 镜像构建 `46352181987` 成功，部署 `46352182098` 第二次运行成功；Auth、platform-api、Opera BFF/门户实际镜像标签及 revision 已核对，容器健康。
- 正式迁移 `46352287053` 完成全部9份增量；停写前后的新备份已在隔离库恢复并核对行数。生产结构与有效角色权限对比 `equivalent:true,differences:[]`；用户单独批准后，基线重签/校验 `46361195554` 成功。停写的10个服务已恢复健康。备份及比较证据保留在服务器，不上传密钥或业务数据。
- 用户单独批准服务凭据、L1运行配置及Opera持久会话配置。Auth/计量分别采用独立数据库角色；Atlas/Runos既有客户端真实换取上报票均HTTP200，票据未输出。两服务启用 `OPERATIONS_EXECUTION_ENABLED=true`，Atlas切换bearer模式，平台provider登记显式启用并记录审计。重建Atlas时首次漏传prod部署环境造成容器名称短暂变为dev，已按相同镜像、完整prod参数修正；两服务最终健康。
- 发现Auth已有 `WORKFORCE_IDENTITY_SYNC_ENABLED=true`，而Opera BFF缺少同名配置，导致通道保存被拒绝。用户批准后仅补Opera配置并按v0.33.23原镜像重建；健康通过，现有持久员工会话可继续使用。仓内env模板已补登记（本轮未提交），环境审计35项通过。
- 以下Karda配置均通过页面并经过现有TOTP验证保存：责任账户“平台产品运营”；stable主体启用、每UTC自然月1000000 ai.credit；beta主体停用、每月100000 ai.credit；stable执行profile仅允许Atlas。beta无运营客户端，未开启执行。`runos.call`尚未登记，原推荐stable100000/beta10000调用次数额度尚未配置，不以Karda业务指标替代，Karda未开放Runos通道。
- 当前唯一实名owner仍为Super Admin。用户明确批准后，在Karda页面另行分配librarian、auditor（全部公共库），不将owner身份当作业务权限。Karda实时显示stable成本主体已配置、额度就绪、通道可执行，月额度1000000/已用0/预留0；产品范围调用及费用查询成功返回空记录。
- 创建未发布验收库“运营成本联调验收-20261130”和一条平台自有无敏感来源文本。点击模型抽取因后端同时要求production与edit权限而拒绝：librarian只有前者，尚未产生供应商调用。页面未提示组合权限已提交Karda [#426](https://github.com/vxture/vxture-karda/issues/426)。
- 用户批准只为该验收库增加editor；但Karda人员角色页的“指定公共库”目录遗漏该统一知识库，刷新仍无可选项，故未保存editor，未扩大到全部库。已提交Karda [#427](https://github.com/vxture/vxture-karda/issues/427)。真实模型派发、额度结算及费用归集仍待#427修复后继续；平台operations_attempts核对为0，不能宣称真实计费整链路完成。

### 前序发布准备记录（以下状态已被上述实际结果更新）

- Runos PR #143 合并于 `c791848375a60e44d8e015c728878b74a6823720`，生产迁移运行 `46346097554` 与 v0.29.2 部署运行 `46346539754` 成功。
- Atlas PR #151 合并于 `854e3fd9c40420ec4beeb1762e9cbfdd22b453d0`，生产迁移运行 `46346583451` 与 v0.10.3 部署运行 `46346995700` 成功；用户分别放行 production 审批门。最新全套覆盖率测试 1757 项通过、9 项跳过。
- 平台 PR #764 当前代码提交 `1405b6aad85f8a96c3b1f524d30fa8cbf3a61f6f`。前一轮构建、测试覆盖率通过，Sonar 报告的四处问题已修正，最终 CI 待完成，不能绕过质量门合并。
- 生产备份已在 worker-01 隔离恢复，257 表行数核对无差异；升级与干净基线的结构及角色权限对比 `equivalent:true`。补充第九份迁移 `2027-01-02-operations-runtime-privileges.sql`，收窄历史默认权限并验证分区约束。正式切换仍须停写后的新备份及恢复证据。
- Auth 与 platform-api 新增独立 `OPERATIONS_DATABASE_URL`，分别限定 `svc_auth_bff`、`svc_platform_api`；现有租户连接池不变。生产没有对应角色密钥文件，已单独请求凭据配置确认，尚未改生产凭据。
- 受限执行/计量角色参与的完整链路报告为 `output/operations-acceptance/3d78bdc7-1749-4d33-b355-a7644b4ebb7d/report.json`；四作用域、员工/自动任务及 Atlas 503 后进程重启补报通过。最后修正后成本配置 9、计量 15、执行授权 9、金额校验 13、连接池与签名 HTTP 共 10 项通过；Auth/API 构建与完整 DI 启动通过。分层用例不能累加为全链路数量。
- 已批准的迁移计划运行 `46348342987` 因调用时误传短 SHA，在连接生产前被完整 SHA 校验拦截。重新提交只读计划运行 `46349765063`，固定完整 SHA，待 GitHub production 放行；不将旧运行标记成功。
- 用户已授权推荐并配置责任账户与额度。建议账户“平台产品运营”；stable 月额度 `ai.credit=1000000`、`runos.call=100000`；beta 为 `100000`、`10000`。这些是指标额度而非人民币，尚未写入生产。Karda 只有 stable 运营客户端，beta 主体可配置额度但保持执行关闭；需补齐通用 `runos.call` 指标登记。
- 后续顺序：最终 CI → 合并平台 → 固定迁移计划与切换证据 → 正式迁移 → 结构/权限复核及单独确认基线重签 → 平台部署 → 页面配置 Karda → 在线真实登录及最小调用验收 → 飞书同步发布状态。所有人工 production 审批门仍由用户放行。

## P5 最新验收事实（2026-11-30）

- Atlas 全套回归更新为 **107 文件、1743 项通过，2 文件、9 项跳过**；Runos **59 文件、639 项通过，3 文件、10 项跳过**。跳过的真库用例不能视为通过，另行显式运行的用例单列。
- 本轮成本/计量 37 项并行运行时，首个真实计量用例超过默认5秒（36通过/1超时）；单独复跑真实计量15项全部通过，未提高测试超时或删除用例。成本精确值与配置用例22项通过。费率用例补充拒绝使用默认费率绕过当前更精确的提供方/模型费率。
- IAM 执行授权真库9项通过，包含平台治理人员不作为产品owner也可撤销既有任务、环境隔离、CAS/重放与不可变字段；Opera实际HTTP6项通过，包含证据接口拒绝产品owner冒充治理权限、只读权限、缺少/过期/其他员工step-up。全局step-up守卫先于写路由，因此无proof写请求为403。
- 最新完整链路报告：`output/operations-acceptance/c5f3262d-9cdb-4d70-8664-c942de3d034b/report.json`，完成于2026-11-30 10:41:19（Asia/Shanghai）。一个独立L2和一个独立L3产品，各自stable/beta，共4个成本主体，共用既有产品权益配置，无产品代码特例；跨产品任务授权混用被拒绝。报告包含产品UUID、产品码、环境和主体UUID以便追溯。
- 四个作用域均通过：真实Redis＋PostgreSQL员工会话→执行换票→独立Atlas/Runos进程→实际本地供应商HTTP→持久outbox→平台结算、查询；自动任务同样通过。员工会话持久撤销后执行校验拒绝；任务撤销后禁止新预留，既有结算回执仍可幂等重放。Atlas签名任务/调用编号不匹配被拒绝。
- 最后一个作用域额外验证：结算端点503→Atlas事实落库且未确认→关闭并重新启动Atlas进程→worker补报成功，供应商只调用一次。Runos重启重新领取与队列隔离已有真库验证；不把它称为Runos进程故障整链路验证。
- 外部模型与能力为隔离本地HTTP服务，未消耗真实供应商额度。员工会话由夹具显式写入真实Redis/PG，未模拟实际密码/MFA输入。不代表生产、反向代理或真实产品登录验收。
- 迁移：新库`p2_cost_20261130_bootstrap_03`全量DDL后，及既有隔离升级库`p2_cost_20261130_bootstrap_02`，2026-12-25至2027-01-01八份本任务迁移均重放两次通过；两库运行角色可更新任务撤销列、插入核验证据，无证据DELETE权限。新Runos隔离库全量基线与增量两次重放通过，并用于链路验收；未重置或清理任何既有库。
- 视觉：证据核验与任务撤销抽屉320/390px、执行配置抽屉320px实测无页面横向溢出，底部按钮bottom=696（720px高），任务撤销390px截图复核通过。使用实际组件与隔离展示数据，写接口禁用；不能代替线上页面验收。三个抽屉均增加max-w-full并使用Drawer固定footer。
- 本轮相关Opera、BFF、IAM类型检查通过；Atlas/Runos类型与lint通过。Opera lint保留两项既有warning（能力注册useEffect、产品图标img），0 error；Opera BFF lint通过。IAM包没有lint脚本，不声称执行通过。后续构建与护栏的最终结果仍需补记。
- 最终构建：Opera生产构建（55页面）、Auth/Opera/platform-api BFF bundle及三个完整DI启动烟测通过；Atlas类型/lint/构建、Runos应用与executor构建通过。列锁护栏（158表）与显式Inject护栏通过；三个仓库git diff --check通过。修改过的夹具、UI与定向测试Prettier检查通过。
- 显式数据库验证追加：Auth HTTP21项通过（会话边界使用替身，不能替代上述真实会话链路）；platform-api签名/JWKS/认证HTTP6项通过；门户10文件105项通过；Atlas实际运行角色outbox1项、Runos实际运行角色outbox2项通过。Atlas新基线库及既有升级库13号增量两次重放通过。

## 前序验收记录（历史，不作为最新计数）

- Atlas 全套：106 个测试文件通过，1741 项通过；2 个文件、9 项跳过。真实数据库 outbox 另有 1 项通过。
- Runos 全套：59 个测试文件通过，639 项通过；3 个文件、10 项跳过。真实数据库 outbox 另有 2 项通过。
- 平台本轮定向验证：成本/计量 37 项、执行授权 8 项、Auth HTTP/隔离 26 项、Opera HTTP 5 项、platform-api HTTP 6 项通过；这些分层结果不能替代真实供给完整链路。
- 两仓构建、类型检查与 lint 在本轮通过；后续修改需按影响再次校验。
- Runos 数据库验证覆盖运行账号权限、事实不可变、重启后重新领取，以及运营 audit 不进入租户用量队列、普通租户 audit 仍捕获。
- 新协议验收脚本：`scripts/tests/operations-protocol-acceptance.mjs`。要求显式配置隔离本地 `p2_cost_` 数据库，不自动创建或清理数据库。
- 协议脚本用真实 Auth token 路由、客户端凭据校验、RS256/JWKS、实时执行校验、platform-api 和 PostgreSQL，覆盖 stable/beta 的自动任务换票、预留、派发、结算幂等、产品查询和撤权。
- 自动任务协议脚本不代表员工交互登录、不代表 Atlas/Runos 实际供给入口、不代表线上环境；这些验收仍是发布前要求。
- 一次协议试跑发生未定位的 `fetch failed`；之后两次通过。网络偶发失败的诊断与稳定性仍需在后续完整链路运行时核对，不能仅凭重试宣布消除。

分层测试存在覆盖重叠，不累加为一个“全链路通过数”。实际运行产物位于被忽略的 `output/operations-acceptance/`。

## P5 批次状态与剩余收口

| 编号  | 范围       | 当前结果与剩余项                                                                                                                                                      |
| ----- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P5-01 | 查询与治理 | 已实现原始调用、跨产品账户汇总、任务撤销、证据核验；产品执行通道仍显式配置。全局provider协议开关属发布启用前提，尚无独立管理UI，不能隐式开启                          |
| P5-02 | L1通用适配 | 已补outbox积压数量/最老时长、超5分钟告警；Atlas费率快照选择和付费用量保留。未知计量仍保留待对账，不能强制填0                                                          |
| P5-03 | 链路与回归 | 两产品×两环境、员工/自动任务、绑定/撤权、Atlas进程重启补报已通过；并发额度/离职/owner交接/付费失败及其他模型路径为分层测试，不能声称全部组合均经过整链路              |
| P5-04 | 成本证据   | 人工核验供应商存档来源、SHA256、请求号、金额、币种、收费结论；原reporter引用回执追加事实，真库通过。没有自动拉取供应商账单或原reporter人工运维CLI，不宣称自动对账闭环 |
| P5-05 | 文档与视觉 | 已成对更新通则/范本与架构/API/目录，新增抽屉窄屏验证通过；最新证据与票据产品标识已校订，旧Claude页面仍受账号验证限制，作为非代码迁移收尾单列                          |
| P5-06 | 发布准备   | 新库/升级库重放、最小权限、最终构建/启动/护栏通过；已形成以下三仓默认关闭单次发布候选，待用户审批提交与上线                                                           |

## 单次整体发布候选步骤（草案，尚未审批执行）

1. 三仓分别review并固定提交SHA，获取当前步骤的提交、推送/PR审批；既有其他任务修改与生成产物不得混入。本次未执行任何Git写操作。
2. 平台db-init按2026-12-25、26、27、28、29、30、31、2027-01-01顺序执行本任务迁移；Atlas执行`13_operations_outbox.sql`，Runos执行`03_operations_outbox.sql`。保留锁超时停止与失败退出；生产迁移需单独列入上线审批。
3. 部署Atlas/Runos通用适配及平台Auth、platform-api、Opera BFF/门户。先结构后应用；默认不启运营执行，不因为部署就创建owner、主体、账户、额度或provider能力声明。
4. 审批后核对Atlas/Runos运行角色、delegated reporter既有凭据、内网地址和协议开关；全局provider profile仅在对应版本及迁移已核验后显式开启，并留审计/发布记录。执行通道依赖WORKFORCE_IDENTITY_SYNC_ENABLED及持久会话链路；Atlas/Runos使用OPERATIONS_EXECUTION_ENABLED=true。具体生产值由部署清单核对，不把夹具env复制上线。
5. 在Opera产品管理页面为Karda分别配置stable/beta成本主体、责任账户、指标额度及执行通道；真实额度必须由用户给定，不能使用隔离测试值。既有superadmin为显式owner，不隐式增加任何员工。
6. 在线验证真实员工登录/MFA、产品owner准入、各环境真实调用与成本归集、额度拒绝/撤权、历史记录与租户回归；真实计费调用次数及费用需在上线审批中明确。未验收的模型路径及其他产品单列，不自动宣布全量通过。
7. 回退先停新运营执行，保留事实、outbox、审计和未知占用，再回退应用；允许受控补报历史事实。不删主体/账本，不清outbox，不撤销审计历史。各仓回退目标SHA和实际发布版本须在最终审批包固定。

### 发布候选基线与审批范围

| 仓库     | 当前HEAD（回退参考，发布前仍须核对实际运行SHA） | 候选分支                                |
| -------- | ----------------------------------------------- | --------------------------------------- |
| Platform | `5c8c41c78a7d84afa07f6895009e2d20295c1568`      | `codex/product-connections-stable-beta` |
| Atlas    | `523b39739b70c0d175a3df0558c4ea08ab43e46d`      | `codex/operations-cost-subject`         |
| Runos    | `3ad1060745401768ba0f9d706b50ab2df24009fd`      | `codex/operations-cost-subject`         |

当前是未提交的工作区候选，以上HEAD不是包含本次变更的发布SHA，不能用于发布新功能。获得提交审批后须固定三个新SHA及tag，再申请/按当前范围执行发布步骤。不得假定远端CI、Sonar或生产运行状态已绿。

- 平台候选文件范围：Auth OIDC/运营路由与测试；IAM operations执行/profile服务和导出；subscription operations成本/计量/报表/证据服务、类型、repository及测试；platform-api运营用量路由、过期回收job与共享费率换算；Opera管理路由及产品管理成本/查询/任务/证据组件、API适配与中英文文案；50/81/90/97/98 DDL及八份迁移；验收脚本与fixture；规范入口迁移引用、工程进度及本地output忽略规则。
- Atlas候选范围：operations通用服务、客户端、outbox和测试；运行时/流式/embedding/rerank/parse供给适配与守卫；付费parse事实保留；指标、Prisma镜像、基线/列锁及13号增量。不新增产品特例。
- Runos候选范围：operations通用服务/outbox及测试；gateway/MCP/守卫和租户代报隔离；Prisma镜像、模块注册、基线/列锁及03号增量。不新增产品特例。
- 不进入提交：`output/operations-acceptance/`、`output/p5-visual/`、本地数据库、Redis会话、真实密钥、编译产物。目录已精确加入忽略规则，无删除既有用户文件。

### 提供方开关与成本补账的可操作边界

全局`admin.operations_provider_profiles`是平台对提供方是否支持`cost-subject-v1`的部署声明，不能由任意产品owner自行开启，也不属于产品角色配置。当前没有专门UI；发布管理员应在审批后的配置事务中按实际提供方版本写入，并向`admin.operations_execution_events`追加`resource=provider/{audience}`、对应revision、实名actor、原因及快照。只允许atlas/runos，默认false；应先校验提供方实际版本、迁移、运行角色及补报健康，再启用。本文不执行此生产配置，也不把测试夹具的INSERT当成生产启用方案。产品级开关则从Opera产品管理抽屉配置。

成本异常处理是两步人工流程：治理人员在调用明细中核对供应商账单/回执后登记证据（HTTPS存档、SHA256、供应商请求号、金额、币种、收费结论及原因），再由原atlas/runos reporter通过独立API文档的`POST /usage/operations/cost-facts`追加`billing_resolution`、`supplier_confirmation`或`supplier_adjustment`。必须使用原reporter的受限服务端身份，不能将该身份发给产品或浏览器。没有自动抓账单、自动验证文件内容或产品自报成本；若没有可信measurement，保留未知占用并人工升级给供给方，不能填零清账。此设计允许安全发布，但不承诺所有异常自动恢复。

### 留待在线验收与迁移收尾

1. 实际Karda员工交互登录/MFA与产品业务发起；当前唯一显式owner为superadmin，可先验收，未来增加第二名owner不作为自动授权。
2. 用户指定真实责任账户、stable/beta额度及允许真实计费调用范围。未给值时保持运营执行关闭，不能把测试额度写入生产。
3. 部署后确认受信reporter真实凭据、provider开关与实际应用版本匹配，检查补报积压和unknown；受限试调用与租户回归按上线审批执行。
4. Claude两页仍受账号验证限制，仅限已有授权的两页迁移替换，不处理其他内容；飞书已是唯一维护源。

## 后续执行顺序（前序计划，按以上已完成项收敛）

1. 完成查询与治理入口收口：原始调用明细浏览、跨产品责任账户入口、任务授权治理及供给方开关的配置流程；核对已批准批次的验收范围。
2. 完成 Atlas/Runos 适配收口：缺用量/派发不确定的可观测与对账流程、费率快照选择、Executor 可信上界及超量处理；验证真实上游协议与付费失败。
3. 将真实供给 HTTP 入口接入协议验收：员工与自动任务、stable/beta、多产品、配额并发、撤权/离职/owner 交接、付费故障切换、持久补报和租户回归。
4. 补齐独立金额证据摄取/核验/调整的可操作流程，确保未知金额保持 pending，未知计费不释放占用。
5. 同步飞书架构、API 与目录的真实路径、字段、状态及验收结论；完成浏览器视觉检查与旧页迁移收尾。
6. 核对干净库/升级库迁移与最小权限；准备三仓单次发布清单、迁移顺序、开关前提、回滚与在线验收清单。
7. 达到整体可发布状态后，向用户提交变更摘要、验证证据及目标环境，获得明确批准后才能提交、推送、迁移或上线。

## 本地分支

| 仓库            | 分支                                    | 发布状态             |
| --------------- | --------------------------------------- | -------------------- |
| vxture-platform | `codex/product-connections-stable-beta` | 本任务新增修改未提交 |
| vxture-atlas    | `codex/operations-cost-subject`         | 未提交               |
| vxture-runos    | `codex/operations-cost-subject`         | 未提交               |

## M2 运营资源计量补齐（2026-11-30，本地实施；未提交、未上线）

用户已批准 M2-01—M2-06 代码、本地验证与文档同步。本批不包含生产迁移、凭据、额度或开关变更；不修改 Atlas/Runos/Karda 和门户页面。

| 编号  | 实施交付                                                       | 检查结果                                                                     |
| ----- | -------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| M2-01 | Runos 通用指标登记；counter/gauge 配额分支；资源级就绪         | 月度存储额度拒绝；Atlas/Runos/Storage 独立判断验证通过                       |
| M2-02 | 同表扩展运营库存；保留旧租户三列唯一约束；最小权限及身份触发器 | 新库/旧基线升级及迁移两次重放通过；新增库存结构、约束、函数和列权限对比一致  |
| M2-03 | 显式 profile；300 秒服务库存票；实时撤销及事务锁               | 不依赖员工会话；撤销未过期票；锁持有期间撤销等待；越权拒绝                   |
| M2-04 | 共享 InventoryRepository；运营薄路由；精确水位及回执           | 幂等、乱序、同时间异值冲突、大整数、未知首报、陈旧、超额事实及旧租户写入通过 |
| M2-05 | 自读、Opera 库存查询、profile 管理、context 资源级就绪         | 真 HTTP、治理权限、step-up、CAS/重放及 runtime role 验证通过                 |
| M2-06 | 迁移/回退交付与文档同步                                        | 详细参数继续仅维护飞书 API；本文件不复制契约                                 |

### 验证证据与边界

- 最终隔离库：`p2_cost_m2_clean_final`（当前完整 DDL）、`p2_cost_m2_upgrade_final`（HEAD 旧基线 + 新迁移）。都执行新增迁移两次；并发索引在事务外构建，构建失败/无效必须停止部署。未重置任何旧数据库。
- 结构比对仅针对本批库存表、约束、函数与列权限，结果 equivalent=true，两侧 SHA256 为 `d8bc6414f8202409dc3986d836a2b3823e860672f59951a4241c06d956662da0`；不冒充整个平台全量基线签名。
- 真库：库存 12 项、既有成本治理 9 项通过。真 HTTP：Auth 23 项、平台库存 3 项（实际 svc_platform_api 角色 + RS256/JWKS）、Opera 7 项通过。分层结果不累加为整链路次数。
- subscription 全套默认回归：26 文件 708 项通过，13 文件 143 项因专用环境未启用而跳过；上列真库用例另行显式启用，不将跳过视为通过。
- 旧租户请求/响应形状保持不变；同时间异值现在明确拒绝，较新快照照常更新，运营库存不进入租户空间。真实 PostgreSQL 夹具校验旧 ON CONFLICT 写法仍可运行。
- 当前验证是平台后端；产品真实库存、物理对象增删、产品 outbox 重启恢复由 M3 验证；Opera 页面由 M4 验证；完整真实资源与成本闭环由 M5 验证。未执行真实供应商调用。

### 迁移、配置与回退交接

新增迁移：`deploy/database/migrations/2027-01-03-operations-inventory.sql`。旧数据不搬账、不补零；默认不创建 profile/额度，不启用产品。先完整迁移并确认有效唯一索引，再发布应用。已有 active Runos 指标的消耗粒度保持原值，单位/类型冲突则中止；干净环境按通用 atomic counter 登记，不自动赋额。

回退先禁止新增运营存储增长、停签库存票，确认产品旧版本不会继续绕过计量写入后再回退应用。保留库存、profile、审计和产品待报队列，不能把水位置零或删除新表。旧租户可以继续运行；同时间异值不得回到静默覆盖。并发索引残留无效时必须单列恢复操作审批，不能自动删除重建。

规范原件：[架构](https://vxturestudio.feishu.cn/wiki/J5oWwxdovifcP1ka8QPcSZUanhh)、[独立 API](https://vxturestudio.feishu.cn/wiki/H1SswJnHyitBhgk6egVcV0Rxngc)、[通则](https://vxturestudio.feishu.cn/wiki/BLiew6NUnix96zkmJrTcmUJ3nab)、[范本](https://vxturestudio.feishu.cn/wiki/VRi0wAooni0Kjnkj4PrcnHqNnlc)、[接口目录](https://vxturestudio.feishu.cn/wiki/BMqTwyzRbilVphkYuotc7RE0nwd)。

新增公共入口示例（仅服务端）：`import { OperationsInventoryService } from "@vxture/service-subscription"`；库存维护配置使用 `import { InventoryProfileService } from "@vxture/service-iam"`。

### M2 最终交付检查

- 飞书五份原件已保存并回读确认：M2 已本地实现、待成果验收、未提交/未上线；独立 API 版本 `v0.7-M2-local`，通则/范本成对同步。新增 `subject_not_ready`、revision 字符串及实际错误码在 API 原件校订。
- 五个目标包类型检查通过（subscription 新测试的 strict tuple 类型修正后复验通过）；platform-api/Opera BFF lint 通过；三 BFF 最终 bundle 与完整 DI 启动通过；Prettier、列锁、显式注入及 git diff --check 通过。
- 新增文件：subscription 的 inventory.repository、operations-inventory.service、operations-inventory.itest.spec；IAM 的 inventory-profile.repository/service；platform-api 的 operations-inventory.router/http.spec；数据库 2027-01-03-operations-inventory.sql。
- 修改文件：Auth product-operations.router/http.spec；Opera product-operations.router、product-operations-cost.router/http.spec；platform-api app.module、platform-usage.service；subscription index、operations-cost.repository/service/types；IAM index；数据库 81_product_operations、98_column_locks、seed-catalog；本进度文件。没有修改产品仓及门户。
- 尚未执行 git commit/push/PR、远端工作流或部署。保持本地候选，后续可先验收M2，再规划M3产品适配；发布仍按统一审批节奏执行。

## M3 平台侧联调准备（2026-11-30，Karda任务已转交）

- Karda专项要求已交接至飞书原件 https://vxturestudio.feishu.cn/wiki/DQJ7wEy5WiZ6HSk1pmFcc9eKnQc ，本轮继续平台侧验证，不修改产品仓。
- 现有 `scripts/tests/operations-protocol-acceptance.mjs` 支持 `OPERATIONS_INVENTORY_ONLY=true` 运行模式；显式设置隔离本地 `OPERATIONS_PROTOCOL_TEST_URL`，凭据仅经安全环境传入，不写文档。库存模式不需Atlas/Runos运行时或员工会话。
- 使用真实保密型客户端验证、Auth签发、RS256/JWKS、platform-api HTTP及svc_auth_bff/svc_platform_api角色，完成独立L2/L3各stable/beta共4主体的库存握手。覆盖未启profile、首报未知、丢回执重放、旧快照、同时间冲突、body伪造scope、超额事实、停用执行后维护、撤销未过期票、恢复后旧票仍失效与原库存保留。
- 串联验证发现M2分层测试漏检：`GET /usage/operations/gauges` 被既有 `/:id` receipt 动态路由遮蔽，返回OPS_POLICY_DENIED。已将AppModule及真实组合夹具的库存静态路由提前注册，修正后4主体串联通过。
- 证据：`output/operations-acceptance/355c7f37-76a3-4049-bde6-5ca32bcab4ef/report.json`，2026-11-30 17:44:06（Asia/Shanghai），status=passed。初次失败产物保留；不将其记为成功。产物忽略、不含令牌和真实凭据。
- 边界：这只是平台库存握手，不是Karda物理对象/outbox/并发准入验收。Karda接入返回实现SHA、环境、迁移与A01—A16证据后再做产品联调；平台M2仍未提交/上线，不提供虚构生产可用地址或新凭据。
- 下一平台板块为M4 Opera页面：产品环境详情资源摘要、gauge容量抽屉、metering profile独立配置、陈旧/未知/超额状态和权限/移动端验证；实施需按新批次列明范围获批。不因Karda交接而自动上线或改配额。

## M4 Opera 页面本地交付（2026-11-30；待成果验收，未提交、未上线）

用户已批准 M4-01—M4-06 页面实施范围。本节更新上方“M4 待实施”的历史状态；未修改 Karda、Atlas、Runos 代码或任何生产配置。

- M4-01：产品管理详情保留 stable/beta 隔离。Atlas/Runos counter 用量、额度与 Storage 当前绝对容量分别展示；成本责任账户和计费历史不搬迁。库存读取失败单独显示，不抹去调用额度与既有记录查询。
- M4-02：容量额度仍复用现有配额命令，独立侧边抽屉固定 `period=none`，字节数以精确字符串提交；容量专用标题、单位和生效文案不再沿用调用周期描述，支持既有预约生效。
- M4-03：新增独立计量维护授权抽屉，复用 M2 profile 接口、OperaManage、step-up、CAS 和幂等键；不与执行通道混合，不自动启用主体、执行或员工权限。版本冲突锁定保存，关闭并刷新后重新配置。
- M4-04：显示首报未知、零值、过期、超额、未配置、观测/接收/查询时间；过期值明确仅是最近快照。不补零、不使用浮点换算，不伪造存储金额。前台每 60 秒刷新，后台停止，回前台补取；编辑期间暂停轮询。
- M4-05：只读用户不显示写入口；环境切换卸载旧摘要与抽屉。113 项门户单测（含新增 8 项传输检查）、类型检查、相关 lint、Next 生产构建通过。构建保留两个既有警告：capability/registry 的 Hook 依赖、ProductDetailPage 的 img 建议，不在本批改动。隔离真实 React 组件浏览器矩阵 32 项断言通过，覆盖六种库存状态、320/390/1440 宽度、只读、环境切换、冲突锁定、网络重试及两个抽屉。额外交互核验：step-up 前后同一 body/revision/幂等键，容量 `9223372036854775807` 无精度丢失且 period=none。
- M4-06：飞书架构、独立 API 与接口总目录原件已更新并确认云端保存，明确本地交付/未发布。接口形状未变，不另写标准，通则/范本本批无需新增义务。浏览器证据是模拟传输的界面验收，不等于产品真实库存、outbox 或提供方闭环。

本批新增：`OperationsInventorySection.tsx`、`OperationsMeteringDrawer.tsx`、`operations-cost.api.test.ts`。修改：`OperationsCostSection.tsx`、`OperationsCostDrawer.tsx`、`operations-cost.api.ts`、Opera 中英文消息及本进度文件。无新增导航，产品接入页面不变，本批未新增 BFF 修改。

证据：`output/playwright/m4/report.txt`（32 项隔离界面断言）、容量/维护抽屉截图；产物忽略、不含真实凭据。测试夹具使用 Opera 已分配的 3040 回环地址，所有 HTTP 均为模拟，不连接生产。

下一步建议 M5：先取得 Karda 实现 SHA、迁移及 A01—A16 证据，再对齐平台候选版本执行真实 Atlas/Runos/Storage 和 Opera 记录核对，形成发布、迁移、回退清单。代码提交、迁移、部署与生产授权变更仍按各步骤单独审批。
