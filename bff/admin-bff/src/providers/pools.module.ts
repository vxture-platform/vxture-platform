import {
  Inject,
  Injectable,
  Module,
  type OnModuleDestroy,
} from "@nestjs/common";
import { VxConfigModule, VxConfigService } from "@vxture/core-config";
import { Pool } from "pg";
import {
  ADMIN_BFF_RO_POOL,
  ADMIN_BFF_RW_POOL,
  ADMIN_BILLING_SETTLEMENT_POOL,
} from "../tokens";

function makePool(
  connectionString: string | undefined,
  config: VxConfigService["database"],
): Pool {
  if (connectionString) {
    return new Pool({ connectionString });
  }
  if (config.DATABASE_URL) {
    return new Pool({ connectionString: config.DATABASE_URL });
  }
  return new Pool({
    host: config.DB_HOST,
    port: config.DB_PORT,
    database: config.DB_NAME,
    user: config.DB_USER,
    password: config.DB_PASSWORD,
    max: config.DB_POOL_MAX,
    ssl:
      config.DB_SSL === "require" ? { rejectUnauthorized: false } : undefined,
  });
}

/** Limit independent invoice settlement to its own database identity when configured. */
export const billingSettlementPoolProvider = {
  provide: ADMIN_BILLING_SETTLEMENT_POOL,
  inject: [ADMIN_BFF_RW_POOL],
  useFactory: (existing: Pool): Pool => {
    const connectionString =
      process.env.BILLING_SETTLEMENT_DATABASE_URL?.trim();
    if (!connectionString) return existing;

    const url = URL.canParse(connectionString)
      ? new URL(connectionString)
      : null;
    if (
      !url ||
      !["postgres:", "postgresql:"].includes(url.protocol) ||
      decodeURIComponent(url.username) !== "svc_billing_settlement"
    ) {
      throw new Error(
        "Billing settlement database requires the svc_billing_settlement role",
      );
    }
    return new Pool({
      connectionString,
      max: 4,
      application_name: "admin-bff-billing-settlement",
    });
  },
};

@Injectable()
class BillingSettlementPoolLifecycle implements OnModuleDestroy {
  constructor(
    @Inject(ADMIN_BILLING_SETTLEMENT_POOL) private readonly settlement: Pool,
    @Inject(ADMIN_BFF_RW_POOL) private readonly existing: Pool,
  ) {}

  async onModuleDestroy(): Promise<void> {
    if (this.settlement !== this.existing) await this.settlement.end();
  }
}

@Module({
  imports: [VxConfigModule.register({ domains: ["database"] })],
  providers: [
    {
      provide: ADMIN_BFF_RW_POOL,
      inject: [VxConfigService],
      useFactory: (config: VxConfigService) =>
        makePool(undefined, config.database),
    },
    {
      provide: ADMIN_BFF_RO_POOL,
      inject: [VxConfigService],
      useFactory: (config: VxConfigService) =>
        makePool(config.database.REPORTING_RO_DATABASE_URL, config.database),
    },
    billingSettlementPoolProvider,
    BillingSettlementPoolLifecycle,
  ],
  exports: [
    ADMIN_BFF_RO_POOL,
    ADMIN_BFF_RW_POOL,
    ADMIN_BILLING_SETTLEMENT_POOL,
  ],
})
export class AdminBffPoolsModule {}
