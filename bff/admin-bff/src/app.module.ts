import {
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { VxConfigModule } from "@vxture/core-config";
import { MailModule } from "@vxture/core-mail";
import { NoticeModule } from "@vxture/service-notice";
import { OpsTodosModule } from "@vxture/service-ops-todos";
import { AdminBffPoolsModule } from "./providers/pools.module";
import {
  addonServiceProvider,
  billingServiceProvider,
  commerceServicesProvider,
  customerNotifierProvider,
  operatorSubscriptionServiceProvider,
  orderServiceProvider,
  promotionServiceProvider,
} from "./providers/commerce-services.provider";
import { OidcRpModule } from "./oidc/oidc-rp.module";
import { PlatformAuthService } from "./auth/auth.service";
import { OperatorExchangeService } from "./auth/operator-exchange.service";
import { OperatorStepUpService } from "./auth/operator-stepup.service";
import { OperatorAdminService } from "./auth/operator-admin.service";
import { OperatorStepUpGuard } from "./auth/step-up.guard";
import { SessionAggregator } from "./aggregators/session.aggregator";
import { AuthMiddleware } from "./middleware/auth.middleware";
import { PermissionMiddleware } from "./middleware/permission.middleware";
import { AtlasRouter } from "./routers/atlas.router";
import { RunosRouter } from "./routers/runos.router";
import { AnnouncementsRouter } from "./routers/announcements.router";
import { AuthRouter } from "./routers/auth.router";
import { CapabilitiesRouter } from "./routers/capabilities.router";
import { DashboardRouter } from "./routers/dashboard.router";
import { CustomerPortalRouter } from "./routers/customer-portal.router";
import { HealthRouter } from "./routers/health.router";
import { MeRouter } from "./routers/me.router";
import { OperatorStepUpRouter } from "./routers/operator-stepup.router";
import { ApplicationsRouter } from "./routers/applications.router";
import { ProductsRouter } from "./routers/products.router";
import { TicketsRouter } from "./routers/tickets.router";
import { TenantsRouter } from "./routers/tenants.router";
import { AccountsRouter } from "./routers/accounts.router";
import { BillingRouter } from "./routers/billing.router";
import { InvoicesRouter } from "./routers/invoices.router";
import { InvoiceReviewRouter } from "./routers/invoice-review.router";
import { AddonOrdersRouter } from "./routers/addon-orders.router";
import { OrdersRouter } from "./routers/orders.router";
import { OpsTodosRouter } from "./routers/ops-todos.router";
import { PaymentsRouter } from "./routers/payments.router";
import { SubscriptionsRouter } from "./routers/subscriptions.router";
import { CommercialRouter } from "./routers/commercial.router";
import { CreditPricingRouter } from "./routers/credit-pricing.router";
import { NotificationLogsRouter } from "./routers/notification-logs.router";
import { SearchRouter } from "./routers/search.router";
@Module({
  imports: [
    VxConfigModule.register({
      domains: ["app", "auth", "database", "redis", "platform"],
    }),
    MailModule,
    NoticeModule,
    // 2026-09-28 根治批：运营待办的唯一算法，待办页与 platform-api 告警作业读同一份
    OpsTodosModule,
    AdminBffPoolsModule,
    OidcRpModule,
    // The commerce background jobs (provisioning dispatch, sharing/trial
    // expiry sweeps) moved to platform-api (product_310 D13) — admin-bff is
    // back to the operator governance face only.
  ],
  controllers: [
    CustomerPortalRouter,
    HealthRouter,
    AuthRouter,
    MeRouter,
    CapabilitiesRouter,
    AtlasRouter,
    RunosRouter,
    AnnouncementsRouter,
    ApplicationsRouter,
    ProductsRouter,
    TicketsRouter,
    TenantsRouter,
    AccountsRouter,
    BillingRouter,
    InvoicesRouter,
    InvoiceReviewRouter,
    OrdersRouter,
    OpsTodosRouter,
    AddonOrdersRouter,
    PaymentsRouter,
    SubscriptionsRouter,
    CommercialRouter,
    CreditPricingRouter,
    NotificationLogsRouter,
    // TD-036 首页聚合。2026-09-08 自 PlatformAdminsRouter 搬出——那个路由随治理平面
    // cutover(#121)整体迁去 arche 了,只剩这一个端点还有人调,不该拖着 1176 行不能删。
    DashboardRouter,
    SearchRouter,
    OperatorStepUpRouter,
  ],
  providers: [
    PlatformAuthService,
    OperatorExchangeService,
    SessionAggregator,
    OperatorStepUpService,
    OperatorAdminService,
    commerceServicesProvider,
    // 批 5：客户通知分发器有了名字，裸 SQL 的运营路由（租户实名审核）才能注入它。
    customerNotifierProvider,
    orderServiceProvider,
    operatorSubscriptionServiceProvider,
    promotionServiceProvider,
    addonServiceProvider,
    billingServiceProvider,
    { provide: APP_GUARD, useClass: OperatorStepUpGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(AuthMiddleware, PermissionMiddleware)
      .forRoutes({ path: "api/*path", method: RequestMethod.ALL });
  }
}
