/**
 * Atomic lifecycle ACK generation, ownership and compatibility regressions.
 * @package @vxture/service-provisioning
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-12-01
 */
import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { PgProvisioningRepository } from "./pg-provisioning.repository";
import type { ProvisioningAckInput } from "../types/provisioning.types";

// ============================================================================
// Fixtures
// ============================================================================
const input: ProvisioningAckInput = {
  workspaceId: "ws",
  applicationId: "app",
  status: "ready",
  seq: 2,
  releaseChannel: "stable",
};
function build(
  overrides: Record<string, unknown> = {},
  deliveryOverrides: Record<string, unknown> = {},
) {
  const row = {
    id: "pr",
    version: 2,
    status: "provisioned",
    tenant_id: "tenant",
    metadata: {} as Record<string, unknown>,
    ...overrides,
  };
  const delivery = {
    provisioning_id: "pr",
    provisioning_version: 2,
    workspace_id: "ws",
    tenant_id: "tenant",
    product_id: "app",
    event_type: "tenant.provisioned",
    payload: { release_channel: "stable" },
    ...deliveryOverrides,
  };
  const query = vi.fn(async (sql: string, args?: unknown[]) => {
    if (sql.includes("select id, version")) return { rows: [row] };
    if (sql.includes("from provisioning.webhook_deliveries"))
      return { rows: [delivery] };
    if (sql.includes("update provisioning.provisionings")) {
      const key = (args?.[1] as string[])[0]!;
      row.metadata[key] = JSON.parse(args?.[2] as string) as unknown;
    }
    return { rows: [] };
  });
  const release = vi.fn();
  const repo = new PgProvisioningRepository({
    connect: async () => ({ query, release }),
  } as unknown as Pool);
  return {
    repo,
    row,
    query,
    release,
    writes: () =>
      query.mock.calls.filter(([sql]) =>
        sql.includes("update provisioning.provisionings"),
      ),
  };
}

// ============================================================================
// Generation and replay
// ============================================================================
describe("version-bound provisioning ACK", () => {
  it("retains the accepted generation and replays reconciliation without changing the timestamp", async () => {
    const t = build();
    const first = await t.repo.recordAck(input);
    expect(first).toMatchObject({
      seq: 2,
      currentSeq: 2,
      binding: "bound",
      replayed: false,
    });
    expect(await t.repo.recordAck(input)).toEqual({ ...first, replayed: true });
    expect(t.writes()).toHaveLength(1);
    expect(t.row).toMatchObject({ version: 2, status: "provisioned" });
    expect(t.row.metadata.ack).toMatchObject({
      seq: 2,
      releaseChannel: "stable",
      status: "ready",
    });
    expect(t.query.mock.calls[1]?.[0]).toContain("for update");
    expect(t.release).toHaveBeenCalledTimes(2);
  });
  it("late v1 ready cannot replace v2 stopped evidence", async () => {
    const t = build({
      status: "deprovisioned",
      metadata: {
        ack: { seq: 1, status: "ready", deliveryId: "d", at: "old" },
      },
    });
    await expect(
      t.repo.recordAck({ ...input, seq: 1, deliveryId: "d" }),
    ).rejects.toMatchObject({ code: "PROVISIONING_ACK_STALE", currentSeq: 2 });
    expect(t.writes()).toHaveLength(0);
    expect(t.query.mock.calls.at(-1)?.[0]).toBe("rollback");
  });
  it("v1 replay after accepted v2 never rolls back the newer receipt", async () => {
    const t = build();
    await t.repo.recordAck(input);
    await expect(t.repo.recordAck({ ...input, seq: 1 })).rejects.toMatchObject({
      code: "PROVISIONING_ACK_STALE",
    });
    expect(t.row.metadata.ack).toMatchObject({ seq: 2 });
    expect(t.writes()).toHaveLength(1);
  });
  it.each(["pending", "deprovisioned"])(
    "rejects ready and failed in %s even with the current seq",
    async (status) => {
      const t = build({ status });
      for (const ackStatus of ["ready", "failed"] as const)
        await expect(
          t.repo.recordAck({ ...input, status: ackStatus }),
        ).rejects.toMatchObject({ code: "PROVISIONING_ACK_STATE_CONFLICT" });
      expect(t.writes()).toHaveLength(0);
    },
  );
  it("requires authenticated stable binding for a versioned receipt", async () => {
    const t = build();
    const unbound: ProvisioningAckInput = {
      workspaceId: input.workspaceId,
      applicationId: input.applicationId,
      status: input.status,
      seq: 2,
    };
    await expect(t.repo.recordAck(unbound)).rejects.toMatchObject({
      code: "PROVISIONING_ACK_DELIVERY_INVALID",
    });
    expect(t.writes()).toHaveLength(0);
  });
  it("a changed lifecycle invalidates an otherwise identical replay", async () => {
    const t = build();
    await t.repo.recordAck({ ...input, deliveryId: "d" });
    t.row.version = 3;
    await expect(
      t.repo.recordAck({ ...input, deliveryId: "d" }),
    ).rejects.toMatchObject({ code: "PROVISIONING_ACK_STALE" });
    expect(t.writes()).toHaveLength(1);
  });
});

// ============================================================================
// Delivery ownership and legacy evidence
// ============================================================================
describe("delivery and legacy ACK isolation", () => {
  it.each([
    { product_id: "other" },
    { workspace_id: "other" },
    { tenant_id: "other" },
    { provisioning_id: "other" },
    { provisioning_id: null },
    { event_type: "subscription_changed" },
    { event_type: "tenant.deprovisioned" },
    { payload: { release_channel: "beta" } },
  ])("rejects unrelated delivery %j before writing", async (change) => {
    const t = build({}, change);
    await expect(
      t.repo.recordAck({ ...input, deliveryId: "d" }),
    ).rejects.toMatchObject({ code: "PROVISIONING_ACK_DELIVERY_INVALID" });
    expect(t.writes()).toHaveLength(0);
  });
  it("rejects a stale delivery even when the caller claims the latest seq", async () => {
    const t = build({}, { provisioning_version: 1 });
    await expect(
      t.repo.recordAck({ ...input, deliveryId: "d" }),
    ).rejects.toMatchObject({ code: "PROVISIONING_ACK_STALE" });
    expect(t.writes()).toHaveLength(0);
  });
  it("replays a same-delivery bound receipt and refuses contradictory status", async () => {
    const t = build();
    const first = await t.repo.recordAck({ ...input, deliveryId: "d" });
    expect(await t.repo.recordAck({ ...input, deliveryId: "d" })).toEqual({
      ...first,
      replayed: true,
    });
    await expect(
      t.repo.recordAck({ ...input, deliveryId: "d", status: "failed" }),
    ).rejects.toMatchObject({ code: "PROVISIONING_ACK_REPLAY_CONFLICT" });
    expect(t.writes()).toHaveLength(1);
  });
  it("preserves bound evidence when legacy callers self-report a seq inside detail", async () => {
    const t = build();
    await t.repo.recordAck(input);
    const legacy = await t.repo.recordAck({
      workspaceId: "ws",
      applicationId: "app",
      status: "failed",
      detail: { seq: 999 },
    });
    expect(legacy).toMatchObject({ seq: null, binding: "legacy" });
    expect(t.row.metadata.ack).toMatchObject({ seq: 2, status: "ready" });
    expect(t.row.metadata.ackLegacy).toMatchObject({
      seq: null,
      status: "failed",
    });
  });
  it("does not promote a seq-less legacy delivery into bound evidence", async () => {
    const t = build();
    expect(
      await t.repo.recordAck({
        workspaceId: "ws",
        applicationId: "app",
        status: "ready",
        deliveryId: "d",
      }),
    ).toMatchObject({ seq: null, binding: "legacy" });
    expect(t.row.metadata.ack).toBeUndefined();
  });
});

// ============================================================================
// Reconciliation of an already acknowledged delivery
// ============================================================================
describe("delivery to reconciliation replay", () => {
  it("preserves the first accepted timestamp when reconciliation omits delivery_id", async () => {
    const t = build();
    const first = await t.repo.recordAck({ ...input, deliveryId: "d" });
    expect(await t.repo.recordAck(input)).toEqual({ ...first, replayed: true });
    expect(t.writes()).toHaveLength(1);
  });
});

// ============================================================================
// Receipts written before the version-binding rollout
// ============================================================================
describe("historical legacy receipt compatibility", () => {
  it("replays a valid old unbound delivery without changing its original timestamp", async () => {
    const t = build({
      metadata: {
        ack: { at: "2026-11-01T00:00:00Z", status: "ready", deliveryId: "d" },
      },
    });
    expect(
      await t.repo.recordAck({
        workspaceId: "ws",
        applicationId: "app",
        status: "ready",
        deliveryId: "d",
      }),
    ).toMatchObject({
      ackedAt: "2026-11-01T00:00:00Z",
      replayed: true,
      seq: null,
      binding: "legacy",
    });
    expect(t.writes()).toHaveLength(0);
  });
});
