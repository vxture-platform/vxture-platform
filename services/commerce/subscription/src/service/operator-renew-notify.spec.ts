/**
 * Verifies the committed operator notice snapshot and event reference.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category test
 * @author AI-Generated
 * @date 2026-12-17
 */
import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { buildSweepMocks } from "./sweep-spec.helpers";

const SUB_ID = "11111111-1111-4111-8111-111111111111";
const HISTORY_ID = "22222222-2222-4222-8222-222222222222";
const snapshot = {
  historyId: HISTORY_ID,
  subscriptionId: SUB_ID,
  tenantId: "org-1",
  productName: "Arda",
  planName: "Pro",
  endAt: new Date("2027-09-10T00:00:00Z"),
};

function fixture() {
  const m = buildSweepMocks({
    productId: "prod-arda",
    productCode: "arda",
    planCode: "arda-pro",
  });
  m.repo.getNotifyDisplay.mockResolvedValue(snapshot);
  const query = vi.fn().mockResolvedValue({ rowCount: 1 });
  const client = { query } as unknown as PoolClient;
  return { ...m, query, client };
}

describe("operator subscription notices", () => {
  it("enqueues the action snapshot on the same transaction client", async () => {
    const { service, client, query, repo, notifier } = fixture();
    await service.enqueueOperatorStatusNotice(
      SUB_ID,
      HISTORY_ID,
      "renewed",
      client,
    );
    expect(repo.getNotifyDisplay).toHaveBeenCalledExactlyOnceWith(
      SUB_ID,
      client,
    );
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        "insert into metering.operator_subscription_notices",
      ),
      [HISTORY_ID, SUB_ID, "org-1", "renewed", "Arda", "Pro", snapshot.endAt],
    );
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it("uses the event ID and committed term, with no payment data in the renewal notice", () => {
    const { service } = fixture();
    expect(
      service.operatorStatusNotice({ ...snapshot, action: "renewed" }),
    ).toEqual({
      tenantId: "org-1",
      templateCode: "subscription.renewed_by_operator",
      reference: { type: "subscription", id: `${SUB_ID}:${HISTORY_ID}` },
      params: { productName: "Arda", planName: "Pro", endAt: "2027-09-10" },
      link: "/subscription",
    });
  });

  it.each(["suspended", "resumed"] as const)(
    "records %s even on a perpetual plan",
    async (action) => {
      const { service, repo, client, query } = fixture();
      repo.getNotifyDisplay.mockResolvedValue({ ...snapshot, endAt: null });
      await service.enqueueOperatorStatusNotice(
        SUB_ID,
        HISTORY_ID,
        action,
        client,
      );
      expect(query).toHaveBeenCalledExactlyOnceWith(expect.any(String), [
        HISTORY_ID,
        SUB_ID,
        "org-1",
        action,
        "Arda",
        "Pro",
        null,
      ]);
      expect(
        service.operatorStatusNotice({ ...snapshot, action, endAt: null })
          .templateCode,
      ).toBe(`subscription.${action}`);
    },
  );

  it("skips perpetual renewals", async () => {
    const { service, repo, client, query } = fixture();
    repo.getNotifyDisplay.mockResolvedValue({ ...snapshot, endAt: null });
    await service.enqueueOperatorStatusNotice(
      SUB_ID,
      HISTORY_ID,
      "renewed",
      client,
    );
    expect(query).not.toHaveBeenCalled();
  });

  it("fails the producer if the history does not match", async () => {
    const { service, client, query } = fixture();
    query.mockResolvedValue({ rowCount: 0 });
    await expect(
      service.enqueueOperatorStatusNotice(
        SUB_ID,
        HISTORY_ID,
        "renewed",
        client,
      ),
    ).rejects.toThrow("matching history");
  });
});
