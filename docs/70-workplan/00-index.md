# 70-workplan

计划 / 路线 / 批次跟踪。（命名见 [`../10-standards/070-docs-taxonomy.md`](../10-standards/070-docs-taxonomy.md)。）

| 文件                                                                           | 内容                                                                                 | 状态                                                                                                                                     |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| [`10-platform-support-tasks.md`](./10-platform-support-tasks.md)               | 支撑 template / arda 按标准重构的平台侧配套任务（2026-07 工作线）                    | Tier 1–2 已完成，Tier 3–4 有遗留                                                                                                         |
| [`20-opera-ia-restructure.md`](./20-opera-ia-restructure.md)                   | Opera 目录重构六批次（DS → 导航迁移 → 审计重整 → 产品上线 → 能力用量 → 收尾）        | **六批全部完成**（B6-3 已于 2026-08-16 关闭 `#258`，无遗留）                                                                             |
| [`30-l1-consistency-audit.md`](./30-l1-consistency-audit.md)                   | Atlas / Runos / platform 三个 L1 产品管理面的一致性审查（名称 · 接口 · 逻辑 · 风格） | **platform 那一列已全部执行并联调验证**（2026-08-16，见 §C6）；上游 10 条已开 issue（atlas `#202`–`#206` / runos `#117`–`#121`），等回复 |
| [`40-entitlement-data-and-closeout.md`](./40-entitlement-data-and-closeout.md) | 权益配置的数据接入（D 系列）与关联板块收尾（E 系列）                                 | **全部完成**（2026-08-16）：D1/D2/D3-1' 与 E1–E4 已落；D2-3、D3-2、D3-3 经复核关闭（前提不成立 / 现状即正确）                            |

| [`60-console-p1-open-decisions.md`](./60-console-p1-open-decisions.md) | console P1 四份决策简报(通知中心 / 多 workspace / 危险区 / 个人实名):设计缺口或文档冲突,等 owner 裁定 | **等裁定**(2026-08-21 立项;P0 四项与 P1 两项已落地,清单见文末) |
| [`50-release-resequencing.md`](./50-release-resequencing.md) | 发布节奏重排：生产落后 main 63 个提交，拆成四次可回滚的上线（R0 收口 → R1 基础设施 → R2 DDL → R3 应用 → R4 一致性） | **五批全部走完；§5 的下一批也已上线**（2026-08-29：生产 `v0.26.0 / eb5fa919`，atlas `v0.7.4`）。仍待 owner：生产库只读前置 + seed（SSH 被工具层挡）、#55 四条 karda 端点授权、三仓 production 环境配回 required reviewers |
| [`70-design-system-phase-closeout.md`](./70-design-system-phase-closeout.md) | Design System 阶段收尾:三包自足与发布现状、守卫矩阵、拆仓就绪度与要一起搬走的工装清单 | **本阶段收口**(2026-08-21):设计线 issue 清零、tokens 2.2.0 / ui 3.1.1 / system 6.4.0 已发布;拆仓技术前提已备齐,余下为配置与产品裁定 |
| [`90-captcha-domestic-provider.md`](./90-captcha-domestic-provider.md) | 人机验证换国内可达供应商（阿里云验证码 2.0）：一般性风险、现状盲点、按面可切换的双供应商形态、接入形态、分批工作量 | **立项评估，未开工**（2026-08-29）：约 5 工程日；建议先做半天的 B0 度量，切不切租户面由一周数据定；运营面单独裁定 |
| [`80-repo-split-and-scope-rename.md`](./80-repo-split-and-scope-rename.md) | 拆仓 + `@vxture/shared` 改名 + 新仓 secrets/environments 分层:判据、逐项裁定、五批任务 | **规划完成,待执行**(2026-08-21):批 0 有两处**阻断项**(缺 TAILSCALE_OAUTH_CLIENT_TAG、部署 secret 名不一致);三件待 owner 回答见 §5 |

本轮技术路线：

产品运营成本工程进度见 [`130-product-operations-cost-progress.md`](./130-product-operations-cost-progress.md)：**本地实施与验收中，未达到整体可发布状态**；对外规范入口统一在飞书。

| 文件                                                                 | 内容                                                               | 状态                                                                                                |
| -------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| [`100-identity-event-sync.md`](./100-identity-event-sync.md)         | 跨系统登录、退出与权限同步技术路线；关联 #726 / #731 / #538 / #724 | **本地实施中**（2026-11-24）；退出与变化投递/接收、Console 视图应用已本地验证；轮询退役与发布待完成 |
| [`110-identity-center-batches.md`](./110-identity-center-batches.md) | 平台中心侧 C0–C8 批次依赖、接口交付与历史验收                      | **N1–N3 合并完成**（2026-11-24，本地）；新增43项测试、auth1147通过；轮询仍保留                      |
| [`120-identity-sync-progress.md`](./120-identity-sync-progress.md)   | 本任务持续进展入口：完成/进行中/阻塞、合并工作包、事实覆盖与下一步 | **持续更新**；本轮投递/接收/Console应用/扩展事实合并完成，下一包实际环境验收与对应轮询退役          |

> 设计与批次分开放：**判断**在设计文件里（`portals/opera/docs/opera-navigation-design.md`），
> **顺序与验收**在本目录。两者冲突以设计文件为准。

> **本表的状态格必须跟着改。** 2026-08-16 复核发现 30 与 40 两行还写着「未开工」，
> 而它们一份当天做完、一份 D/E 系列全绿——**索引说未开工，下一个读的人就会去重做**。
> 这与本仓在 `80-liaison/00-index.md` 立的是同一条纪律：归档不等于免于维护。
