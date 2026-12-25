// ─────────────────────────────────────────────────────────────────────────────
// 锚点列列级锁的**共享判据**（TD-018 铁律八）——被两个守卫同时引用：
//   · check-column-locks.mjs   ：98_column_locks.sql 与 DDL 列定义是否一致（锁的形状）
//   · check-anchor-writes.mjs  ：应用代码里的 SQL UPDATE 有没有碰锚点列（锁的消费方）
// 两边必须用同一张表，否则「锁说不能写、守卫说可以写」会各说各话。
// ─────────────────────────────────────────────────────────────────────────────

/** 规则⑤：显式安全语义锚点列（schema.table.column）。 */
export const EXTRA_ANCHOR = new Set([
  // Gauge identity is immutable; updates only advance the inventory snapshot.
  "metering.usage_gauges.workspace_id",
  "metering.usage_gauges.product_id",
  "metering.usage_gauges.metric_key",
  "billing.wallet_card_allocations.voucher_id",
  "billing.wallet_card_allocations.payment_id",
  "billing.wallet_card_allocations.amount",
  "promotion.voucher_redemptions.principal_wallet_operation_id",
  "promotion.voucher_redemptions.bonus_wallet_operation_id",
  // Wallet source evidence is append-only.
  "billing.wallet_operations.credit_id",
  "billing.wallet_operations.idempotency_key",
  "billing.wallet_operations.request_hash",
  "billing.wallet_operations.action",
  "billing.wallet_operations.actor_type",
  "billing.wallet_operations.actor_id",
  "billing.wallet_operations.transaction_id",
  "billing.wallet_operations.result",
  "billing.wallet_lots.credit_id",
  "billing.wallet_lots.operation_id",
  "billing.wallet_lots.kind",
  "billing.wallet_lots.amount",
  "billing.wallet_lots.funding_payment_id",
  "billing.wallet_lots.expires_at",
  "billing.wallet_entries.operation_id",
  "billing.wallet_entries.lot_id",
  "billing.wallet_entries.entry_type",
  "billing.wallet_entries.amount",
  "billing.wallet_entries.debit_entry_id",

  // Financial source allocations and their calculation basis remain immutable.
  "billing.refunds.calculation_snapshot",
  "billing.refund_allocations.refund_id",
  "billing.refund_allocations.payment_id",
  "billing.refund_allocations.currency",
  "billing.refund_allocations.amount",
  "promotion.voucher_compensations.redemption_id",
  "promotion.voucher_compensations.order_id",
  "promotion.voucher_compensations.refund_id",
  "promotion.voucher_compensations.compensation_type",
  "promotion.voucher_compensations.amount_cents",
  "promotion.voucher_compensations.policy_snapshot",
  // Promotion receipts, ownership facts and audit events are immutable after insertion.
  "promotion.voucher_operations.actor_realm",
  "promotion.voucher_operations.actor_id",
  "promotion.voucher_operations.operation_type",
  "promotion.voucher_operations.idempotency_key",
  "promotion.voucher_operations.request_hash",
  "promotion.voucher_operations.batch_id",
  "promotion.voucher_operations.result",
  "promotion.voucher_reservations.voucher_id",
  "promotion.voucher_reservations.order_id",
  "promotion.voucher_reservations.invoice_id",
  "promotion.voucher_reservations.declaration_payment_id",
  "promotion.voucher_reservations.tenant_id",
  "promotion.voucher_reservations.workspace_id",
  "promotion.voucher_reservations.user_id",
  "promotion.voucher_reservations.operation_id",
  "promotion.voucher_reservations.effect_snapshot",
  "promotion.voucher_reservations.policy_snapshot",
  "promotion.voucher_reservations.reserved_at",
  "promotion.voucher_events.operation_id",
  "promotion.voucher_events.batch_id",
  "promotion.voucher_events.voucher_id",
  "promotion.voucher_events.reservation_id",
  "promotion.voucher_events.redemption_id",
  "promotion.voucher_events.order_id",
  "promotion.voucher_events.event_type",
  "promotion.voucher_events.actor_realm",
  "promotion.voucher_events.actor_id",
  "promotion.voucher_events.reason",
  "promotion.voucher_events.metadata",
  "metering.token_usage_idempotencies.end_user_id",
  // The worker may only advance an operator notice's delivery state.
  "support.operator_mirror_outbox.reference_id",
  "support.operator_mirror_outbox.severity",
  "support.operator_mirror_outbox.title",
  "support.operator_mirror_outbox.body",
  "support.operator_mirror_outbox.link",
  "support.operator_mirror_outbox.expires_at",
  "support.operator_mirror_outbox.created_at",
  "metering.operator_subscription_notices.position",
  "metering.operator_subscription_notices.subscription_id",
  "metering.operator_subscription_notices.tenant_id",
  "metering.operator_subscription_notices.action",
  "metering.operator_subscription_notices.product_name",
  "metering.operator_subscription_notices.plan_name",
  "metering.operator_subscription_notices.end_at",
  "metering.subscription_histories.renewal_request_id",
  // A deletion request retains its original owner and request timestamp.
  "account.lifecycle_operations.user_id",
  "account.lifecycle_operations.deletion_requested_at",
  "admin.operator_role.rank",
  /*
   * 幂等权威的归档位（2026-11-30 换主键时从 usage_idempotencies 移进来的行）。
   * **整行都是锚点**：归档是「把当时的事实原样挪个地方」，挪完就不该有任何更新 ——
   * 改它等于篡改一条已经封存的记录，而那在计费审计上是最坏的一类静默改动。
   * 所以这七列列在这里（第八列 created_at 由规则②自动算成锚点），98 对本表
   * 只 REVOKE、一列都不 GRANT；check-anchor-writes 反过来盯住应用代码别去 UPDATE 它。
   * 真要清理这张表，另起一条迁移整行 DELETE，不是 UPDATE。
   */
  "metering.usage_idempotencies_orphaned.idempotency_key",
  "metering.usage_idempotencies_orphaned.event_id",
  "metering.usage_idempotencies_orphaned.event_created_at",
  "metering.usage_idempotencies_orphaned.consumed",
  "metering.usage_idempotencies_orphaned.per_pool",
  "metering.usage_idempotencies_orphaned.archived_at",
  "metering.usage_idempotencies_orphaned.archived_reason",
  /*
   * 租户用途（2026-10-29）。形状上它是普通可写列（非 PK、非 `_no`、非 created_*），
   * 所以规则②不会把它当锚点——但它**建了就不该改**，语义上是锚点：
   *   customer      无特权、计入全部对外口径；
   *   certification 唯一特权是认证订阅可指向未发布的套餐版本，不计入任何口径。
   * 把一行从 customer 改成 certification，等于让一个普通租户拿到「订未发布版本」
   * 那条特权；反过来改，等于把沙箱数据倒灌进收入报表。**两个方向都是静默的**——
   * 没有异常、没有告警，只是数字从此对不上。
   *
   * 所以它有意不进 98 的 UPDATE 白名单：认证租户由认证编排在 INSERT 时写，客户租户
   * 拿 DEFAULT，**没有任何人工场景需要改它**。列在这里 = 98 不授权它、check-column-locks
   * 不再报「漏列可写列」、check-anchor-writes 反过来盯住应用代码别去 UPDATE 它。
   *
   * 要给租户分类（自有测试、受邀参与）不动这一列：那些是 tenancy.tenant_tags 的标签
   * 与可查的既有事实，它们不改变任何行为或数字。
   */
  "tenancy.tenants.purpose",
  // The invitation trigger maintains recipient binding and resend timing.
  "tenancy.invitations.recipient_user_id",
  "tenancy.invitations.last_sent_at",
  /*
   * 认证台账的产品归属（2026-10-30）。形状上是普通外键列，但**换个产品就不是同一
   * 件事**：改它等于把 A 产品的认证结论挪给 B，而发布门只读结论、不看来历——
   * 静默的授权转移。一次认证跑动认的就是那一个产品，所以它是出生即定的锚点。
   */
  "product.certification_runs.product_id",
  /*
   * token→credit 费率行（2026-10-03，#547，metering.token_credit_rates）。形状上六个单价列与
   * 生效起点都是普通可写列，语义上**一行费率就是一段时间里的事实**：已经按它换算过的
   * token_usage_events 记着 rate_id，事后复算要能拿回同一个数。改单价 = 改写历史账。
   * 改价的正道是关掉旧行的窗口（effective_to，98 里唯一授权的业务列）+ 插一行新的。
   */
  "metering.token_credit_rates.provider_code",
  "metering.token_credit_rates.model_code",
  "metering.token_credit_rates.input_micro_per_1k",
  "metering.token_credit_rates.output_micro_per_1k",
  "metering.token_credit_rates.cache_write_micro_per_1k",
  "metering.token_credit_rates.cache_read_micro_per_1k",
  "metering.token_credit_rates.rerank_micro_per_candidate",
  "metering.token_credit_rates.parse_micro_per_page",
  "metering.token_credit_rates.effective_from",
  "metering.token_credit_rates.created_by",
  /*
   * 暂停 episode 的出生事实（2026-09-25，metering.subscription_suspensions）。
   * 形状上它们都是普通可写列，语义上**整条 episode 除了收尾那几列全是出生即定**：
   *
   *   reason / extends_term —— 这一次暂停为什么发生、因此要不要顺延服务期。改 reason
   *     等于改写历史：一次违规暂停被改成「平台运维」，客户凭空得到那几十天；反过来，
   *     一次平台故障被改成「客户违规」，客户凭空损失同样多。两个方向都静默。政策以后
   *     可能改，但**已经发生的那一次不该被改写**（同 plan_versions 不可变）。
   *   subscription_id / tenant_id / paused_at —— 这次暂停发生在谁身上、从哪一刻起。
   *     paused_at 一动，顺延的天数就跟着动。
   *   actor_type / actor_id / client_ip —— 谁按的那个按钮。审计痕迹不该可改。
   *
   * 可写的只有 `resumed_at` / `granted_seconds`（恢复时收尾）与 `reason_note`
   * （运营补说明）/ `updated_at`，98 里 GRANT 的正是这四列。
   */
  "metering.subscription_suspensions.subscription_id",
  "metering.subscription_suspensions.tenant_id",
  "metering.subscription_suspensions.reason",
  "metering.subscription_suspensions.extends_term",
  "metering.subscription_suspensions.paused_at",
  "metering.subscription_suspensions.actor_type",
  "metering.subscription_suspensions.actor_id",
  "metering.subscription_suspensions.client_ip",
  /* 暂停前的 auto_renew（2026-09-25 步骤三）：同样是出生即定——恢复时要还原成暂停那一
     刻的值，而不是「现在觉得应该是什么」。改它等于替客户改了续费意愿。 */
  "metering.subscription_suspensions.auto_renew_before",
  /*
   * 产品席位的出生事实（2026-09-27，metering.product_seats）。形状上这几列都是普通可写列
   * （非 PK、非 `_no`、非 created_*），语义上**一行席位除了撤销那两列全是出生即定**：
   *
   *   workspace_id / user_id / product_id —— 谁、在哪、用哪个产品。这三列就是席位的身份，
   *     改任何一个等于把 A 的席位改成 B 的，而**占用数不变、部分唯一索引也不报错**：
   *     两边都只有一行，只是占位的人换了。静默的授权转移。
   *   subscription_id —— 由哪条订阅授予。它决定退订时谁被释放（95 的
   *     trg_subscriptions_revoke_seats_on_cancel 按它筛）。改它 = 把席位挂到另一条订阅上，
   *     于是该释放的不释放、不该释放的被释放。
   *   granted_by / granted_at —— 谁在什么时候授予的。审计痕迹不该可改。
   *
   * 可写的只有 `revoked_at` / `revoked_by`（回收时收尾），98 里 GRANT 的正是这两列。
   * 要把席位从 A 换到 B 不是 UPDATE：撤销 A 那一行、给 B 插一行——两个动作都该留痕。
   */
  "metering.product_seats.workspace_id",
  "metering.product_seats.user_id",
  "metering.product_seats.product_id",
  "metering.product_seats.subscription_id",
  "metering.product_seats.granted_by",
  "metering.product_seats.granted_at",
  /*
   * 申报那一刻客户看到的平台收款账户（2026-12-01，billing.payments，退款转账线 PR-D1）。
   * 形状上是两个普通可空列，语义上是**快照**：INSERT 时写、之后永不改——账户换了、停了，
   * 老单仍要能说清「钱当初进了哪儿」。改它等于改写一笔已申报付款的去向。
   * 与 tenancy.tenants.purpose 同一条理由：98 对它们不 GRANT（不然 check-column-locks 报
   * 「漏列可写列」），check-anchor-writes 反过来盯住应用代码别去 UPDATE 它们。
   * 写入方在治理台收款账户（设计 B）落地那天接上；今天两列恒 NULL。
   */
  "billing.payments.receive_account_id",
  "billing.payments.receive_account_label",
]);

/**
 * 规则②的**例外**：形如 `_no` 但**一次写入发生在 INSERT 之后**的列（"晚绑定"）——
 * 发票的快递单号只有寄出时才有、电子发票号只有开出时才有、网关单号只有回调时才有。
 * 它们仍是"写一次不改"的语义，但那一次写是 UPDATE，不是 INSERT；把它们当锚点锁死
 * 等于把整条业务动作锁死（2026-09-02 生产实测：确认收款事务因 invoices.transaction_no
 * 42501 整体回滚；发票寄送/开具同款）。列在这里 = 98 里 GRANT 它、守卫放行它。
 *
 * 不在这里的 `_no` 列一律锚点：invoices.transaction_no 不列——流水↔账单的关联在
 * transactions.bill_id，读侧派生即可，没有必要回写。
 */
export const LATE_BOUND_WRITABLE = new Set([
  "billing.invoice_receipts.express_no",
  "billing.invoice_receipts.invoice_electronic_no",
  "billing.payments.channel_order_no",
  "billing.payments.channel_transaction_no",
  // 开票抬头的纳税人识别号：是客户可编辑的资料字段，不是系统签发的码——`_no` 后缀
  // 撞上了规则②的形状判据。抬头快照进 invoice_receipts.tax_no 的那一份仍是锚点。
  "billing.billing_addresses.tax_no",
]);
