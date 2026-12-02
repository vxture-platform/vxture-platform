/**
 * product-catalog-partial-update.spec.ts —— `updateProductTx` 缺席即不改（2026-09-11）。
 *
 * 2026-09-17：原先通过 `PUT /api/products/:id` 路由驱动。那条路由已退役（无调用方且
 * 绕过合并保存的 step-up），测试改指 **`updateProductTx` 本体**——缺陷一直在这个
 * helper 里，不在路由外壳；下面每一条断言看的都是它发出的 SQL 与参数，一字未改。
 * 合并保存（`PUT :id/onboarding`）调的就是它，所以覆盖面没有缩小。
 *
 * ── 这一条钉的是一处真的在生产上丢数据的缺陷 ──
 * SET 取值原先一律 `body.x ?? 默认值`。而产品详情页只送其中 11 个字段
 * ——于是每保存一次，没送的四列就被写成 `category_id = null`、
 * `standalone_subscribable = true`、`capability_keys = []`、`tags = []`。
 *
 * **它没有任何外在症状**：接口回 200，界面提示保存成功，而那几个字段本来就不在页面
 * 上，所以看不出区别。要等到某个产品在目录里归错了类，或者一个本不该单独售卖的组件
 * 突然可以单买，才会有人发现——那时已经无从判断是谁在哪一次保存里弄没的。
 *
 * ── 断言看参数，不看 SQL 文本 ──
 * 修法是 `CASE WHEN $n::bool THEN 新值 ELSE 旧值 END`，所以**每一列都恒在 SET 列表
 * 里**（这是故意的：SQL 保持静态，`lint:anchor-writes` 才读得到它）。于是「这一列这
 * 次写不写」只体现在那个布尔参数上，断言必须落在参数上。
 *
 * 返回值也不能用来判：它来自 `RETURNING`，读的是写完之后的行，看它永远是自洽的。
 */
import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";

vi.mock("@vxture/core-config", () => ({
  VxConfigService: class VxConfigService {},
}));

import {
  updateProductTx,
  type ProductWriteBody,
} from "./product-catalog.router";

const PRODUCT_ID = "3d9f0c1e-0000-4000-8000-00000000000a";

function makeRouter(opts: { readonly state?: string } = {}) {
  let sql = "";
  let params: unknown[] = [];
  const seen: string[] = [];
  const client = {
    query: vi.fn(async (text: string, args?: unknown[]) => {
      seen.push(text);
      /* 改码那条判据先 `SELECT … FOR UPDATE` 读当前码与状态。 */
      if (/SELECT product_code, status/.test(text)) {
        return {
          rows: [{ product_code: "vxtpl", status: opts.state ?? "draft" }],
          rowCount: 1,
        };
      }
      if (/UPDATE product\.products/.test(text)) {
        sql = text;
        params = args ?? [];
        return { rows: [{ id: PRODUCT_ID, surfaces: [] }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
    release: vi.fn(),
  };
  /* 直接调 helper：它只要一个 `Queryable`。路由外壳那三个构造参数
     （pool / config / exchange service）与被测行为无关。 */
  const update = (body: ProductWriteBody) =>
    updateProductTx(client as unknown as PoolClient, PRODUCT_ID, body, "op-1");

  /**
   * 某一列这次会不会被写——从 SQL 里解析出它的 `$n::bool` 编号，再去参数里取。
   *
   * **刻意不把编号写死在测试里**：那样测试就成了 SQL 的抄本，两边一起改一起错，
   * 而「一起错」正是它该抓的东西。解析不到就抛，不给默认值。
   */
  function writes(column: string): boolean {
    const m = new RegExp(`${column}\\s*=\\s*CASE WHEN\\s+\\$(\\d+)::bool`).exec(
      sql,
    );
    if (!m?.[1])
      throw new Error(`${column} 不是 CASE 三态列，或 SQL 变了：${sql}`);
    return params[Number(m[1]) - 1] as boolean;
  }

  return {
    update,
    sql: () => sql,
    params: () => params,
    writes,
    seen: () => seen,
  };
}

/**
 * 详情页真正送的那 10 个字段——照着 ProductDetailPage.tsx 的 `save()` 抄
 * （`isCustomerVisible` 2026-10-04 起不送：上站可见性归 admin，送了会被按字段 400）。
 *
 * `origin` 是受管枚举（`ProductOrigin`），不加 `as const` 会被推成 `string`。
 */
const DETAIL_PAGE_BODY = {
  origin: "self" as const,
  productCode: "vxtpl",
  productName: "专注训练智能体",
  productNick: "VXTPL",
  description: null,
  productType: "general_agent",
  originProvider: null,
  isWorkforceVisible: true,
  surfaces: ["web"],
  iconUrl: null,
};

describe("updateProductTx · 缺席即不改", () => {
  it("详情页那份请求不碰它没送的四列", async () => {
    const t = makeRouter();
    await t.update(DETAIL_PAGE_BODY);
    /* 这四列是详情页界面上根本没有的字段。原实现会把它们写成默认值。 */
    for (const col of [
      "category_id",
      "standalone_subscribable",
      "capability_keys",
      "tags",
    ]) {
      expect(t.writes(col), `${col} 这次不该被写`).toBe(false);
    }
    /* 送了的照写——否则「一列都不写」也能让上面四条过。 */
    for (const col of ["product_nick", "is_workforce_visible", "icon_url"]) {
      expect(t.writes(col), `${col} 这次该写`).toBe(true);
    }
  });

  it("is_customer_visible 不在 SET 列表里——它归 admin（owner 2026-10-04），opera 的 UPDATE 不碰它", async () => {
    const t = makeRouter();
    await t.update(DETAIL_PAGE_BODY);
    /* 只看 SET 列表：RETURNING 里读回它是对的（页面要显示 admin 设的值）。 */
    expect(t.sql()).not.toMatch(/is_customer_visible\s*=/);
    expect(t.sql()).toMatch(/RETURNING[\s\S]*is_customer_visible/);
    /* 摘掉一对 CASE 参数之后，编号必须连续地前移——错位不报错，只会把值写到别的列上。
       `writes()` 按 SQL 里的 `$n` 去参数里取，这里再核一遍参数总数与最大编号一致。 */
    const max = Math.max(
      ...[...t.sql().matchAll(/\$(\d+)/g)].map((m) => Number(m[1])),
    );
    expect(t.params()).toHaveLength(max);
  });

  it("显式 null 是清空，不是不改——两者不能合并", async () => {
    const t = makeRouter();
    await t.update({
      ...DETAIL_PAGE_BODY,
      categoryId: null,
    });
    expect(t.writes("category_id")).toBe(true);
  });

  it("有值就覆盖", async () => {
    const t = makeRouter();
    await t.update({
      ...DETAIL_PAGE_BODY,
      categoryId: 7,
      tags: ["a", "b"],
    });
    expect(t.writes("category_id")).toBe(true);
    expect(t.writes("tags")).toBe(true);
    expect(t.params()).toContain(7);
  });

  it("占位符 1..n 每个恰好用一次，WHERE 拿到的确实是这一行的 id", async () => {
    /* 二十几个参数手写编号，错位不会报错——只会把值写到别的列上去。
       **不假设 id 在最后一位**：它原本是，加了改码那对参数之后就不是了，
       而位置本来也不是要钉的性质。从 SQL 里把 WHERE 用的编号解析出来。 */
    const t = makeRouter();
    await t.update(DETAIL_PAGE_BODY);
    const used = [...t.sql().matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
    const n = t.params().length;
    expect([...new Set(used)].sort((a, b) => a - b)).toEqual(
      Array.from({ length: n }, (_, i) => i + 1),
    );
    const where = /WHERE id = \$(\d+)/.exec(t.sql());
    if (!where?.[1]) throw new Error(`WHERE 解析不到：${t.sql()}`);
    expect(t.params()[Number(where[1]) - 1]).toBe(PRODUCT_ID);
  });

  it("每个 CASE 的布尔位与值位是相邻的一对", async () => {
    /* `$3::bool THEN $4` ——两两配对写错（比如 THEN $5）不会有任何报错，
       只会让这一列拿到隔壁列的值。
       **对数不写死**：数量随字段增减，要钉的是「每一对都相邻」。 */
    const t = makeRouter();
    await t.update(DETAIL_PAGE_BODY);
    const pairs = [
      ...t.sql().matchAll(/CASE WHEN\s+\$(\d+)::bool THEN\s+\$(\d+)/g),
    ];
    expect(pairs.length).toBeGreaterThanOrEqual(11);
    for (const [, flag, value] of pairs) {
      expect(Number(value)).toBe(Number(flag) + 1);
    }
  });

  it("草稿态改产品码：写进 SET，并把推导出来的边缘域名钉死", async () => {
    const t = makeRouter({ state: "draft" });
    await t.update({
      ...DETAIL_PAGE_BODY,
      productCode: "vxtpl2",
    });
    expect(t.writes("product_code")).toBe(true);
    expect(t.params()).toContain("vxtpl2");
    /* 善后那条：只在「域名是推导来的」且「真的走边缘路由」时才钉。
       钉的是**旧**码的域名——DNS 指着的是那一个。 */
    const pin = t
      .seen()
      .find((s) => /UPDATE product\.product_webhooks/.test(s));
    expect(pin, "改码要顺带钉边缘域名").toBeDefined();
    expect(pin).toContain("coalesce(edge_domain, '') = ''");
    expect(pin).toContain("coalesce(edge_upstream, '') <> ''");
  });

  it("码没变就不碰边缘域名——保存一次不该顺手写死一条配置", async () => {
    const t = makeRouter({ state: "draft" });
    await t.update(DETAIL_PAGE_BODY);
    expect(t.writes("product_code")).toBe(false);
    expect(
      t.seen().some((s) => /UPDATE product\.product_webhooks/.test(s)),
    ).toBe(false);
  });

  it("非草稿态改码 → 409，且一行都没写", async () => {
    const t = makeRouter({ state: "active" });
    await expect(
      t.update({
        ...DETAIL_PAGE_BODY,
        productCode: "vxtpl2",
      }),
    ).rejects.toMatchObject({ status: 409 });
    /* 「拒绝了」等于写没发生——只看状态码会漏掉「报了也写了」。 */
    expect(t.seen().some((s) => /UPDATE product\./.test(s))).toBe(false);
  });
});

describe("dependency declaration partial updates", () => {
  it("preserves declarations when the field is omitted", async () => {
    const t = makeRouter();
    await t.update(DETAIL_PAGE_BODY);
    expect(t.writes("integration_requirements")).toBe(false);
  });
  it("writes an explicit dependency set, and allows resetting it to unknown", async () => {
    for (const integrationRequirements of [
      { atlas: true, runos: false },
      null,
    ]) {
      const t = makeRouter();
      await t.update({ ...DETAIL_PAGE_BODY, integrationRequirements });
      expect(t.writes("integration_requirements")).toBe(true);
      expect(t.params().at(-1)).toEqual(
        integrationRequirements == null
          ? null
          : JSON.stringify(integrationRequirements),
      );
    }
  });
});
