"use client";

/* Grant — 曾经设计为"opera 技术供给目录"独立发布/审批端点（两段裁决第一段）；
 * 2026-08-12 owner 决定（liaison #249，230/280-management-apis.md §5a）：M2
 * 落地时把 opera 技术字段（riskScope）和 admin 商业字段（quotaLimit）合并成
 * 了一次写入 `POST /commerce/capability-grants`，没有阶段隔离，也没有 opera 独立的目录
 * 发布端点——原设计文档的"两段裁决"逻辑链路仍然成立，只是这版实现里两段收
 * 敛成了一张表、一次写。这里改成单页合并表单（owner 拍板，不做假的两段式
 * UI），文件名/路由沿用 supply-catalogs 不改（内部 slug，非用户可见文案；
 * 导航标签已改为 "Grant"）。
 *
 * ── 2026-08-14：**本页留在 opera，不迁 admin**（owner 定，推翻上游分工表）──────
 *
 * runos `180-management-plane.md` §2 的分工表把 grants 与 quota limits 划给 admin。
 * 这页曾经因此顶着一条「本页归 admin、暂放此处」的横幅，理由是 admin 对 runos 零接入、
 * 拿掉会让全平台无处发授权。
 *
 * **那个前提已经不成立了**：owner 在 opera 目录重构里明确裁定「除权限管理跳转 admin 外，
 * 其余全部留在 opera，不再迁移」（`docs/opera-navigation-design.md` §8）。它不再是一个
 * 等着被搬走的临时安置，而是它该在的地方。横幅已撤——一条描述过时计划的横幅比没有横幅
 * 更糟，它会让读的人按一个作废的方向行事。
 *
 * 分工本身是**记录下来的、不是强制的**（`180` §2 原话）：两个控制台走同一个 API、同一道
 * 守卫，谁写的由管理事件上的 `actor_console` 回答。所以放在哪一侧都不会让审计说不清话。
 *
 * ── 2026-08-14：授权主体收敛为 product（ADR-010，runos `incr/06`）───────────
 *
 * 这页此前开放 tenant / workspace 两个主体，默认 workspace。**那两个值现在会被
 * runos 直接 400 掉**（`SUBJECT_TYPES = ["product"]`），也就是说这页的授权写入
 * 是全线失败的——不是少了个选项，是功能坏了。
 *
 * 收敛的理由不是简化，是那条链本身有漏洞：老实现按 workspace → tenant → product
 * 顺序取**第一个命中**，于是一条 workspace 授权能盖过产品的权益——授权一个产品
 * 根本没买的能力，或者把 risk_scope 收窄到比产品带的还小。收敛之后解析不再是
 * 有序回退，也就没有东西可以拿来覆盖了。
 *
 * 「卖出去的是产品服务」：客户买的是 L3 agent 产品，产品打包了哪些 runos 能力就
 * 用哪些。**同一个租户拿到哪些能力由产品分层决定，而那个分层发生在 agent 产品
 * 内部，不在 runos**——runos 只有产品，没有 tier，也不需要知道 tier。按租户发一条
 * 授权，本质就是"runos 订阅"换个名字，而 ADR-008 早就否掉了它。
 *
 * **tenant / workspace 没有消失，只是不再决定授权**：它们仍然是计量与账单主体，
 * 计量、用量、审计照样能按它们切片。而且它们是**一根轴的两个深度**，不是两根：
 * workspace 属于且只属于一个 tenant，当成两个独立维度会得到一张大部分格子天然
 * 为空的叉乘表，以及一堆加不回租户的工作区数字。
 *
 * 幂等语义（ADR-005）：已有 direct grant 重复写不生成新行；已有 derived grant
 * 会被这次写入升级成 direct。执行开关 RUNOS_ENTITLEMENT_ENFORCED 生产环境
 * 默认关闭——写入这里不代表网关立刻按它裁决。
 *
 * 2026-08-13 补齐三样（runos `incr/04` + §5b.2/§5b.3，均起于 `vxture-runos#65`
 * 提的"写得进、看不见、撤不掉"）：
 *   - **撤销**（上游 v0.8.0 起是 `POST /commerce/capability-grants/:grantId/revoke`；
 *     本层对外仍是 `DELETE`）——迁到 `revoked` 终态，
 *     不删行。此前页面上写着"写入后无法通过接口撤回（TD-010）"，现在能撤了。
 *   - ~~配额消费量 / 重置计数~~——2026-09 随 runos ADR-022 下线：配额与计量归平台，
 *     runos 删了 quota 列与两条路由（TD-025），本页的配额列、用量读取、重置计数一并撤掉。
 *   - **反向索引**（上游 v0.8.0 起是 `GET /commerce/capability-grants?capabilityId=`）——"谁持有这个
 *     能力"，撤销/审计一个能力时问的其实是这个方向。
 *
 * 两条 runos 侧的行为，UI 必须如实呈现，否则运营者会做出错误动作：
 *   1. **撤销不级联到派生行**（`grant.repository.ts` 注释：另一个锚点可能也
 *      required 同一个依赖，级联会撤掉没人要求撤的权益）。所以撤锚点之后，
 *      它带出来的 derived 行仍然在，直到下一次写入触发闭包重编译。
 *   2. **派生行不该单独撤**——闭包编译器下次会把它算回来，撤了等于没撤。这里
 *      直接禁用派生行的撤销菜单项，而不是让人点了才发现无效。 */

import { Suspense, useEffect, useState, type FormEvent, useMemo } from "react";
import { useTranslations } from "next-intl";
import { useTableLabels } from "@/lib/table";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ActionMenu,
  Badge,
  Banner,
  Button,
  Checkbox,
  DataTable,
  DialogForm,
  EmptyState,
  Field,
  FieldGroup,
  FieldLabel,
  FieldTier,
  FilterBar,
  Icon,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  NativeSelect,
  Section,
  StatusBadge,
  ViewHeader,
  ViewLayout,
  useToast,
  TableTitleCell,
  buttonVariants,
} from "@vxture/design-system";
import { useOperatorSession } from "@/features/session/SessionProvider";
import { api, OperaApiError } from "@/lib/api";
import { useConfirmLabels } from "@/lib/destructive";
import { RISK_LEVEL_META } from "@/lib/status";
import { useTableSort, type SortAccessor } from "@/lib/table-sort";
import { FIELD_LABEL_A11Y } from "@/lib/form-labels";

/** 未加载时的稳定空数组：`?? []` 每次渲染都是新数组，会让排序的 useMemo 每次重算。 */
const NO_GRANTS: GrantRecord[] = [];

const MANAGE = "capability:runos.manage";

/** 多选弹窗要的那几个字段。 */
interface CatalogEntry {
  capabilityId: string;
  title: string;
  displayName?: Record<string, string>;
  category?: string;
}

/** runos 服务端钳制的上限。要满，是为了让今天仍是一次请求（目录 886 行）。 */
const CATALOG_MAX_LIMIT = 1000;

/**
 * 把整个目录读完，供弹窗做本地多选与关键词搜索。
 *
 * ## 为什么这里是「读完」而不是「翻页」
 *
 * 这个弹窗要的是**一整套词表**:它按 id / 标题 / 分类 / 每个 locale 的 displayName
 * 四路做本地匹配，还要把已勾选的置顶——「勾完再搜就找不到自己勾过什么」。这些都要求
 * 候选集在本地是全的。
 *
 * 目录列表改成分页之后（vxture-platform#306），**不动它就等于只拿第一页**:弹窗会
 * 少掉大部分能力，而界面上看不出区别——搜不到和不存在一模一样。所以这里明确地读到
 * 底，而不是默默接受一页。
 *
 * 要满 `limit` 是为了让今天仍然只发一次请求（886 < 1000）;超过上限时它自己会继续
 * 往下取，而不是悄悄截断。
 *
 * 循环带闸:游标必须前进，且总页数有上限。一个返回同样游标的服务会让它转下去，而那
 * 表现为整个弹窗一直空着，不是一条错误。
 */
async function loadWholeCatalog(): Promise<CatalogEntry[]> {
  const all: CatalogEntry[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page += 1) {
    const query = new URLSearchParams({ limit: String(CATALOG_MAX_LIMIT) });
    if (cursor) query.set("cursor", cursor);
    const data: { items: CatalogEntry[]; nextCursor: string | null } =
      await api.get(`/api/runos/capabilities?${query.toString()}`);
    all.push(...data.items);
    if (!data.nextCursor || data.nextCursor === cursor) break;
    cursor = data.nextCursor;
  }
  return all;
}

/**
 * **授权主体只有 product 一个**（ADR-010，runos `incr/06`）。
 *
 * 不是"暂时只开放一个"，是 `tenant` / `workspace` / `user` 被**从授权模型里移除
 * 了**：runos 的 `SUBJECT_TYPES` 现在是 `["product"] as const`，送别的值直接
 * `400 invalid_subject_type`。数据库那边 `capability_grant.subject_type` 的 CHECK
 * 也收窄了，老的 tenant/workspace/user 行连同配额计数器一起删掉（`tier` 行是
 * **改名**成 product 而不是删——`subject_ref` 里存的本来就是产品码，是轴标错了，
 * 不是权益错了）。
 */
type SubjectType = "product";
type RiskScope = "read" | "write" | "critical";

/** 形状照 runos `280-management-apis.md` §5b.4 + 实测响应。
 *  `grantType` 与 `anchorCapabilityId` 是**读接口的契约义务**，不是可选装饰：
 *  查询会返回没有人手动创建过的 derived 行（Skill 的 required 依赖自动派生），
 *  把它们和 direct 行混在一起平铺，运营者会看到自己解释不了的授权。 */
interface GrantRecord {
  grantId: string;
  subjectType: string;
  subjectRef: string;
  capabilityId: string;
  grantType: "direct" | "derived";
  anchorCapabilityId: string | null;
  riskScope: string;
  criticalRequiresApproval: boolean;
  state: string;
  createdAt: string;
  compiledAt: string | null;
}

function describeError(error: unknown): { description?: string } {
  return error instanceof OperaApiError && error.message
    ? { description: error.message }
    : {};
}

type LoadState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready" };

/** `useSearchParams` 需要 Suspense 边界。 */
export default function RunosGrantsPage() {
  return (
    <Suspense fallback={null}>
      <RunosGrantsPageContent />
    </Suspense>
  );
}

function RunosGrantsPageContent() {
  const tShared = useTranslations();
  const tableLabels = useTableLabels();
  const withLabels = useConfirmLabels();
  const { toast } = useToast();
  const { can } = useOperatorSession();
  const canManage = can(MANAGE);

  const [submitting, setSubmitting] = useState(false);

  /** 平台产品目录——产品码是**已知集合**，让人手打等于制造错字。 */
  const [products, setProducts] = useState<
    { id: string; productCode: string; productName: string }[]
  >([]);
  /** runos 能力目录，供多选弹窗用。 */
  const [catalog, setCatalog] = useState<CatalogEntry[]>([]);

  useEffect(() => {
    void api
      .get<{ id: string; productCode: string; productName: string }[]>(
        "/api/products",
      )
      .then(setProducts)
      .catch(() => setProducts([]));
    void loadWholeCatalog()
      .then(setCatalog)
      .catch(() => setCatalog([]));
  }, []);

  /** 多选授权弹窗。 */
  const [grantPicker, setGrantPicker] = useState<{
    picked: string[];
    riskScope: RiskScope;
    criticalRequiresApproval: boolean;
    keyword: string;
  } | null>(null);
  /** 改条款：一次 PATCH，grantId 保持不变（见 `submitAmend`）。 */
  const [amend, setAmend] = useState<{
    row: GrantRecord;
    riskScope: RiskScope;
  } | null>(null);

  /* 主体只有 product 一档，所以是常量而不是 state——没有可切换的东西。 */
  const lookupSubjectType: SubjectType = "product";
  /* 整页以**选中的产品**为中心：授权的真实动作是「给这个产品配能力」，不是
     「写一条 grant」。产品码因此只在选择器里出现一次，页面其余地方一次都不用再输。 */
  const initialSubjectRef = useSearchParams().get("productCode") ?? "";
  const [selectedProduct, setSelectedProduct] = useState(initialSubjectRef);
  const lookupSubjectRef = selectedProduct;
  const [grants, setGrants] = useState<GrantRecord[] | null>(null);
  const [lookupLoad, setLookupLoad] = useState<LoadState>({ kind: "idle" });

  const router = useRouter();
  /* 「按 Capability 反查」可以从能力注册页深链进来：`?capabilityId=` 直接查。 */
  const initialCapabilityRef = useSearchParams().get("capabilityId") ?? "";
  const [capabilityRef, setCapabilityRef] = useState(initialCapabilityRef);
  /* 产品持有能力表的筛选：关键词 + 三个下拉框（来源 / 风险范围 / 状态）。取值都只有两三个，不需要「更多筛选」气泡。
     这张表是一个产品的全部 grant，一次取回，所以在本地筛。 */
  const [grantKeyword, setGrantKeyword] = useState("");
  const [grantFacetValue, setGrantFacetValue] = useState<
    Readonly<Record<string, readonly string[]>>
  >({});
  const [capGrants, setCapGrants] = useState<GrantRecord[] | null>(null);
  const grantSortAccessors = useMemo<
    Readonly<Record<string, SortAccessor<GrantRecord>>>
  >(
    () => ({
      capability: (r) => r.capabilityId,
      grantType: (r) => r.grantType,
      risk: (r) => r.riskScope,
      state: (r) => r.state,
    }),
    [],
  );
  const grantFacets = useMemo(() => {
    const options = (
      pick: (r: GrantRecord) => string,
      label?: (v: string) => string,
    ) => {
      const counts = new Map<string, number>();
      for (const r of grants ?? [])
        counts.set(pick(r), (counts.get(pick(r)) ?? 0) + 1);
      return [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([value, count]) => ({
          value,
          label: label ? label(value) : value,
          count,
        }));
    };
    return [
      {
        id: "grantType",
        label: "来源",
        options: options(
          (r) => r.grantType,
          (v) => (v === "derived" ? "派生" : "直接授权"),
        ),
      },
      {
        id: "riskScope",
        label: "风险范围",
        options: options((r) => r.riskScope),
      },
      {
        id: "approval",
        label: "critical 需人工确认",
        options: options(
          (r) => (r.criticalRequiresApproval ? "yes" : "no"),
          (v) => (v === "yes" ? "是" : "否"),
        ),
      },
      { id: "state", label: "状态", options: options((r) => r.state) },
    ];
  }, [grants]);
  const filteredGrants = useMemo(() => {
    const kw = grantKeyword.trim().toLowerCase();
    const pass = (id: string, value: string) => {
      const chosen = grantFacetValue[id] ?? [];
      return chosen.length === 0 || chosen.includes(value);
    };
    return (grants ?? NO_GRANTS).filter((r) => {
      if (
        !pass("grantType", r.grantType) ||
        !pass("riskScope", r.riskScope) ||
        !pass("approval", r.criticalRequiresApproval ? "yes" : "no") ||
        !pass("state", r.state)
      )
        return false;
      if (kw === "") return true;
      const meta = catalog.find((c) => c.capabilityId === r.capabilityId);
      return (
        r.capabilityId.toLowerCase().includes(kw) ||
        (meta?.title ?? "").toLowerCase().includes(kw) ||
        Object.values(meta?.displayName ?? {}).some((v) =>
          v.toLowerCase().includes(kw),
        )
      );
    });
  }, [grants, grantKeyword, grantFacetValue, catalog]);
  const grantSort = useTableSort(filteredGrants, grantSortAccessors);
  const holderSortAccessors = useMemo<
    Readonly<Record<string, SortAccessor<GrantRecord>>>
  >(
    () => ({
      subject: (r) => r.subjectRef,
      grantType: (r) => r.grantType,
      risk: (r) => r.riskScope,
    }),
    [],
  );
  const holderSort = useTableSort(capGrants ?? NO_GRANTS, holderSortAccessors);
  const [capLoad, setCapLoad] = useState<LoadState>({ kind: "idle" });

  useEffect(() => {
    if (initialCapabilityRef !== "") void runCapabilityLookup();
    // 只在进页面时按深链查一次；之后由用户点「反查」。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /* 选中产品即查，不需要再点一次「查询」——选择器一动，意图就已经明确了。
     `runLookup` 每次渲染都是新函数，进依赖会无限循环，故只依赖产品码。 */
  useEffect(() => {
    if (selectedProduct === "") {
      setGrants(null);
      setLookupLoad({ kind: "idle" });
      return;
    }
    void runLookup();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProduct]);

  /**
   * 批量授权：**一次提交多个能力**。
   *
   * 一个产品下会有很多授权（347 个能力在册），一条一条发既慢又必然打错——而 runos
   * **不校验 capabilityId 是否存在**（只校验非空字符串），打错一个字符就静默写入一条
   * 指向不存在能力的授权，闭包推导找不到依赖、什么都不做，界面却显示成功。所以这里
   * 只让人从目录里**选**，不给手打的口子。
   *
   * 逐条串行发而不是并发：每条 direct 写入都会触发一次闭包重编译（ADR-005），
   * 并发打过去等于让编译器同时改同一个主体的派生集。
   */
  /** 已持有的能力（direct ∪ derived）——弹窗里置灰，避免发一条空操作。 */
  const heldCapabilityIds = new Set((grants ?? []).map((g) => g.capabilityId));

  /** 弹窗列表：已选置顶，其余按关键词过滤——勾完再搜就找不到自己勾过什么。 */
  function pickerRows(pk: { picked: string[]; keyword: string }) {
    const kw = pk.keyword.trim().toLowerCase();
    const match = catalog.filter(
      (c) =>
        kw === "" ||
        c.capabilityId.toLowerCase().includes(kw) ||
        c.title.toLowerCase().includes(kw) ||
        (c.category ?? "").toLowerCase().includes(kw) ||
        Object.values(c.displayName ?? {}).some((v) =>
          v.toLowerCase().includes(kw),
        ),
    );
    const picked = new Set(pk.picked);
    return [
      ...match.filter((c) => picked.has(c.capabilityId)),
      ...match.filter((c) => !picked.has(c.capabilityId)),
    ];
  }

  async function submitPicker(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!grantPicker || grantPicker.picked.length === 0 || !selectedProduct)
      return;
    const { picked, riskScope, criticalRequiresApproval } = grantPicker;
    setSubmitting(true);
    const failed: string[] = [];
    try {
      for (const capabilityId of picked) {
        try {
          await api.post("/api/runos/grants", {
            subjectType: "product",
            subjectRef: selectedProduct,
            capabilityId,
            riskScope,
            ...(riskScope === "critical" ? { criticalRequiresApproval } : {}),
          });
        } catch {
          failed.push(capabilityId);
        }
      }
      const ok = picked.length - failed.length;
      toast({
        tone: failed.length > 0 ? "warning" : "success",
        title: `${ok} 条已授权给 ${selectedProduct}`,
        ...(failed.length > 0
          ? {
              /* 失败最常见的一种是 409 `GRANT_EXISTS`：这个产品已经持有该能力、但
                 条款不一样。**上游不会用这里的值覆盖它**（product_251 B-2：那样一个
                 200 会看起来像"改成功了"），改条款要走行操作里的「改条款」。 */
              description:
                `${failed.length} 条失败：${failed.join("、")}。` +
                "已持有该能力且条款不同的会被拒（改条款请用行操作「改条款」）。",
            }
          : {
              description:
                "已有 derived 会被升级成 direct；已有 direct 且条款相同的是空操作。",
            }),
      });
      setGrantPicker(null);
      await runLookup();
    } finally {
      setSubmitting(false);
    }
  }

  /**
   * 改条款 —— **一次 PATCH，原子**。
   *
   * 这里以前是「撤销 + 重发」，理由是当时 runos 对已存在的 direct 授权重写是彻底的
   * 空操作。**两条前提都变了**（2026-08-23 读 runos `commerce.controller.ts` /
   * `grant-provisioning.service.ts` 核对）：
   *
   *   1. 有了 `PATCH /commerce/capability-grants/:grantId`（`updateTerms`）——偏序更新，
   *      三个条款字段任意子集，同一个调用里连带重编派生闭包，并发一条
   *      `mgmt.capability_grant.update` 事件。
   *   2. 重发换条款不再是空操作，而是 **409 `GRANT_EXISTS`**，message 里直接指向上面
   *      那条路由。旧路径现在连"能跑通"都不成立。
   *
   * 换掉它还顺手去掉了两个真实代价：撤销与重发之间那一刻**这个产品是没有授权的**
   * （两次写、两个失败点）；以及新行是新的 grantId，同一份授权在审计里被拆成
   * 互不相关的几段。现在 grantId 不变。
   *
   * 非 active 的授权改不动（409 `GRANT_NOT_ACTIVE`）：撤销过的要重新发一条，而不是
   * "改回来"——后者会让一段被撤销的时间从历史里消失。原样透传上游的说法。
   */
  async function submitAmend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!amend) return;
    const { row, riskScope } = amend;
    setSubmitting(true);
    try {
      await api.patch(`/api/runos/grants/${encodeURIComponent(row.grantId)}`, {
        riskScope,
      });
      toast({
        tone: "success",
        title: `${row.capabilityId} 的条款已更新`,
        description: "改的是同一条授权，grantId 不变。",
      });
      setAmend(null);
      await runLookup();
    } catch (error) {
      toast({
        tone: "danger",
        title: "改条款失败，未做任何改动",
        ...describeError(error),
      });
    } finally {
      setSubmitting(false);
    }
  }

  async function runLookup() {
    if (lookupSubjectRef.trim() === "") return;
    setLookupLoad({ kind: "loading" });
    try {
      const data = await api.get<GrantRecord[]>(
        `/api/runos/grants/${lookupSubjectType}/${encodeURIComponent(lookupSubjectRef.trim())}`,
      );
      setGrants(data);
      setLookupLoad({ kind: "ready" });
    } catch (error) {
      setGrants(null);
      setLookupLoad({
        kind: "error",
        message:
          error instanceof OperaApiError ? error.message : "查询权益失败",
      });
    }
  }

  async function runCapabilityLookup() {
    if (capabilityRef.trim() === "") return;
    setCapLoad({ kind: "loading" });
    try {
      const data = await api.get<GrantRecord[]>(
        `/api/runos/grants/by-capability/${encodeURIComponent(capabilityRef.trim())}`,
      );
      setCapGrants(data);
      setCapLoad({ kind: "ready" });
    } catch (error) {
      setCapGrants(null);
      setCapLoad({
        kind: "error",
        message:
          error instanceof OperaApiError ? error.message : "反向查询失败",
      });
    }
  }

  /** 撤销一条能力授权。失败重新抛出，否则确认件会把失败当成成功关掉框。 */
  async function revokeGrant(row: GrantRecord) {
    try {
      await api.delete(`/api/runos/grants/${encodeURIComponent(row.grantId)}`);
      toast({
        tone: "success",
        title: `${row.capabilityId} 的授权已撤销`,
        description:
          "行迁到 revoked 终态，没有删除。这不是急停：调用走快照，撤销后最多还会再放行一轮（一个刷新周期）。由它带出来的派生权益也不会跟着撤——runos 刻意不级联。",
      });
      await runLookup();
    } catch (error) {
      toast({ tone: "danger", title: "撤销失败", ...describeError(error) });
      throw error;
    }
  }

  const derivedCount =
    grants?.filter((g) => g.grantType === "derived").length ?? 0;

  const grantColumns = [
    {
      id: "capability",
      header: "能力",
      sortable: true,
      cell: (r: GrantRecord) => {
        const meta = catalog.find((c) => c.capabilityId === r.capabilityId);
        return (
          <TableTitleCell
            icon="stack"
            title={
              meta?.displayName?.["zh-CN"] || meta?.title || r.capabilityId
            }
            description={<span className="font-mono">{r.capabilityId}</span>}
          />
        );
      },
    },
    {
      id: "grantType",
      header: tShared("columns.source"),
      sortable: true,
      width: "sm" as const,
      cell: (r: GrantRecord) =>
        r.grantType === "derived" ? (
          <div className="flex flex-col items-center gap-2xs">
            <Badge variant="outline">派生 · 只读</Badge>
            <span className="text-body-small text-muted-foreground">
              锚点：
              <span className="font-mono">{r.anchorCapabilityId ?? "—"}</span>
            </span>
          </div>
        ) : (
          <Badge variant="secondary">直接授权</Badge>
        ),
    },
    {
      /* 「critical 需人工确认」原是单独一列，只装一个是 / 否，而它说的就是风险范围那一档
         怎么放行——并进风险列当副行。 */
      id: "risk",
      header: "风险",
      sortable: true,
      width: "sm" as const,
      cell: (r: GrantRecord) => (
        <span className="inline-flex flex-col items-center gap-2xs">
          <StatusBadge tone={RISK_LEVEL_META[r.riskScope]?.tone ?? "neutral"}>
            {r.riskScope}
          </StatusBadge>
          {r.riskScope === "critical" ? (
            <span className="text-body-small text-muted-foreground">
              {r.criticalRequiresApproval ? "需人工确认" : "无需人工确认"}
            </span>
          ) : null}
        </span>
      ),
    },
    {
      id: "state",
      header: tShared("columns.state"),
      sortable: true,
      width: "xs" as const,
      cell: (r: GrantRecord) => (
        <StatusBadge tone={r.state === "active" ? "success" : "neutral"} dot>
          {r.state}
        </StatusBadge>
      ),
    },
  ];

  return (
    <ViewLayout>
      <ViewHeader
        icon="list-checks"
        title="能力授权"
        description="把一个能力授权给一个产品。产品能用，它的租户就能用——租户与工作区不在授权模型里，它们是计量与账单主体。"
      />

      <Banner
        tone="info"
        title="不是两段式，是合并成一次写入"
        description="原设计的独立技术供给目录端点不存在——POST /commerce/capability-grants 一次收齐授权条款（riskScope、critical 是否需人工确认）；配额与计量归平台，不在 runos。RUNOS_ENTITLEMENT_ENFORCED 生产默认关闭，写入这里暂不影响网关实际裁决。"
      />

      {!canManage ? (
        <Banner
          tone="warning"
          title="没有写权限"
          description="缺少 capability:runos.manage，下方表单只能查看，不能提交。"
        />
      ) : null}

      <Section
        title="产品持有的能力"
        icon="eye"
        level={2}
        description="一个产品当前持有的全部 active grant（direct ∪ derived）——卖的是什么就该显示什么（ADR-005）。租户和工作区不在这里：它们不决定授权，产品买了什么它的租户就用什么。"
        action={
          /* **写入已移到「产品管理 · 权益配置」**（2026-08-16，E1）：授权主体是产品
             （ADR-010），而产品能不能跑取决于模型路由与能力授权的**合集**，两者必须
             在同一处配。本页保留的是按产品查看与逐条撤销 / 改配置——以及下面那个
             「按 Capability 反查持有者」，那是下线一个能力前必须看的方向。 */
          <Link
            href={`/product/entitlements${selectedProduct ? `?productCode=${encodeURIComponent(selectedProduct)}` : ""}`}
            className={buttonVariants({ variant: "secondary" })}
          >
            <Icon name="arrow-right" size="sm" aria-hidden="true" />
            去权益配置发授权
          </Link>
        }
      >
        <FilterBar
          /* 选产品是「换一份数据」，不是在同一份里少看几行——放左段切面槽。 */
          scope={
            <NativeSelect
              id="lookup-product"
              wrapperClassName="w-fit"
              aria-label={tShared("columns.product")}
              value={selectedProduct}
              onChange={(e) => setSelectedProduct(e.target.value)}
            >
              <option value="">选择产品…</option>
              {products.map((p) => (
                <option key={p.id} value={p.productCode}>
                  {p.productName}（{p.productCode}）
                </option>
              ))}
            </NativeSelect>
          }
          {...(grants
            ? {
                count:
                  filteredGrants.length === grants.length
                    ? grants.length
                    : `${filteredGrants.length} / ${grants.length}`,
              }
            : {})}
          search={
            <InputGroup className="min-w-media-2xl grow basis-0 max-w-panel-sm">
              <InputGroupAddon>
                <Icon name="search" size="sm" aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                placeholder="搜索能力名 / ID…"
                aria-label="搜索这个产品持有的能力"
                value={grantKeyword}
                onChange={(e) => setGrantKeyword(e.target.value)}
              />
            </InputGroup>
          }
          resetLabel={tShared("filters.reset")}
          onReset={() => {
            setGrantKeyword("");
            setGrantFacetValue({});
          }}
        >
          {grantFacets
            .filter((f) => f.id !== "approval")
            .map((facet) => (
              <NativeSelect
                key={facet.id}
                wrapperClassName="w-fit"
                aria-label={`${facet.label}筛选`}
                disabled={!grants}
                value={grantFacetValue[facet.id]?.[0] ?? "all"}
                onChange={(e) => {
                  const v = e.target.value;
                  setGrantFacetValue({
                    ...grantFacetValue,
                    [facet.id]: v === "all" ? [] : [v],
                  });
                }}
              >
                <option value="all">全部{facet.label}</option>
                {facet.options.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}（{o.count}）
                  </option>
                ))}
              </NativeSelect>
            ))}
        </FilterBar>

        {derivedCount > 0 ? (
          <Banner
            className="mt-md"
            tone="info"
            title={`其中 ${derivedCount} 条是自动派生的，不是有人手动授权的`}
            description="派生权益来自 ADR-005 的闭包编译：授权一个声明了 required 依赖的 Skill 时，依赖链会自动展开成 derived 行，锚点列显示它由哪个能力带出来。这类行不应被当作独立的授权决策来读，也不能单独撤销——闭包编译器下次会把它算回来，要撤得撤锚点。"
          />
        ) : null}

        {lookupLoad.kind === "idle" ? null : (
          <div className="mt-md">
            <DataTable
              labels={tableLabels}
              columns={grantColumns}
              rows={grantSort.rows}
              {...(grantSort.sort ? { sort: grantSort.sort } : {})}
              onSortChange={grantSort.onSortChange}
              rowKey={(r) => r.grantId}
              indexStart={1}
              rowActions={(r: GrantRecord) => (
                <ActionMenu
                  label={`${r.capabilityId} 操作`}
                  disabled={submitting}
                  items={
                    canManage
                      ? [
                          {
                            id: "view-capability",
                            label: "查看能力",
                            icon: "stack" as const,
                            onSelect: () =>
                              router.push(
                                `/capability/registry?capabilityId=${encodeURIComponent(r.capabilityId)}`,
                              ),
                          },
                          {
                            id: "view-usage",
                            label: "查看用量",
                            icon: "gauge" as const,
                            onSelect: () =>
                              router.push(
                                `/capability/metering?capabilityId=${encodeURIComponent(r.capabilityId)}`,
                              ),
                          },
                          {
                            /* 改条款走 PATCH（一次写、grantId 不变）。
                               派生行没有这个动作：它的配置跟着锚点走。非 active 的
                               也不给——上游会 409，那是对的，但没必要让人先点进去。 */
                            id: "amend",
                            label: "改条款",
                            icon: "edit" as const,
                            disabled:
                              r.grantType === "derived" || r.state !== "active",
                            onSelect: () =>
                              setAmend({
                                row: r,
                                riskScope: (r.riskScope as RiskScope) ?? "read",
                              }),
                          },
                          {
                            id: "revoke",
                            label:
                              r.grantType === "derived"
                                ? "撤销（派生行不可单独撤）"
                                : "撤销授权",
                            icon: "prohibit",
                            danger: true,
                            separatorBefore: true,
                            disabled:
                              r.grantType === "derived" || r.state !== "active",
                            confirm: withLabels({
                              verb: "撤销",
                              target: `${r.capabilityId} 的授权`,
                              consequence:
                                "行迁到 revoked 终态，不删除——「谁曾经持有、什么时候被收回」要留得住。这不是急停：调用走快照，撤销后最多还会再放行一轮。由它带出来的派生权益也不会跟着撤，runos 刻意不级联。",
                              /* 两条判据此前只体现在 `disabled` 上——点不开，但说不出
                                 为什么。接成 `met` 之后框里能看见是哪一条挡的。 */
                              preconditions: [
                                {
                                  label: "不是派生行（派生行不可单独撤）",
                                  met: r.grantType !== "derived",
                                },
                                {
                                  label: "这条授权仍在生效",
                                  met: r.state === "active",
                                },
                              ],
                              onConfirm: () => revokeGrant(r),
                            }),
                          },
                        ]
                      : [
                          {
                            id: "view-capability",
                            label: "查看能力",
                            icon: "stack" as const,
                            onSelect: () =>
                              router.push(
                                `/capability/registry?capabilityId=${encodeURIComponent(r.capabilityId)}`,
                              ),
                          },
                          {
                            id: "view-usage",
                            label: "查看用量",
                            icon: "gauge" as const,
                            onSelect: () =>
                              router.push(
                                `/capability/metering?capabilityId=${encodeURIComponent(r.capabilityId)}`,
                              ),
                          },
                        ]
                  }
                />
              )}
              empty={
                lookupLoad.kind === "loading" ? (
                  <EmptyState title="查询中…" description="正在读取权益。" />
                ) : lookupLoad.kind === "error" ? (
                  <EmptyState
                    title="查询失败"
                    description={lookupLoad.message}
                  />
                ) : (
                  <EmptyState
                    title="没有权益"
                    description="这个 subject 目前没有任何 active grant。"
                  />
                )
              }
            />
          </div>
        )}
      </Section>

      <Section
        title="按 Capability 反查持有者"
        icon="users"
        level={2}
        description="「谁持有这个能力」——下线一个能力、或审计一次授权面时问的是这个方向，按 subject 逐个翻查不出来。只返回 active 行。"
      >
        <div className="flex flex-wrap items-end gap-sm">
          <Field className="w-fit grow">
            <FieldLabel htmlFor="lookup-capability">Capability ID</FieldLabel>
            <Input
              id="lookup-capability"
              value={capabilityRef}
              onChange={(e) => setCapabilityRef(e.target.value)}
              placeholder="runos.code-sandbox"
              className="font-mono"
            />
          </Field>
          <Button
            variant="outline"
            type="button"
            disabled={capabilityRef.trim() === ""}
            onClick={() => void runCapabilityLookup()}
          >
            反查
          </Button>
        </div>

        {capLoad.kind === "idle" ? null : (
          <div className="mt-md">
            <DataTable
              labels={tableLabels}
              columns={[
                {
                  id: "subject",
                  header: "Subject",
                  sortable: true,
                  cell: (r: GrantRecord) => (
                    <TableTitleCell
                      icon="users"
                      title={<span className="font-mono">{r.subjectRef}</span>}
                      description={r.subjectType}
                    />
                  ),
                },
                {
                  id: "grantType",
                  header: tShared("columns.source"),
                  sortable: true,
                  width: "sm",
                  cell: (r: GrantRecord) =>
                    r.grantType === "derived" ? (
                      <div className="flex flex-col items-center gap-2xs">
                        <Badge variant="outline">派生</Badge>
                        <span className="text-body-small text-muted-foreground">
                          锚点：
                          <span className="font-mono">
                            {r.anchorCapabilityId ?? "—"}
                          </span>
                        </span>
                      </div>
                    ) : (
                      <Badge variant="secondary">直接授权</Badge>
                    ),
                },
                {
                  id: "risk",
                  header: "风险",
                  sortable: true,
                  width: "xs",
                  cell: (r: GrantRecord) => (
                    <StatusBadge
                      tone={RISK_LEVEL_META[r.riskScope]?.tone ?? "neutral"}
                    >
                      {r.riskScope}
                    </StatusBadge>
                  ),
                },
              ]}
              rows={holderSort.rows}
              {...(holderSort.sort ? { sort: holderSort.sort } : {})}
              onSortChange={holderSort.onSortChange}
              rowKey={(r) => r.grantId}
              indexStart={1}
              empty={
                capLoad.kind === "loading" ? (
                  <EmptyState title="查询中…" description="正在反查持有者。" />
                ) : capLoad.kind === "error" ? (
                  <EmptyState title="反查失败" description={capLoad.message} />
                ) : (
                  <EmptyState
                    title="没有人持有"
                    description="这个能力目前没有任何 active grant——下线它不会影响现有租户。"
                  />
                )
              }
            />
          </div>
        )}
      </Section>

      {/* ── 授权能力：从目录多选，不给手打的口子 ──────────────────────────── */}
      <DialogForm
        open={grantPicker !== null}
        onOpenChange={(open) => {
          if (!open) setGrantPicker(null);
        }}
        size="lg"
        title={`授权能力 · ${selectedProduct}`}
        description="一次可选多个。runos 不校验 capabilityId 是否存在——手打错一个字符会静默写入一条永远不生效的授权，所以这里只让选。"
        submitLabel={
          grantPicker ? `授权 ${grantPicker.picked.length} 个` : "授权"
        }
        submitting={submitting}
        submitDisabled={!grantPicker || grantPicker.picked.length === 0}
        onSubmit={submitPicker}
        cancelLabel={tShared("actions.cancel")}
      >
        {grantPicker ? (
          <>
            <FieldTier
              tier="identity"
              title="选能力"
              hint={`目录共 ${catalog.length} 个，已选 ${grantPicker.picked.length} 个。`}
            >
              <InputGroup>
                <InputGroupAddon>
                  <Icon name="search" size="sm" aria-hidden="true" />
                </InputGroupAddon>
                <InputGroupInput
                  placeholder="搜索能力名 / ID / 分类…"
                  aria-label="搜索能力"
                  value={grantPicker.keyword}
                  onChange={(e) =>
                    setGrantPicker({ ...grantPicker, keyword: e.target.value })
                  }
                />
              </InputGroup>
              {/* 固定高度的选择区：目录有几百条，让它撑开对话框等于把提交按钮推到
                  屏幕外。 */}
              <div className="flex flex-col gap-2xs rounded-md border border-border p-xs">
                {pickerRows(grantPicker).length === 0 ? (
                  <p className="p-sm text-body-small text-muted-foreground">
                    没有匹配的能力。
                  </p>
                ) : (
                  pickerRows(grantPicker).map((c) => {
                    const on = grantPicker.picked.includes(c.capabilityId);
                    const held = heldCapabilityIds.has(c.capabilityId);
                    return (
                      <label
                        key={c.capabilityId}
                        className="flex cursor-pointer items-center gap-sm rounded-sm px-xs py-2xs hover:bg-accent"
                      >
                        <Checkbox
                          checked={on}
                          disabled={held}
                          onCheckedChange={() =>
                            setGrantPicker({
                              ...grantPicker,
                              picked: on
                                ? grantPicker.picked.filter(
                                    (x) => x !== c.capabilityId,
                                  )
                                : [...grantPicker.picked, c.capabilityId],
                            })
                          }
                        />
                        <span className="flex min-w-0 flex-col">
                          <span className="text-body-small text-foreground">
                            {c.displayName?.["zh-CN"] || c.title}
                          </span>
                          <span className="truncate font-mono text-code text-muted-foreground">
                            {c.capabilityId}
                          </span>
                        </span>
                        {held ? (
                          /* 已持有的置灰而不隐藏：看得见「这个已经有了」，比它凭空
                             不在列表里更好解释。 */
                          <Badge variant="outline" className="ml-auto">
                            已持有
                          </Badge>
                        ) : c.category ? (
                          <Badge variant="secondary" className="ml-auto">
                            {c.category}
                          </Badge>
                        ) : null}
                      </label>
                    );
                  })
                )}
              </div>
            </FieldTier>

            <FieldTier
              tier="details"
              title="这一批的授权配置"
              hint="选中的能力共用同一套。要给某一条不同的配置，单独再发一次。"
            >
              <Field>
                <FieldLabel
                  htmlFor="picker-risk"
                  required
                  hint="这条授权的风险上限：能力上某个操作的 riskLevel 高过它，那次调用就 policy_denied。绝大多数是 read，所以默认 read——但不替你默认成 write。"
                  {...FIELD_LABEL_A11Y}
                >
                  Risk Scope
                </FieldLabel>
                <NativeSelect
                  id="picker-risk"
                  value={grantPicker.riskScope}
                  onChange={(e) =>
                    setGrantPicker({
                      ...grantPicker,
                      riskScope: e.target.value as RiskScope,
                    })
                  }
                >
                  <option value="read">read</option>
                  <option value="write">write</option>
                  <option value="critical">critical</option>
                </NativeSelect>
              </Field>
            </FieldTier>
          </>
        ) : null}
      </DialogForm>

      {/* ── 改条款：一次 PATCH，授权本体不动 ─────────────────────────────── */}
      <DialogForm
        open={amend !== null}
        onOpenChange={(open) => {
          if (!open) setAmend(null);
        }}
        size="sm"
        title={amend ? `改条款 · ${amend.row.capabilityId}` : ""}
        description="改的是同一条授权：grantId 不变，派生闭包由 runos 在同一个调用里重编。撤销是另一个动作，不在这里发生。"
        submitLabel={tShared("common.save")}
        submitting={submitting}
        onSubmit={submitAmend}
        cancelLabel={tShared("actions.cancel")}
      >
        {amend ? (
          <FieldGroup>
            <Field>
              <FieldLabel
                htmlFor="amend-risk"
                required
                hint="收窄它会同时收窄由它派生出去的那些权益——runos 在同一次调用里重编闭包。"
                {...FIELD_LABEL_A11Y}
              >
                Risk Scope
              </FieldLabel>
              <NativeSelect
                id="amend-risk"
                value={amend.riskScope}
                onChange={(e) =>
                  setAmend({
                    ...amend,
                    riskScope: e.target.value as RiskScope,
                  })
                }
              >
                <option value="read">read</option>
                <option value="write">write</option>
                <option value="critical">critical</option>
              </NativeSelect>
            </Field>
          </FieldGroup>
        ) : null}
      </DialogForm>
    </ViewLayout>
  );
}
