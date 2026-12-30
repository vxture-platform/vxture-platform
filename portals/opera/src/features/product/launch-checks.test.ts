/**
 * launch-checks.spec.ts —— 「全部通过」到底数哪几条。
 *
 * 只钉 `allPassed()` 这一个纯函数，因为它是整份上线检查里**唯一能让按钮点不动**的
 * 判据：`LaunchDrawer` 的 `confirmLaunch()` 拿它决定要不要逼人写跳过理由。
 *
 * ── 为什么这份文件是 2026-09-17 才出现的 ──
 * 那天往检查里加「开通回执」时才发现，`allPassed()` 数的是 `runLaunchChecks()` 的
 * **全部**返回值，而抽屉里显示哪几条由另一张表（`MEASURE_ONLY`）决定。两者不是同一个
 * 集合，于是可以有一条**界面上不存在、却一票否决上线**的检查——`acceptance-chain`
 * 当时正落在这个缝里。加一条谁都还没实现的新约定进来，会把每个产品的上线都推进
 * 「带理由跳过」那条路，而按钮上看不出是被哪一条挡的。
 *
 * 所以这里钉的不是「advisory 这个字段存在」，是**它真的被排除在判定之外**。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import {
  allPassed,
  applyIntegrationApplicability,
  legacyAuthDescription,
  legacyAuthThisMonth,
  runLaunchChecks,
  signalFacts,
  type CheckResult,
} from "./launch-checks";

describe("registered dependency applicability", () => {
  const product = {
    id: "p",
    productCode: "example",
    origin: "self",
    originProvider: null,
  };
  it("keeps a required ungranted dependency failing", () => {
    const result = applyIntegrationApplicability(
      [check({ id: "runos-grants", status: "fail" })],
      {
        ...product,
        integrationRequirements: { runos: true },
      },
    );
    expect(result[0]?.status).toBe("fail");
    expect(allPassed(result)).toBe(false);
  });
  it("shows an explicit non-dependency as inapplicable, not granted", () => {
    const result = applyIntegrationApplicability(
      [check({ id: "runos-grants", status: "fail" })],
      {
        ...product,
        integrationRequirements: { runos: false },
      },
    );
    expect(result[0]).toMatchObject({ status: "skipped", remedy: null });
    expect(result[0]?.detail).toContain("不适用");
  });
  it("keeps missing declarations pending even when grants exist", () => {
    const result = applyIntegrationApplicability(
      [check({ id: "atlas-grants" })],
      product,
    );
    expect(result[0]?.status).toBe("pending");
    expect(allPassed(result)).toBe(false);
  });
  it("login-only products retain login checks and skip commercial obligations", () => {
    const result = applyIntegrationApplicability(
      [
        check({ id: "client", status: "fail" }),
        check({ id: "webhook", status: "fail" }),
        check({ id: "atlas-grants", status: "fail" }),
        check({
          id: "c2-entitlement",
          itemCode: "c2_entitlement",
          status: "fail",
        }),
      ],
      { ...product, integrationMode: "login_only" },
    );
    expect(result.find((row) => row.id === "client")?.status).toBe("fail");
    expect(
      result
        .filter((row) => row.id !== "client")
        .every((row) => row.status === "skipped"),
    ).toBe(true);
    expect(allPassed(result)).toBe(false);
  });
});

/* `runLaunchChecks` 从模块级的 `api` 发五个读；这里把它换成按 URL 分流的桩，别的读都给
   「没有」，只有 integration-signals 这一路由测试各自塞。`OperaApiError` 要是个 class：
   `reason()` 用 instanceof 判。 */
vi.mock("@/lib/api", () => {
  class OperaApiError extends Error {}
  return { api: { get: vi.fn() }, OperaApiError };
});

function check(over: Partial<CheckResult>): CheckResult {
  return {
    id: "x",
    label: "x",
    what: "",
    side: "ours",
    status: "pass",
    detail: "",
    remedy: null,
    ...over,
  };
}

describe("allPassed —— 只数参与判定的那些", () => {
  it("全通过：true", () => {
    expect(allPassed([check({ id: "a" }), check({ id: "b" })])).toBe(true);
  });

  it("有一条未通过：false", () => {
    expect(
      allPassed([check({ id: "a" }), check({ id: "b", status: "fail" })]),
    ).toBe(false);
  });

  it("**advisory 未通过不算数**——这一条错了，每个产品的上线都会被逼着写理由", () => {
    expect(
      allPassed([
        check({ id: "a" }),
        check({ id: "ack", status: "fail", advisory: true }),
      ]),
    ).toBe(true);
  });

  it("advisory 通过了也不改变结论——它不是加分项", () => {
    expect(
      allPassed([
        check({ id: "a", status: "fail" }),
        check({ id: "ack", advisory: true }),
      ]),
    ).toBe(false);
  });

  it("只有 advisory 条目：false，不能因为没有硬条件就宣布全通过", () => {
    expect(allPassed([check({ id: "ack", advisory: true })])).toBe(false);
  });

  it("空数组：false（读不到不等于通过，与全文件的失败方向一致）", () => {
    expect(allPassed([])).toBe(false);
  });
});

describe("monthly legacy credential evidence", () => {
  it("按路由的计数合成一个总数", () => {
    expect(
      legacyAuthThisMonth({
        byRoute: { entitlements: 12, "usage.consume": 3 },
      }),
    ).toBe(15);
  });

  it("distinguishes a missing summary from one without records for this product", () => {
    expect(
      legacyAuthThisMonth({ byRoute: {}, monthlyDataAvailable: false }),
    ).toBe("no-data");
    expect(
      legacyAuthThisMonth({ byRoute: {}, monthlyDataAvailable: true }),
    ).toBe("no-product-records");
  });

  it("treats an older BFF's empty map as missing evidence", () => {
    expect(legacyAuthThisMonth({ byRoute: {} })).toBe("no-data");
  });

  it("translates each observation without inventing a count for missing records", () => {
    const translate = vi.fn(() => "message");
    legacyAuthDescription("no-data", translate);
    expect(translate).toHaveBeenLastCalledWith(
      "integrationSignals.legacyAuthNoData",
    );
    legacyAuthDescription("no-product-records", translate);
    expect(translate).toHaveBeenLastCalledWith(
      "integrationSignals.legacyAuthNoProductRecords",
    );
    legacyAuthDescription(15, translate);
    expect(translate).toHaveBeenLastCalledWith(
      "integrationSignals.legacyAuthThisMonth",
      { count: 15 },
    );
  });

  it("BFF 没给这一段：undefined，那句话不上屏；不把「读不到」画成 0", () => {
    expect(legacyAuthThisMonth(undefined)).toBeUndefined();
  });
});

describe("signalFacts —— 抽屉的行从实测结果整段抄的那几句事实", () => {
  it("代上报的 reporter 与 E6 的 n 一起到行上（接入检查抽屉此前只抄了 n）", () => {
    expect(
      signalFacts(
        check({ legacyAuthThisMonth: 3, delegatedReporter: "atlas" }),
      ),
    ).toEqual({ legacyAuthThisMonth: 3, delegatedReporter: "atlas" });
  });

  it("keeps Atlas attribution independent of legacy credential evidence", () => {
    expect(signalFacts(check({ delegatedReporter: "atlas" }))).toEqual({
      delegatedReporter: "atlas",
    });
  });

  it("carries missing monthly evidence into the launch checklist", () => {
    expect(signalFacts(check({ legacyAuthThisMonth: "no-data" }))).toEqual({
      legacyAuthThisMonth: "no-data",
    });
  });

  it("没有的键不给（exactOptionalPropertyTypes）；读不到实测结果时是空对象", () => {
    expect(signalFacts(check({}))).toEqual({});
    expect("delegatedReporter" in signalFacts(check({}))).toBe(false);
    expect(signalFacts(undefined)).toEqual({});
  });
});

describe("runLaunchChecks —— C2 那条上的 reporter 从 BFF 信号到实测结果", () => {
  const PRODUCT = {
    id: "p-1",
    productCode: "tenderforge",
    origin: "first_party",
    originProvider: null,
  };

  function stubSignals(
    entitlement: {
      lastSeenAt: string;
      via: string;
      workspaceId: string | null;
      reporter?: string | null;
    } | null,
    entitlementEvidence?: {
      direct: { lastSeenAt: string } | null;
      atlas: { lastSeenAt: string } | null;
    },
  ): void {
    vi.mocked(api.get).mockImplementation(async (url: string) => {
      if (url.includes("/integration-signals")) {
        return {
          login: null,
          entitlement,
          entitlementEvidence,
          consume: null,
          s2s: null,
          provision: null,
          provisionAck: null,
          delivery: null,
          plan: null,
          subscription: null,
        };
      }
      if (url.includes("/webhook")) return null;
      return [];
    });
  }

  beforeEach(() => {
    vi.mocked(api.get).mockReset();
  });

  it("reports logout configuration separately from verified sign-in", async () => {
    vi.mocked(api.get).mockImplementation(async (url: string) => {
      if (url.startsWith("/api/oidc-clients")) {
        return [
          {
            clientId: "stable-app",
            state: "active",
            redirectUris: ["https://app.ruyin.work/auth/callback"],
            sloParticipation: "back_channel",
            backChannelLogoutUri:
              "https://app.ruyin.work/auth/backchannel-logout",
          },
          {
            clientId: "beta-app",
            state: "active",
            redirectUris: ["https://beta-app.vxture.com/auth/callback"],
            sloParticipation: "none",
            backChannelLogoutUri:
              "https://beta-app.vxture.com/auth/backchannel-logout",
          },
          {
            clientId: "native-app",
            state: "active",
            redirectUris: [],
            tokenEndpointAuthMethod: "none",
          },
          { clientId: "retired-app", state: "inactive", redirectUris: [] },
        ];
      }
      if (url.includes("/integration-signals")) {
        return {
          login: {
            clientId: "stable-app",
            lastLoginAt: "2026-11-16T01:00:00.000Z",
          },
        };
      }
      return url.includes("/webhook") ? null : [];
    });
    const login = (await runLaunchChecks(PRODUCT)).find(
      (result) => result.id === "client",
    );
    expect(login?.status).toBe("fail");
    expect(login?.detail).toContain("beta-app：登录待验收");
    expect(login?.detail).toContain("已启用后端退出通知（stable-app）");
    expect(login?.detail).toContain("未启用或缺少回调（beta-app）");
    expect(login?.detail).toContain("配置状态不能代替实测");
    expect(login?.detail).not.toMatch(/native-app|retired-app/);
  });

  it("atlas 持代上报票替它读过：c2-entitlement 带 delegatedReporter=atlas，且仍是「经 S2S 令牌」", async () => {
    stubSignals({
      lastSeenAt: "2026-10-05T01:02:03.000Z",
      via: "s2s",
      workspaceId: "ws-1",
      reporter: "atlas",
    });
    const results = await runLaunchChecks(PRODUCT);
    const c2 = results.find((r) => r.id === "c2-entitlement");
    expect(c2).toMatchObject({
      status: "pass",
      delegatedReporter: "atlas",
    });
    expect(c2?.detail).toContain("S2S 令牌");
    /* 两个抽屉的行都从这里抄——这一步就是「信号到了行上」。 */
    expect(signalFacts(c2)).toEqual({ delegatedReporter: "atlas" });
  });

  it("产品自己换票读的：没有 delegatedReporter 这个键，不是 null", async () => {
    stubSignals({
      lastSeenAt: "2026-10-05T01:02:03.000Z",
      via: "s2s",
      workspaceId: "ws-1",
      reporter: null,
    });
    const results = await runLaunchChecks(PRODUCT);
    const c2 = results.find((r) => r.id === "c2-entitlement");
    expect(c2?.status).toBe("pass");
    expect(c2 && "delegatedReporter" in c2).toBe(false);
    expect(signalFacts(c2)).toEqual({});
  });

  it("shows independent Atlas evidence after a product read becomes the summary", async () => {
    const lastSeenAt = "2026-12-29T11:00:00.000Z";
    stubSignals(
      { lastSeenAt, via: "s2s", workspaceId: "ws-1", reporter: null },
      {
        direct: { lastSeenAt },
        atlas: { lastSeenAt: "2026-12-29T10:00:00.000Z" },
      },
    );
    const c2 = (await runLaunchChecks(PRODUCT, { locale: "zh-CN" })).find(
      (result) => result.id === "c2-entitlement",
    );
    expect(c2?.status).toBe("pass");
    expect(c2?.detail).toMatch(/产品直连 Bearer：.+；Atlas 代读：.+。/);
    expect(c2?.detail).not.toContain("未观测");
    expect(signalFacts(c2)).toEqual({});
  });

  it("shows unobserved Bearer sources when only the legacy summary exists", async () => {
    stubSignals(
      {
        lastSeenAt: "2026-12-29T11:00:00.000Z",
        via: "internal-auth",
        workspaceId: "ws-1",
      },
      { direct: null, atlas: null },
    );
    const c2 = (await runLaunchChecks(PRODUCT)).find(
      (result) => result.id === "c2-entitlement",
    );
    expect(c2?.status).toBe("pass");
    expect(c2?.detail).toContain("产品直连 Bearer：未观测；Atlas 代读：未观测");
  });

  it("30 天内没人读过：c2 fail，也没有 reporter", async () => {
    stubSignals(null);
    const results = await runLaunchChecks(PRODUCT);
    const c2 = results.find((r) => r.id === "c2-entitlement");
    expect(c2?.status).toBe("fail");
    expect(signalFacts(c2)).toEqual({});
  });
});

describe("command, acknowledgement and business usage evidence", () => {
  it.each([null, "failed", "ready"])(
    "does not substitute a command or C3 for product ACK: %s",
    async (ackStatus: string | null) => {
      vi.mocked(api.get).mockImplementation(async (url: string) => {
        if (url.includes("integration-signals"))
          return {
            login: { lastLoginAt: "2026-12-01T00:00:00Z", clientId: "example" },
            entitlement: {
              lastSeenAt: "2026-12-01T00:00:00Z",
              via: "s2s",
              workspaceId: "ws",
              requestId: "req_p2",
            },
            consume: {
              lastEventAt: "2026-12-01T00:00:00Z",
              metricKey: "example.run",
            },
            provision: {
              lastProvisionedAt: "2026-12-01T00:00:00Z",
              workspaceId: "ws",
            },
            provisionAck: ackStatus
              ? {
                  ackedAt: "2026-12-01T00:00:01Z",
                  status: ackStatus,
                  version: "2",
                  currentVersion: "2",
                  binding: "bound",
                  releaseChannel: "stable",
                  workspaceId: "ws",
                }
              : null,
            delivery: {
              eventType: "tenant.provisioned",
              workspaceId: "ws",
              responseCode: 200,
              lastAttemptAt: "2026-12-01T00:00:00Z",
            },
            s2s: null,
            plan: null,
            subscription: null,
          };
        if (url.includes("webhook")) return null;
        return [];
      });
      const result = await runLaunchChecks({
        id: "p",
        productCode: "example",
        origin: "self",
        originProvider: null,
      });
      expect(result.find((row) => row.id === "provision-ack")?.status).toBe(
        ackStatus === "ready"
          ? "pass"
          : ackStatus === "failed"
            ? "fail"
            : "pending",
      );
      expect(result.find((row) => row.id === "acceptance-chain")?.status).toBe(
        ackStatus === "ready" ? "pass" : "fail",
      );
      expect(
        result.find((row) => row.id === "c2-entitlement")?.detail,
      ).toContain("req_p2");
      expect(result.find((row) => row.id === "c3-metering")?.detail).toContain(
        "90 天",
      );
    },
  );
});

// ============================================================================
// Current-generation acceptance evidence
// ============================================================================
describe("unbound and superseded ACK evidence", () => {
  it.each([
    {
      version: null,
      currentVersion: "2",
      binding: "legacy",
      releaseChannel: null,
    },
    {
      version: "1",
      currentVersion: "2",
      binding: "bound",
      releaseChannel: "stable",
    },
    {
      version: "2",
      currentVersion: "2",
      binding: "bound",
      releaseChannel: "beta",
    },
  ])(
    "keeps ready pending for %j",
    async (evidence: {
      version: string | null;
      currentVersion: string;
      binding: string;
      releaseChannel: string | null;
    }) => {
      vi.mocked(api.get).mockImplementation(async (url: string) => {
        if (url.includes("integration-signals"))
          return {
            login: { lastLoginAt: "2026-12-01T00:00:00Z", clientId: "example" },
            entitlement: {
              lastSeenAt: "2026-12-01T00:00:00Z",
              via: "s2s",
              workspaceId: "ws",
            },
            consume: {
              lastEventAt: "2026-12-01T00:00:00Z",
              metricKey: "example.run",
            },
            s2s: null,
            provision: {
              lastProvisionedAt: "2026-12-01T00:00:00Z",
              workspaceId: "ws",
            },
            delivery: {
              eventType: "tenant.provisioned",
              workspaceId: "ws",
              responseCode: 200,
              lastAttemptAt: "2026-12-01T00:00:00Z",
            },
            plan: null,
            subscription: null,
            provisionAck: {
              ackedAt: "2026-12-01T00:00:00Z",
              status: "ready",
              workspaceId: "ws",
              ...evidence,
            },
          };
        if (url.includes("webhook")) return null;
        return [];
      });
      const results = await runLaunchChecks({
        id: "p",
        productCode: "example",
        origin: "self",
        originProvider: null,
      });
      expect(results.find((r) => r.id === "provision-ack")?.status).toBe(
        "pending",
      );
      expect(results.find((r) => r.id === "acceptance-chain")?.status).toBe(
        "fail",
      );
    },
  );
});
