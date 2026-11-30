/**
 * Dedicated operations database identity; existing tenant pools remain unchanged.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category provider
 * @author AI-Generated
 * @date 2026-11-30
 */
import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
import { Pool } from "pg";

export const OPERATIONS_PG_POOL = "OPERATIONS_PG_POOL";
export const operationsPoolProvider = {
  provide: OPERATIONS_PG_POOL,
  inject: ["COMMERCE_PG_POOL"],
  useFactory: (existing: Pool): Pool => {
    const connectionString = process.env.OPERATIONS_DATABASE_URL?.trim();
    if (!connectionString) return existing;
    if (
      decodeURIComponent(new URL(connectionString).username) !==
      "svc_platform_api"
    )
      throw new Error(
        "Operations database requires its dedicated service role",
      );
    return new Pool({
      connectionString,
      max: 4,
      application_name: "platform-api-operations",
    });
  },
};
@Injectable()
export class OperationsPoolLifecycle implements OnModuleDestroy {
  constructor(
    @Inject(OPERATIONS_PG_POOL) private readonly operations: Pool,
    @Inject("COMMERCE_PG_POOL") private readonly existing: Pool,
  ) {}
  async onModuleDestroy(): Promise<void> {
    if (this.operations !== this.existing) await this.operations.end();
  }
}
