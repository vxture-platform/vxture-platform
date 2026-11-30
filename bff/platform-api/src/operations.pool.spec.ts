/**
 * Enforce independent operations credentials without closing the tenant pool.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-11-30
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import {
  operationsPoolProvider,
  OperationsPoolLifecycle,
} from "./operations.pool";
afterEach(() => {
  vi.unstubAllEnvs();
});
describe("operations database role isolation", () => {
  it("keeps the existing pool when unconfigured and never closes it", async () => {
    vi.stubEnv("OPERATIONS_DATABASE_URL", "");
    const end = vi.fn();
    const existing = { end } as unknown as Pool;
    expect(operationsPoolProvider.useFactory(existing)).toBe(existing);
    await new OperationsPoolLifecycle(existing, existing).onModuleDestroy();
    expect(end).not.toHaveBeenCalled();
  });
  it("rejects shared or other-service identities and owns only its dedicated pool", async () => {
    const existing = { end: vi.fn() } as unknown as Pool;
    vi.stubEnv(
      "OPERATIONS_DATABASE_URL",
      "postgresql://platform_svc:fixture@127.0.0.1/isolated",
    );
    expect(() => operationsPoolProvider.useFactory(existing)).toThrow(
      "dedicated service role",
    );
    vi.stubEnv(
      "OPERATIONS_DATABASE_URL",
      "postgresql://svc_platform_api:fixture@127.0.0.1/isolated",
    );
    const dedicated = operationsPoolProvider.useFactory(existing);
    expect(dedicated).not.toBe(existing);
    expect(new URL(dedicated.options.connectionString!).username).toBe(
      "svc_platform_api",
    );
    await new OperationsPoolLifecycle(dedicated, existing).onModuleDestroy();
    expect(existing.end).not.toHaveBeenCalled();
  });
});
