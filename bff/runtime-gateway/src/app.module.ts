/**
 * Standalone transitional gateway wiring; no extra Console endpoints.
 * @package @vxture/bff-runtime-gateway
 * @layer Application
 * @category module
 * @author AI-Generated
 * @date 2026-12-01
 */
import {
  Inject,
  Injectable,
  Module,
  type OnModuleDestroy,
} from "@nestjs/common";
import { VxConfigModule, VxConfigService } from "@vxture/core-config";
import Redis from "ioredis";
import { Pool } from "pg";
import { GatewayService } from "./gateway.service";
import { GatewayRouter } from "./gateway.router";
import { RuntimeSessionGuard } from "./runtime-session.guard";
@Injectable()
class GatewayResources implements OnModuleDestroy {
  constructor(
    @Inject("RUNTIME_POOL") private readonly pool: Pool,
    @Inject("RUNTIME_REDIS") private readonly redis: Redis,
  ) {}
  async onModuleDestroy() {
    await Promise.all([
      this.pool.end(),
      this.redis.quit().catch(() => this.redis.disconnect()),
    ]);
  }
}
@Module({
  imports: [
    VxConfigModule.register({
      domains: ["app", "platform", "redis", "database"],
    }),
  ],
  controllers: [GatewayRouter],
  providers: [
    GatewayService,
    RuntimeSessionGuard,
    GatewayResources,
    {
      provide: "RUNTIME_POOL",
      inject: [VxConfigService],
      useFactory: (config: VxConfigService) =>
        new Pool({
          connectionString: config.database.DATABASE_URL,
          max: 4,
          connectionTimeoutMillis: 5000,
        }),
    },
    {
      provide: "RUNTIME_REDIS",
      inject: [VxConfigService],
      useFactory: async (config: VxConfigService) => {
        const redis = new Redis(
          config.redis.REDIS_URL ??
            `redis://${config.redis.REDIS_HOST}:${config.redis.REDIS_PORT}/${config.redis.REDIS_DB}`,
          {
            ...(config.redis.REDIS_PASSWORD
              ? { password: config.redis.REDIS_PASSWORD }
              : {}),
            lazyConnect: true,
            maxRetriesPerRequest: 1,
            enableOfflineQueue: false,
          },
        );
        redis.on("error", () => {});
        if (config.platform.RUNTIME_GATEWAY_ENABLED) await redis.connect();
        return redis;
      },
    },
  ],
})
export class AppModule {}
