import {
  Module,
  type MiddlewareConsumer,
  type NestModule,
} from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { ProductOperationsRouter } from "./routers/product-operations.router";
import { ProductOperationsCostRouter } from "./routers/product-operations-cost.router";
import { OperatorAuthzService } from "./auth/operator-authz.service";
import { OperatorStepUpService } from "./auth/operator-stepup.service";
import { OperatorStepUpGuard } from "./auth/step-up.guard";
import { OperatorAuthMiddleware } from "./middleware/operator-auth.middleware";
import { OperatorStepUpRouter } from "./routers/operator-stepup.router";
import { OidcRpModule } from "./oidc/oidc-rp.module";
import { OperaBffPoolsModule } from "./providers/pools.module";
import { AtlasRouter } from "./routers/atlas.router";
import { AuditLogViewRouter } from "./routers/audit-log-view.router";
import { HealthRouter } from "./routers/health.router";
import { JobSchedulerRouter } from "./routers/job-scheduler.router";
import { MaintenanceWindowsRouter } from "./routers/maintenance-windows.router";
import { OperatorNoticesRouter } from "./routers/operator-notices.router";
import { OidcClientRouter } from "./routers/oidc-client.router";
import { ProductEdgeRouter } from "./routers/product-edge.router";
import { ProductOfficeRouter } from "./routers/product-office.router";
import { ProductCatalogRouter } from "./routers/product-catalog.router";
import { ProductOnboardingRouter } from "./routers/product-onboarding.router";
import { ProductHealthRouter } from "./routers/product-health.router";
import { ProductIntegrationSignalsRouter } from "./routers/product-integration-signals.router";
import { RunosRouter } from "./routers/runos.router";
import { SessionRouter } from "./routers/session.router";
import { TenancyDirectoryRouter } from "./routers/tenancy-directory.router";

@Module({
  imports: [OidcRpModule, OperaBffPoolsModule],
  controllers: [
    ProductOperationsRouter,
    ProductOperationsCostRouter,
    HealthRouter,
    SessionRouter,
    MaintenanceWindowsRouter,
    OperatorNoticesRouter,
    ProductHealthRouter,
    JobSchedulerRouter,
    AtlasRouter,
    RunosRouter,
    ProductCatalogRouter,
    ProductEdgeRouter,
    ProductOfficeRouter,
    ProductOnboardingRouter,
    ProductIntegrationSignalsRouter,
    OidcClientRouter,
    AuditLogViewRouter,
    OperatorStepUpRouter,
    TenancyDirectoryRouter,
  ],
  providers: [
    OperatorAuthzService,
    OperatorAuthMiddleware,
    OperatorStepUpService,
    /* 全局守卫，但只在 @RequireStepUp() 标注的路由上真正生效——见守卫文件头
       关于"不走构造器注入"的那条 bootstrap 死锁坑。 */
    { provide: APP_GUARD, useClass: OperatorStepUpGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    // 只挂 /api/*：`/auth/*` 是登录出入口（挂上去等于把自己锁在门外），
    // `/health` 要在无会话时也能答，给探针用。
    consumer.apply(OperatorAuthMiddleware).forRoutes("api/*");
  }
}
