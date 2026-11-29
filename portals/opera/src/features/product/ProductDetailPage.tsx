"use client";

/**
 * Product management and integration views with separate field ownership.
 * @package @vxture/opera
 * @layer Presentation
 * @category Features - Product
 * @author AI-Generated
 * @date 2026-11-29
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import {
  ActionMenu,
  Banner,
  Badge,
  Button,
  DetailList,
  DetailRow,
  DialogForm,
  EmptyState,
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FileTrigger,
  Icon,
  Input,
  NativeSelect,
  Section,
  SectionHeader,
  Separator,
  StatusBadge,
  Textarea,
  ViewHeader,
  ViewLayout,
  useToast,
  type StatusBadgeTone,
} from "@vxture/design-system";
import {
  PRODUCT_SURFACE_DEFS,
  PRODUCT_TYPE_DEFS,
  productSurfaceLabel,
  productTypeLabel,
  type ProductSurface,
} from "@vxture/core-utils";
import {
  formatDateTime,
  type ProductIntegrationMode,
} from "@vxture-platform/shared";
import { impliedLayerForType, layerOptions, layerPayload } from "./layer-field";
import { api, OperaApiError } from "@/lib/api";
import { useOperatorSession } from "@/features/session/SessionProvider";
import { isStepUpCancelled, useStepUp } from "@/features/stepup/StepUpProvider";
import { LockedInput } from "@/components/form/LockedInput";
import { FIELD_LABEL_A11Y } from "@/lib/form-labels";
import { actionsFor, gatesLaunch, type ProductAction } from "./lifecycle";
import {
  CopyableInput,
  FieldGrid,
  FormField,
  HelpHint,
  SectionBody,
  ToggleRow,
} from "./DetailForm";
import { HealthDrawer } from "./HealthDrawer";
import { LaunchDrawer, type ChecklistEntry } from "./LaunchDrawer";
import { LoginClientsSection, clientFieldId } from "./LoginClientsSection";
import {
  ProductOperationsDrawer,
  ProductOperationsSummary,
} from "./ProductOperationsSection";
import { ProductMetricsSection } from "./ProductMetricsSection";
import { SecretsDrawer } from "./SecretsDrawer";
import { buildOperationsConfig } from "./operations-config";
import {
  clientInputFrom,
  draftFromClient,
  type ClientDraft,
  type ClientRecord,
  type ClientState,
  type WebhookRecord,
} from "./onboarding-model";

const MANAGE = "integration:product.manage";
/** 升级维护的能力码，与 BFF 的能力门同名（`ops:maintenance.manage`，与运维 → 维护窗口页同一把）。 */
const MAINTAIN = "ops:maintenance.manage";

/** 与 BFF、库上的 CHECK 同一套。不收 SVG——它可以带脚本。 */
const ICON_ACCEPT = ["image/png", "image/webp", "image/jpeg"];
const ICON_MAX_BYTES = 262144;

/** 边缘与回调里固定的回调路径（通则 §C3 下发：所有产品同一个，变的只有域名）。 */
const WEBHOOK_PATH = "/api/webhooks/vxture";

type ProductState = "draft" | "active" | "inactive" | "deprecated";

const STATE_TONE: Record<ProductState, StatusBadgeTone> = {
  draft: "neutral",
  active: "success",
  inactive: "warning",
  deprecated: "danger",
};
const STATE_LABEL: Record<ProductState, string> = {
  draft: "草稿",
  active: "已上线",
  inactive: "已停用",
  deprecated: "已退役",
};

interface ProductRecord {
  id: string;
  productCode: string;
  categoryId: number | null;
  standaloneSubscribable: boolean;
  productType: string;
  productName: string;
  productNick: string | null;
  description: string | null;
  state: ProductState;
  isCustomerVisible: boolean;
  isWorkforceVisible: boolean;
  origin: string;
  originProvider: string | null;
  /**
   * 接入方式 platform_managed / login_only。admin 的接入态在「没登记回调」时说
   * 「待配置」还是「无需接入」由它决定——那两句相反的话此前都由同一个缺席去推。
   */
  integrationMode: ProductIntegrationMode;
  /** 承诺等级 preview / beta / stable / sunset。只读：写在 admin。接入检查抽屉据它判环节④完成没有。 */
  releaseStage: string;
  /** 分层 L1/L2/L3；null = 未分类。形状与 opera-bff 的 `ProductRecord` 一致。 */
  layer: string | null;
  /**
   * 带理由跳过上线闸门的痕迹（owner 2026-09-17：“先上线再联调”）。
   * 两者都为空 = 正常上线。形状与 opera-bff 的 `ProductRecord` 一致——
   * 两边不互相引类型，靠单测钉住。
   */
  launchOverrideAt: string | null;
  launchOverridePending: string[] | null;
  surfaces: string[];
  iconUrl: string | null;
  /** 平台托管图标的版本号(内容哈希)。null = 没传过。 */
  iconVersion: string | null;
  createdAt: string;
  updatedAt: string;
  /**
   * 升级维护中（owner 2026-09-28）。null = 不在维护中。形状与 opera-bff 的
   * `ProductMaintenanceState` 一致。`windowId` 只供调用「结束维护」，**不渲染**。
   */
  maintenance: { windowId: string; title: string; until: string } | null;
}

interface CategoryLite {
  id: number;
  name: string;
}

/** 合并保存的回包（opera-bff `OnboardingResult`）。 */
interface OnboardingResult {
  product: ProductRecord & { pinnedEdgeDomain?: string };
  clients: ClientRecord[];
  /** 本次新签发的 client_secret，只此一次。 */
  issuedSecrets: { clientId: string; clientSecret: string }[];
}

type LoadState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "missing" }
  | { kind: "ready" };

function reason(error: unknown, fallback: string): string {
  return error instanceof OperaApiError && error.message
    ? error.message
    : fallback;
}

/** `datetime-local` 要的是本地时间字面量，不是 ISO——直接塞 ISO 会差一个时区。 */
function toLocalInputValue(date: Date): string {
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

/** 升级维护对话框的表单。`endAt` 是 datetime-local 字面量。 */
interface MaintenanceForm {
  endAt: string;
  description: string;
}

/** 预计结束默认两小时后：一次升级维护的常见长度，改一下就是了。 */
function defaultMaintenanceForm(): MaintenanceForm {
  return {
    endAt: toLocalInputValue(new Date(Date.now() + 2 * 60 * 60 * 1000)),
    description: "",
  };
}

interface ProductDraft {
  /** 新建时直接填；草稿态可改（owner 2026-09-11），启用后由 BFF 锁死。 */
  productCode: string;
  categoryId: string;
  standaloneSubscribable: boolean;
  productName: string;
  productNick: string;
  description: string;
  productType: string;
  /** 分层；空串 = 库里还没分层（新建时必填；改时空串缺席不送，见 layer-field.ts）。 */
  layer: string;
  integrationMode: ProductIntegrationMode;
  origin: string;
  originProvider: string;
  /* `isCustomerVisible` 不在草稿里：上站可见性归 admin 的产品目录（owner 2026-10-04），
     这一页只显示，不送——送了 BFF 按字段 400。 */
  isWorkforceVisible: boolean;
  surfaces: ProductSurface[];
  iconUrl: string;
}

/** 新产品的起点。端默认只勾网页端——那是所有产品都成立的那一个，其余按需加。 */
const EMPTY_DRAFT: ProductDraft = {
  productCode: "",
  categoryId: "",
  standaloneSubscribable: true,
  productName: "",
  productNick: "",
  description: "",
  productType: "",
  layer: "",
  /* 新产品默认「完整接入」：绝大多数产品要收平台下发，而把默认设成 login_only
     会让一个真的缺接入的产品一开始就被说成「无需接入」，从此没人管它。 */
  integrationMode: "platform_managed",
  origin: "self",
  originProvider: "",
  isWorkforceVisible: true,
  surfaces: ["web"] as ProductSurface[],
  iconUrl: "",
};

function draftFromProduct(p: ProductRecord): ProductDraft {
  return {
    productCode: p.productCode,
    categoryId: p.categoryId == null ? "" : String(p.categoryId),
    standaloneSubscribable: p.standaloneSubscribable,
    productName: p.productName,
    productNick: p.productNick ?? "",
    description: p.description ?? "",
    productType: p.productType,
    layer: p.layer ?? "",
    integrationMode: p.integrationMode ?? "platform_managed",
    origin: p.origin,
    originProvider: p.originProvider ?? "",
    isWorkforceVisible: p.isWorkforceVisible,
    surfaces: (p.surfaces ?? []) as ProductSurface[],
    iconUrl: p.iconUrl ?? "",
  };
}

/** 边缘与回调里**不是密钥**的那四项。签名密钥在「密钥管理」面板。 */
interface EdgeDraft {
  edgeDomain: string;
  edgeUpstream: string;
  webhookUrl: string;
  homeUrl: string;
}

/** 字段级错误：键是 BFF 回的 `field`，值是它给的消息。 */
type FieldErrors = Record<string, string>;

/**
 * BFF 的 `field` → 界面上的标签与输入框 id。
 *
 * owner 2026-09-11:「保存失败，提示字段标红了，但是没看到，直接提示哪个字段。」
 * 所以两件一起做：**toast 直接点名**，并把那个框**滚到视野中央并聚焦**。
 * 客户端字段按 `clients[i].field` 另算（见 `fieldMeta`）。
 */
const FIELD_META: Record<string, { label: string; inputId: string }> = {
  productCode: { label: "产品代码", inputId: "pd-code" },
  categoryId: { label: "产品分类", inputId: "pd-category" },
  productName: { label: "产品名称", inputId: "pd-name" },
  productType: { label: "产品类型", inputId: "pd-type" },
  layer: { label: "产品分层", inputId: "pd-layer" },
  originProvider: { label: "供应方", inputId: "pd-provider" },
  productNick: { label: "英文名称", inputId: "pd-nick" },
  description: { label: "产品介绍", inputId: "pd-desc" },
  iconUrl: { label: "产品图标", inputId: "pd-icon" },
  edgeDomain: { label: "边缘域名", inputId: "pd-domain" },
  edgeUpstream: { label: "边缘上游", inputId: "pd-upstream" },
  webhookUrl: { label: "回调地址", inputId: "pd-callback" },
  homeUrl: { label: "产品主页", inputId: "pd-home" },
};

const CLIENT_FIELD_LABEL: Record<string, string> = {
  clientId: "client_id",
  releaseChannel: "渠道",
  tokenEndpointAuthMethod: "认证方式",
  redirectUris: "登录回调地址",
  postLogoutRedirectUris: "登出回跳地址",
  displayName: "展示名",
  logoUrl: "Logo 地址",
  allowedScopes: "Scopes",
  pkceRequired: "PKCE",
};

export function ProductDetailPage({
  productCode,
  surface = "management",
}: {
  /** null = 新建（`/product/catalog/new`）。 */
  productCode: string | null;
  surface?: "management" | "integration";
}) {
  const isCreate = productCode === null;
  const tShared = useTranslations();
  const t = useTranslations("productWorkspace");
  const integration = surface === "integration";
  const [editing, setEditing] = useState(isCreate);
  const [personnelOpen, setPersonnelOpen] = useState(false);
  const [personnelRevision, setPersonnelRevision] = useState(0);
  const locale = useLocale();
  /* 查表函数收 "zh" | "en"，next-intl 给的是 zh-CN / en-US。 */
  const typeLocale = locale.startsWith("en") ? "en" : "zh";
  const { toast } = useToast();
  const { can } = useOperatorSession();
  const hasManagePermission = can(MANAGE);
  const canManage = hasManagePermission && editing;
  const canMaintain = can(MAINTAIN);
  const { runWithStepUp } = useStepUp();
  const router = useRouter();
  const panel = useSearchParams().get("panel");
  /** `?panel=` 与 `#section-` 只在首次读完时处理一次，保存后重读不再弹。 */
  const arrivalHandled = useRef(false);

  const [product, setProduct] = useState<ProductRecord | null>(null);
  const [webhook, setWebhook] = useState<WebhookRecord | null>(null);
  const [clients, setClients] = useState<ClientRecord[]>([]);
  const [checklist, setChecklist] = useState<ChecklistEntry[]>([]);
  const [categories, setCategories] = useState<CategoryLite[]>([]);
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });

  const [draft, setDraft] = useState<ProductDraft | null>(null);
  const [edgeDraft, setEdgeDraft] = useState<EdgeDraft | null>(null);
  const [clientDrafts, setClientDrafts] = useState<ClientDraft[]>([]);
  /** 待确认的新产品码。非 null 时弹危险确认。 */
  const [pendingCode, setPendingCode] = useState<string | null>(null);
  /** 产品码那一栏解锁了没。放弃 / 重载会回到锁着的默认态。 */
  const [codeUnlocked, setCodeUnlocked] = useState(false);
  /**
   * 产品码能不能改：新建时直接填；草稿态可改，启用之后锁定（owner 2026-09-11）。
   * 界面这道只是不给改的入口，**判据在 BFF**——它锁行再判状态。
   */
  const codeEditable =
    !integration && canManage && (isCreate || product?.state === "draft");
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});

  /** 一次性交接清单。`next` 非空 = 关掉之后去那个地址（新建完、或改了产品码）。 */
  const [handover, setHandover] = useState<{
    lines: string[];
    next: string | null;
  } | null>(null);
  const [advisory, setAdvisory] = useState<ProductAction | null>(null);
  const [applying, setApplying] = useState(false);
  const [checkOpen, setCheckOpen] = useState(false);
  /* 两屏两个问题：接入检查答「还差哪几件才能上线 / 转正式版」、运行健康答
     「最近还正常吗」。混在一屏时，没有客户的新产品会看到一排红色的「未通过」——
     而那些红的其实只是「还没有人用过」。（曾有第三屏「接入认证」：在沙箱里造一条
     订阅把链路跑一遍。2026-09-27 退役——测试租户的真实订阅就是认证，见 LaunchDrawer
     的「转正式版前」一组。） */
  const [healthOpen, setHealthOpen] = useState(false);
  const [secretsOpen, setSecretsOpen] = useState(false);
  const [busyClientId, setBusyClientId] = useState<string | null>(null);
  const [uploadingIcon, setUploadingIcon] = useState(false);
  /* 升级维护：开始（表单）与结束（确认）各一个对话框，同一个 busy。 */
  const [maintenanceForm, setMaintenanceForm] =
    useState<MaintenanceForm | null>(null);
  const [endMaintenanceOpen, setEndMaintenanceOpen] = useState(false);
  const [maintenanceBusy, setMaintenanceBusy] = useState(false);

  const reload = useCallback(async () => {
    setLoad({ kind: "loading" });
    setErrors({});
    /* 重新锁上。`reload` 是「放弃」「保存成功后」「首次加载」共同的入口。 */
    setCodeUnlocked(false);
    try {
      if (productCode === null) {
        const cats = await api
          .get<CategoryLite[]>("/api/products/categories")
          .catch(() => [] as CategoryLite[]);
        setCategories(cats);
        setProduct(null);
        setWebhook(null);
        setClients([]);
        setChecklist([]);
        setDraft(EMPTY_DRAFT);
        setEdgeDraft({
          edgeDomain: "",
          edgeUpstream: "",
          webhookUrl: "",
          homeUrl: "",
        });
        setClientDrafts([]);
        setLoad({ kind: "ready" });
        return;
      }
      const p = await api.get<ProductRecord | null>(
        `/api/products/${encodeURIComponent(productCode)}`,
      );
      if (!p) {
        setLoad({ kind: "missing" });
        return;
      }
      setProduct(p);
      setDraft(draftFromProduct(p));

      /* 附属读并行，且各自失败各自兜：webhook 读不到不该让整页空白。 */
      const [wh, cl, ck, cats] = await Promise.all([
        api
          .get<WebhookRecord | null>(`/api/products/${p.id}/webhook`)
          .catch(() => null),
        api
          .get<ClientRecord[]>(`/api/oidc-clients?productId=${p.id}`)
          .catch(() => [] as ClientRecord[]),
        api
          .get<ChecklistEntry[]>(`/api/products/${p.id}/checklist`)
          .catch(() => [] as ChecklistEntry[]),
        api
          .get<CategoryLite[]>("/api/products/categories")
          .catch(() => [] as CategoryLite[]),
      ]);
      setWebhook(wh);
      setClients(cl);
      setChecklist(ck);
      setCategories(cats);
      setEdgeDraft({
        /* 没登记过就按产品码预填——渲染器本来就会对空值做同一个推导，预填只是把
           这条隐含规则摆到运营者眼前，让异 apex 的产品有地方改。 */
        edgeDomain: wh?.edgeDomain?.trim() || `${p.productCode}.vxture.com`,
        edgeUpstream: wh?.edgeUpstream ?? "",
        webhookUrl: wh?.webhookUrl ?? "",
        homeUrl: wh?.homeUrl ?? "",
      });
      setClientDrafts(cl.map(draftFromClient));
      setLoad({ kind: "ready" });
    } catch (error) {
      setLoad({ kind: "error", message: reason(error, "读取产品失败") });
    }
  }, [productCode]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /* 深链落地：旧「产品上线」页带 `?panel=checks`，接入凭据页带 `#section-login`。
     板块在数据读完之后才渲染，浏览器自己的锚点滚动那一刻找不到它，所以这里补一次。 */
  useEffect(() => {
    if (load.kind !== "ready" || !product || arrivalHandled.current) return;
    const integrationHash = [
      "#section-login",
      "#section-edge",
      "#section-metrics",
    ];
    if (
      !integration &&
      (["checks", "secrets"].includes(panel ?? "") ||
        integrationHash.includes(window.location.hash))
    ) {
      router.replace(
        `/product/integration/${encodeURIComponent(product.productCode)}${window.location.search}${window.location.hash}`,
      );
      return;
    }
    arrivalHandled.current = true;
    if (panel === "checks") setCheckOpen(true);
    if (panel === "health") setHealthOpen(true);
    if (panel === "secrets") setSecretsOpen(true);
    const hash = window.location.hash;
    if (hash.startsWith("#section-") && integration) {
      if (hasManagePermission) setEditing(true);
      requestAnimationFrame(() =>
        document
          .getElementById(hash.slice(1))
          ?.scrollIntoView({ block: "start", behavior: "smooth" }),
      );
    }
  }, [load.kind, panel, product, integration, router, hasManagePermission]);

  function fieldMeta(
    field: string,
  ): { label: string; inputId: string } | undefined {
    const direct = FIELD_META[field];
    if (direct) return direct;
    const m = /^clients\[(\d+)\]\.(\w+)$/.exec(field);
    if (!m) return undefined;
    const index = Number(m[1]);
    const name = m[2] ?? "";
    const who = clientDrafts[index]?.clientId || `客户端 ${index + 1}`;
    return {
      label: `${who} · ${CLIENT_FIELD_LABEL[name] ?? name}`,
      inputId: clientFieldId(index, name),
    };
  }

  /**
   * 提交闸门。改产品码要先过一道确认——那不是普通字段（owner 2026-09-11：「草稿态有
   * 下游对接了，修改明确提示危险操作，并执行一个关联修改流程完成善后工作」）。
   */
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    const next = draft.productCode.trim();
    if (product && codeEditable && next && next !== product.productCode) {
      setPendingCode(next);
      return;
    }
    void doSave();
  }

  async function doSave() {
    if (!draft || !edgeDraft) return;
    setPendingCode(null);
    setSaving(true);
    setErrors({});
    const fullPayload = {
      product: {
        productCode:
          codeEditable || !product
            ? draft.productCode.trim()
            : product.productCode,
        categoryId: draft.categoryId ? Number(draft.categoryId) : null,
        standaloneSubscribable: draft.standaloneSubscribable,
        productName: draft.productName.trim(),
        productNick: draft.productNick.trim() || null,
        description: draft.description.trim() || null,
        productType: draft.productType,
        /* 空分层不送（缺席即不改），不送 null：登记处对空值按字段 400。 */
        ...layerPayload(draft.layer),
        integrationMode: draft.integrationMode,
        origin: draft.origin,
        originProvider: draft.originProvider.trim() || null,
        isWorkforceVisible: draft.isWorkforceVisible,
        surfaces: draft.surfaces,
        iconUrl: draft.iconUrl.trim() || null,
      },
      edge: {
        edgeDomain: edgeDraft.edgeDomain.trim() || null,
        edgeUpstream: edgeDraft.edgeUpstream.trim() || null,
        webhookUrl: edgeDraft.webhookUrl.trim() || null,
        homeUrl: edgeDraft.homeUrl.trim() || null,
      },
      clients: clientDrafts.map(clientInputFrom),
    };
    const { integrationMode, ...managementFields } = fullPayload.product;
    const payload = integration
      ? {
          product: { integrationMode },
          edge: fullPayload.edge,
          clients: fullPayload.clients,
        }
      : { product: managementFields };
    try {
      /* 触及安全边界时服务端回 403 step_up_required，`runWithStepUp` 跑完仪式后重发
       **同一个请求**——判定在服务端任何写之前，不存在「前半截已写」。 */
      const result = await runWithStepUp(() =>
        product
          ? api.put<OnboardingResult>(
              `/api/products/${product.id}/onboarding`,
              payload,
            )
          : api.post<OnboardingResult>("/api/products/onboarding", payload),
      );
      /* 新建完、或改了产品码：本页地址按旧码寻址，得换到新地址去。 */
      const next =
        !product || result.product.productCode !== product.productCode
          ? `/product/${integration ? "integration" : "catalog"}/${encodeURIComponent(result.product.productCode)}`
          : null;

      if (result.issuedSecrets.length > 0) {
        /* 一次性交接：签发了新客户端才弹。明文关掉就再也拿不到。 */
        setHandover({
          next,
          lines: result.issuedSecrets.flatMap((s, i) => {
            const c = result.clients.find((x) => x.clientId === s.clientId);
            const operationsConfig = c
              ? buildOperationsConfig(
                  result.product.productCode,
                  result.product.id,
                  c,
                  s.clientSecret,
                )
              : null;
            return [
              ...(i > 0 ? [""] : []),
              ...(operationsConfig ?? [
                `client_id：${s.clientId}`,
                `client_secret：${s.clientSecret}`,
              ]),
              ...(c
                ? [
                    `${operationsConfig ? "# " : ""}登录回调地址：${c.redirectUris.join("、")}`,
                  ]
                : []),
              ...(operationsConfig
                ? [`# ${t("operationsDeploymentHint")}`]
                : []),
            ];
          }),
        });
        return;
      }
      toast({
        tone: "success",
        title: product
          ? "已保存"
          : `${result.product.productCode} 已登记（草稿）`,
        ...(result.product.pinnedEdgeDomain
          ? {
              description: `产品码已改，边缘域名钉在 ${result.product.pinnedEdgeDomain}，路由不变。`,
            }
          : {}),
      });
      if (next) {
        router.replace(next);
        return;
      }
      setEditing(false);
      await reload();
    } catch (error) {
      /* 取消仪式不是失败——弹一句「保存失败」会让人以为点错了什么。 */
      if (isStepUpCancelled(error)) return;
      const field = error instanceof OperaApiError ? error.field : undefined;
      const message = reason(error, "保存失败");
      if (field) {
        setErrors({ [field]: message });
        const meta = fieldMeta(field);
        toast({
          tone: "danger",
          /* 点名。「保存失败」谁都知道，要答的是「哪一个」。 */
          title: meta ? `${meta.label}：请修正` : "保存失败",
          description: message,
        });
        /* 下一帧再找：setErrors 刚触发一次渲染，这一拍 DOM 还没更新到红态。 */
        if (meta) {
          requestAnimationFrame(() => {
            const el = document.getElementById(meta.inputId);
            el?.scrollIntoView({ block: "center", behavior: "smooth" });
            el?.focus({ preventScroll: true });
          });
        }
      } else {
        toast({ tone: "danger", title: "保存失败", description: message });
      }
    } finally {
      setSaving(false);
    }
  }

  function closeHandover() {
    const next = handover?.next ?? null;
    setHandover(null);
    if (next) {
      router.replace(next);
    } else {
      void reload();
    }
  }

  /**
   * 上传产品图标。走 base64 JSON，不走 multipart——平台没有文件中间件，而图标是
   * 几十 KB 的小文件。本地先判尺寸与类型，不让人等一次上传再被拒。
   */
  async function uploadIcon(file: File) {
    if (!product) return;
    if (!ICON_ACCEPT.includes(file.type)) {
      toast({
        tone: "danger",
        title: "图片格式不支持",
        description: "只收 PNG / WebP / JPEG。SVG 不收——矢量请先栅格化。",
      });
      return;
    }
    if (file.size > ICON_MAX_BYTES) {
      toast({
        tone: "danger",
        title: "图片太大",
        description: `不能超过 ${Math.floor(ICON_MAX_BYTES / 1024)}KB，当前 ${Math.ceil(file.size / 1024)}KB。`,
      });
      return;
    }
    setUploadingIcon(true);
    try {
      const dataBase64 = await new Promise<string>((resolve, reject) => {
        const fr = new FileReader();
        fr.onerror = () => reject(new Error("读取文件失败"));
        /* readAsDataURL 给的是 `data:image/png;base64,xxx`，只要逗号之后那段。 */
        fr.onload = () => resolve(String(fr.result ?? "").split(",")[1] ?? "");
        fr.readAsDataURL(file);
      });
      await api.put(`/api/products/${product.id}/icon`, {
        mimeType: file.type,
        dataBase64,
      });
      toast({ tone: "success", title: "图标已更新" });
      await reload();
    } catch (error) {
      toast({
        tone: "danger",
        title: "上传失败",
        description: reason(error, "上传失败"),
      });
    } finally {
      setUploadingIcon(false);
    }
  }

  async function removeIcon() {
    if (!product) return;
    setUploadingIcon(true);
    try {
      await api.delete(`/api/products/${product.id}/icon`);
      toast({ tone: "success", title: "图标已移除，回落到产品字母牌" });
      await reload();
    } catch (error) {
      toast({
        tone: "danger",
        title: "移除失败",
        description: reason(error, "移除失败"),
      });
    } finally {
      setUploadingIcon(false);
    }
  }

  /**
   * 启用 / 停用一个客户端。**即时生效、不走「保存设置」**：它是一个开关动作，不是一项配置。
   * 只改本地那一行的状态，不重读——重读会冲掉页面上别的没保存的改动。
   */
  async function toggleClientState(clientId: string, next: ClientState) {
    setBusyClientId(clientId);
    try {
      await api.post(
        `/api/oidc-clients/${encodeURIComponent(clientId)}/${next === "active" ? "activate" : "deactivate"}`,
      );
      setClients((cs) =>
        cs.map((c) => (c.clientId === clientId ? { ...c, state: next } : c)),
      );
      setClientDrafts((ds) =>
        ds.map((d) =>
          d.clientId === clientId && !d.isNew ? { ...d, state: next } : d,
        ),
      );
      toast({
        tone: "success",
        title: `${clientId} 已${next === "active" ? "启用" : "停用"}`,
      });
    } catch (error) {
      toast({
        tone: "danger",
        title: "操作失败",
        description: reason(error, "操作失败"),
      });
    } finally {
      setBusyClientId(null);
    }
  }

  /**
   * 检查项的「去处理」。`#secrets` 打开密钥面板，`#section-*` 滚到本页板块，其它新标签页
   * 打开——都不离开这一页。
   */
  function goto(href: string) {
    if (href === "#secrets") {
      setCheckOpen(false);
      setSecretsOpen(true);
      return;
    }
    if (href.startsWith("#")) {
      setCheckOpen(false);
      if (!integration && product) {
        router.push(
          `/product/integration/${encodeURIComponent(product.productCode)}${href}`,
        );
        return;
      }
      if (hasManagePermission) setEditing(true);
      requestAnimationFrame(() =>
        document
          .getElementById(href.slice(1))
          ?.scrollIntoView({ block: "start", behavior: "smooth" }),
      );
      return;
    }
    window.open(href, "_blank", "noopener,noreferrer");
  }

  async function applyLifecycle(action: ProductAction) {
    if (!product) return;
    setApplying(true);
    try {
      /* 状态迁移（上线 / 停用 / 恢复 / 退役）服务端挂了 step-up，回 403
         后跑完仪式重发同一个请求。确认框另在菜单侧（advisory / destructive）
         ——身份与意图是两道门。 */
      await runWithStepUp(() =>
        api.patch(`/api/products/${product.id}/state`, {
          state: action.to,
        }),
      );
      toast({
        tone: "success",
        title: `${product.productName} · ${action.label}`,
      });
      await reload();
    } catch (error) {
      /* 取消仪式不是失败：什么都没发生，不该弹红。 */
      if (isStepUpCancelled(error)) return;
      /* 判码不判文案。几种拒绝各有各的下一步。 */
      const code = error instanceof OperaApiError ? error.code : undefined;
      if (code === "CATALOG_LAUNCH_CHECKLIST_PENDING") {
        setCheckOpen(true);
        toast({
          tone: "danger",
          title: "接入检查未齐，不能上线",
          description: `${reason(error, "")} 检查面板已经打开。`,
        });
      } else if (code === "PRODUCT_HAS_ACTIVE_GRANTS") {
        toast({
          tone: "danger",
          title: `${product.productName} 未退役：上游还有生效中的授权`,
          description: "先去权益配置把它们撤掉，再回来退役。",
        });
      } else {
        toast({
          tone: "danger",
          title: `${action.label}失败`,
          description: reason(error, "操作失败"),
        });
      }
    } finally {
      setApplying(false);
    }
  }

  /* ── 升级维护（owner 2026-09-28）──
     「现在 opera 只有停用，点击后 website 完全开不到了。暂停和恢复入口没有找到。」
     停用与维护是两根轴：停用把产品从官网拿掉；维护让官网 / console 显示「升级维护中」
     并停止新订阅，已订阅租户由后台作业暂停并顺延。两个动作都是维护窗口的
     create+start / complete，只是站在产品页上做。BFF 不挂 step-up（与维护窗口页
     同档），所以这里不走 runWithStepUp。 */
  const maintenanceEndValid = (() => {
    if (!maintenanceForm) return false;
    const ts = new Date(maintenanceForm.endAt).getTime();
    return !Number.isNaN(ts) && ts > Date.now();
  })();

  async function submitMaintenanceStart(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!product || !maintenanceForm || !maintenanceEndValid) return;
    setMaintenanceBusy(true);
    try {
      await api.post(
        `/api/products/${encodeURIComponent(product.productCode)}/maintenance/start`,
        {
          endAt: new Date(maintenanceForm.endAt).toISOString(),
          description: maintenanceForm.description.trim() || undefined,
        },
      );
      toast({
        tone: "success",
        title: tShared("productMaintenance.start.done", {
          name: product.productName,
        }),
      });
      setMaintenanceForm(null);
      await reload();
    } catch (error) {
      /* 判码不判文案。已在维护中 = 别人刚点过：关掉表单、重读，让页面显示真实状态。 */
      const code = error instanceof OperaApiError ? error.code : undefined;
      if (code === "PRODUCT_ALREADY_UNDER_MAINTENANCE") {
        toast({
          tone: "warning",
          title: tShared("productMaintenance.start.already", {
            name: product.productName,
          }),
        });
        setMaintenanceForm(null);
        await reload();
      } else {
        toast({
          tone: "danger",
          title: tShared("productMaintenance.start.failed"),
          description: reason(error, tShared("common.actionFailed")),
        });
      }
    } finally {
      setMaintenanceBusy(false);
    }
  }

  async function submitMaintenanceEnd() {
    if (!product) return;
    setMaintenanceBusy(true);
    try {
      await api.post(
        `/api/products/${encodeURIComponent(product.productCode)}/maintenance/complete`,
      );
      toast({
        tone: "success",
        title: tShared("productMaintenance.end.done", {
          name: product.productName,
        }),
      });
      setEndMaintenanceOpen(false);
      await reload();
    } catch (error) {
      const code = error instanceof OperaApiError ? error.code : undefined;
      if (code === "PRODUCT_NOT_UNDER_MAINTENANCE") {
        toast({
          tone: "warning",
          title: tShared("productMaintenance.end.notUnder", {
            name: product.productName,
          }),
        });
        setEndMaintenanceOpen(false);
        await reload();
      } else {
        toast({
          tone: "danger",
          title: tShared("productMaintenance.end.failed"),
          description: reason(error, tShared("common.actionFailed")),
        });
      }
    } finally {
      setMaintenanceBusy(false);
    }
  }

  function toggleSurface(value: ProductSurface, on: boolean) {
    if (!draft) return;
    setDraft({
      ...draft,
      surfaces: on
        ? [...draft.surfaces, value]
        : draft.surfaces.filter((s) => s !== value),
    });
  }

  const lifecycleActions = product ? actionsFor(product.state) : [];
  /* 徽标上的「还差几项」只数卡上线的那些（`gate = 'launch'`）——发布门的项
     （`acceptance`）没勾不代表这个产品上不了线，数进去会把人引向错误的下一步。 */
  const pendingRequired = checklist.filter(
    (i) => i.isRequired && gatesLaunch(i) && !i.isSatisfied,
  );
  const derivedDomain = `${draft?.productCode.trim() || product?.productCode || "acme"}.vxture.com`;
  const domainForHints = edgeDraft?.edgeDomain.trim() || derivedDomain;

  /* 授权三处各管一段：权益配置看合集，路由 / 能力各去自己的域页（带上本产品筛选）。 */
  const productJumps = product
    ? [
        {
          id: "entitlements",
          label: "权益配置",
          icon: "ticket" as const,
          onSelect: () =>
            router.push(
              "/product/entitlements?productCode=" +
                encodeURIComponent(product.productCode),
            ),
        },
        {
          id: "model-grants",
          label: "模型授权",
          icon: "plug" as const,
          onSelect: () =>
            router.push(
              "/model/grants?productCode=" +
                encodeURIComponent(product.productCode),
            ),
        },
        {
          id: "capability-grants",
          label: "能力授权",
          icon: "shield" as const,
          onSelect: () =>
            router.push(
              "/capability/grants?productCode=" +
                encodeURIComponent(product.productCode),
            ),
        },
      ]
    : [];

  const header = (
    <ViewHeader
      icon="package"
      title={
        isCreate
          ? t("createProduct")
          : `${integration ? t("integrationTitle") : t("managementTitle")} · ${product?.productName ?? productCode ?? ""}`
      }
      description={
        isCreate ? t("createHint") : (product?.productCode ?? undefined)
      }
      secondary={
        product ? (
          <span className="inline-flex flex-wrap items-center gap-sm">
            <StatusBadge tone={STATE_TONE[product.state]} dot>
              {STATE_LABEL[product.state]}
            </StatusBadge>
            {/* 维护是与生命周期正交的一根轴，所以是第二枚徽标而不是换掉第一枚：
                「已上线 · 升级维护中」两件事都成立。预计恢复读产品行的
                maintenance_until——官网 / console 显示的也是它。 */}
            {product.maintenance ? (
              <>
                <StatusBadge tone="warning" dot>
                  {tShared("productMaintenance.badge")}
                </StatusBadge>
                <span className="text-label-small text-muted-foreground">
                  {tShared("productMaintenance.until", {
                    time: formatDateTime(product.maintenance.until, locale),
                  })}
                </span>
              </>
            ) : null}
          </span>
        ) : undefined
      }
      action={
        <div className="flex items-center gap-sm">
          <Button asChild variant="outline">
            <Link
              href={integration ? "/product/integration" : "/product/catalog"}
            >
              <Icon name="arrow-left" size="xs" aria-hidden="true" />
              {t("backToList")}
            </Link>
          </Button>
          {product ? (
            <Button asChild variant="outline">
              <Link
                href={`/product/${integration ? "catalog" : "integration"}/${encodeURIComponent(product.productCode)}`}
              >
                {integration ? t("viewManagement") : t("viewIntegration")}
              </Link>
            </Button>
          ) : null}
          {hasManagePermission && !editing ? (
            <Button type="button" onClick={() => setEditing(true)}>
              {t("edit")}
            </Button>
          ) : null}
          {/* 常用操作提到头部（owner 2026-09-16「操作区减得太过分」）：页面很长，
              底部那组按钮要滚到底才看得到。底部的保留，两处打开的是同一个抽屉。 */}
          {product && integration ? (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={() => setCheckOpen(true)}
              >
                <Icon name="list-checks" size="xs" aria-hidden="true" />
                接入检查
                {pendingRequired.length > 0 ? (
                  <Badge variant="outline">{pendingRequired.length}</Badge>
                ) : null}
              </Button>
              {/* 运行健康只在已上线之后有意义：没上线的产品没有运行可言。 */}
              {product.state === "active" ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setHealthOpen(true)}
                >
                  <Icon name="gauge" size="xs" aria-hidden="true" />
                  运行健康
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                onClick={() => setSecretsOpen(true)}
              >
                <Icon name="key" size="xs" aria-hidden="true" />
                密钥管理
              </Button>
            </>
          ) : null}
          {product && !integration ? (
            <>
              {/* 升级维护的入口就在这一排（owner 2026-09-28「暂停和恢复入口没有找到」）：
                  维护中 → 主按钮「结束维护」；已上线且不在维护中 → 「开始升级维护」。
                  没上线的产品官网本来就不卖，没有可维护的东西。 */}
              {canMaintain && product.maintenance ? (
                <Button
                  type="button"
                  variant="default"
                  disabled={maintenanceBusy}
                  onClick={() => setEndMaintenanceOpen(true)}
                >
                  <Icon name="play" size="xs" aria-hidden="true" />
                  {tShared("productMaintenance.end.button")}
                </Button>
              ) : canMaintain && product.state === "active" ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={maintenanceBusy}
                  onClick={() => setMaintenanceForm(defaultMaintenanceForm())}
                >
                  <Icon name="settings" size="xs" aria-hidden="true" />
                  {tShared("productMaintenance.start.button")}
                </Button>
              ) : null}
            </>
          ) : null}
          {product && !integration ? (
            <ActionMenu
              label={`${product.productName} 操作`}
              disabled={applying}
              items={[
                ...productJumps,
                ...(hasManagePermission ? lifecycleActions : []).map(
                  (action, index) =>
                    action.id === "launch"
                      ? {
                          /* 上线只有一条路：接入检查抽屉里的「确认上线」，它会先重跑复验。
                         菜单里这一项把抽屉打开，而不是另走一遍没有复验的状态切换。 */
                          id: action.id,
                          separatorBefore: index === 0,
                          label: action.label,
                          icon: action.icon,
                          onSelect: () => setCheckOpen(true),
                        }
                      : action.danger
                        ? {
                            id: action.id,
                            separatorBefore: index === 0,
                            label: action.label,
                            icon: action.icon,
                            danger: true as const,
                            confirm: {
                              verb: action.destructive.verb,
                              target: product.productName,
                              consequence: action.destructive.consequence,
                              onConfirm: () => void applyLifecycle(action),
                            },
                          }
                        : action.advisory
                          ? {
                              id: action.id,
                              separatorBefore: index === 0,
                              label: action.label,
                              icon: action.icon,
                              onSelect: () => setAdvisory(action),
                            }
                          : {
                              id: action.id,
                              separatorBefore: index === 0,
                              label: action.label,
                              icon: action.icon,
                              onSelect: () => void applyLifecycle(action),
                            },
                ),
              ]}
            />
          ) : null}
        </div>
      }
    />
  );

  if (load.kind === "loading") {
    return (
      <ViewLayout>
        {header}
        <EmptyState
          title={tShared("common.loading")}
          description="正在读取。"
        />
      </ViewLayout>
    );
  }
  if (load.kind === "missing" || load.kind === "error") {
    return (
      <ViewLayout>
        {header}
        <EmptyState
          title={load.kind === "missing" ? "产品不存在" : "读取失败"}
          description={
            load.kind === "missing"
              ? `目录里没有产品码「${productCode ?? ""}」。`
              : load.message
          }
          action={
            <Button variant="secondary" onClick={() => void reload()}>
              {tShared("common.retry")}
            </Button>
          }
        />
      </ViewLayout>
    );
  }

  /* 带缺项上线的常驻提示（owner 2026-09-17）。
     判据是两个条件的交集：跳过过（`launchOverrideAt` 非空）**且**当时跳的那几项
     里还有未满足的。只看前者会让提示永不消失（复验通过了还在叫），
     只看后者会把「从来没跳过、只是暂时没勾完」的产品也标成带缺项上线。
     未满足的口径直接用 `pendingRequired`（已按 `gatesLaunch` 过滤），不另算一套。 */
  const overrideStillPending = product?.launchOverrideAt
    ? pendingRequired.filter((i) =>
        (product.launchOverridePending ?? []).includes(i.itemCode),
      )
    : [];

  return (
    <>
      <ViewLayout>
        {header}
        {overrideStillPending.length > 0 ? (
          <Banner
            tone="warning"
            title={`上线时跳过了 ${overrideStillPending.length} 项接入检查，待复验`}
            description={`还没补上的：${overrideStillPending
              .map((i) => i.itemName || i.itemCode)
              .join(
                "、",
              )}。联调完成后回「接入检查」重跑一次，这条提示会自己消失。`}
            action={
              <Button variant="secondary" onClick={() => setCheckOpen(true)}>
                打开接入检查
              </Button>
            }
          />
        ) : null}
        {!editing && product ? (
          <>
            <Section
              title={integration ? t("integrationTitle") : t("basicTitle")}
              level={2}
            >
              <SectionBody>
                <DetailList>
                  <DetailRow label={t("productCode")}>
                    {product.productCode}
                  </DetailRow>
                  <DetailRow label={t("productName")}>
                    {product.productName}
                  </DetailRow>
                  {integration ? (
                    <>
                      <DetailRow label={t("integrationMode")}>
                        {product.integrationMode}
                      </DetailRow>
                      <DetailRow label={t("edgeDomain")}>
                        {webhook?.edgeDomain || derivedDomain}
                      </DetailRow>
                      <DetailRow label={t("upstream")}>
                        {webhook?.edgeUpstream || t("notConfigured")}
                      </DetailRow>
                      <DetailRow label="Webhook">
                        {webhook?.webhookUrl || t("notConfigured")}
                      </DetailRow>
                      <DetailRow label={t("homeUrl")}>
                        {webhook?.homeUrl || t("notConfigured")}
                      </DetailRow>
                    </>
                  ) : (
                    <>
                      <DetailRow label={t("homeUrl")}>
                        {webhook?.homeUrl || t("notConfigured")}
                      </DetailRow>
                      <DetailRow label={t("nickname")}>
                        {product.productNick || "—"}
                      </DetailRow>
                      <DetailRow label={t("layer")}>
                        {product.layer || "—"}
                      </DetailRow>
                      <DetailRow label={t("type")}>
                        {productTypeLabel(product.productType, typeLocale)}
                      </DetailRow>
                      <DetailRow label={t("category")}>
                        {categories.find((c) => c.id === product.categoryId)
                          ?.name || "—"}
                      </DetailRow>
                      <DetailRow label={t("description")}>
                        {product.description || "—"}
                      </DetailRow>
                      <DetailRow label={t("provider")}>
                        {product.originProvider || "—"}
                      </DetailRow>
                      <DetailRow label={t("standalone")}>
                        {product.standaloneSubscribable ? t("yes") : t("no")}
                      </DetailRow>
                      <DetailRow label={t("customerVisible")}>
                        {product.isCustomerVisible ? t("yes") : t("no")}
                      </DetailRow>
                      <DetailRow label={t("origin")}>
                        {product.origin}
                      </DetailRow>
                      <DetailRow label={t("surfaces")}>
                        {product.surfaces.join(" / ") || "—"}
                      </DetailRow>
                      <DetailRow label={t("workforceVisible")}>
                        {product.isWorkforceVisible ? t("yes") : t("no")}
                      </DetailRow>
                    </>
                  )}
                </DetailList>
              </SectionBody>
            </Section>
            {integration ? (
              <Section title={t("loginTitle")} level={2}>
                <SectionBody>
                  {clients.length ? (
                    clients.map((client) => {
                      const operationsConfig = buildOperationsConfig(
                        product.productCode,
                        product.id,
                        client,
                      );
                      return (
                        <div
                          key={client.clientId}
                          className="border-b border-border py-md"
                        >
                          <DetailList>
                            <DetailRow label="client_id">
                              {client.clientId}
                            </DetailRow>
                            <DetailRow label={t("realm")}>
                              {client.realm} · {client.releaseChannel}
                            </DetailRow>
                            <DetailRow label={t("loginCallbacks")}>
                              {client.redirectUris.join(" · ") || "—"}
                            </DetailRow>
                            <DetailRow label={t("logoutCallbacks")}>
                              {client.postLogoutRedirectUris.join(" · ") || "—"}
                            </DetailRow>
                            <DetailRow label={t("backchannel")}>
                              {client.backChannelLogoutUri || "—"}
                            </DetailRow>
                          </DetailList>
                          {operationsConfig ? (
                            <div className="mt-md flex flex-col gap-sm">
                              <p className="text-body-small font-medium">
                                {t("operationsConfigTitle")}
                              </p>
                              <p className="text-body-small text-muted-foreground">
                                {t("operationsConfigHint")}
                              </p>
                              <Textarea
                                readOnly
                                aria-label={t("operationsConfigTitle")}
                                rows={4}
                                value={operationsConfig.join("\n")}
                                className="font-mono text-code"
                                onFocus={(event) =>
                                  event.currentTarget.select()
                                }
                              />
                              <Button
                                type="button"
                                variant="outline"
                                className="self-start"
                                onClick={() => {
                                  void navigator.clipboard
                                    .writeText(operationsConfig.join("\n"))
                                    .then(
                                      () =>
                                        toast({
                                          tone: "success",
                                          title: t("operationsConfigCopied"),
                                        }),
                                      () =>
                                        toast({
                                          tone: "danger",
                                          title: t(
                                            "operationsConfigCopyFailed",
                                          ),
                                        }),
                                    );
                                }}
                              >
                                <Icon
                                  name="copy"
                                  size="sm"
                                  aria-hidden="true"
                                />
                                {t("copyOperationsConfig")}
                              </Button>
                            </div>
                          ) : null}
                        </div>
                      );
                    })
                  ) : (
                    <p>{t("noClients")}</p>
                  )}
                </SectionBody>
              </Section>
            ) : product.layer === "L2" || product.layer === "L3" ? (
              <Section title={t("personnelTitle")} level={2}>
                <SectionBody>
                  <ProductOperationsSummary
                    key={personnelRevision}
                    productId={product.id}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setPersonnelOpen(true)}
                  >
                    {t("managePersonnel")}
                  </Button>
                </SectionBody>
              </Section>
            ) : null}
          </>
        ) : null}
        {integration && !editing && product ? (
          <Section title={t("metricsTitle")} level={2}>
            <SectionBody>
              <ProductMetricsSection
                key={product.id}
                productId={product.id}
                productName={product.productName}
                canManage={false}
              />
            </SectionBody>
          </Section>
        ) : null}
        <form onSubmit={save} className="flex min-w-0 flex-col gap-2xl">
          {/* ── 基本信息 ─────────────────────────────────────────────────── */}
          {!integration && editing ? (
            <>
              <div id="section-basic">
                <Section icon="database" title="基本信息" level={2}>
                  <SectionBody>
                    <FieldGrid>
                      <FormField
                        id="pd-code"
                        label="产品代码"
                        required={codeEditable}
                        error={errors["productCode"]}
                        help={
                          isCreate
                            ? "产品在平台内外的身份：授权主体、S2S 令牌的 act.sub、默认边缘域名都按它走。小写字母、数字与连字符。"
                            : codeEditable
                              ? "草稿状态可以改，点「修改」解锁；启用之后彻底锁定。改动会同时处理已经按这个码建立的配置。"
                              : "已启用，不可再改。它的客户端配置、边缘路由与已售订阅都按这个码在走。"
                        }
                      >
                        {/* 三态（新建另算）。owner 2026-09-11：「给所有锁定条目，增加修改按钮
                        激活修改，防止误操作」「在已发布产品，该按钮隐藏，直接锁定无法修改」。 */}
                        {isCreate || (codeEditable && codeUnlocked) ? (
                          <Input
                            id="pd-code"
                            value={draft?.productCode ?? ""}
                            autoFocus={!isCreate}
                            disabled={!canManage}
                            aria-invalid={!!errors["productCode"]}
                            className="font-mono text-code"
                            onChange={(e) =>
                              draft &&
                              setDraft({
                                ...draft,
                                productCode: e.target.value,
                              })
                            }
                          />
                        ) : (
                          <LockedInput
                            id="pd-code"
                            locked
                            value={
                              draft?.productCode ?? product?.productCode ?? ""
                            }
                            className="font-mono text-code"
                            {...(codeEditable
                              ? { onUnlock: () => setCodeUnlocked(true) }
                              : {})}
                          />
                        )}
                      </FormField>

                      <FormField
                        id="pd-category"
                        label="产品分类"
                        error={errors["categoryId"]}
                        help="目录归属。不选则归入未分类。"
                      >
                        <NativeSelect
                          id="pd-category"
                          value={draft?.categoryId ?? ""}
                          disabled={!canManage}
                          aria-invalid={!!errors["categoryId"]}
                          onChange={(e) =>
                            draft &&
                            setDraft({ ...draft, categoryId: e.target.value })
                          }
                        >
                          <option value="">未分类</option>
                          {categories.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </NativeSelect>
                      </FormField>

                      <FormField
                        id="pd-icon"
                        label="产品图标"
                        group
                        help="PNG / WebP / JPEG，不超过 256KB。不传则 console 显示产品名首字母。"
                      >
                        {product ? (
                          <div className="flex items-center gap-sm">
                            {/* 预览：地址带版本号，换图会换地址，所以不会显示到旧图。 */}
                            {product.iconVersion ? (
                              <img
                                src={`/api/products/${encodeURIComponent(product.id)}/icon?v=${encodeURIComponent(product.iconVersion)}`}
                                alt=""
                                aria-hidden="true"
                                className="size-control-md shrink-0 rounded-lg object-cover"
                              />
                            ) : (
                              <span
                                aria-hidden="true"
                                className="flex size-control-md shrink-0 items-center justify-center rounded-lg bg-muted text-label-small text-muted-foreground"
                              >
                                {product.productName.slice(0, 2).toUpperCase()}
                              </span>
                            )}
                            {canManage ? (
                              <>
                                <FileTrigger
                                  accept={ICON_ACCEPT.join(",")}
                                  disabled={uploadingIcon}
                                  onSelect={(files) => {
                                    const f = files[0];
                                    if (f) void uploadIcon(f);
                                  }}
                                >
                                  {uploadingIcon ? "上传中…" : "上传图标"}
                                </FileTrigger>
                                {product.iconVersion ? (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="md"
                                    disabled={uploadingIcon}
                                    onClick={() => void removeIcon()}
                                  >
                                    移除
                                  </Button>
                                ) : null}
                              </>
                            ) : null}
                          </div>
                        ) : (
                          <p className="text-body-small text-muted-foreground">
                            保存后可以上传。
                          </p>
                        )}
                      </FormField>

                      <FormField
                        id="pd-name"
                        label="产品名称"
                        required
                        error={errors["productName"]}
                      >
                        <Input
                          id="pd-name"
                          value={draft?.productName ?? ""}
                          disabled={!canManage}
                          aria-invalid={!!errors["productName"]}
                          onChange={(e) =>
                            draft &&
                            setDraft({ ...draft, productName: e.target.value })
                          }
                        />
                      </FormField>

                      <FormField
                        id="pd-nick"
                        label="英文名称"
                        help="外文名或简称。"
                      >
                        <Input
                          id="pd-nick"
                          value={draft?.productNick ?? ""}
                          disabled={!canManage}
                          onChange={(e) =>
                            draft &&
                            setDraft({ ...draft, productNick: e.target.value })
                          }
                        />
                      </FormField>

                      <FormField
                        id="pd-type"
                        label="产品类型"
                        required
                        error={errors["productType"]}
                      >
                        <NativeSelect
                          id="pd-type"
                          value={draft?.productType ?? ""}
                          disabled={!canManage}
                          aria-invalid={!!errors["productType"]}
                          onChange={(e) =>
                            draft &&
                            setDraft({
                              ...draft,
                              productType: e.target.value,
                              /* 类型蕴含层（智能体族 ⇒ L3、平台族 ⇒ L2）：选了类型就把分层预选上。
                             预填不是锁死——下拉仍可改，改错了登记处会按字段 400。 */
                              layer:
                                impliedLayerForType(e.target.value) ??
                                draft.layer,
                            })
                          }
                        >
                          {isCreate ? <option value="">请选择</option> : null}
                          {PRODUCT_TYPE_DEFS.map((d) => (
                            <option key={d.value} value={d.value}>
                              {productTypeLabel(d.value, typeLocale)}
                            </option>
                          ))}
                        </NativeSelect>
                      </FormField>

                      {/* 分层与类型并列：类型说「是什么」，分层说「在栈里站哪一层」。分层是
                      定位的唯一权威，类型的平台 / 智能体那一半由它蕴含（owner 2026-10-04）。
                      登记时必填、没有「未分类」；选项与预填的规则在 layer-field.ts。 */}
                      <FormField
                        id="pd-layer"
                        label="产品分层"
                        required={isCreate}
                        error={errors["layer"]}
                        help="智能体是 L3，域平台是 L2；分层决定它能否被别的套餐绑定、在官网进哪个分区"
                      >
                        <NativeSelect
                          id="pd-layer"
                          value={draft?.layer ?? ""}
                          disabled={!canManage}
                          required={isCreate}
                          aria-invalid={!!errors["layer"]}
                          onChange={(e) =>
                            draft &&
                            setDraft({ ...draft, layer: e.target.value })
                          }
                        >
                          {/* 新建时第一项是提示，不是「未分类」：分层必填。CHOICES 不是 DEFS——
                          L1 是平台基础环境，不是商品，库上拦着活的 L1 产品。 */}
                          {isCreate ? <option value="">请选择</option> : null}
                          {layerOptions(
                            { isCreate, currentLayer: product?.layer ?? null },
                            typeLocale,
                            { unclassified: tShared("common.uncategorized") },
                          ).map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </NativeSelect>
                      </FormField>

                      <FormField id="pd-origin" label="接入来源">
                        <NativeSelect
                          id="pd-origin"
                          value={draft?.origin ?? "self"}
                          disabled={!canManage}
                          onChange={(e) =>
                            draft &&
                            setDraft({ ...draft, origin: e.target.value })
                          }
                        >
                          <option value="self">自研</option>
                          <option value="third_party">第三方</option>
                          <option value="other">其它</option>
                        </NativeSelect>
                      </FormField>

                      {draft?.origin === "third_party" ? (
                        <FormField
                          id="pd-provider"
                          label="供应方"
                          required
                          error={errors["originProvider"]}
                        >
                          <Input
                            id="pd-provider"
                            value={draft.originProvider}
                            disabled={!canManage}
                            aria-invalid={!!errors["originProvider"]}
                            onChange={(e) =>
                              setDraft({
                                ...draft,
                                originProvider: e.target.value,
                              })
                            }
                          />
                        </FormField>
                      ) : null}

                      <FormField id="pd-desc" label="产品介绍" full>
                        <Textarea
                          id="pd-desc"
                          rows={2}
                          maxLength={100}
                          value={draft?.description ?? ""}
                          disabled={!canManage}
                          onChange={(e) =>
                            draft &&
                            setDraft({ ...draft, description: e.target.value })
                          }
                        />
                      </FormField>
                    </FieldGrid>

                    {product ? (
                      <p className="text-body-small text-muted-foreground">
                        创建于 {formatDateTime(product.createdAt, locale)} ·
                        最近更新 {formatDateTime(product.updatedAt, locale)}
                      </p>
                    ) : null}
                  </SectionBody>
                </Section>
              </div>

              {/* ── 可见性与终端 ─────────────────────────────────────────────── */}
              <div id="section-visibility">
                <Section icon="eye" title="可见性与终端" level={2}>
                  <SectionBody>
                    <FieldGrid>
                      <div className="flex min-w-0 flex-col gap-sm">
                        <SectionHeader level={3} title="可见性" />
                        {/* 客户域可见性归 admin 的产品目录（owner 2026-10-04）。这里不放一个
                        灰掉的开关——灰开关读不出「不能改」还是「还没轮到你改」；同一行形状
                        里放当前值与一句去处，运维者知道去哪改。新建时显示列默认值。 */}
                        <div className="flex h-control-md items-center justify-between gap-sm rounded-md border border-border px-sm">
                          <span className="flex min-w-0 items-center gap-2xs">
                            <span className="truncate text-body-small">
                              客户域
                            </span>
                            <HelpHint label="客户域">
                              这个产品在 console
                              与官网出不出现，由运营平台（admin）的产品目录设置，运维台只显示。
                            </HelpHint>
                          </span>
                          <Badge variant="outline">
                            {product
                              ? product.isCustomerVisible
                                ? "可见"
                                : "不可见"
                              : "默认可见"}
                          </Badge>
                        </div>
                        <ToggleRow
                          id="pd-workforce"
                          label="运营域"
                          help="admin / opera 里是否列出它。"
                          checked={draft?.isWorkforceVisible ?? false}
                          disabled={!canManage}
                          onChange={(v) =>
                            draft &&
                            setDraft({ ...draft, isWorkforceVisible: v })
                          }
                        />
                        <ToggleRow
                          id="pd-standalone"
                          label="可独立订阅"
                          help="关掉后只能随套餐捆绑售卖，不单独出现在订阅页。"
                          checked={draft?.standaloneSubscribable ?? false}
                          disabled={!canManage}
                          onChange={(v) =>
                            draft &&
                            setDraft({ ...draft, standaloneSubscribable: v })
                          }
                        />
                      </div>

                      <div className="flex min-w-0 flex-col gap-sm">
                        <SectionHeader level={3} title="终端支持" />
                        {PRODUCT_SURFACE_DEFS.map((d) => (
                          <ToggleRow
                            key={d.value}
                            id={`pd-surface-${d.value}`}
                            label={productSurfaceLabel(d.value, typeLocale)}
                            checked={draft?.surfaces.includes(d.value) ?? false}
                            disabled={!canManage}
                            onChange={(v) => toggleSurface(d.value, v)}
                          />
                        ))}
                      </div>
                    </FieldGrid>
                  </SectionBody>
                </Section>
              </div>

              {/* ── 边缘路由与回调 ───────────────────────────────────────────── */}
            </>
          ) : null}
          {integration && editing ? (
            <>
              <Section title={t("integrationMode")} level={2}>
                <SectionBody>
                  <FieldGrid>
                    <FormField
                      id="pd-integration-mode"
                      label="接入方式"
                      help="选「仅统一登录」= 平台不向它下发任何东西，回调栏将不可登记；admin 的接入态也据此显示「无需接入」而不是「待配置」"
                    >
                      <NativeSelect
                        id="pd-integration-mode"
                        value={draft?.integrationMode ?? "platform_managed"}
                        disabled={!canManage}
                        onChange={(e) =>
                          draft &&
                          setDraft({
                            ...draft,
                            integrationMode: e.target
                              .value as ProductIntegrationMode,
                          })
                        }
                      >
                        <option value="platform_managed">
                          完整接入（收开通 / 权益 / 用量回调）
                        </option>
                        <option value="login_only">
                          仅统一登录（平台不下发任何东西）
                        </option>
                      </NativeSelect>
                    </FormField>
                  </FieldGrid>
                </SectionBody>
              </Section>
              <div id="section-edge">
                <Section icon="plug" title="边缘路由与回调" level={2}>
                  <SectionBody>
                    <FieldGrid>
                      <FormField
                        id="pd-domain"
                        label="边缘域名"
                        error={errors["edgeDomain"]}
                        help="留空则按产品码推导。异 apex 的产品在这里改。DNS 记录需自行创建。"
                      >
                        <CopyableInput
                          id="pd-domain"
                          value={edgeDraft?.edgeDomain ?? ""}
                          disabled={!canManage}
                          aria-invalid={!!errors["edgeDomain"]}
                          placeholder={derivedDomain}
                          className="font-mono text-code"
                          onChange={(e) =>
                            edgeDraft &&
                            setEdgeDraft({
                              ...edgeDraft,
                              edgeDomain: e.target.value,
                            })
                          }
                        />
                      </FormField>

                      <FormField
                        id="pd-upstream"
                        label="边缘上游"
                        error={errors["edgeUpstream"]}
                        help="host:port，不带协议或路径。留空则不进边缘路由表。"
                      >
                        <CopyableInput
                          id="pd-upstream"
                          value={edgeDraft?.edgeUpstream ?? ""}
                          disabled={!canManage}
                          aria-invalid={!!errors["edgeUpstream"]}
                          placeholder="<tailnet-ip>:4050"
                          className="font-mono text-code"
                          onChange={(e) =>
                            edgeDraft &&
                            setEdgeDraft({
                              ...edgeDraft,
                              edgeUpstream: e.target.value,
                            })
                          }
                        />
                      </FormField>

                      <FormField
                        id="pd-callback"
                        label="回调地址"
                        error={errors["webhookUrl"]}
                        help={`平台向产品投递开通 / 停用事件的地址。路径固定为 ${WEBHOOK_PATH}（所有产品同一个，变的只有域名）。留空即撤销登记。签名密钥在「密钥管理」。`}
                      >
                        <CopyableInput
                          id="pd-callback"
                          value={edgeDraft?.webhookUrl ?? ""}
                          disabled={!canManage}
                          aria-invalid={!!errors["webhookUrl"]}
                          placeholder={`https://${domainForHints}${WEBHOOK_PATH}`}
                          className="font-mono text-code"
                          onChange={(e) =>
                            edgeDraft &&
                            setEdgeDraft({
                              ...edgeDraft,
                              webhookUrl: e.target.value,
                            })
                          }
                        />
                      </FormField>

                      <FormField
                        id="pd-home"
                        label="产品主页"
                        error={errors["homeUrl"]}
                        help="展示用。"
                      >
                        <CopyableInput
                          id="pd-home"
                          value={edgeDraft?.homeUrl ?? ""}
                          disabled={!canManage}
                          aria-invalid={!!errors["homeUrl"]}
                          placeholder={`https://${domainForHints}`}
                          className="font-mono text-code"
                          onChange={(e) =>
                            edgeDraft &&
                            setEdgeDraft({
                              ...edgeDraft,
                              homeUrl: e.target.value,
                            })
                          }
                        />
                      </FormField>
                    </FieldGrid>
                  </SectionBody>
                </Section>
              </div>

              {/* ── 登录接入 ─────────────────────────────────────────────────── */}
              <div id="section-login">
                <Section icon="fingerprint" title="登录接入" level={2}>
                  <SectionBody>
                    <LoginClientsSection
                      drafts={clientDrafts}
                      onChange={setClientDrafts}
                      errors={errors}
                      canManage={canManage}
                      productCode={draft?.productCode ?? ""}
                      productName={draft?.productName ?? ""}
                      edgeDomain={domainForHints}
                      busyClientId={busyClientId}
                      {...(product
                        ? {
                            onToggleState: (id: string, next: ClientState) =>
                              void toggleClientState(id, next),
                          }
                        : {})}
                    />
                  </SectionBody>
                </Section>
              </div>

              {/* ── 计量指标 ─────────────────────────────────────────────────── */}
              <div id="section-metrics">
                <Section icon="gauge" title="计量指标" level={2}>
                  <SectionBody>
                    {product ? (
                      <ProductMetricsSection
                        key={product.id}
                        productId={product.id}
                        productName={product.productName}
                        canManage={canManage}
                      />
                    ) : (
                      <p className="text-body-small text-muted-foreground">
                        保存后配置。指标键是跨仓契约，产品按这个键上报用量。
                      </p>
                    )}
                  </SectionBody>
                </Section>
              </div>
            </>
          ) : null}
          {/* ── 底部操作区 ─────────────────────────────────────────────────
              owner：上方一条分割线，放弃 / 接入检查 / 保存设置都在这里。 */}
          {editing ? (
            <div className="flex flex-col gap-lg">
              <Separator />
              <div className="flex flex-wrap items-center justify-between gap-md">
                {integration ? (
                  <div className="flex items-center gap-sm">
                    <Button
                      type="button"
                      variant="outline"
                      disabled={!product}
                      onClick={() => setCheckOpen(true)}
                    >
                      <Icon name="list-checks" size="xs" aria-hidden="true" />
                      接入检查
                      {pendingRequired.length > 0 ? (
                        <Badge variant="outline">
                          {pendingRequired.length}
                        </Badge>
                      ) : null}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={!product}
                      onClick={() => setSecretsOpen(true)}
                    >
                      <Icon name="key" size="xs" aria-hidden="true" />
                      密钥管理
                    </Button>
                    {!product ? (
                      <span className="text-body-small text-muted-foreground">
                        保存后可用
                      </span>
                    ) : null}
                  </div>
                ) : (
                  <span />
                )}
                {canManage ? (
                  <div className="flex items-center gap-sm">
                    {/* 「放弃」= 丢掉本地改动、按库里的重读一遍（新建时回到空白）。 */}
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={saving}
                      onClick={() => {
                        setEditing(isCreate);
                        void reload();
                      }}
                    >
                      放弃
                    </Button>
                    <Button type="submit" disabled={saving}>
                      {saving ? "保存中…" : product ? "保存设置" : "创建草稿"}
                    </Button>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
        </form>
      </ViewLayout>

      {product && personnelOpen ? (
        <ProductOperationsDrawer
          productId={product.id}
          productName={product.productName}
          productCode={product.productCode}
          canManage={hasManagePermission}
          onClose={() => {
            setPersonnelOpen(false);
            setPersonnelRevision((value) => value + 1);
          }}
        />
      ) : null}
      {product ? (
        <>
          <LaunchDrawer
            open={checkOpen}
            onClose={() => setCheckOpen(false)}
            product={product}
            clients={clients}
            webhook={webhook}
            checklist={checklist}
            onChecklistChange={setChecklist}
            canManage={hasManagePermission}
            locale={locale}
            onGoto={goto}
            onLaunched={async () => {
              setCheckOpen(false);
              await reload();
            }}
          />
          <HealthDrawer
            open={healthOpen}
            onClose={() => setHealthOpen(false)}
            product={product}
            locale={locale}
          />
          <SecretsDrawer
            open={secretsOpen}
            onClose={() => setSecretsOpen(false)}
            productId={product.id}
            productCode={product.productCode}
            clients={clients}
            webhook={webhook}
            canManage={hasManagePermission}
            onWebhookChange={setWebhook}
          />
        </>
      ) : null}

      {/* ── 改产品码：危险确认 + 善后清单 ──────────────────────────────
          不是一句「确定吗」，而是把下游有什么、各自会怎么处理逐条摆出来。 */}
      <DialogForm
        size="sm"
        open={pendingCode !== null}
        onOpenChange={(open) => {
          if (!open) setPendingCode(null);
        }}
        title="修改产品代码"
        description={`${product?.productCode ?? ""} → ${pendingCode ?? ""}`}
        submitLabel="确认修改"
        submitting={saving}
        onSubmit={(e) => {
          e.preventDefault();
          void doSave();
        }}
        cancelLabel={tShared("actions.cancel")}
      >
        <div className="flex flex-col gap-md">
          <Banner
            tone="warning"
            title="产品代码是这个产品在平台内外的身份"
            description="启用之后就锁死了。现在还能改，是因为它还是草稿——但下面这些东西已经按旧的码建起来了。"
          />
          <DetailList>
            <DetailRow label="边缘域名">
              {webhook?.edgeDomain?.trim() ? (
                <span>
                  已显式填写 <code>{webhook.edgeDomain}</code> ——不受影响。
                </span>
              ) : webhook?.edgeUpstream?.trim() ? (
                <span>
                  当前按产品码推导为{" "}
                  <code>{product?.productCode}.vxture.com</code>，会
                  <strong>钉成固定值</strong>
                  ——路由不变，DNS 不用动。要换域名请在保存后单独改这一栏。
                </span>
              ) : (
                <span className="text-muted-foreground">
                  没接边缘路由，不受影响。
                </span>
              )}
            </DetailRow>
            <DetailRow label="登录客户端">
              {clients.length > 0 ? (
                <span>
                  {clients.map((c) => c.clientId).join("、")} —— 客户端标识
                  <strong>保持不变</strong>
                  。它写在产品自己的配置里，跟着改会让产品当场登不进来。
                </span>
              ) : (
                <span className="text-muted-foreground">
                  还没建，不受影响。
                </span>
              )}
            </DetailRow>
            <DetailRow label="回调与密钥">
              <span className="text-muted-foreground">
                按 id 关联，不受影响。
              </span>
            </DetailRow>
          </DetailList>
        </div>
      </DialogForm>

      {/* ── 一次性交接清单：保存时签发了新客户端 ───────────────────────── */}
      <DialogForm
        size="lg"
        open={handover !== null}
        onOpenChange={(open) => {
          if (!open) closeHandover();
        }}
        title="交接清单"
        description="新签发的客户端，下面这些要交给产品侧。"
        submitLabel="我已保存"
        cancelLabel={tShared("common.close")}
        onSubmit={(e) => {
          e.preventDefault();
          closeHandover();
        }}
      >
        <Banner
          tone="warning"
          title="这是唯一一次看到 client_secret 明文"
          description="关闭后无法再次查看，丢了只能在「密钥管理」里轮换。请立即复制。"
        />
        <Textarea
          readOnly
          rows={Math.min(10, (handover?.lines.length ?? 0) + 1)}
          value={(handover?.lines ?? []).join("\n")}
          className="font-mono text-code"
          onFocus={(e) => e.currentTarget.select()}
        />
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            void navigator.clipboard
              .writeText((handover?.lines ?? []).join("\n"))
              .then(
                () => toast({ tone: "success", title: "已复制交接清单" }),
                () => undefined,
              );
          }}
        >
          <Icon name="copy" size="sm" aria-hidden="true" />
          复制全部
        </Button>
      </DialogForm>

      {/* ── 开始升级维护：预计结束 + 说明，正文把后果讲清 ───────────────── */}
      <DialogForm
        size="sm"
        open={maintenanceForm !== null}
        onOpenChange={(open) => {
          if (!open) setMaintenanceForm(null);
        }}
        title={tShared("productMaintenance.start.title")}
        description={tShared("productMaintenance.start.effect")}
        submitLabel={tShared("productMaintenance.start.submit")}
        submitting={maintenanceBusy}
        submitDisabled={!maintenanceEndValid}
        onSubmit={(e) => void submitMaintenanceStart(e)}
        cancelLabel={tShared("actions.cancel")}
      >
        <FieldGroup>
          <Field>
            <FieldLabel {...FIELD_LABEL_A11Y} required htmlFor="pd-maint-end">
              {tShared("productMaintenance.start.endAt")}
            </FieldLabel>
            <Input
              id="pd-maint-end"
              type="datetime-local"
              value={maintenanceForm?.endAt ?? ""}
              min={toLocalInputValue(new Date())}
              aria-invalid={maintenanceForm !== null && !maintenanceEndValid}
              onChange={(e) =>
                setMaintenanceForm((f) =>
                  f ? { ...f, endAt: e.target.value } : f,
                )
              }
              required
            />
            <FieldDescription>
              {maintenanceForm !== null && !maintenanceEndValid
                ? tShared("productMaintenance.start.endAtInvalid")
                : tShared("productMaintenance.start.endAtHint")}
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor="pd-maint-note">
              {tShared("productMaintenance.start.note")}
            </FieldLabel>
            <Textarea
              id="pd-maint-note"
              rows={3}
              maxLength={10000}
              value={maintenanceForm?.description ?? ""}
              onChange={(e) =>
                setMaintenanceForm((f) =>
                  f ? { ...f, description: e.target.value } : f,
                )
              }
            />
            <FieldDescription>
              {tShared("productMaintenance.start.noteHint")}
            </FieldDescription>
          </Field>
        </FieldGroup>
      </DialogForm>

      {/* ── 结束维护：确认框（动词 + 对象 + 后果），与 advisory 同一个壳 ───── */}
      <DialogForm
        size="sm"
        open={endMaintenanceOpen}
        onOpenChange={(open) => {
          if (!open) setEndMaintenanceOpen(false);
        }}
        title={tShared("productMaintenance.end.title", {
          target: product?.productName ?? "",
        })}
        description={tShared("productMaintenance.end.consequence")}
        submitLabel={tShared("productMaintenance.end.submit")}
        submitting={maintenanceBusy}
        onSubmit={(e) => {
          e.preventDefault();
          void submitMaintenanceEnd();
        }}
        cancelLabel={tShared("actions.cancel")}
      >
        {null}
      </DialogForm>

      {/* advisory 的二次确认。**提醒不是门闩**：它只是拦一下让人看一眼（「恢复」那一档）。 */}
      <DialogForm
        size="sm"
        open={advisory !== null}
        onOpenChange={(open) => {
          if (!open) setAdvisory(null);
        }}
        title={advisory?.advisory?.title ?? ""}
        description={advisory?.advisory?.description}
        submitLabel={advisory?.label ?? "确认"}
        submitting={applying}
        onSubmit={(e) => {
          e.preventDefault();
          const next = advisory;
          setAdvisory(null);
          if (next) void applyLifecycle(next);
        }}
        cancelLabel={tShared("actions.cancel")}
      >
        {null}
      </DialogForm>
    </>
  );
}
