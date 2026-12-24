/**
 * Database connection for the tenant usage projection.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category provider
 * @author AI-Generated
 * @date 2026-12-22
 */
import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
// ⚠️ 跨层引用: The subscription domain owns usage recomputation.
import {
  COMMERCE_PG_POOL,
  PgUsageRollupRepository,
} from "@vxture/service-subscription";
import { Pool } from "pg";

const USAGE_ROLLUP_POOL = Symbol("USAGE_ROLLUP_POOL");
export const USAGE_ROLLUP_REPOSITORY = Symbol("USAGE_ROLLUP_REPOSITORY");

export function createDedicatedUsageRollupPool(
  connectionString: string,
  applicationName: string,
): Pool {
  const url = URL.canParse(connectionString) ? new URL(connectionString) : null;
  if (
    !url ||
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    decodeURIComponent(url.username) !== "svc_usage_rollup"
  ) {
    throw new Error("Usage rollup database requires the svc_usage_rollup role");
  }
  return new Pool({
    connectionString,
    max: 2,
    connectionTimeoutMillis: 5_000,
    application_name: applicationName,
  });
}

export const usageRollupPoolProvider = {
  provide: USAGE_ROLLUP_POOL,
  inject: [COMMERCE_PG_POOL],
  useFactory: (existing: Pool): Pool => {
    const connectionString = process.env.USAGE_ROLLUP_DATABASE_URL?.trim();
    if (!connectionString) return existing;

    return createDedicatedUsageRollupPool(
      connectionString,
      "platform-api-usage-rollup",
    );
  },
};

export const usageRollupRepositoryProvider = {
  provide: USAGE_ROLLUP_REPOSITORY,
  inject: [USAGE_ROLLUP_POOL],
  useFactory: (pool: Pool) => new PgUsageRollupRepository(pool),
};

@Injectable()
export class UsageRollupPoolLifecycle implements OnModuleDestroy {
  constructor(
    @Inject(USAGE_ROLLUP_POOL) private readonly rollup: Pool,
    @Inject(COMMERCE_PG_POOL) private readonly existing: Pool,
  ) {}

  async onModuleDestroy(): Promise<void> {
    if (this.rollup !== this.existing) await this.rollup.end();
  }
}
