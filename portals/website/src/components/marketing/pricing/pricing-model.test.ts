import { describe, expect, it } from "vitest";
import type {
  ProductPlanOption,
  ProductPlansResponse,
} from "@/api/product-plans.api";
import { buildPricingModel, relationForRenewal } from "./pricing-model";

/*
 * 邀请档进阶梯（owner 2026-09-28）。此前 BFF 阶梯只回公开档，只有邀请档的产品在这里
 * 得到 null → 页面一块空态，档位、价格、权益全看不见。现在邀请档也是档：每档带 access，
 * 模型照建、阶梯照画，CTA 由卡片按 access 换。三面：只有邀请档 / 混卖 / 只有公开档。
 */

const PRODUCT: ProductPlansResponse["product"] = {
  code: "arda",
  name: "Arda",
  nick: null,
  releaseVersion: null,
  releaseStage: "stable",
};

function plan(
  tier: string,
  access: ProductPlanOption["access"],
): ProductPlanOption {
  return {
    planCode: `arda-${tier}`,
    planName: `Arda ${tier}`,
    description: null,
    tier,
    access,
    features: [],
    quota: null,
    seats: null,
    prices: [
      { cycleUnit: "month", cycleCount: 1, price: "9.00", currency: "CNY" },
    ],
  };
}

function response(
  plans: ProductPlanOption[],
  subscribeAccess: ProductPlansResponse["subscribeAccess"],
): ProductPlansResponse {
  return { product: PRODUCT, plans, subscribeAccess, maintenance: null };
}

describe("buildPricingModel · 邀请档", () => {
  it("keeps canonical seats first in comparisons and preserves contract-only tiers", () => {
    const business = {
      ...plan("business", "public"),
      seats: 5,
      quota: {
        "ai.credit": 2500,
        "storage.bytes": 107374182400,
        "seat.max": 5,
      },
    };
    const enterprise = { ...plan("enterprise", "invite"), prices: [] };
    const model = buildPricingModel(
      response([business, enterprise], "public"),
      null,
    );

    expect(model?.plans.map((item) => item.seats)).toEqual([5, null]);
    expect(model?.comparison[0]?.rows[0]).toEqual({
      key: "seat.max",
      managedLabel: undefined,
      cells: [{ kind: "number", value: 5 }, { kind: "contract" }],
    });
    expect(model?.plans[1]?.monthly).toBeNull();
    expect(model?.plans[1]?.yearly).toBeNull();
  });

  it("只有邀请档 → 仍建出模型，档带 access invite（不再是空态）", () => {
    const model = buildPricingModel(
      response([plan("business", "invite")], "invite"),
      null,
    );
    expect(model).not.toBeNull();
    expect(model?.plans.map((p) => [p.tier, p.access])).toEqual([
      ["business", "invite"],
    ]);
  });

  it("公开档与邀请档并存 → 两种 access 各归各档，次序照 BFF", () => {
    const model = buildPricingModel(
      response([plan("pro", "public"), plan("business", "invite")], "public"),
      null,
    );
    expect(model?.plans.map((p) => [p.tier, p.access])).toEqual([
      ["pro", "public"],
      ["business", "invite"],
    ]);
  });

  it("只有公开档 → 与此前一样，access public", () => {
    const model = buildPricingModel(
      response([plan("pro", "public")], "public"),
      null,
    );
    expect(model?.plans.map((p) => p.access)).toEqual(["public"]);
  });

  it("一档都没有 → null（这才是空态该出现的唯一情形）", () => {
    expect(buildPricingModel(response([], "none"), null)).toBeNull();
  });

  it("preview 还没开卖 → null，哪怕阶梯里有邀请档", () => {
    const data = response([plan("business", "invite")], "none");
    expect(
      buildPricingModel(
        { ...data, product: { ...PRODUCT, releaseStage: "preview" } },
        null,
      ),
    ).toBeNull();
  });
});

// ============================================================================
// Published data, display-only metadata and renewal routing
// ============================================================================
describe("pricing display from published data", () => {
  it("orders seats/storage/AI first and consumes managed labels without changing grants", () => {
    const source = {
      ...plan("business", "public"),
      quota: {
        "dataset.max": 50,
        "seat.max": 5,
        "storage.bytes": 1073741824,
        "ai.credit": 150,
        "retention.days": 90,
        "binding.max": 20,
        "kb.max": 200,
      },
      quotaLabels: { "binding.max": " 数据连接数量 " },
    };
    const model = buildPricingModel(response([source], "public"), null);
    expect(model?.comparison[0]?.rows.map((row) => row.key)).toEqual([
      "seat.max",
      "storage.bytes",
      "ai.credit",
      "kb.max",
      "binding.max",
      "dataset.max",
    ]);
    expect(
      model?.comparison[0]?.rows.find((row) => row.key === "binding.max")
        ?.managedLabel,
    ).toBe("数据连接数量");
    expect(model?.plans[0]?.quota["storage.bytes"]).toBe(1073741824);
    expect(source.quota["retention.days"]).toBe(90);
    expect(model?.plans[0]?.monthly?.amount).toBe(9);
  });
  it("keeps unrelated products' configured metrics and feature presentation", () => {
    const source = {
      ...plan("pro", "public"),
      quota: { "retention.days": 90 },
      features: ["governance.custom"],
    };
    const data = response([source], "public");
    const model = buildPricingModel(
      { ...data, product: { ...PRODUCT, code: "other" } },
      null,
    );
    expect(model?.plans[0]?.quota["retention.days"]).toBe(90);
    expect(model?.plans[0]?.features).toEqual(["governance.custom"]);
  });
  it("does not market obsolete or undelivered Arda features", () => {
    const model = buildPricingModel(
      response(
        [
          {
            ...plan("enterprise", "public"),
            features: [
              "governance.quality",
              "governance.custom",
              "varda.enabled",
            ],
          },
        ],
        "public",
      ),
      null,
    );
    expect(model?.plans[0]?.features).toEqual(["governance.quality"]);
  });
  it("unpriced invite tiers show contractual capacities instead of a default seat", () => {
    const model = buildPricingModel(
      response(
        [
          { ...plan("pro", "public"), quota: { "seat.max": 1 }, seats: 1 },
          {
            ...plan("enterprise", "invite"),
            prices: [],
            quota: { "seat.max": 1 },
            seats: 1,
          },
        ],
        "public",
      ),
      null,
    );
    expect(model?.plans[1]?.seats).toBeNull();
    expect(model?.plans[1]?.monthly).toBeNull();
    expect(model?.comparison[0]?.rows[0]?.cells).toEqual([
      { kind: "number", value: 1 },
      { kind: "contract" },
    ]);
  });
  it("missing metrics remain absent rather than being inferred from another plan", () => {
    const model = buildPricingModel(
      response([plan("pro", "public")], "public"),
      null,
    );
    expect(model?.comparison).toEqual([]);
    expect(model?.plans[0]?.quotaLabels).toEqual({});
  });
});

describe("current-plan renewal eligibility for the existing Console flow", () => {
  it.each(["active", "expiring", "overdue", "expired"])(
    "routes %s to renewal rather than new subscription",
    (status) => {
      expect(relationForRenewal("pro", "pro", status)).toBe(true);
    },
  );
  it.each([null, "trialing", "cancelled", "suspended", "unknown"])(
    "does not invent renewal permission for %s",
    (status) => {
      expect(relationForRenewal("pro", "pro", status)).toBe(false);
    },
  );
  it("does not turn a different-tier choice or anonymous view into renewal", () => {
    expect(relationForRenewal("business", "pro", "expired")).toBe(false);
    expect(relationForRenewal("pro", null, "active")).toBe(false);
  });
});
