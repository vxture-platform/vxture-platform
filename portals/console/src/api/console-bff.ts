import type { SuspensionReason } from "@vxture-platform/shared";
import type {
  Capability,
  AiModelRecord,
  ConsoleOrganizationProfile,
  ConsoleWorkspaceItem,
  ConsoleUser,
  MemberRecord,
  OrganizationProfileUpdate,
  SessionSnapshot,
  TenancyQuotaResponse,
  TenancyUsageResponse,
  TenantContext,
  TenantPermissionRecord,
  TenantRoleRecord,
  TenantClosureState,
} from "@/entities/console";

// ── 订阅与账单 DTO（与 BFF 响应结构对齐）────────────────────────────────────

/**
 * 进行中那一次暂停，客户视角（产品维护窗口 PR B）。只在 status = suspended 时非 null；
 * 三个字段各自可空——存量冻结行没有 episode 时三者都是 null，界面落到最中性的「已暂停」。
 * 状态词按 reason 分词，词表只在 `modules/shared/enum-labels.ts` 一处。
 */
export interface SubscriptionSuspension {
  reason: SuspensionReason | null;
  /** 预计恢复时刻（ISO）；null = 运营没填。 */
  expectedResumeAt: string | null;
  /** 恢复后是否顺延服务期；true 才写「暂停期间不计入有效期」。 */
  extendsTerm: boolean | null;
}

export interface ConsoleSubscription {
  id: string;
  tenantId: string;
  planId: string;
  planName: string;
  status: string;
  price: number;
  currency: string;
  cycle: string;
  /** null = perpetual/free subscription with no scheduled renewal. */
  nextBillingDate: string | null;
  autoRenew: boolean;
  isTrial: boolean;
  suspension: SubscriptionSuspension | null;
}

function normalizeOrigin(value: string | undefined): string {
  const normalized = value?.trim().replace(/\/+$/, "");
  if (!normalized) {
    return "http://localhost:3021";
  }
  return normalized;
}

const DEFAULT_BFF_URL = normalizeOrigin(
  process.env.NEXT_PUBLIC_CONSOLE_BFF_URL ?? process.env.NEXT_PUBLIC_API_URL,
);
const CONSOLE_API_PREFIX = resolveConsoleApiPrefix();

/** @param code Public product code. @param version Catalog icon hash. @returns Public hosted asset URL. */
export function buildProductIconUrl(code: string, version: string): string {
  return `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/applications/${encodeURIComponent(code)}/icon?v=${encodeURIComponent(version)}`;
}

function resolveConsoleApiPrefix(): string {
  const explicitPrefix = process.env.NEXT_PUBLIC_CONSOLE_API_PREFIX;
  if (explicitPrefix !== undefined) {
    return explicitPrefix.trim().replace(/\/+$/, "");
  }

  // 默认直连 console-bff；只有显式配置统一 API 网关时才保留 /console-api 前缀。
  const usesDirectConsoleBff =
    Boolean(process.env.NEXT_PUBLIC_CONSOLE_BFF_URL?.trim()) ||
    !process.env.NEXT_PUBLIC_API_URL?.trim();
  return usesDirectConsoleBff ? "" : "/console-api";
}

/**
 * Absolute URL of the RP login entry on console-bff. It 302s to the IdP
 * authorize endpoint and on to the central accounts login surface; on success
 * the callback sets the opaque RP session cookie and redirects to `returnTo`.
 * Lives at the BFF root (outside the legacy /api/auth/* seam). See
 * identity-platform-architecture.md §9.
 */
export function buildRpLoginUrl(
  returnTo?: string,
  opts?: { prompt?: string },
): string {
  const base = `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/auth/login`;
  const params = new URLSearchParams();
  if (returnTo) params.set("returnTo", returnTo);
  if (opts?.prompt) params.set("prompt", opts.prompt);
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

const ANONYMOUS_SESSION: SessionSnapshot = {
  isAuthenticated: false,
  user: null,
  tenant: null,
  tenantOptions: [],
  capabilities: [],
};

export class ConsoleBffError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ConsoleBffError";
  }
}

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    const response = await fetch(
      `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${path}`,
      {
        credentials: "include",
        cache: "no-store",
      },
    );

    if (!response.ok) {
      return fallback;
    }

    return (await response.json()) as T;
  } catch {
    return fallback;
  }
}

/**
 * Strict counterpart to `readJson`: it THROWS instead of degrading to a
 * fallback. `readJson` turning every failure into an empty value is the right
 * default for decorative reads, but it makes "the backend is down" and "you
 * have no data" indistinguishable — which on some screens is actively
 * misleading (an outage on the security page reads as "you have no active
 * sessions", the reassuring answer, and the wrong one). Pages that must tell
 * the two apart use this and render their own error state.
 */
async function readJsonStrict<T>(
  path: string,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${path}`,
    { credentials: "include", cache: "no-store", signal: signal ?? null },
  );
  if (!response.ok) {
    throw new ConsoleBffError(
      `Request failed: ${response.status}`,
      response.status,
    );
  }
  return (await response.json()) as T;
}

function withTenant(path: string) {
  return path;
}

export async function fetchCurrentUser(): Promise<ConsoleUser | null> {
  return readJson<ConsoleUser | null>("/api/me", null);
}

export async function fetchTenantContext(): Promise<TenantContext | null> {
  return readJson<TenantContext | null>(
    withTenant("/api/tenant-context"),
    null,
  );
}

export async function fetchTenantOptions(): Promise<TenantContext[]> {
  return readJson<TenantContext[]>("/api/tenant-context/options", []);
}

export async function fetchCapabilities(): Promise<Capability[]> {
  return readJson<Capability[]>("/api/capabilities", []);
}

export async function fetchMembers(): Promise<MemberRecord[]> {
  return readJsonStrict<MemberRecord[]>(withTenant("/api/iam/members"));
}

export async function fetchMember(
  memberId: string,
): Promise<MemberRecord | null> {
  return readJson<MemberRecord | null>(
    withTenant(`/api/iam/members/${memberId}`),
    null,
  );
}

export async function fetchTenantRoles(): Promise<TenantRoleRecord[]> {
  return readJsonStrict<TenantRoleRecord[]>(withTenant("/api/iam/roles"));
}

export async function fetchTenantPermissions(): Promise<
  TenantPermissionRecord[]
> {
  return readJson<TenantPermissionRecord[]>(
    withTenant("/api/iam/permissions"),
    [],
  );
}

export async function fetchAiModels(): Promise<AiModelRecord[]> {
  return readJson<AiModelRecord[]>("/api/atlas/models", []);
}

/** `/tenancy/grants` scopes to this workspace's own token — no caller-supplied filters accepted. */
/** Single entitlement envelope — see `status` for coverage vs unreachable. */
export async function fetchTenantModelQuotas(): Promise<TenancyQuotaResponse> {
  return readJson<TenancyQuotaResponse>("/api/atlas/quotas", {
    workspaceId: "",
    tier: null,
    bundled: false,
    limits: {},
    pools: [],
    status: "unavailable",
  });
}

/** Atlas's own request-log usage, not a billing figure. */
export async function fetchTenantModelUsage(
  filters: { scope?: "workspace" | "tenant"; days?: number } = {},
): Promise<TenancyUsageResponse> {
  const params = new URLSearchParams();
  if (filters.scope) params.set("scope", filters.scope);
  if (filters.days) params.set("days", String(filters.days));

  return readJson<TenancyUsageResponse>(
    `/api/atlas/usage${params.size ? `?${params.toString()}` : ""}`,
    {
      scope: filters.scope ?? "workspace",
      scopeId: "",
      from: "",
      to: "",
      rows: [],
      source: "atlas.reqlog",
    },
  );
}

export async function createTenantRole(payload: {
  roleCode: string;
  roleName: string;
  description?: string | null;
  permissionIds?: string[];
}): Promise<TenantRoleRecord> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant("/api/iam/roles")}`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );

  if (!response.ok) {
    throw new ConsoleBffError("Role creation failed", response.status);
  }

  return (await response.json()) as TenantRoleRecord;
}

export async function updateTenantRole(
  roleId: string,
  payload: {
    roleName?: string | null;
    description?: string | null;
    status?: "active" | "disabled";
    permissionIds?: string[];
  },
): Promise<TenantRoleRecord> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant(`/api/iam/roles/${roleId}`)}`,
    {
      method: "PUT",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );

  if (!response.ok) {
    throw new ConsoleBffError("Role update failed", response.status);
  }

  return (await response.json()) as TenantRoleRecord;
}

export async function deleteTenantRole(roleId: string) {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant(`/api/iam/roles/${roleId}`)}`,
    {
      method: "DELETE",
      credentials: "include",
      cache: "no-store",
    },
  );

  if (!response.ok) {
    throw new ConsoleBffError("Role delete failed", response.status);
  }
}

/**
 * 成员线的错误要带**原因码**回页面:BFF 把 owner 保护 / 账号不存在 / 已是成员 /
 * 邀请待接受 这些拒绝原因放在 message 里,页面按码给文案。合并成一句
 * "操作失败"等于让用户猜(与 transferTenantOwner 同一条理由)。
 */
async function throwMemberError(
  response: Response,
  fallback: string,
): Promise<never> {
  let detail = "";
  try {
    const body = (await response.json()) as { message?: string | string[] };
    const message = Array.isArray(body?.message)
      ? body.message[0]
      : body?.message;
    if (message) detail = message;
  } catch {
    /* 非 JSON 响应(网关层错误):保留兜底文案 */
  }
  throw new ConsoleBffError(detail || fallback, response.status);
}

/** 成员线拒绝原因码(BFF message);页面据此选文案,未知码回落成通用失败。 */
export const MEMBER_ERROR_CODES = [
  "owner_protected",
  "self_protected",
  "owner_role_locked",
  "account_not_found",
  "already_member",
  "invitation_pending",
  "invalid_email",
  "invalid_phone",
  "invitation_channel_required",
  "invitation_identity_changed",
  "invitation_resend_cooldown",
  "workspace_unavailable",
  "user_not_found",
] as const;
export type MemberErrorCode = (typeof MEMBER_ERROR_CODES)[number];

export function memberErrorCode(error: unknown): MemberErrorCode | null {
  if (!(error instanceof ConsoleBffError)) return null;
  return (MEMBER_ERROR_CODES as readonly string[]).includes(error.message)
    ? (error.message as MemberErrorCode)
    : null;
}

/** 一个工作空间。`workspaceNo` 是可视码——界面与地址栏只出现它,不出现 uuid。 */
export interface ConsoleWorkspace {
  id: string;
  workspaceNo: string;
  name: string;
  description: string | null;
  icon: string | null;
  /** 租户级默认(影响所有人),要 tenant.workspace.manage 才改得动。 */
  isDefault: boolean;
  /** **我**的默认落点(个人偏好),任何成员都能改自己的。 */
  isMyDefault: boolean;
  status: "active" | "archived";
  memberCount: number;
  createdAt: string;
}

/**
 * 我在当前租户能进哪些工作空间(切换器用)。
 *
 * 与 `fetchWorkspaces` 不同:那个是**管理视角**(租户下的全部,含停用的);
 * 这个是**我的视角**——只有我是活跃成员、且启用中的。切换器里列出一个我进不去的
 * 工作空间,点了只会被预检打回来,看起来像「按钮没反应」。
 *
 * 名字避开 `fetchMyWorkspaces`:那个虽然叫 workspaces,给的其实是**我的租户列表**
 * (每个租户配一个默认工作空间),是租户切换器的数据。两件事,别混。
 */
export async function fetchSwitchableWorkspaces(): Promise<
  Pick<ConsoleWorkspace, "id" | "name" | "isDefault">[]
> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant("/api/iam/workspaces/mine")}`,
    { credentials: "include", cache: "no-store" },
  );
  if (!response.ok) throw new ConsoleBffError("", response.status);
  return (await response.json()) as Pick<
    ConsoleWorkspace,
    "id" | "name" | "isDefault"
  >[];
}

/** 当前租户的工作空间清单(不含已删)。看这张表只要 tenant.member.read。 */
export async function fetchWorkspaces(): Promise<ConsoleWorkspace[]> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant("/api/iam/workspaces")}`,
    { credentials: "include", cache: "no-store" },
  );
  if (!response.ok) throw new ConsoleBffError("", response.status);
  return (await response.json()) as ConsoleWorkspace[];
}

export async function createWorkspace(payload: {
  name: string;
  description?: string | null;
}): Promise<{ id: string; workspaceNo: string; name: string }> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant("/api/iam/workspaces")}`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  if (!response.ok) await throwMemberError(response, "");
  return (await response.json()) as {
    id: string;
    workspaceNo: string;
    name: string;
  };
}

/**
 * 改名 / 改说明。**不给的项不改,给 null 的项清空**——两者是不同的意思,
 * 所以调用方要么别传这个键,要么显式传 null,不要传空串。
 */
export async function updateWorkspace(
  workspaceId: string,
  payload: { name?: string; description?: string | null },
): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant(`/api/iam/workspaces/${encodeURIComponent(workspaceId)}`)}`,
    {
      method: "PUT",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  if (!response.ok) await throwMemberError(response, "");
}

/**
 * 记住「我下次进这个租户时落在哪个工作空间」。**个人偏好,不是管理动作**——
 * 与 `setDefaultWorkspace`(租户级、影响所有人)是两件事。
 *
 * 传 null = 清掉个人偏好,回到跟随租户默认。
 * 设完不会立刻改变当前会话:那要等下一次发令牌。想马上过去用 `switchWorkspace`。
 */
export async function setMyDefaultWorkspace(
  workspaceId: string | null,
): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant("/api/iam/workspaces/mine/default")}`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId }),
    },
  );
  if (!response.ok) await throwMemberError(response, "");
}

/** 设为默认(登录后的落点)。停用的设不成默认。 */
export async function setDefaultWorkspace(workspaceId: string): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant(`/api/iam/workspaces/${encodeURIComponent(workspaceId)}/default`)}`,
    { method: "POST", credentials: "include", cache: "no-store" },
  );
  if (!response.ok) await throwMemberError(response, "");
}

/**
 * 把已在租户里的人加进某个工作空间。
 *
 * 目标必须**已经是租户成员**——库里的 `fk_workspace_memberships_tenant_member`
 * 也挡,但那会抛外键错;BFF 先判,给的是 404「这个人不在租户里」。
 */
export async function addWorkspaceMember(
  workspaceId: string,
  userId: string,
  roleCode = "member",
): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant(`/api/iam/workspaces/${encodeURIComponent(workspaceId)}/members`)}`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId, roleCode }),
    },
  );
  if (!response.ok) await throwMemberError(response, "");
}

/** 把人从某个工作空间移除(**不动**租户成员关系);默认工作空间移不掉。 */
export async function removeWorkspaceMember(
  workspaceId: string,
  userId: string,
): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant(`/api/iam/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`)}`,
    { method: "DELETE", credentials: "include", cache: "no-store" },
  );
  if (!response.ok) await throwMemberError(response, "");
}

/** 一个产品在这个工作空间的席位实况（上限 / 占用 / 占用者）。 */
export interface ProductSeatRow {
  productId: string;
  productCode: string;
  productName: string;
  subscriptionId: string;
  /** -1 = 无限；null = 读不到（界面显示「—」，不显示 0）。 */
  seatMax: number | null;
  occupied: number;
  holders: {
    userId: string;
    userNo: string;
    displayName: string | null;
    grantedAt: string;
  }[];
}

/** 席位指派的四种拒因（BFF message）；页面据此选文案。 */
export const PRODUCT_SEAT_ERROR_CODES = [
  "seat_limit_reached",
  "already_granted",
  "product_not_covered",
  "not_a_member",
] as const;
export type ProductSeatErrorCode = (typeof PRODUCT_SEAT_ERROR_CODES)[number];

export async function fetchProductSeats(
  workspaceId: string,
): Promise<ProductSeatRow[]> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant(`/api/iam/workspaces/${encodeURIComponent(workspaceId)}/product-seats`)}`,
    { credentials: "include", cache: "no-store" },
  );
  if (!response.ok) await throwMemberError(response, "");
  const body = (await response.json()) as { seats: ProductSeatRow[] };
  return body.seats;
}

export async function grantProductSeat(
  workspaceId: string,
  productId: string,
  userId: string,
): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant(`/api/iam/workspaces/${encodeURIComponent(workspaceId)}/product-seats`)}`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ productId, userId }),
    },
  );
  if (!response.ok) await throwMemberError(response, "");
}

export async function revokeProductSeat(
  workspaceId: string,
  productId: string,
  userId: string,
): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant(`/api/iam/workspaces/${encodeURIComponent(workspaceId)}/product-seats/${encodeURIComponent(productId)}/${encodeURIComponent(userId)}`)}`,
    { method: "DELETE", credentials: "include", cache: "no-store" },
  );
  if (!response.ok) await throwMemberError(response, "");
}

/** 停用。**不是删**——订阅 / 订单 / 配额池 / 用量都挂着 workspace_id。 */
export async function archiveWorkspace(workspaceId: string): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant(`/api/iam/workspaces/${encodeURIComponent(workspaceId)}/archive`)}`,
    { method: "POST", credentials: "include", cache: "no-store" },
  );
  if (!response.ok) await throwMemberError(response, "");
}

/**
 * 「谁在邀请我」的一条。**自视角**——目标就是本人,所以不含目标串;也不含 token
 * (那是邮件通道的凭证,不从这条读路径出来)。
 */
export interface IncomingInvitation {
  id: string;
  /** 这条邀请按哪条通道发来(email / user_no)。 */
  targetType: string;
  roleCode: string;
  tenantId: string | null;
  tenantName: string | null;
  inviterName: string | null;
  expiresAt: string;
  createdAt: string;
}

/**
 * 有谁在邀请我加入。跨租户、自视角——此刻我还不是那些租户的成员,所以这条**不带
 * 租户头**(`withTenant`):带上当前租户会让它读成「当前租户里的邀请」,那是另一件事。
 */
export async function fetchIncomingInvitations(): Promise<
  IncomingInvitation[]
> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/iam/invitations/incoming`,
    { credentials: "include", cache: "no-store" },
  );
  if (!response.ok) throw new ConsoleBffError("", response.status);
  return (await response.json()) as IncomingInvitation[];
}

/** 同意加入。站内通道没有 token,凭的是当前登录身份。 */
export async function acceptIncomingInvitation(
  invitationId: string,
): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/iam/invitations/accept`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ invitationId }),
    },
  );
  if (!response.ok) await throwMemberError(response, "");
}

/** 拒绝加入。与同意同一张判定矩阵——无权接受者亦无权拒绝。 */
export async function declineIncomingInvitation(
  invitationId: string,
): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/iam/invitations/${encodeURIComponent(invitationId)}/decline`,
    { method: "POST", credentials: "include", cache: "no-store" },
  );
  if (!response.ok) await throwMemberError(response, "");
}

/**
 * 邀请 / 重发的产出。两条通道的形状不同,别按邮箱那条的假设读:
 *
 *   邮箱通道   `inviteLink` 是一次性链接,`emailSent=false` 时前端出「复制链接」兜底。
 *   用户号通道 `inviteLink=null`、`email=""`、`deliveredInApp=true`——**没有链接可复制**,
 *              邀请靠站内消息送到对方的「待办与消息」,由本人同意。
 */
export interface InviteMemberResult {
  member: MemberRecord;
  invitationId: string;
  email: string;
  roleCode: string;
  inviteLink: string | null;
  emailSent: boolean;
  /** 走的是站内送达(用户号通道)。为真时 inviteLink 必为 null。 */
  deliveredInApp: boolean;
  expiresAt: string;
}

/** 「新增成员」= 把已有账号按邮箱加进租户;账号不存在 → 404 account_not_found。 */
export async function createMember(payload: {
  email: string;
  roleCode?: string | null;
}): Promise<MemberRecord> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant("/api/iam/members")}`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );

  if (!response.ok) {
    await throwMemberError(response, "");
  }

  return (await response.json()) as MemberRecord;
}

/**
 * 邀请成员。两条通道**二选一**（owner 2026-09-09）：
 *
 *   `email`  —— 发链接，对方可以还没有账号。
 *   `userNo` —— 目标必须是平台已有账号：不发邮件、不给链接，站内落一条消息，
 *               对方在「待办与消息」里同意才加入。
 *
 * 只给该给的那一项：两个都给会让后端的分叉判据（给了哪一个）多出一种歧义。
 */
/** 按用户号查到的人。**联系方式已在服务端遮蔽**,前端拿到的就是遮蔽后的串。 */
export interface UserLookupResult {
  found: boolean;
  userNo?: string;
  name?: string | null;
  maskedEmail?: string | null;
  maskedPhone?: string | null;
  /** 已在本租户里 —— 不需要邀请,前端据此把按钮收掉。 */
  alreadyMember?: boolean;
}

/**
 * 按用户号查人(邀请前确认「是不是这个人」)。
 *
 * 查不到时返回 `{ found: false }` 而**不是抛错**:没查到是一次正常的查询结果,
 * 不是故障。抛错会让「号打错了」和「服务挂了」在界面上长一个样。
 */
export async function lookupUserByPhone(
  phone: string,
): Promise<UserLookupResult> {
  return readJsonStrict<UserLookupResult>(
    `/api/iam/users/by-phone?phone=${encodeURIComponent(phone)}`,
  );
}

export async function lookupUserByNo(
  userNo: string,
): Promise<UserLookupResult> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant(`/api/iam/users/by-no/${encodeURIComponent(userNo)}`)}`,
    { credentials: "include", cache: "no-store" },
  );
  if (!response.ok) await throwMemberError(response, "");
  return (await response.json()) as UserLookupResult;
}

export async function inviteMember(payload: {
  email?: string;
  userNo?: string;
  phone?: string;
  expectedUserNo?: string;
  roleCode?: string | null;
  /** 邀请进哪个工作空间。**必填**(owner 2026-09-10);服务端也判。 */
  workspaceId?: string | null;
}): Promise<InviteMemberResult> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant("/api/iam/members/invite")}`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );

  if (!response.ok) {
    await throwMemberError(response, "");
  }

  return (await response.json()) as InviteMemberResult;
}

export async function updateMember(
  memberId: string,
  payload: {
    /** The backend only reads `roleCode`; the role catalog sets `id === roleCode`. */
    roleCode?: string | null;
  },
): Promise<MemberRecord> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant(`/api/iam/members/${memberId}`)}`,
    {
      method: "PUT",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );

  if (!response.ok) {
    await throwMemberError(response, "");
  }

  return (await response.json()) as MemberRecord;
}

/** 通知偏好矩阵:主题 → 渠道开关。主题与渠道由服务端定义,这里不重复白名单。 */
export type NotificationPreferences = Record<string, Record<string, boolean>>;

/**
 * 读取通知偏好(owner 2026-08-21 裁定决策 1 选项 A)。
 * 服务端返回**补齐后的完整矩阵**,前端不带默认值——两份默认值早晚漂移。
 */
export async function fetchNotificationPreferences(): Promise<NotificationPreferences> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/me/notification-preferences`,
    { credentials: "include", cache: "no-store" },
  );
  if (!response.ok) {
    throw new ConsoleBffError("", response.status);
  }
  return (await response.json()) as NotificationPreferences;
}

/** 覆盖写通知偏好;返回规整后的实际存量(锁定通道会被服务端强制打开)。 */
export async function saveNotificationPreferences(
  preferences: NotificationPreferences,
): Promise<NotificationPreferences> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/me/notification-preferences`,
    {
      method: "PUT",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(preferences),
    },
  );
  if (!response.ok) {
    throw new ConsoleBffError("", response.status);
  }
  return (await response.json()) as NotificationPreferences;
}

/** 站内消息（product_330 P2-g）：收件人视角的一条通知。 */
export interface InboxMessage {
  id: string;
  templateCode: string;
  title: string;
  body: string;
  /** console 内相对路径；null = 无跳转。 */
  link: string | null;
  referenceType: string;
  referenceId: string;
  readAt: string | null;
  createdAt: string;
}

export interface InboxPage {
  items: InboxMessage[];
  /** 下一页游标（上一页最后一条的 createdAt）；null = 没有更多。 */
  nextBefore: string | null;
  unreadCount: number;
}

const INBOX_URL = `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/me/inbox`;

/** 收件箱一页；错误文案由调用方用 t() 补，这里只带状态码。 */
export async function fetchInbox(
  params: {
    limit?: number;
    before?: string | null;
  } = {},
): Promise<InboxPage> {
  const q = new URLSearchParams();
  if (params.limit) q.set("limit", String(params.limit));
  if (params.before) q.set("before", params.before);
  const suffix = q.size ? `?${q.toString()}` : "";
  const response = await fetch(`${INBOX_URL}${suffix}`, {
    credentials: "include",
    cache: "no-store",
  });
  if (!response.ok) throw new ConsoleBffError("", response.status);
  return (await response.json()) as InboxPage;
}

export async function fetchInboxUnreadCount(): Promise<number> {
  const response = await fetch(`${INBOX_URL}/unread-count`, {
    credentials: "include",
    cache: "no-store",
  });
  if (!response.ok) throw new ConsoleBffError("", response.status);
  const body = (await response.json()) as { unreadCount: number };
  return body.unreadCount;
}

export async function markInboxRead(id: string): Promise<void> {
  const response = await fetch(`${INBOX_URL}/${encodeURIComponent(id)}/read`, {
    method: "POST",
    credentials: "include",
    cache: "no-store",
  });
  if (!response.ok) throw new ConsoleBffError("", response.status);
}

/**
 * 删除一条站内消息（软删）。
 *
 * 后端幂等：已删的再删仍返回 ok。所以前端不需要为「重复点击」或「两个标签页
 * 各点一次」做防抖——那两种情况本来就该无声成功。
 */
export async function deleteInboxMessage(id: string): Promise<void> {
  const response = await fetch(
    `${INBOX_URL}/${encodeURIComponent(id)}/delete`,
    { method: "POST", credentials: "include", cache: "no-store" },
  );
  if (!response.ok) throw new ConsoleBffError("", response.status);
}

export async function markInboxAllRead(): Promise<number> {
  const response = await fetch(`${INBOX_URL}/read-all`, {
    method: "POST",
    credentials: "include",
    cache: "no-store",
  });
  if (!response.ok) throw new ConsoleBffError("", response.status);
  const body = (await response.json()) as { updated: number };
  return body.updated;
}

/**
 * 转让租户所有权(owner 2026-08-21 裁定,决策 3 批一)。
 *
 * 失败时把后端的具体原因带出来而不是吞成一句"操作失败"——五种拒绝各自对应
 * 一个用户能自己解决的问题(对方不是成员 / 自己已不是 owner / 个人租户…),
 * 合并成通用文案等于让用户猜。
 */
export async function transferTenantOwner(memberId: string): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant(`/api/iam/members/${memberId}/transfer-owner`)}`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
    },
  );

  if (!response.ok) {
    let detail = "";
    try {
      const body = (await response.json()) as { message?: string };
      if (body?.message) detail = body.message;
    } catch {
      /* 非 JSON 响应(网关层错误):保留默认文案 */
    }
    throw new ConsoleBffError(detail, response.status);
  }
}

async function postMemberStatus(
  memberId: string,
  action: "disable" | "enable",
): Promise<MemberRecord> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant(`/api/iam/members/${memberId}/${action}`)}`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
    },
  );

  if (!response.ok) {
    await throwMemberError(response, "");
  }

  return (await response.json()) as MemberRecord;
}

/** 停用 = 打标不删行(批 2 起 BFF 真停用);恢复走 enableMember。 */
export function disableMember(memberId: string): Promise<MemberRecord> {
  return postMemberStatus(memberId, "disable");
}

export function enableMember(memberId: string): Promise<MemberRecord> {
  return postMemberStatus(memberId, "enable");
}

export async function unlinkMember(memberId: string) {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant(`/api/iam/members/${memberId}`)}`,
    {
      method: "DELETE",
      credentials: "include",
      cache: "no-store",
    },
  );

  if (!response.ok) {
    await throwMemberError(response, "");
  }
}

/**
 * 应用中心磁贴：当前工作空间实际持有的产品（BFF `GET /api/me/apps`）。
 * 2026-08-30 起不再是写死的目录——控制台自己的板块入口归 config/navigation.ts。
 */
export interface ProductAppTile {
  /** product_code——磁贴身份，产品改名不变。 */
  code: string;
  name: string;
  nick: string | null;
  iconUrl: string | null;
  /**
   * 平台托管图标的版本号（内容哈希）。null = 没传过图，磁贴回落到产品字母牌。
   *
   * 只带版本不带地址：地址是固定拼法 `/api/applications/{code}/icon?v={版本}`，
   * 而版本进 URL 让这张图可以被浏览器 `immutable` 缓存一年——换图会换哈希、换
   * 地址，缓存自然失效。外链方案做不到这一半（换图不换 URL，缓存里还是旧的）。
   */
  iconVersion: string | null;
  /** 产品主页（product_webhooks.home_url）；未登记为 null，此时落到 /subscription。 */
  homeUrl: string | null;
  status: "active" | "trialing";
  planName: string;
  tier: string | null;
}

/* strict：应用中心要分得清「没订阅任何产品」（空态）和「后端挂了」（故障），
 * 两者给用户的动作完全不同；回落成空数组会把故障演成干净的空态。 */
export async function fetchMyApps(): Promise<ProductAppTile[]> {
  return readJsonStrict<ProductAppTile[]>(withTenant("/api/me/apps"));
}

export async function fetchMySubscriptions(): Promise<ConsoleSubscription[]> {
  return readJson<ConsoleSubscription[]>(
    withTenant("/api/subscription/my"),
    [],
  );
}

// ── /subscribe deep-link landing (product_200 §3.2) ────────────────────────

export interface SubscribePlanPrice {
  cycleUnit: string;
  cycleCount: number;
  price: string;
  currency: string;
}

export interface SubscribePlanOption {
  planId: string;
  planCode: string;
  planName: string;
  planVersionId: string;
  tier: string;
  prices: SubscribePlanPrice[];
  /** Primary component feature list (plan_components.features) — 权益 chips. */
  features: string[];
  /**
   * 这一档不对外公开，是凭邀请才出现在你这份阶梯里的（其他人看不到它）。
   * 不标出来，客户会当成人人可买的公开档。
   */
  inviteOnly: boolean;
}

export interface SubscribeCurrent {
  subscriptionId: string;
  status: string;
  planCode: string;
  planVersionId: string;
  tier: string | null;
  endAt: string | null;
  trialEndAt: string | null;
  autoRenew: boolean;
  /** 进行中那一次暂停；只在 status = suspended 时非 null。 */
  suspension: SubscriptionSuspension | null;
}

export interface PendingOrderSummary {
  orderId: string;
  orderNo: string;
  billNo: string | null;
  planCode: string;
  planName: string;
  productCode: string | null;
  productName: string | null;
  tier: string | null;
  cycleUnit: string;
  amount: string;
  currency: string;
  createdAt: string;
  /** 付款截止（P4）；已申报/有实收时 null。 */
  expireAt: string | null;
  /** 恢复现场用的六态（进付款页直达对应视图）。 */
  paymentState: OrderState;
}

/**
 * 续订会跨版本这件事本身，外加新旧差异（owner 2026-09-22）。
 *
 * **非空 = 续订会换版本**。差异三项可能全空（只翻了版本号、内容没变），那时不画
 * 对比表，但**仍要把 `fromPlanVersionId` 回送**——服务端那道闸门只看版本是否相同，
 * 它同时是自动续订的护栏。
 */
export interface RenewVersionChange {
  fromPlanVersionId: string;
  toPlanVersionId: string;
  prices: { cycleUnit: string; from: string | null; to: string | null }[];
  quota: { key: string; from: string | null; to: string | null }[];
  featuresAdded: string[];
  featuresRemoved: string[];
}

export interface SubscribeContext {
  intent: "subscribe" | "upgrade" | "renew" | "addon" | null;
  product: {
    code: string;
    name: string;
    /** 产品升级维护中；null = 不在维护中。 */
    maintenance: ProductMaintenance | null;
  } | null;
  targetTier: string | null;
  metric: string | null;
  current: SubscribeCurrent | null;
  pendingOrder: PendingOrderSummary | null;
  plans: SubscribePlanOption[];
  /** 见 RenewVersionChange；null = 不跨版本 / 无在用订阅 / 该套餐已退役。 */
  versionChange: RenewVersionChange | null;
  /**
   * 他在用的那个套餐已不在售（退役）。这时既不能续订，也不该把他推进一个写着
   * 「升级」的同档位假动作——界面明说下架（owner 2026-09-22）。
   */
  currentPlanRetired: boolean;
}

export interface OfflinePaymentInstructions {
  method: "bank_transfer";
  accountName: string;
  bankName: string;
  accountNo: string;
  reference: string;
}

export interface CreateOrderResult {
  status: "pending_payment" | "active";
  orderId: string | null;
  orderNo: string | null;
  billNo: string | null;
  amount: string | null;
  currency: string;
  planCode: string;
  cycleUnit: string | null;
  paymentInstructions: OfflinePaymentInstructions | null;
  subscriptionId: string | null;
  expireAt: string | null;
}

/**
 * 订单轴十态（wire contract，与 console-bff 的同名联合一字不差）。
 *
 * 原六态把三件事压掉了：已退款压进 `cancelled`（于是退过款的单显示「已取消 · 未付款」，
 * 而它付过钱）、钱只到一半、退款在路上。`partially_refunded` 暂不可达，值域先留。
 */
export type OrderState =
  | "activating"
  | "completed"
  | "paid_pending_verify"
  | "partially_paid"
  | "refunding"
  | "refunded"
  | "partially_refunded"
  | "cancelled"
  | "expired"
  | "pending_payment";

export interface MyOrder {
  /** A noncash reversal preserves payment history without asserting a cash refund. */
  noncashReversed?: boolean;
  orderId: string;
  orderNo: string;
  billNo: string | null;
  planCode: string;
  planName: string;
  tier: string | null;
  cycleUnit: string;
  amount: string;
  /** Non-voucher settlement amount; optional for older BFF deployments. */
  settlementAmount?: string;
  /** Original collected non-voucher amount, before refunds. */
  settledPaymentAmount?: string;
  currency: string;
  orderStatus: OrderState;
  /**
   * 该订单开通的订阅**现在**的状态；未履约时 null。
   *
   * 「服务在不在」看它，不看 `orderStatus`——后者走完就永远停在 completed，退订之后拿它
   * 当服务状态就是一句假话（2026-09-24 实撞：退订后两张单仍显示「服务中」）。
   */
  subscriptionStatus: string | null;
  /** 那条订阅进行中的暂停（subscriptionStatus = suspended 时非 null）；「服务状态」列按它分词。 */
  subscriptionSuspension: SubscriptionSuspension | null;
  orderType: "subscription";
  expireAt: string | null;
  paidAmount: string;
  voucherOff: string;
  createdAt: string;
  confirmedAt: string | null;
  // ── 订单表重构（product_330）展示投影：全部可视码/名称，无 UUID ──
  productCode: string | null;
  productName: string | null;
  tenantName: string | null;
  workspaceName: string | null;
  workspaceNo: string | null;
  subscriberName: string | null;
  subscriberRole: "owner" | null;
  /** 原价（折前，元字符串）。 */
  listPrice: string;
  startAt: string | null;
  endAt: string | null;
  declaredAt: string | null;
  /** 服务开通时刻（completed 单；订阅周期起算锚点）。 */
  activatedAt: string | null;
  /** Persisted order fulfillment time; absent on older BFF responses. */
  fulfilledAt?: string | null;
  /** 履约后挂上的订阅 id；未履约 null。订单菜单「退订」对它落锤。 */
  subscriptionId: string | null;
}

// ── 产品订阅总览（「我的订阅」卡 + 「新品推荐」卡，product_330）─────────────

/**
 * 产品级维护窗口（owner 2026-09-27）：升级 / 迁移期间产品「当前不可用」，未订阅的暂时
 * 不能订阅、已订阅的给时间补偿（批量暂停 / 恢复是下一步，本步只提示）。
 * 判据在服务端（product.products 两列），这里只读结果。
 */
export interface ProductMaintenance {
  /** 预计恢复时刻（ISO）；服务端读不到时 null，界面画「—」。 */
  until: string | null;
}

export interface SubscribedProduct {
  iconUrl?: string | null;
  iconVersion?: string | null;
  subscriptionId: string;
  productId: string | null;
  productCode: string | null;
  productName: string | null;
  productNick: string | null;
  /** Registered product entry; optional while older BFF deployments remain live. */
  homeUrl?: string | null;
  releaseVersion: string | null;
  /** 产品最近一次发布的时刻(ISO)。不是 updated_at——那是行审计列。 */
  releasedAt: string | null;
  planName: string;
  tier: string | null;
  seats: number | null;
  /** Optional during rolling deployment; never infer missing occupancy as zero. */
  assignedSeats?: number;
  kind: string;
  cycleUnit: string;
  status: string;
  startAt: string | null;
  endAt: string | null;
  autoRenew: boolean;
  favorite: boolean;
  /** 产品升级维护中；null = 不在维护中。 */
  maintenance: ProductMaintenance | null;
  /** 进行中那一次暂停；只在 status = suspended 时非 null。 */
  suspension: SubscriptionSuspension | null;
}

// ── payment page (product_321 §4.1) ─────────────────────────────────────────

export interface PaymentChannelInfo {
  channel: "balance" | "alipay" | "wechat" | "bank_transfer";
  balance?: string;
  currency?: string;
  enabled: boolean;
  qrAsset?: string;
  account?: {
    accountName: string;
    bankName: string;
    accountNo: string;
    reference: string;
  };
}

export interface OrderVoucherOption {
  voucherId: string;
  code: string;
  kind: "discount" | "credit_voucher";
  batchName: string;
  discountType?: "percent" | "fixed";
  discountValue?: number;
  maxOff?: string | null;
  amount?: string;
  expiresAt: string;
}

export interface OrderPaymentLeg {
  paymentId: string;
  kind: "cash" | "voucher" | "balance" | "other";
  status: string;
  amount: string;
  channel: string | null;
  createdAt: string;
}

export interface OrderDetail {
  orderId: string;
  orderNo: string;
  billNo: string | null;
  planCode: string;
  planName: string;
  productCode: string | null;
  productName: string | null;
  tier: string | null;
  cycleUnit: string;
  currency: string;
  orderState: OrderState;
  orderType: "subscription";
  createdAt: string;
  fulfilledAt?: string | null;
  expireAt: string | null;
  listPrice: string;
  paidAmount: string;
  settlementAmount?: string;
  settledPaymentAmount?: string;
  rejectReason: string | null;
  vouchers: OrderVoucherOption[];
  legs: OrderPaymentLeg[];
  paymentChannels: PaymentChannelInfo[];
  /** 退款单（product_330 §5）：最近一张；null = 没申请过。部署偏斜下可能缺字段。 */
  refund?: OrderRefundView | null;
}

/** 客户可见的退款单投影（product_330 §5）。 */
export interface OrderRefundView {
  refundNo: string;
  amount: string;
  currency: string;
  reason: string | null;
  /** `failed` = 打款失败，钱没退回去（2026-09-25 补；此前它显示成「已通过」）。 */
  stage: "requested" | "approved" | "rejected" | "refunded" | "failed";
  auditRemark: string | null;
  requestedAt: string;
  auditedAt: string | null;
  refundedAt: string | null;
}

export interface RefundEligibility {
  eligible: boolean;
  reasons: string[];
  /** 可退金额：按已消耗配额折算后的数（2026-09-25 起不再恒等于实付）。 */
  amount: string;
  currency: string;
  /** 本单实付（折算前）。 */
  paidAmount: string;
  /** 已消耗配额对应的那一份，不退。 */
  keptAmount: string;
  windowEndsAt: string | null;
  usageRatio: number;
  windowHours: number;
  maxUsageRatio: number;
}

export async function fetchRefundEligibility(
  orderId: string,
): Promise<RefundEligibility | null> {
  return readJson<RefundEligibility | null>(
    `/api/subscription/orders/${encodeURIComponent(orderId)}/refund-eligibility`,
    null,
  );
}

export async function requestOrderRefund(
  orderId: string,
  reason: string,
): Promise<OrderRefundView> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/subscription/orders/${encodeURIComponent(orderId)}/refund-request`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason }),
    },
  );
  if (!response.ok) {
    throw new ConsoleBffError(
      await extractErrorMessage(response, ""),
      response.status,
    );
  }
  return (await response.json()) as OrderRefundView;
}

export interface OrderQuote {
  listPrice: string;
  discountOff: string;
  payable: string;
  paidAmount: string;
  voucherOff: string;
  balanceOff: string;
  cashDue: string;
  discountApplicable: boolean;
}

export interface DeclareResult {
  outcome:
    | "declared"
    | "already_declared"
    | "activated"
    | "activating"
    | "already_settled";
  cashDue: string;
  paymentId: string | null;
}

/** strict(批 1):400/404 由页面画「订单不存在」,其余错误画「读取失败 + 重试」。 */
export async function fetchOrderDetail(orderId: string): Promise<OrderDetail> {
  return readJsonStrict<OrderDetail>(
    `/api/subscription/orders/${encodeURIComponent(orderId)}`,
  );
}

export async function quoteOrder(
  orderId: string,
  body: {
    discountVoucherId?: string;
    creditVoucherId?: string;
    useBalance?: boolean;
  },
): Promise<OrderQuote> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/subscription/orders/${encodeURIComponent(orderId)}/quote`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  if (!response.ok) {
    throw new ConsoleBffError(
      await extractErrorMessage(response, ""),
      response.status,
    );
  }
  return (await response.json()) as OrderQuote;
}

export async function declareOrderPayment(
  orderId: string,
  body: {
    payChannel: "balance" | "alipay" | "bank_transfer";
    discountVoucherId?: string;
    creditVoucherId?: string;
    payerName?: string;
    transactionNo?: string;
    remark?: string;
  },
): Promise<DeclareResult> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/subscription/orders/${encodeURIComponent(orderId)}/payment-declare`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  if (!response.ok) {
    throw new ConsoleBffError(
      await extractErrorMessage(response, ""),
      response.status,
    );
  }
  return (await response.json()) as DeclareResult;
}

export async function fetchCredits(): Promise<{
  balance: string;
  currency: string;
} | null> {
  return readJsonStrict<{ balance: string; currency: string } | null>(
    "/api/subscription/credits",
  );
}

/**
 * Read current-month unpaid postpaid business without substituting paid totals.
 * @returns Amount and currency still due for the authenticated tenant.
 * @throws When the billing read is unavailable or not authorized.
 */
export async function fetchMonthlyBill(): Promise<{
  balance: string;
  currency: string;
}> {
  return readJsonStrict<{ balance: string; currency: string }>(
    "/api/subscription/monthly-bill",
  );
}

/**
 * Subscription lifecycle actions (`POST /api/subscription/actions`).
 *
 * `upgrade` is deliberately not exposed here: it requires a `planId`, and
 * picking a plan is the whole job of the /subscribe ladder — routing there is
 * both simpler and the flow the product already has. This helper covers the
 * three actions that need no plan choice. The server also emails a
 * confirmation; failures there do not block the action.
 */
/**
 * 客户自助能对订阅做的事（2026-09-25 收窄到只剩退订）。
 *
 * pause / resume 已从 BFF 值域删掉：暂停是平台动作，而「控制 resume 就是控制
 * 暂停」——旧的 resume 不判是谁暂停的，平台因违规停服后客户自己就能拿回去。
 * 这边一并收，免得界面层还能构造出一个服务端已经不收的动作。
 */
export type SubscriptionLifecycleAction = "cancel";

export async function executeSubscriptionAction(payload: {
  subscriptionId: string;
  action: SubscriptionLifecycleAction;
  reason?: string;
}): Promise<ConsoleSubscription> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${withTenant("/api/subscription/actions")}`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  if (!response.ok) {
    let message = `Request failed: ${response.status}`;
    try {
      const body = (await response.json()) as { message?: string };
      if (body?.message) message = body.message;
    } catch {
      /* keep the status-based message */
    }
    throw new ConsoleBffError(message, response.status);
  }
  return (await response.json()) as ConsoleSubscription;
}

export interface ConsoleQuotaMetric {
  used: number;
  limit: number;
}

export interface ConsoleQuotaUsage {
  storage: ConsoleQuotaMetric;
  aiCredit: ConsoleQuotaMetric;
}

/* strict（2026-08-30）：原先失败回落 used:0/limit:0，在工作台与头部面板上会
 * 渲染成一个像真的「0 / 0」，把「读不到」伪装成「没有额度」。消费方
 * （DashboardPage / ConsoleAppShell → TenantPanel）各自呈现不可用态。 */
export async function fetchQuotaUsage(): Promise<ConsoleQuotaUsage> {
  return readJsonStrict<ConsoleQuotaUsage>("/api/subscription/quota-usage");
}

/** Current commercial facts for a product in the session's active workspace. */
export interface WorkspaceEntitlement {
  productCode: string;
  productName?: string;
  tier: string | null;
  status: string | null;
  bundled: boolean;
  limits: Record<string, number>;
}

/** Read entitlement facts, allowing the caller to distinguish failures from empty coverage. */
export async function fetchEntitlements(
  signal?: AbortSignal,
): Promise<WorkspaceEntitlement[]> {
  const rows = await readJsonStrict<unknown>(
    "/api/subscription/entitlements",
    signal,
  );
  if (!Array.isArray(rows) || !rows.every(isWorkspaceEntitlement)) {
    throw new ConsoleBffError("Invalid workspace entitlements response", 502);
  }
  return rows;
}

function isWorkspaceEntitlement(row: unknown): row is WorkspaceEntitlement {
  if (typeof row !== "object" || row === null) return false;
  const { productCode, productName, tier, status, bundled, limits } =
    row as Record<string, unknown>;
  return (
    typeof productCode === "string" &&
    (productName === undefined || typeof productName === "string") &&
    (tier === null || typeof tier === "string") &&
    (status === null || typeof status === "string") &&
    typeof bundled === "boolean" &&
    typeof limits === "object" &&
    limits !== null &&
    !Array.isArray(limits) &&
    Object.values(limits).every(
      (limit) => typeof limit === "number" && Number.isFinite(limit),
    )
  );
}

export async function fetchSubscribeContext(params: {
  product?: string | undefined;
  intent?: string | undefined;
  targetTier?: string | undefined;
  metric?: string | undefined;
}): Promise<SubscribeContext> {
  const qs = new URLSearchParams();
  if (params.product) qs.set("product", params.product);
  if (params.intent) qs.set("intent", params.intent);
  if (params.targetTier) qs.set("target_tier", params.targetTier);
  if (params.metric) qs.set("metric", params.metric);
  // strict(批 1c):读失败抛 ConsoleBffError,页面画「读取失败 + 重试」;此前一律回 null,
  // 与「未知产品 / 意图」一样被静默跳回订阅总览,用户看不到任何理由。
  const ctx = await readJsonStrict<SubscribeContext>(
    `/api/subscription/subscribe-context?${qs.toString()}`,
  );
  // 部署偏斜防护：门户先于 BFF 发布时旧响应没有 features / inviteOnly 字段。
  for (const plan of ctx.plans) {
    plan.features = (plan as { features?: string[] }).features ?? [];
    plan.inviteOnly = (plan as { inviteOnly?: boolean }).inviteOnly ?? false;
  }
  /* 同上：回落成「不跨版本、未退役」——即这两个字段之前的行为。不会凭空拦住正常
     续订，也不会凭空把在售套餐标成下架。 */
  ctx.versionChange =
    (ctx as { versionChange?: RenewVersionChange | null }).versionChange ??
    null;
  ctx.currentPlanRetired =
    (ctx as { currentPlanRetired?: boolean }).currentPlanRetired === true;
  /* 同上：维护窗口字段（2026-09-27）旧响应没有 → 回落成「不在维护中」，即它之前的行为。 */
  if (ctx.product) {
    ctx.product.maintenance =
      (ctx.product as { maintenance?: ProductMaintenance | null })
        .maintenance ?? null;
  }
  return ctx;
}

async function extractErrorMessage(
  response: Response,
  fallback: string,
): Promise<string> {
  try {
    const b = (await response.json()) as { message?: string | string[] };
    if (Array.isArray(b.message)) return b.message[0] ?? fallback;
    if (typeof b.message === "string") return b.message;
  } catch {
    /* non-JSON */
  }
  return fallback;
}

/**
 * Create a subscription order (product_320). Free tier activates instantly
 * (status="active"); paid tiers create a pending offline order (status=
 * "pending_payment") returning the order no + bank-transfer instructions.
 */
/** 升级折抵报价（product_330 §4.1）：金额两位小数字符串。 */
export interface UpgradeQuote {
  listPrice: string;
  credit: string;
  creditTime: string;
  creditUsage: string;
  payable: string;
  leftover: string;
  currency: string;
  daysLeft: number;
  daysTotal: number;
  /** 剩余消耗性配额比 [0,1] */
  usageRemainingRatio: number;
  consumableShare: number;
}

/** 零副作用：确认页展示折抵；下单时服务端用同一函数再算一次落库。strict(批 1c):
 *  失败抛出,确认页要把「没算出来」说出来,不能静默按原价显示成「没折抵」。 */
export async function fetchUpgradeQuote(params: {
  subscriptionId: string;
  planVersionId: string;
  cycleUnit: "month" | "year";
}): Promise<UpgradeQuote> {
  const qs = new URLSearchParams(params);
  return readJsonStrict<UpgradeQuote>(
    `/api/subscription/upgrade-quote?${qs.toString()}`,
  );
}

export async function createSubscriptionOrder(body: {
  /** Reuse for retries of the same purchase confirmation. */
  idempotencyKey?: string;
  productCode: string;
  planVersionId: string;
  cycleUnit: "month" | "year";
  intent: "new" | "renew" | "upgrade";
  upgradeOfSubscriptionId?: string;
  /** 自动续费 opt-in（owner 2026-09-03）：确认页开关，默认关。 */
  autoRenew: boolean;
  /**
   * 跨版本续订的确认（owner 2026-09-22）：把 `versionChange.fromPlanVersionId`
   * 原样回送，表示差异已呈现给客户。服务端比对它与原订阅当前钉着的版本，不等就拒
   * ——期间若又发布了新版，旧确认失效。
   */
  acceptVersionChangeFrom?: string;
}): Promise<CreateOrderResult> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/subscription/orders`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  if (!response.ok) {
    throw new ConsoleBffError(
      await extractErrorMessage(response, ""),
      response.status,
    );
  }
  return (await response.json()) as CreateOrderResult;
}

export async function fetchMyOrders(): Promise<MyOrder[]> {
  return readJsonStrict<MyOrder[]>("/api/subscription/orders");
}

export async function fetchSubscribedProducts(): Promise<SubscribedProduct[]> {
  const list = await readJsonStrict<SubscribedProduct[]>(
    "/api/subscription/subscribed-products",
  );
  /* 部署偏斜防护：维护窗口字段（2026-09-27）旧响应没有 → 视为不在维护中。 */
  for (const item of list) {
    item.maintenance =
      (item as { maintenance?: ProductMaintenance | null }).maintenance ?? null;
  }
  return list;
}

/** 收藏开关（★，幂等）。favorite=true 收藏 / false 取消。 */
export async function setProductFavorite(
  productCode: string,
  favorite: boolean,
): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/subscription/favorites/${encodeURIComponent(productCode)}`,
    {
      method: favorite ? "POST" : "DELETE",
      credentials: "include",
      cache: "no-store",
    },
  );
  if (!response.ok) {
    throw new ConsoleBffError(
      await extractErrorMessage(response, ""),
      response.status,
    );
  }
}

export async function cancelSubscriptionOrder(
  orderId: string,
  reason?: string,
): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/subscription/orders/${encodeURIComponent(orderId)}/cancel`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reason ? { reason } : {}),
    },
  );
  if (!response.ok) {
    throw new ConsoleBffError(
      await extractErrorMessage(response, ""),
      response.status,
    );
  }
}

// ── 账单管理页（product_331）：BFF 重写后的一手视图，不再需要 wire 适配 ──
// 批 4:首页「最近发票」改读同一份 /api/billing/bills,旧的 /api/billing/invoices
// 透传适配(RawBillRecord → ConsoleInvoice)随之退役;BFF 端点保留(X8)。

export interface ConsoleBillingSummary {
  total: number;
  paid: number;
  /** 待收款合集：unpaid + paying + partial。 */
  unpaid: number;
  overdue: number;
  cancelled: number;
  /** 累计实收（元字符串）。 */
  paidTotal: string;
  /** 本自然月实付（元字符串）；收付实现制，年付后的月份为 0 是对的。 */
  paidThisMonth: string;
  currency: string;
}

/** 账单行：可视码 + 账期 + 金额三段 + 状态（日期 ISO）。 */
export interface ConsoleBill {
  invoiceStatus?: string | null;
  invoiceFileUrl?: string | null;
  id: string;
  billNo: string;
  billCycle: string;
  cycleStartDate: string | null;
  cycleEndDate: string | null;
  billType: string | null;
  totalAmount: string;
  discountAmount: string;
  payableAmount: string;
  paidAmount: string;
  currency: string;
  billStatus: string;
  paidAt: string | null;
  createdAt: string;
}

/* 批 0b:账单 / 配额 / 用量 / 订阅四页的读全部改 strict——失败要显影成 Error 态,
 * 不能再回落成空数组或零值对象让页面画出「0 B / 0 B」这种像真的假零。 */
export async function fetchBillingSummary(): Promise<ConsoleBillingSummary> {
  return readJsonStrict<ConsoleBillingSummary>(
    withTenant("/api/billing/overview"),
  );
}

/** 账单分页(批 3:服务端分页,total 由库数;此前一次拉 100 条页面里翻)。 */
export interface ConsoleBillPage {
  items: ConsoleBill[];
  total: number;
  page: number;
  pageSize: number;
}

export async function fetchBills(
  page = 1,
  pageSize = 10,
): Promise<ConsoleBillPage> {
  return readJsonStrict<ConsoleBillPage>(
    withTenant(`/api/billing/bills?page=${page}&pageSize=${pageSize}`),
  );
}

export async function fetchMyWorkspaces(): Promise<ConsoleWorkspaceItem[]> {
  return readJsonStrict<ConsoleWorkspaceItem[]>("/api/me/workspaces");
}

/** 我的账号页「设为默认」:每次登录后默认进入的租户(目标须是本人所在租户)。 */
export async function setDefaultTenant(tenantId: string): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/me/tenants/${encodeURIComponent(tenantId)}/default`,
    { method: "PUT", credentials: "include", cache: "no-store" },
  );
  if (!response.ok) {
    throw new ConsoleBffError("Set default tenant failed", response.status);
  }
}

export async function fetchOrganizationProfile(): Promise<ConsoleOrganizationProfile | null> {
  return readJson<ConsoleOrganizationProfile | null>(
    withTenant("/api/me/organization"),
    null,
  );
}

/** Create/update the active tenant's profile; returns the merged view. */
export async function updateOrganization(
  payload: OrganizationProfileUpdate,
): Promise<ConsoleOrganizationProfile> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/me/organization`,
    {
      method: "PUT",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  if (!response.ok) {
    throw new ConsoleBffError("Organization update failed", response.status);
  }
  return (await response.json()) as ConsoleOrganizationProfile;
}

/** Upload the tenant logo (raw image bytes); returns the new content hash. */
/** 个人租户转为组织租户(批 5c-2);不可回退。 */
export async function convertTenantToOrganization(name: string): Promise<{
  tenantId: string;
  name: string;
  tenantNo: string | null;
  newPersonalTenantId: string;
  newPersonalTenantNo: string | null;
}> {
  return writeJson("/api/me/organization/convert", "POST", {
    name,
    acknowledged: true,
  });
}

/** 注销资格快照(阻断 / 确认 / 连带动作)。strict:读失败要显影。 */
export async function fetchTenantClosure(): Promise<TenantClosureState> {
  return readJsonStrict<TenantClosureState>("/api/me/organization/closure");
}

/** 注销组织租户;不可回退。会话随后回落到个人租户。 */
export async function requestTenantClosure(
  confirmName: string,
): Promise<TenantClosureState> {
  return writeJson<TenantClosureState>("/api/me/organization/closure", "POST", {
    acknowledged: true,
    confirmName,
  });
}

export async function uploadOrgLogo(file: Blob): Promise<{ logoHash: string }> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/me/organization/logo`,
    {
      method: "PUT",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": file.type || "application/octet-stream" },
      body: file,
    },
  );
  if (!response.ok) {
    throw new ConsoleBffError("Logo upload failed", response.status);
  }
  return (await response.json()) as { logoHash: string };
}

/** Remove the tenant logo. */
export async function deleteOrgLogo(): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/me/organization/logo`,
    { method: "DELETE", credentials: "include", cache: "no-store" },
  );
  if (!response.ok) {
    throw new ConsoleBffError("Logo delete failed", response.status);
  }
}

/**
 * 本人所在任一租户的标识 URL(按内容哈希版本化)——我的账号页所在租户列表、
 * 顶栏租户面板画头像用;非成员 404。当前租户的另有 `orgLogoUrl`(租户信息页)。
 */
export function tenantLogoUrl(tenantId: string, logoHash: string): string {
  return `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/me/tenants/${encodeURIComponent(tenantId)}/logo?v=${encodeURIComponent(logoHash)}`;
}

/** Versioned URL for the active tenant's logo (cache-busted by content hash). */
export function orgLogoUrl(logoHash: string): string {
  return `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/me/organization/logo?v=${encodeURIComponent(
    logoHash,
  )}`;
}

/** Check central validity without loading user, tenant, or permission projections. */
export async function hasActiveSession(
  signal: AbortSignal = AbortSignal.timeout(15_000),
): Promise<boolean | null> {
  try {
    // RP session probe: /auth/session lives at the BFF root (outside /api/*),
    // returns 200 with verified claims when the OIDC-RP session is active, 401
    // otherwise. See identity-platform-architecture.md §9.
    const response = await fetch(
      `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/auth/session`,
      {
        credentials: "include",
        cache: "no-store",
        signal,
      },
    );

    if (response.ok) return true;
    if (response.status === 401 || response.status === 403) return false;
    return null;
  } catch {
    return null;
  }
}

export async function restoreSession(): Promise<SessionSnapshot> {
  // Bound the whole reconciliation, including a proxy that stalls after headers.
  const signal = AbortSignal.timeout(15_000);
  const active = await hasActiveSession(signal);
  if (active === null) {
    throw new ConsoleBffError("Console BFF is unavailable.", 503);
  }

  if (!active) {
    return ANONYMOUS_SESSION;
  }

  const [user, tenant, tenantOptions, capabilities] = await Promise.all([
    readJsonStrict<ConsoleUser | null>("/api/me", signal),
    readJsonStrict<TenantContext | null>("/api/tenant-context", signal),
    readJsonStrict<TenantContext[]>("/api/tenant-context/options", signal),
    readJsonStrict<Capability[]>("/api/capabilities", signal),
  ]);

  const snapshot = {
    isAuthenticated: Boolean(user),
    user,
    tenant,
    tenantOptions,
    capabilities,
  };

  return snapshot;
}

/**
 * 切换活跃租户的入口 URL(identity/080 §2.8)。这是一次**顶层导航**而不是 fetch:
 * console-bff 预检成员关系 → 302 IdP 静默重授权(prompt=none + tenant_hint)→
 * /auth/callback 建新 RP 会话(新 active_org)→ 回到 returnTo,页面整体重载到新租户。
 * IdP 必须收到中央会话 cookie 才能静默发码,所以不能走 XHR。
 * 此前这里 POST 到一个早已退役的 /api/auth/tenant/switch,切换从未生效。
 */
export function buildTenantSwitchUrl(
  tenantId: string,
  returnTo: string,
): string {
  const params = new URLSearchParams({ tenantId, returnTo });
  return `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/auth/switch-tenant?${params.toString()}`;
}

/**
 * 切换活跃工作空间的入口 URL(owner 2026-09-09)。与切租户**同一条链路、同一个理由**:
 * 顶层导航而不是 fetch——IdP 要收到中央会话 cookie 才能静默发码。
 *
 * console-bff 预检「我能进这个工作空间吗」→ 302 IdP(prompt=none + workspace_hint)
 * → /auth/callback 建新 RP 会话(新 active_workspace)→ 回到 returnTo。
 */
export function buildWorkspaceSwitchUrl(
  workspaceId: string,
  returnTo: string,
): string {
  const params = new URLSearchParams({ workspaceId, returnTo });
  return `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/auth/switch-workspace?${params.toString()}`;
}

/**
 * Absolute URL of the RP logout entry on console-bff (top-level GET). It drops
 * the local RP session, then redirects to the IdP end_session (single-logout) →
 * unified accounts post-logout page with mode=signout. For console clients the
 * post-logout page routes the user to the website home. The browser must
 * top-level-navigate here (not fetch) so vx_sid reaches the IdP.
 * See identity-platform-access-topology.md §5.
 */
export function buildLogoutUrl(): string {
  return `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/auth/logout`;
}

/**
 * Absolute URL of the RP switch-user entry on console-bff (top-level GET). Same
 * session teardown as /auth/logout but signals mode=switch to the accounts
 * post-logout page, which immediately redirects to this RP's /auth/login so the
 * user can sign in as a different account.
 */
export function buildSwitchUrl(): string {
  return `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/auth/switch`;
}

/* ── 全局搜索（header ⌘K）───────────────────────────────────────────────── */

export type SearchResultKind = "member" | "invoice";

export interface GlobalSearchItem {
  kind: SearchResultKind;
  id: string;
  label: string;
  description?: string;
  meta?: string;
  /** 目标路径由 BFF 给出，前端不拼——路由形状变了只改一处。 */
  href: string;
}

export interface GlobalSearchResponse {
  query: string;
  items: GlobalSearchItem[];
  /** true = 查询串太短，后端没检索（跟"检索了但没命中"不是一回事）。 */
  skipped: boolean;
}

/**
 * 走 `readJsonStrict` 而非 `readJson`：搜索面板要能区分"后端挂了"和"没搜到"。
 * 降级成空数组会让服务不可用长得跟无结果一模一样，用户以为数据不存在。
 * 调用方负责 catch 并渲染自己的错误态。
 */
export async function searchConsole(
  query: string,
  signal?: AbortSignal,
): Promise<GlobalSearchResponse> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/search?q=${encodeURIComponent(query)}`,
    {
      credentials: "include",
      cache: "no-store",
      ...(signal ? { signal } : {}),
    },
  );
  if (!response.ok) {
    throw new ConsoleBffError(
      `Request failed: ${response.status}`,
      response.status,
    );
  }
  return (await response.json()) as GlobalSearchResponse;
}

// ============================================================================
// Quota overview (配额管理页 /quotas — GET /api/quota/overview)
// ============================================================================

export interface ConsoleQuotaPool {
  metric: string;
  /** subscription / manual_override / ws_base / addon_purchase */
  source: string;
  productCode: string | null;
  productName: string | null;
  limit: number;
  used: number;
  remaining: number;
  resetPeriod: string;
  expiresAt: string | null;
  /** 运营授予的原因（`source = "manual_override"` 才有值） */
  grantReason: string | null;
  /** 本池生效时刻；与 `expiresAt` 一起才画得出周期进度 */
  effectiveAt: string | null;
}

export interface ConsoleStorageSlice {
  productCode: string;
  productName: string;
  usedBytes: number;
  observedAt: string;
}

export interface ConsoleProductQuota {
  productCode: string;
  productName: string;
  metrics: {
    metric: string;
    limit: number;
    used: number;
    remaining: number;
    resetPeriod: string;
  }[];
  storageUsedBytes: number | null;
}

export interface ConsoleQuotaOverview {
  storage: {
    limitBytes: number;
    usedBytes: number;
    /** 不钳制:负值 = 超冲(产品侧准入自愈,展示要能表达) */
    remainingBytes: number;
    sources: ConsoleQuotaPool[];
    slices: ConsoleStorageSlice[];
  };
  aiCredit: {
    limit: number;
    used: number;
    remaining: number;
    pools: ConsoleQuotaPool[];
    sharingProducts: { productCode: string; productName: string }[];
  };
  products: ConsoleProductQuota[];
}

/* strict(批 0b):此前失败回落成全零总览,配额页画出「0 B / 0 B」这种像真的假零。 */
export async function fetchQuotaOverview(): Promise<ConsoleQuotaOverview> {
  return readJsonStrict<ConsoleQuotaOverview>("/api/quota/overview");
}

// ============================================================================
// Usage analytics (用量分析页 /usage — GET /api/usage/*)
// ============================================================================

export type ConsoleUsageWindow = "hour" | "day" | "week" | "month";

/** All dimensions use the server's exact half-open range and snapshot. */
export interface ConsoleUsageAnalytics {
  window: ConsoleUsageWindow;
  metric: string;
  from: string;
  to: string;
  bucketZone: string;
  zoneFallback: boolean;
  /** Hour keys are UTC; other period labels belong to bucketZone. */
  buckets: { period: string; total: number }[];
  products: { productCode: string; productName: string; total: number }[];
  members: {
    userNo: string | null;
    userName: string | null;
    total: number;
    eventCount: number;
  }[];
}

/**
 * Fetch the global scope once for all usage charts.
 * @param window - Natural-period preset, including the current partial period.
 * @returns The authenticated workspace's analytics snapshot.
 */
export function fetchUsageAnalytics(
  window: ConsoleUsageWindow,
): Promise<ConsoleUsageAnalytics> {
  return readJsonStrict<ConsoleUsageAnalytics>(
    `/api/usage/analytics?window=${window}`,
  );
}

export interface ConsoleUsageTrendBucket {
  /**
   * 桶键:hour `YYYY-MM-DD HH:00`(UTC 小时)/ day、week(ISO 周一)`YYYY-MM-DD` /
   * month `YYYYMM` / year `YYYY`。窗口内每个周期都有一桶(无数据补零)。day 档的
   * 日期语义跟随 `ConsoleUsageTrend.bucketZone`,其余档位恒为 UTC。
   */
  period: string;
  total: number;
  byProduct: { productCode: string; productName: string; total: number }[];
}

export interface ConsoleUsageTrend {
  metric: string;
  granularity: string;
  /** 桶边界所在时区(IANA):'UTC' 或账号里设置的时区;只有 day 档才可能不是 UTC。 */
  bucketZone: string;
  /** 账号里设置的时区(原样);null = 未设置。hour 档轴标按它换算——除非 zoneFallbackReason = 'unsupported'。 */
  userZone: string | null;
  /**
   * bucketZone ≠ userZone 的原因;null = 已按你的时区(或没设 / 设的就是 UTC)。
   * retention = 窗口超过可重切的天数;granularity = 周/月/年一律 UTC;
   * unsupported = 账号里的时区认不出(对每个档位都报,优先级最高;见到它就别拿 userZone 标轴)。
   */
  zoneFallbackReason: "retention" | "granularity" | "unsupported" | null;
  buckets: ConsoleUsageTrendBucket[];
}

export interface ConsoleUsageEvent {
  at: string;
  productCode: string;
  productName: string;
  metric: string;
  /** 实扣量 */
  amount: number;
  /** 申请量;与 amount 不等 = 这次没能全额扣到(超额准入自愈)。null = 未记录 */
  requestedAmount: number | null;
  /** null = 产品未归集用户(容错桶) */
  userName: string | null;
  /** 终端用户可视码;null = 未归集 */
  userNo: string | null;
  requestId: string | null;
}

export interface ConsoleUsageMember {
  /** null = 未归集桶 */
  userName: string | null;
  /** 可视码;null = 未归集桶。调用记录页按它筛成员 */
  userNo: string | null;
  total: number;
  eventCount: number;
  lastAt: string;
}

export async function fetchUsageTrend(
  granularity: string,
  span?: number,
): Promise<ConsoleUsageTrend> {
  const spanQ = span ? `&span=${span}` : "";
  return readJsonStrict<ConsoleUsageTrend>(
    `/api/usage/trend?granularity=${encodeURIComponent(granularity)}${spanQ}`,
  );
}

/**
 * 一页调用记录 + **筛选后全集**的合计。
 *
 * `total` / `totalAmount` 不随分页变——它们是客户拿去跟配额页、账单对数的那个数,
 * 也是调用记录页存在的理由(owner 2026-09-07:「一定程度上解决客户对计量正确性的质疑」)。
 */
export interface ConsoleUsageEvents {
  items: ConsoleUsageEvent[];
  total: number;
  totalAmount: number;
  page: number;
  pageSize: number;
  /** 服务端实际生效的时间窗(ISO) */
  from: string;
  to: string;
}

/** 调用记录筛选;字段留空即不收窄(服务端形状不合的值一律当没传)。 */
export interface ConsoleUsageEventsQuery {
  /** `YYYY-MM-DD`,含当天 */
  from?: string;
  to?: string;
  product?: string;
  metric?: string;
  /** 成员可视码,或 `"unattributed"` 单筛未归集那一桶 */
  user?: string;
  requestId?: string;
  page?: number;
  pageSize?: number;
}

export async function fetchUsageEvents(
  query: ConsoleUsageEventsQuery = {},
): Promise<ConsoleUsageEvents> {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== "") params.set(k, String(v));
  }
  const qs = params.toString();
  return readJsonStrict<ConsoleUsageEvents>(
    `/api/usage/events${qs ? `?${qs}` : ""}`,
  );
}

export async function fetchUsageMembers(
  days = 30,
): Promise<ConsoleUsageMember[]> {
  return readJsonStrict<ConsoleUsageMember[]>(
    `/api/usage/members?days=${days}`,
  );
}

// ============================================================================
// Addon packs (加油包/扩展包 — /api/quota/addon-*)
// ============================================================================

export interface ConsoleAddonPack {
  packCode: string;
  packName: string;
  metricKey: string;
  amount: number;
  validityDays: number;
  price: string;
  currency: string;
}

export interface ConsoleAddonOrder {
  orderNo: string;
  billNo: string | null;
  packCode: string;
  packName: string;
  metricKey: string;
  amount: number;
  price: string;
  currency: string;
  status: "pending_payment" | "completed" | "cancelled";
  validityDays: number;
  paymentDeclared: boolean;
  /** 未申报待支付单的付款截止(ISO);其余为 null */
  expireAt: string | null;
  activatedAt: string | null;
  validUntil: string | null;
  createdAt: string;
}

export async function fetchAddonPacks(): Promise<ConsoleAddonPack[]> {
  return readJsonStrict<ConsoleAddonPack[]>("/api/quota/addon-packs");
}

export async function fetchAddonOrders(): Promise<ConsoleAddonOrder[]> {
  return readJsonStrict<ConsoleAddonOrder[]>("/api/quota/addon-orders");
}

/** 下单失败要把 409(已有待支付单)等报文透给用户 → strict,调用方 catch。 */
export async function createAddonOrder(packCode: string): Promise<{
  order: ConsoleAddonOrder;
  paymentChannels: PaymentChannelInfo[];
}> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/quota/addon-orders`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ packCode }),
    },
  );
  if (!response.ok) {
    let message = `Request failed: ${response.status}`;
    try {
      const body = (await response.json()) as { message?: string };
      if (body?.message) message = body.message;
    } catch {
      /* keep the status message */
    }
    throw new ConsoleBffError(message, response.status);
  }
  return (await response.json()) as {
    order: ConsoleAddonOrder;
    paymentChannels: PaymentChannelInfo[];
  };
}

export async function fetchAddonPaymentChannels(
  orderNo: string,
): Promise<PaymentChannelInfo[]> {
  return readJson<PaymentChannelInfo[]>(
    `/api/quota/addon-orders/${encodeURIComponent(orderNo)}/payment-channels`,
    [],
  );
}

export async function declareAddonPayment(
  orderNo: string,
  input: { payerName?: string; transactionNo?: string; remark?: string },
): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/quota/addon-orders/${encodeURIComponent(orderNo)}/payment-declare`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  if (!response.ok) {
    throw new ConsoleBffError(
      await extractErrorMessage(response, ""),
      response.status,
    );
  }
}

/** 取消加油包订单;失败抛 ConsoleBffError(报文透传)。 */
export async function cancelAddonOrder(orderNo: string): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/quota/addon-orders/${encodeURIComponent(orderNo)}/cancel`,
    { method: "POST", credentials: "include" },
  );
  if (!response.ok) {
    throw new ConsoleBffError(
      await extractErrorMessage(response, ""),
      response.status,
    );
  }
}

// ============================================================================
// Invoicing (发票 — /api/billing/addresses + /api/billing/receipts)
// ============================================================================

export interface ConsoleBillingAddress {
  id: string;
  invoiceTaxType: "general" | "special";
  title: string;
  taxNo: string | null;
  phone: string | null;
  address: string | null;
  bankName: string | null;
  bankAccount: string | null;
  isDefault: boolean;
}

export interface ConsoleInvoiceReceipt {
  bills?: { id: string; billNo: string; amount: string }[];
  id: string;
  invoiceNo: string;
  billId: string;
  billNo: string | null;
  invoiceType: string;
  invoiceTaxType: string;
  invoiceTitle: string;
  invoiceAmount: string;
  currency: string;
  invoiceStatus: string;
  statusRemark: string | null;
  invoiceFileUrl: string | null;
  expressCompany: string | null;
  expressNo: string | null;
  issuedAt: string | null;
  sendAt: string | null;
  createdAt: string;
}

export interface ConsoleBillingAddressInput {
  invoiceTaxType: "general" | "special";
  title: string;
  taxNo?: string;
  phone?: string;
  address?: string;
  bankName?: string;
  bankAccount?: string;
  isDefault?: boolean;
}

export async function fetchBillingAddresses(): Promise<
  ConsoleBillingAddress[]
> {
  return readJsonStrict<ConsoleBillingAddress[]>("/api/billing/addresses");
}

export async function fetchInvoiceReceipts(): Promise<ConsoleInvoiceReceipt[]> {
  return readJsonStrict<ConsoleInvoiceReceipt[]>("/api/billing/receipts");
}

/** 写路径共用:非 2xx 时把 BFF 报文透给用户(校验/冲突信息可读)。 */
async function writeJson<T>(
  path: string,
  method: "POST" | "PATCH" | "DELETE",
  body?: unknown,
): Promise<T> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${path}`,
    {
      method,
      credentials: "include",
      ...(body !== undefined
        ? {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    },
  );
  if (!response.ok) {
    let message = `Request failed: ${response.status}`;
    try {
      const parsed = (await response.json()) as { message?: string };
      if (parsed?.message) message = parsed.message;
    } catch {
      /* keep the status message */
    }
    throw new ConsoleBffError(message, response.status);
  }
  return (await response.json()) as T;
}

export async function createBillingAddress(
  input: ConsoleBillingAddressInput,
): Promise<ConsoleBillingAddress> {
  return writeJson<ConsoleBillingAddress>(
    "/api/billing/addresses",
    "POST",
    input,
  );
}

export async function updateBillingAddress(
  id: string,
  input: ConsoleBillingAddressInput,
): Promise<ConsoleBillingAddress> {
  return writeJson<ConsoleBillingAddress>(
    `/api/billing/addresses/${encodeURIComponent(id)}`,
    "PATCH",
    input,
  );
}

export async function setDefaultBillingAddress(id: string): Promise<void> {
  await writeJson<{ ok: true }>(
    `/api/billing/addresses/${encodeURIComponent(id)}/default`,
    "POST",
  );
}

export async function deleteBillingAddress(id: string): Promise<void> {
  await writeJson<{ ok: true }>(
    `/api/billing/addresses/${encodeURIComponent(id)}`,
    "DELETE",
  );
}

/** Submit a single or merged application; the server calculates the amount. */
export async function applyInvoiceReceipt(input: {
  billIds: string[];
  addressId: string;
  invoiceType: string;
}): Promise<ConsoleInvoiceReceipt> {
  return writeJson<ConsoleInvoiceReceipt>(
    "/api/billing/receipts",
    "POST",
    input,
  );
}

/** 加油包订单详情(支付页数据源);strict(批 1):400/404 = 不存在,其余 = 读取失败。 */
export async function fetchAddonOrderDetail(orderNo: string): Promise<{
  order: ConsoleAddonOrder;
  paymentChannels: PaymentChannelInfo[];
}> {
  return readJsonStrict<{
    order: ConsoleAddonOrder;
    paymentChannels: PaymentChannelInfo[];
  }>(`/api/quota/addon-orders/${encodeURIComponent(orderNo)}`);
}

/** 到期不续 / 恢复续费(P0 订阅自助);失败抛 ConsoleBffError(报文透传)。 */
export async function setSubscriptionAutoRenew(
  subscriptionId: string,
  enabled: boolean,
): Promise<boolean> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/subscription/subscriptions/${encodeURIComponent(subscriptionId)}/auto-renew`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    },
  );
  if (!response.ok) {
    let message = `Request failed: ${response.status}`;
    try {
      const body = (await response.json()) as { message?: string };
      if (body?.message) message = body.message;
    } catch {
      /* keep status message */
    }
    throw new ConsoleBffError(message, response.status);
  }
  return true;
}

// ============================================================================
// Vouchers (我的卡券 — GET /api/promotion/vouchers)
// ============================================================================

export interface ConsoleVoucher {
  bonusAmount?: string;
  bonusExpiresInDays?: number | null;
  id: string;
  code: string;
  kind: string;
  batchName: string;
  discountType?: "percent" | "fixed";
  discountValue?: number;
  maxOff?: string | null;
  amount?: string;
  /** Optional additions allow a rolling upgrade from the legacy BFF. */
  currency?: string;
  availabilityStatus?:
    | ConsoleVoucher["status"]
    | "not_started"
    | "paused"
    | "archived"
    | "unavailable";
  validFrom?: string;
  durationDays?: number;
  extendDays?: number;
  status: "available" | "reserved" | "redeemed" | "expired" | "revoked";
  usedCount: number;
  maxUses: number;
  expiresAt: string;
  redeemedAt: string | null;
  redemptionNo: string | null;
  /** 挂单可视码(BFF 反查:核销行 ∨ 支付凭据里的结算快照);没挂单为 null。 */
  orderNo: string | null;
  holderScope?: "user" | "workspace" | "tenant";
  holderLabel?: string;
  claimedAt?: string | null;
  returnPolicy?: "none" | "full_reversal_only";
  unavailableReason?: string | null;
}

export async function fetchVouchers(): Promise<ConsoleVoucher[]> {
  return readJsonStrict<ConsoleVoucher[]>("/api/promotion/vouchers");
}

// ============================================================================
// Tenant verification (组织企业认证 — /api/verification/tenant)
// ============================================================================

/** 认证方式(owner 2026-09-06):本期只开放 lite,另两种页面占位禁用。 */
export type ConsoleVerificationMethod = "lite" | "face" | "documents";

/** 认证能力等级:none / lite(可订阅不可开票)/ full。 */
export type ConsoleVerificationLevel = "none" | "lite" | "full";

export interface ConsoleVerification {
  id: string;
  verificationType: string;
  verificationMethod: ConsoleVerificationMethod;
  companyName: string | null;
  businessLicenseNo: string | null;
  legalPersonName: string | null;
  status: "unverified" | "pending" | "verified" | "rejected" | "superseded";
  rejectReason: string | null;
  reviewedAt: string | null;
  createdAt: string;
}

export interface ConsoleTenantVerificationState {
  status: "unverified" | "pending" | "verified" | "rejected" | "superseded";
  level: ConsoleVerificationLevel;
  /** 当前等级能否申请开票(简易认证为 false);页面据此提示局限性。 */
  canIssueInvoice: boolean;
  availableMethods: ConsoleVerificationMethod[];
  latest: ConsoleVerification | null;
  history: ConsoleVerification[];
}

/* strict（2026-08-30）：原先失败回落成 "unverified"，认证页会照常放开表单、
 * 徽章写「未认证」——把一次故障演成一个可以重新提交的干净状态。 */
export async function fetchTenantVerification(): Promise<ConsoleTenantVerificationState> {
  return readJsonStrict<ConsoleTenantVerificationState>(
    "/api/verification/tenant",
  );
}

/** 提交企业认证;409(审核中)/403(无权限)/400(校验)报文透传。 */
export async function submitTenantVerification(input: {
  method: ConsoleVerificationMethod;
  companyName: string;
  businessLicenseNo: string;
  /** 简易认证不收(owner 2026-09-06);扫脸 / 提交资料方式落地时再按需送。 */
  legalPersonName?: string;
}): Promise<ConsoleVerification> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/verification/tenant`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  if (!response.ok) {
    let message = `Request failed: ${response.status}`;
    try {
      const body = (await response.json()) as { message?: string };
      if (body?.message) message = body.message;
    } catch {
      /* keep status message */
    }
    throw new ConsoleBffError(message, response.status);
  }
  return (await response.json()) as ConsoleVerification;
}

// ============================================================================
// Audit logs (审计日志 — GET /api/audit/logs)
// ============================================================================

export interface ConsoleAuditLog {
  id: string;
  at: string;
  actorName: string | null;
  actorType: string;
  action: string;
  resourceType: string;
  resourceId: string;
  resourceName?: string | null;
  resourceNo?: string | null;
  location?: {
    kind: "public" | "private" | "unknown";
    country: string | null;
    region: string | null;
    city: string | null;
  } | null;
  result: "success" | "failure" | "denied";
  ipAddress: string | null;
}

/** 服务端分页的一页(批 6;与账单页同一形状)。 */
export interface ConsoleAuditLogPage {
  items: ConsoleAuditLog[];
  total: number;
  page: number;
  pageSize: number;
}

/**
 * 审计日志(批 6:服务端分页 + 筛选)。**strict**:审计页读失败必须显影,
 * 此前走 readJson 回退空数组——一次故障看起来就像「暂无操作记录」。
 */
export async function fetchAuditLogs(params: {
  result?: "success" | "failure";
  action?: string;
  days?: number;
  page?: number;
  pageSize?: number;
}): Promise<ConsoleAuditLogPage> {
  const q = new URLSearchParams();
  if (params.result) q.set("result", params.result);
  if (params.action) q.set("action", params.action);
  if (params.days) q.set("days", String(params.days));
  if (params.page) q.set("page", String(params.page));
  if (params.pageSize) q.set("pageSize", String(params.pageSize));
  const suffix = q.size > 0 ? `?${q.toString()}` : "";
  return readJsonStrict<ConsoleAuditLogPage>(`/api/audit/logs${suffix}`);
}

// ============================================================================
// Invitations (邀请管理 — /api/iam/invitations)
// ============================================================================

export interface ConsoleInvitation {
  target: string;
  targetType: string;
  id: string;
  email: string;
  roleCode: string;
  status: "pending" | "accepted" | "expired" | "revoked" | "declined";
  expiresAt: string;
  acceptedAt: string | null;
  createdAt: string;
  inviterName: string | null;
}

export async function fetchInvitations(): Promise<ConsoleInvitation[]> {
  return readJsonStrict<ConsoleInvitation[]>("/api/iam/invitations");
}

/** 撤销失败抛错(不再回 false):确认件按 Promise 是否 rejected 决定关不关框。 */
export async function revokeInvitation(id: string): Promise<void> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/iam/invitations/${encodeURIComponent(id)}/revoke`,
    { method: "POST", credentials: "include", cache: "no-store" },
  );
  if (!response.ok) {
    await throwMemberError(response, "");
  }
}

/** 重发 = 换链接 + 顺延有效期 + 再发一封邮件;旧链接立即失效。 */
export async function resendInvitation(
  id: string,
): Promise<InviteMemberResult> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/iam/invitations/${encodeURIComponent(id)}/resend`,
    { method: "POST", credentials: "include", cache: "no-store" },
  );
  if (!response.ok) {
    await throwMemberError(response, "");
  }
  return (await response.json()) as InviteMemberResult;
}

// ── 接受邀请(只认登录态,租户由 token 决定;不带 X-Tenant)────────────────

export interface InvitationLookup {
  recipientMatches?: boolean | null;
  id: string;
  tenantName: string | null;
  email: string;
  roleCode: string;
  status: "pending" | "accepted" | "expired" | "revoked" | "declined";
  expiresAt: string;
  inviterName: string | null;
}

export const ACCEPT_INVITATION_REASONS = [
  "not_found",
  "expired",
  "revoked",
  "already_accepted",
  "declined",
  "email_mismatch",
  "user_mismatch",
  "unknown_target",
  "already_member",
  "member_suspended",
  "workspace_unavailable",
] as const;
export type AcceptInvitationReason = (typeof ACCEPT_INVITATION_REASONS)[number];

export function acceptInvitationReason(
  error: unknown,
): AcceptInvitationReason | null {
  if (!(error instanceof ConsoleBffError)) return null;
  return (ACCEPT_INVITATION_REASONS as readonly string[]).includes(
    error.message,
  )
    ? (error.message as AcceptInvitationReason)
    : null;
}

export async function lookupInvitation(
  token: string,
): Promise<InvitationLookup> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/iam/invitations/lookup?token=${encodeURIComponent(token)}`,
    { credentials: "include", cache: "no-store" },
  );
  if (!response.ok) {
    await throwMemberError(response, "");
  }
  return (await response.json()) as InvitationLookup;
}

export interface AcceptedInvitation {
  tenantId: string;
  tenantName: string | null;
  role: string;
}

export async function acceptInvitation(
  token: string,
): Promise<AcceptedInvitation> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/iam/invitations/accept`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    },
  );
  if (!response.ok) {
    await throwMemberError(response, "");
  }
  return (await response.json()) as AcceptedInvitation;
}

// ── 客户评价（product_reviews；批三）────────────────────────────────────────

/** 一次评价的三项分数与留言。三项各自可空——空表示没评这一项,不是 0 分。 */
export interface MyReview {
  id: string;
  productId: string;
  productScore: number | null;
  priceScore: number | null;
  serviceScore: number | null;
  comment: string | null;
  createdAt: string;
}

/**
 * 这条订阅还能不能评。
 *
 * 入口按钮靠它决定显示「评价」还是「已评价」——不能让客户写完一段留言、
 * 点了提交才收到 409。
 */
export async function fetchReviewEligibility(
  subscriptionId: string,
): Promise<{ reviewed: boolean; review: MyReview | null }> {
  return readJsonStrict<{ reviewed: boolean; review: MyReview | null }>(
    `/api/me/reviews/eligibility?subscriptionId=${encodeURIComponent(subscriptionId)}`,
  );
}

/**
 * 一次问完哪些订阅已评过。
 *
 * 列表页逐卡调 eligibility 会打出 N+1；这条把整页的 id 一次送过去。
 * 空数组直接短路,不发请求。
 */
export async function fetchReviewedSubscriptionIds(
  subscriptionIds: readonly string[],
): Promise<string[]> {
  if (subscriptionIds.length === 0) return [];
  const result = await readJsonStrict<{ subscriptionIds: string[] }>(
    `/api/me/reviews/reviewed-subscriptions?ids=${encodeURIComponent(subscriptionIds.join(","))}`,
  );
  return result.subscriptionIds;
}

export interface SubmitReviewPayload {
  subscriptionId: string;
  productScore?: number;
  priceScore?: number;
  serviceScore?: number;
  comment?: string;
}

/**
 * 提交评价。
 *
 * 不送 productId——服务端从订阅本身查。客户端送的话,评价会挂到客户没订的
 * 产品上。409 = 这条订阅已经评过(不是请求写错,是这次机会已经用过)。
 */
export async function submitReview(
  payload: SubmitReviewPayload,
): Promise<MyReview> {
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/me/reviews`,
    {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  if (!response.ok) {
    throw new ConsoleBffError(
      await extractErrorMessage(response, ""),
      response.status,
    );
  }
  const body = (await response.json()) as { review: MyReview };
  return body.review;
}
// ── 客户侧工单（owner 2026-09-29 裁决，批 2）─────────────────────────────────

/**
 * 一张工单，客户视角。
 *
 * ── 为什么没有 `id` ──
 * 这个投影里**一个 uuid 都不带**。工单在客户这一侧的标识只有可视码
 * `ticket_no`（`TK-{YYYYMM}-{10}`，NOT NULL + UNIQUE）：地址栏用它、列表上印
 * 它、通知正文里写的也是它（`services/notification/dispatch` 的三条模板只带
 * `ticketNo` 一个参数），客户凭它把收件箱里的那条消息和页面上的这张单对上。
 * 行的 uuid 在客户这一侧没有任何用途——没有用途的标识不该过河。
 *
 * ── `tenantCode` 也不在这里 ──
 * 客户看自己租户的单，租户是「当前上下文」，不是这张单的一个字段。运营侧的
 * `SupportTicketRecord` 带租户是因为那份投影要跨租户列队列。
 */
export interface ConsoleTicket {
  /** 可视工单码（`TK-{YYYYMM}-{10}`）。路由、列表、通知三处用的是同一串。 */
  ticketNo: string;
  title: string;
  /**
   * `support.tickets.status`（值域七值在 `@vxture-platform/shared`）。
   *
   * 类型写 `string` 而不是 `TicketStatus`——**契约就是 BFF 给的那个形状**
   * （`bff/console-bff/src/routers/tickets.router.ts` 的 `ConsoleTicket.status`
   * 也是 string）。在这里收窄等于替服务端做一句它没做的保证：真冒出一个第八个词，
   * 类型不会报错（运行时没有类型），而页面会拿 `labels[status]` 取到 undefined
   * 渲染成空白——一个没有状态的徽章。展示侧统一按"认不出就原样回显那个码"处理，
   * 见 `modules/support/ticket-labels.ts`。
   */
  status: string;
  priority: string;
  category: string;
  createdAt: string;
  updatedAt: string;
  /**
   * 最后一次**客户看得见**的动静的时刻。
   *
   * 与 `updatedAt` 不是一回事，这是它单独存在的全部理由：运营写一条内部备注也会
   * 推进 `updated_at`，而那条动静客户读不到。抽屉上写「最后一次动静」如果读的是
   * `updatedAt`，客户会看到「10 分钟前有动静」然后点进去发现时间线一个字没变——
   * 那比不显示更糟。取不到（这张单还没有任何客户可见流水）就是 null。
   */
  lastActivityAt: string | null;
  /**
   * 最后一次客户可见动静的 `event_type`。抽屉与列表据此说"谁动的"（客户自己发了
   * 一句 / 我们回了一句 / 进度变了）。开放集，界面对认不出的值只说时间不说事由。
   */
  lastActivityEventType: string | null;
  /**
   * 报单人姓名（`tickets.reporter_name`）。
   *
   * 可见范围是租户级，所以这一列答的是「同事里谁提的」。运营代客建单时
   * 它是运营录的那个名字，admin 那个输入框因此带「客户可见」徐标。
   */
  reporterName: string;
}

/**
 * 时间线上的一条流水，客户视角。
 *
 * **这个数组里只会有客户可见的事件类型**：读侧按
 * `CUSTOMER_VISIBLE_TICKET_EVENT_TYPES`（`@vxture-platform/shared`，白名单、
 * 绑参）过滤，`internal_note` / `assigned` / `created` 一条都不会到这里。
 * 前端**不再自己过滤第二遍**——第二份判据就是第二个会漂的东西，而漂的那天没有
 * 任何症状（页面照常渲染，只是多印了一段内部话）。前端要做的是别把它当成
 * 「已经安全」的理由去渲染没读过的字段。
 *
 * 没有 `id`：流水行的 uuid 是它唯一的标识，而 uuid 不过河（React key 也算），
 * 所以这条契约里干脆没有它。时间线是仅追加、按 created_at 升序、不重排的，
 * 渲染用下标做 key 是稳定的（见 `TicketTimeline`）。
 */
export interface ConsoleTicketEvent {
  /** `support.ticket_comments.event_type`（开放集，认不出的值原样保留）。 */
  eventType: string;
  /** `customer` | `operator` | `system`。谁说的这件事，界面据此分三种画法。 */
  actorType: string;
  /** 显示名。客户自己那条由界面改写成「我」，不印回自己的名字。 */
  actorName: string;
  /** 正文（`payload.body`）；状态事件没有正文就是 null。 */
  body: string | null;
  /** 状态事件的落点（`payload.status`）；其余事件为 null。同上不收窄。 */
  status: string | null;
  createdAt: string;
}

export interface ConsoleTicketDetail extends ConsoleTicket {
  /** 建单时写下的问题描述（`support.tickets.description`，不是一条流水）。 */
  description: string;
  events: ConsoleTicketEvent[];
}

export interface CreateConsoleTicketInput {
  title: string;
  description: string;
}

const TICKETS_URL = `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/support/tickets`;

/** 本租户的工单清单。strict 读：读失败必须与「一张单都没有」分得开。 */
export async function fetchMyTickets(): Promise<ConsoleTicket[]> {
  return readJsonStrict<ConsoleTicket[]>("/api/support/tickets");
}

/** 一张单的详情与时间线。按**可视码**取，不是 uuid。 */
export async function fetchMyTicket(
  ticketNo: string,
): Promise<ConsoleTicketDetail> {
  return readJsonStrict<ConsoleTicketDetail>(
    `/api/support/tickets/${encodeURIComponent(ticketNo)}`,
  );
}

async function postTicket<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${TICKETS_URL}${path}`, {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new ConsoleBffError(
      await extractErrorMessage(response, ""),
      response.status,
    );
  }
  return (await response.json()) as T;
}

/**
 * 提交一张工单。**全 console 只有一个调用点**（`/tickets` 上的那个对话框）。
 *
 * owner 2026-09-29 第 5 条裁决：其他页面的求助只做跳转入口，不许再出现第二个
 * 提单表单。所以对象页那些「就这件事求助」带的是查询串（`?compose=1&about=…`），
 * 到了 `/tickets` 仍然是这一个表单、这一个端点。
 */
export async function createMyTicket(
  input: CreateConsoleTicketInput,
): Promise<ConsoleTicket> {
  return postTicket<ConsoleTicket>("", input);
}

/**
 * 在自己的单上回一句。写进的事件类型是**客户发言那个词**（`comment`），由 BFF
 * 决定——客户端不送 `event_type`：那会让「这句话给谁看」变成一个可以从浏览器
 * 篡改的参数。
 */
export async function replyToMyTicket(
  ticketNo: string,
  body: string,
): Promise<ConsoleTicketEvent> {
  return postTicket<ConsoleTicketEvent>(
    `/${encodeURIComponent(ticketNo)}/comments`,
    { body },
  );
}

/**
 * 把一张已经收尾的单顶回来（`status` → `reopened`），必须带一句「为什么还没好」。
 *
 * 那句话**客户和我们都读得到**：BFF 把它写进 `status_changed` 的 payload，而
 * `status_changed` 在客户可见白名单里。所以它和回复框里的字是同一种东西，不是
 * 一个只给内部看的理由框。
 */
export async function reopenMyTicket(
  ticketNo: string,
  reason: string,
): Promise<ConsoleTicket> {
  return postTicket<ConsoleTicket>(`/${encodeURIComponent(ticketNo)}/reopen`, {
    reason,
  });
}

// ============================================================================
// Organization-scoped customer portal management
// ============================================================================
export async function customerPortalRequest<T>(
  _scope: string,
  suffix = "",
  method: "GET" | "POST" | "PUT" = "GET",
  body?: unknown,
): Promise<T> {
  const path = "/api/customer-portal";
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${path}${suffix}`,
    {
      method,
      credentials: "include",
      cache: "no-store",
      ...(body !== undefined
        ? {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    },
  );
  if (!response.ok) {
    let message = `Request failed: ${response.status}`;
    try {
      const error = (await response.json()) as { message?: string };
      message = error.message || message;
    } catch {
      /* Preserve the HTTP status when the body is not JSON. */
    }
    throw new ConsoleBffError(message, response.status);
  }
  return (await response.json()) as T;
}
export async function uploadCustomerPortalAsset(
  _scope: string,
  file: File,
): Promise<{ hash: string }> {
  const path = "/api/customer-portal";
  const response = await fetch(
    `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${path}/assets`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
    },
  );
  if (!response.ok) {
    let message = `Request failed: ${response.status}`;
    try {
      const error = (await response.json()) as { message?: string };
      message = error.message || message;
    } catch {
      /* Preserve the HTTP status when the body is not JSON. */
    }
    throw new ConsoleBffError(message, response.status);
  }
  return (await response.json()) as { hash: string };
}
export function customerPortalAssetUrl(_scope: string, hash: string): string {
  const path = "/api/customer-portal";
  return `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}${path}/assets/${encodeURIComponent(hash)}`;
}

export interface ConsoleVoucherPage {
  items: ConsoleVoucher[];
  total: number;
  page: number;
  pageSize: number;
  summary: {
    total: number;
    available: number;
    redeemed: number;
    expiringSoon: number;
  };
}

export interface ConsoleVoucherClaimPreview {
  recharge?: { principal: string; bonus: string };
  code: string;
  batchName: string;
  kind: string;
  effect: Record<string, unknown>;
  expiresAt: string;
  claimUntil: string;
  useValidDays: number | null;
  returnPolicy: "none" | "full_reversal_only";
  tenantName: string;
  workspaceName: string;
}

/** Read a complete server-filtered page. @param filters - Page, search, state and ordering. @returns Scoped ledger metrics and rows. */
export function fetchVoucherPage(filters: {
  page: number;
  pageSize: number;
  status: string;
  query: string;
  sort?: string;
  direction?: string;
}): Promise<ConsoleVoucherPage> {
  return readJsonStrict(
    `/api/promotion/vouchers/page?${new URLSearchParams(Object.entries(filters).map(([key, value]) => [key, String(value)]))}`,
  );
}

/**
 * Send credentials only in a noncacheable body without reflecting server errors.
 * @param path - Preview or claim operation.
 * @param body - Confidential credential and optional confirmation.
 * @returns The operation result.
 * @throws ConsoleBffError when transport or the operation fails.
 */
async function voucherClaimRequest<T>(path: string, body: object): Promise<T> {
  let response: Response;
  try {
    response = await fetch(
      `${DEFAULT_BFF_URL}${CONSOLE_API_PREFIX}/api/promotion/${path}`,
      {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
  } catch {
    // A transport failure is an unknown outcome, never a reason to resend automatically.
    throw new ConsoleBffError("unavailable", 503);
  }
  if (!response.ok) {
    const message =
      response.status === 429
        ? "rate_limited"
        : response.status === 503
          ? "unavailable"
          : "invalid";
    throw new ConsoleBffError(message, response.status);
  }
  return response.json() as Promise<T>;
}

/**
 * Preview without consuming.
 * @param secret - Case-sensitive one-time credential.
 * @param target - Explicit user or workspace ownership.
 * @returns Effect and binding context.
 */
export function previewVoucherClaim(
  secret: string,
  target: "user" | "workspace" = "user",
): Promise<ConsoleVoucherClaimPreview> {
  return voucherClaimRequest("claims/preview", { secret, target });
}

/** Confirm explicit ownership. @param command - Credential, target and stable retry key. @returns The claimed visible voucher identity. */
export function claimVoucher(command: {
  secret: string;
  target: "user" | "workspace";
  idempotencyKey: string;
}): Promise<{ voucherId: string; code: string; expiresAt: string }> {
  return voucherClaimRequest("claims", command);
}

/** Recover a successful claim without resending its credential. @param idempotencyKey - Original confirmation identity. @returns The result in the current context, or null when absent. */
export function fetchVoucherClaimResult(
  idempotencyKey: string,
): Promise<{ voucherId: string; code: string; expiresAt: string } | null> {
  return readJsonStrict(
    `/api/promotion/claims/result?${new URLSearchParams({ idempotencyKey })}`,
  );
}

export interface SubscriptionVoucherPreview {
  code: string;
  productName: string;
  planName: string;
  versionNo: number;
  durationDays: number;
  tenantName: string;
  workspaceName: string;
  fundingSource: "operator_grant";
  autoRenew: false;
  grants: Array<{
    productName: string;
    role: string;
    tier: string | null;
    quota: Record<string, unknown>;
    features: string[];
  }>;
}

export interface SubscriptionVoucherResult {
  subscriptionId: string;
  redemptionNo: string;
  startAt: string;
  endAt: string;
  code: string;
  productName: string;
  planName: string;
  versionNo: number;
  durationDays: number;
}

/** Preview a fixed subscription grant. @param voucherId - Selected owned instance. @returns Effect and current destination. */
export function previewSubscriptionRedemption(
  voucherId: string,
): Promise<SubscriptionVoucherPreview> {
  return voucherClaimRequest("redemptions/preview", { voucherId });
}

/** Confirm subscription redemption. @param command - Voucher identity and stable retry key. @returns Committed service dates and visible evidence. */
export function redeemSubscriptionVoucher(command: {
  voucherId: string;
  idempotencyKey: string;
}): Promise<SubscriptionVoucherResult> {
  return voucherClaimRequest("redemptions", command);
}

// ============================================================================
// Subscription extension confirmation
// ============================================================================
export interface SubscriptionExtensionTarget {
  subscriptionId: string;
  planVersionId: string;
  productName: string;
  planName: string;
  versionNo: number;
  previousEndAt: string;
  endAt: string;
}

export interface SubscriptionExtensionPreview {
  code: string;
  tenantName: string;
  workspaceName: string;
  extendDays: number;
  targets: SubscriptionExtensionTarget[];
}

export interface SubscriptionExtensionResult extends Omit<
  SubscriptionExtensionTarget,
  "planVersionId"
> {
  code: string;
  redemptionNo: string;
  extendDays: number;
}

/** Preview eligible subscriptions and dates. @param voucherId - Owned extension voucher. @returns Current eligible targets. */
export function previewSubscriptionExtension(
  voucherId: string,
): Promise<SubscriptionExtensionPreview> {
  return voucherClaimRequest("extensions/preview", { voucherId });
}

/** Confirm a previewed term extension. @param command - Stable request and displayed baseline. @returns Committed dates and receipt. */
export function extendSubscriptionVoucher(command: {
  voucherId: string;
  subscriptionId: string;
  expectedPlanVersionId: string;
  expectedEndAt: string;
  idempotencyKey: string;
}): Promise<SubscriptionExtensionResult> {
  return voucherClaimRequest("extensions", command);
}

/** Recover a term extension after an uncertain reply. @param idempotencyKey - Original request identity. @returns Scoped committed receipt or null. */
export function fetchSubscriptionExtensionResult(
  idempotencyKey: string,
): Promise<SubscriptionExtensionResult | null> {
  return readJsonStrict(
    `/api/promotion/extensions/result?${new URLSearchParams({ idempotencyKey })}`,
  );
}

// ============================================================================
// Recharge card confirmation and recoverable receipt
// ============================================================================
export interface RechargeCardPreview {
  code: string;
  confirmation: string;
  tenantName: string;
  workspaceName: string;
  principal: string;
  bonus: string;
  bonusExpiresInDays: number | null;
  currency: string;
  balance: string;
}

export interface RechargeCardResult {
  code: string;
  redemptionNo: string;
  principal: string;
  bonus: string;
  bonusExpiresAt: string | null;
  balance: string;
  currency: string;
  transactions: string[];
}

/** Preview owned card effects. @param voucherId - Selected card. @returns Confirmable principal and gift. */
export function previewRechargeCard(
  voucherId: string,
): Promise<RechargeCardPreview> {
  return voucherClaimRequest("recharges/preview", { voucherId });
}

/** Confirm fixed terms with a stable retry key. @param command - Preview confirmation. @returns Committed wallet receipt. */
export function redeemRechargeCard(command: {
  voucherId: string;
  confirmation: string;
  idempotencyKey: string;
}): Promise<RechargeCardResult> {
  return voucherClaimRequest("recharges", command);
}

/** Recover an uncertain outcome. @param idempotencyKey - Original request identity. @returns Scoped receipt or null. */
export function fetchRechargeCardResult(
  idempotencyKey: string,
): Promise<RechargeCardResult | null> {
  return readJsonStrict(
    "/api/promotion/recharges/result?" +
      new URLSearchParams({ idempotencyKey }),
  );
}

/** Recover an uncertain subscription redemption in the current scope.
 * @param idempotencyKey - Original confirmation identity.
 * @returns A committed receipt or null when no matching receipt exists.
 */
export function fetchSubscriptionRedemptionResult(
  idempotencyKey: string,
): Promise<SubscriptionVoucherResult | null> {
  return readJsonStrict(
    `/api/promotion/redemptions/result?${new URLSearchParams({ idempotencyKey })}`,
  );
}
