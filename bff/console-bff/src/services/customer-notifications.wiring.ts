/**
 * customer-notifications.wiring.ts — 客户通知分发器挂到订阅 / 订单服务（product_330 P2-g）。
 * @package @vxture/bff-console
 *
 * console 侧触发的通知：客户申请退款（refund.requested）、¥0 新订即时履约（order.fulfilled）、
 * 入组邀请的接受 / 拒绝 / 撤销（tenant.invitation_accepted / _declined / _revoked）。
 * 站内落 support.inbox_messages，邮件走 MailModule 的 MailService，按 NotificationPreferences
 * 的 subscription / billing 主题过滤，每次投递记 support.notification_logs。
 * 工厂 provider 在模块初始化时即执行（Nest 急切实例化），用 setter 注入——SubscriptionModule
 * 是自包含模块，跨模块的构造器令牌不可见。
 */
// ⚠️ 跨层引用: the application composes the domain wallet transaction port.
import { PgWalletLedger } from "@vxture/service-billing";
import { Logger, type Provider } from "@nestjs/common";
import type { Pool } from "pg";
import { VxConfigService } from "@vxture/core-config";
import { MailService } from "@vxture/core-mail";
import {
  AccountService,
  NotificationPreferencesService,
} from "@vxture/service-account";
// ⚠️ 跨层引用: Compose the notification port with the Notice writer.
import { PgNoticeRepository } from "@vxture/service-notice";
import {
  NotificationDispatcher,
  OperatorMirror,
  smsTemplatesFromEnv,
} from "@vxture/service-notification";
import { OrganizationService } from "@vxture/service-organization";
import { SmsService } from "@vxture/service-sms";
import {
  AddonService,
  COMMERCE_PG_POOL,
  OrderService,
  SubscriptionService,
} from "@vxture/service-subscription";

export const CUSTOMER_NOTIFIER = "CONSOLE_CUSTOMER_NOTIFIER";

export const customerNotificationsProvider: Provider = {
  provide: CUSTOMER_NOTIFIER,
  inject: [
    COMMERCE_PG_POOL,
    MailService,
    SmsService,
    NotificationPreferencesService,
    OrderService,
    SubscriptionService,
    AddonService,
    OrganizationService,
    AccountService,
    VxConfigService,
  ],
  useFactory: (
    pool: Pool,
    mail: MailService,
    sms: SmsService,
    prefs: NotificationPreferencesService,
    orders: OrderService,
    subscriptions: SubscriptionService,
    addons: AddonService,
    orgs: OrganizationService,
    accounts: AccountService,
    config: VxConfigService,
  ): NotificationDispatcher => {
    const options = {
      mail,
      sms,
      smsTemplates: smsTemplatesFromEnv(),
      prefs,
      consoleBaseUrl: process.env.CONSOLE_BASE_URL?.replace(/\/$/, ""),
      accountsBaseUrl: config.platform.LOGIN_UI_BASE_URL,
      logger: new Logger("CustomerNotifications"),
    };
    const dispatcher = new NotificationDispatcher(pool, {
      ...options,
      operatorMirror: new OperatorMirror(
        pool,
        new PgNoticeRepository(pool),
        options.logger,
      ),
    });
    orders.setWalletSettlement(new PgWalletLedger(pool));
    orders.setCustomerNotifier(dispatcher);
    subscriptions.setCustomerNotifier(dispatcher);
    /*
     * 加油包（2026-09-28 批 5）：console 侧**今天一条都发不出来**——这个进程上的
     * AddonService 只跑下单 / 申报 / 取消，四条通知的触发点（核销、巡检）都在别的进程。
     * 仍然挂上，理由与上面两个一样：装配处是「这个进程的 service 会不会发通知」的唯一
     * 开关，漏挂的后果是将来某条 console 自助写路径（自助退订加油包之类）接上 emit 时
     * **静默不发**，而编译器与守卫都不会有任何意见（本仓最常见的缺陷是「做了没接」）。
     * 代价是一行、零运行时行为；不挂的代价是一次查不出来的沉默。
     */
    addons.setCustomerNotifier(dispatcher);
    /*
     * 邀请四态（2026-09-29）：接受 / 拒绝 / 撤销三条转移的写入方都在
     * @vxture/service-organization，而三条都由 console 这条路触发（成员页撤销、
     * 收件箱里点同意 / 拒绝）——**这一处漏了，那三条就一句话都不发**，而编译器、
     * 守卫、boot-smoke 都不会有任何意见（本仓最常见的缺陷是「做了没接」）。
     * 到期那一条的写入方是巡检作业，不在本进程，由 platform-api 那侧挂。
     */
    orgs.setCustomerNotifier(dispatcher);
    // Account security messages stay private even when the commercial mirror is enabled.
    accounts.setCustomerNotifier(
      new NotificationDispatcher(pool, { ...options, operatorMirror: null }),
    );
    return dispatcher;
  },
};
