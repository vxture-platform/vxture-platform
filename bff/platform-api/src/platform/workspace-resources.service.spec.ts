/**
 * Fail closed on authorization or read failures and retain finite resource semantics.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { MeteringReadService } from "@vxture/service-subscription";
import { WorkspaceResourcesService } from "./workspace-resources.service";
const caller = {
  userId: "user",
  tenantId: "tenant",
  workspaceId: "workspace",
  productCode: "jadera",
  clientId: "jadera",
  releaseChannel: "stable" as const,
};
function setup(allowed = true) {
  const query = vi.fn(async (sql: string) => ({
    rows:
      sql.includes("SELECT 1 FROM account.users") && allowed ? [{ ok: 1 }] : [],
  }));
  const release = vi.fn(),
    client = { query, release };
  const getQuotaOverviewRows = vi.fn(async () => ({
    pools: [],
    gauges: [],
    sharing: [],
    asOf: new Date("2026-12-01T00:00:00Z"),
  }));
  const service = new WorkspaceResourcesService(
    { connect: async () => client } as unknown as Pool,
    { getQuotaOverviewRows } as unknown as MeteringReadService,
  );
  return { service, query, release, getQuotaOverviewRows, client };
}
describe("workspace resources service", () => {
  it("uses the authorization transaction for its resource snapshot", async () => {
    const s = setup();
    const value = await s.service.read(caller);
    expect(s.getQuotaOverviewRows).toHaveBeenCalledWith("workspace", s.client);
    expect(value.aiCredit).toMatchObject({
      limit: 0,
      used: 0,
      remaining: 0,
      unlimited: false,
      configured: false,
    });
    expect(value.storage.oldest_observed_at).toBeNull();
    expect(s.query).toHaveBeenCalledWith("COMMIT");
    expect(s.release).toHaveBeenCalledOnce();
  });
  it("does not query resources when live admission fails", async () => {
    const s = setup(false);
    await expect(s.service.read(caller)).rejects.toThrow(
      "workspace_resources_forbidden",
    );
    expect(s.getQuotaOverviewRows).not.toHaveBeenCalled();
    expect(s.query).toHaveBeenCalledWith("ROLLBACK");
    expect(s.release).toHaveBeenCalledOnce();
  });
  it("does not turn database failures into zero quota", async () => {
    const s = setup();
    s.getQuotaOverviewRows.mockRejectedValueOnce(new Error("offline"));
    await expect(s.service.read(caller)).rejects.toThrow(
      "workspace_resources_unavailable",
    );
    expect(s.query).toHaveBeenCalledWith("ROLLBACK");
  });
});
