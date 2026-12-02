/**
 * oidc-client.router.ts — 产品 OIDC 客户端注册（appoidc.oidc_clients CRUD）。
 * @package @vxture/bff-opera
 * @layer Application
 * @category Router
 *
 * "产品发布管理"第二阶段（2026-08-12）：`appoidc.oidc_clients` 此前**完全靠手工
 * seed**——全仓没有任何 API/UI 能给一个产品发 client_id/secret。这是
 * `product_200_integration.md` §7 新产品接入 checklist 六步里 C1（身份）唯一
 * 还没自动化的一环。
 *
 * Product clients use an immutable customer or workforce realm. Workforce clients
 * are confidential operations RPs and never gain platform governance authority.
 *
 * client_secret 只在 create / rotate 两个动作里明文返回一次，别的地方（包括
 * list/get）永远不下发、不落这一层的日志——同 atlas API Key 页、Runos 密钥
 * 托管那条"控制台零持有明文"的原则（product_250 M-3）。哈希用 bcryptjs，和
 * `PgOidcClientRepository.authenticateClient` 验证时用的同一个库，参数
 * （cost=10）与 `.env.local` 现有种子密钥哈希的格式对齐。
 *
 * 数据源：直连 `appoidc.oidc_clients`（opera-bff 自己的 pg pool），不是代理——
 * 同 product-catalog.router.ts 的直连模式。product_id 外键要求产品已经在
 * 「产品目录」（阶段一）登记过，两个页面天然串联。
 *
 * 2026-08-30（40-product-registry.md §3）：本路由只触达 `client_kind='product'`
 * 的行。四个平台门户（website/console/admin/opera）是 `client_kind='platform'`，
 * 只由 seed / 27-provision 管——它们不是任何产品的凭据，出现在「接入凭据」列表里
 * 只会诱使人从产品页去轮换 console 的密钥。创建时先确认 productId 指向一个未删除
 * 的目录行再写库：让 FK 去报错得到的是一句 500，这里给的是字段级 400。
 *
 * 能力码：复用 `integration:product.manage`——OIDC 客户端是产品登记的下一步，不
 * 单独开一套能力码。
 */

import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from "@nestjs/common";
import { RequireStepUp } from "../auth/step-up.decorator";
import { hash, genSalt } from "bcryptjs";
import { randomBytes } from "node:crypto";
import type { Request } from "express";
import type { Pool } from "pg";
import type { Queryable } from "../db/tx";
import {
  conflict,
  invalidRequest,
  notEntitled,
  notFound,
  unauthenticated,
} from "../errors/api-error";
import { RP_RUNTIME, type RpRuntime } from "../oidc/oidc-rp.tokens";
import { OPERA_BFF_RW_POOL } from "../tokens";
import type { RequestContext } from "../types/request-context";

const PRODUCT_MANAGE = "integration:product.manage";
const BCRYPT_COST = 10;

const RELEASE_CHANNELS = ["stable", "beta", "canary"] as const;
type ReleaseChannel = (typeof RELEASE_CHANNELS)[number];
/**
 * product_251 B-3：「算不算数」统一叫 `state`，最小词表 `active` / `inactive`。
 *
 * 原来是 `status` + `disabled`——`disabled` 不是对最小词表的扩展，是同一个概念
 * 的第三种拼法。这里连库里的值一起换（`22_appoidc.sql` 的 CHECK 与 seed 同步
 * 改），不做接口层翻译：留一层 `inactive ⇄ disabled` 的映射，等于让每个读库的
 * 人都要记住两套词。
 */
type ClientState = "active" | "inactive";

const DEFAULT_SCOPES = ["openid", "profile", "email", "phone"];

export interface OidcClientRecord {
  id: string;
  clientId: string;
  realm: "customer" | "workforce";
  productId: string | null;
  productCode: string | null;
  releaseChannel: ReleaseChannel;
  name: string | null;
  displayName: string | null;
  logoUrl: string | null;
  redirectUris: string[];
  postLogoutRedirectUris: string[];
  allowedScopes: string[];
  pkceRequired: boolean;
  /**
   * IdP 结束会话时 POST `logout_token` 的落点。此前**库里有列、IdP 在读、
   * 没有任何地方能填**——通则里那句「运营台目前登记不了…找平台运维补登记」
   * 就是这个洞。owner 2026-09-30 裁定做出来。
   */
  backChannelLogoutUri: string | null;
  /**
   * 单点登出参与方式。**IdP 真的读它**（2026-09-30 起）：只有 `back_channel`
   * 才会收到 `logout_token`。
   *
   * 读路径照库里的真值返回（含 `front_channel`）——报真话；**写路径只收
   * `none` / `back_channel`**，因为 `front_channel` 全仓没有实现，
   * 给一个选了什么都不会发生的选项比灰掉更糟。
   */
  sloParticipation: "none" | "back_channel" | "front_channel";
  /** `client_secret_basic`(机密) 或 `none`(RFC 8252 公共客户端)。 */
  tokenEndpointAuthMethod: string;
  state: ClientState;
  createdAt: string;
  updatedAt: string;
}

interface ClientRow {
  realm: "customer" | "workforce";
  id: string;
  client_id: string;
  product_id: string | null;
  product_code: string | null;
  release_channel: ReleaseChannel;
  name: string | null;
  display_name: string | null;
  logo_url: string | null;
  redirect_uris: string[];
  post_logout_redirect_uris: string[];
  allowed_scopes: string[];
  pkce_required: boolean;
  back_channel_logout_uri: string | null;
  slo_participation: string;
  token_endpoint_auth_method: string;
  status: ClientState;
  created_at: string;
  updated_at: string;
}

const SELECT_COLUMNS = `
  c.id, c.realm, c.client_id, c.product_id, p.product_code, c.release_channel, c.name,
  c.display_name, c.logo_url, c.redirect_uris, c.post_logout_redirect_uris,
  c.allowed_scopes, c.pkce_required, c.back_channel_logout_uri,
  c.slo_participation, c.token_endpoint_auth_method, c.status,
  c.created_at, c.updated_at
`;
const FROM_JOIN = `appoidc.oidc_clients c LEFT JOIN product.products p ON p.id = c.product_id`;

function toRecord(row: ClientRow): OidcClientRecord {
  return {
    id: row.id,
    clientId: row.client_id,
    realm: row.realm ?? "customer",
    productId: row.product_id,
    productCode: row.product_code,
    releaseChannel: row.release_channel,
    name: row.name,
    displayName: row.display_name,
    logoUrl: row.logo_url,
    redirectUris: row.redirect_uris,
    postLogoutRedirectUris: row.post_logout_redirect_uris ?? [],
    allowedScopes: row.allowed_scopes,
    backChannelLogoutUri: row.back_channel_logout_uri,
    /* 库上 CHECK 焊死这三个值；读到别的只能是有人绕过 DDL 写了行，
       按最保守的一档报（不参与），不抛——一行坏数据不该让整个列表 500。 */
    sloParticipation:
      row.slo_participation === "back_channel" ||
      row.slo_participation === "front_channel"
        ? row.slo_participation
        : "none",
    tokenEndpointAuthMethod: row.token_endpoint_auth_method,
    pkceRequired: row.pkce_required,
    state: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** URL-safe random secret, same shape as the platform's existing seed secrets (.env.local). */
function generateSecret(): string {
  return randomBytes(32).toString("base64url");
}

interface CreateClientBody {
  realm?: "customer" | "workforce";
  productId?: string;
  clientId?: string;
  releaseChannel?: ReleaseChannel;
  name?: string;
  displayName?: string | null;
  redirectUris?: string[];
  allowedScopes?: string[];
  pkceRequired?: boolean;
  /** 授权 / 登出页展示的 logo。此前库里有列、accounts 在读、没有地方能填。 */
  logoUrl?: string | null;
  /** 登出回跳白名单。不配的话用户登出后停在 accounts 页，回不到产品。 */
  postLogoutRedirectUris?: string[];
  /**
   * token 端点认证方式。`client_secret_basic`（默认，机密客户端）或
   * `none`（RFC 8252 公共客户端：桌面 / 移动原生应用，零机密）。
   *
   * 此前接口**根本不传这一项**，吃列默认——也就是说从 opera 建不出公共客户端，
   * 产品要发桌面端只能走 seed 或直接改库（ruyin 2026-08-30 转原生应用时就踩过，
   * 旧 secret hash 留着撞 CHECK，生产 seed 整体回滚）。
   */
  tokenEndpointAuthMethod?: "client_secret_basic" | "none";
}

/**
 * 写路由回传的列。**收成常量**：此前 `setState` 手写了一份，而它比 `SELECT_COLUMNS`
 * 少了 logo_url / post_logout_redirect_uris / token_endpoint_auth_method——停用一个
 * 客户端之后界面拿到的那一份就少三个字段。散着写迟早漏，列在一处才比得出来。
 */
const RETURNING_COLUMNS = `c.id, c.realm, c.client_id, c.product_id, c.release_channel, c.name,
                  c.display_name, c.logo_url, c.redirect_uris,
                  c.post_logout_redirect_uris, c.allowed_scopes, c.pkce_required,
                  c.back_channel_logout_uri, c.slo_participation,
                  c.token_endpoint_auth_method, c.status, c.created_at, c.updated_at`;

/** 去空白、丢空串、去重，顺序保持调用方给的。 */
export function normalizeUriList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const raw of value) {
    const v = typeof raw === "string" ? raw.trim() : "";
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

@Controller("api/oidc-clients")
export class OidcClientRouter {
  constructor(
    @Inject(OPERA_BFF_RW_POOL) private readonly pool: Pool,
    @Inject(RP_RUNTIME) private readonly rt: RpRuntime,
  ) {}

  /**
   * 只读回这一对，给上面那条 PUT 的「补齐没送的那一半再判」用。
   *
   * 刻意不复用 `SELECT_COLUMNS`：那份要 join 产品目录取 `product_code`，而这里
   * 只需要两列——为了两个值去 join 一张表，下一个人会以为这两列和产品目录有关系。
   */
  private async currentSloPair(
    clientId: string,
  ): Promise<{ uri: string | null; slo: string } | null> {
    const r = await this.pool.query<{
      back_channel_logout_uri: string | null;
      slo_participation: string;
    }>(
      `SELECT back_channel_logout_uri, slo_participation
         FROM appoidc.oidc_clients
        WHERE client_id = $1 AND client_kind = 'product'`,
      [clientId],
    );
    const row = r.rows[0];
    return row
      ? { uri: row.back_channel_logout_uri, slo: row.slo_participation }
      : null;
  }

  @Get()
  async list(
    @Req() req: Request & RequestContext,
    @Query("productId") productId?: string,
  ): Promise<OidcClientRecord[]> {
    assertCanManage(req);
    const clauses = ["c.client_kind = 'product'"];
    const params: unknown[] = [];
    if (productId) {
      params.push(productId);
      clauses.push(`c.product_id = $${params.length}`);
    }
    const result = await this.pool.query<ClientRow>(
      `SELECT ${SELECT_COLUMNS} FROM ${FROM_JOIN}
        WHERE ${clauses.join(" AND ")}
        ORDER BY c.client_id ASC`,
      params,
    );
    return result.rows.map(toRecord);
  }

  @Post()
  @RequireStepUp()
  async create(
    @Req() req: Request & RequestContext,
    @Body() body: CreateClientBody,
  ): Promise<OidcClientRecord & { clientSecret: string }> {
    assertCanManage(req);
    validateCreate(body);
    const productId = body.productId!.trim();
    const productCode = await this.requireRegisteredProduct(productId);
    const { record, clientSecret } = await insertProductClientTx(
      this.pool,
      productId,
      productCode,
      body,
    );
    return { ...record, clientSecret };
  }

  /**
   * Read only this product client's explicit identity capability registration.
   * @returns Registration without credentials, cursor keys or customer identities.
   */
  @Get(":clientId/identity-sync")
  async identitySync(
    @Req() req: Request & RequestContext,
    @Param("clientId") clientId: string,
  ) {
    assertCanManage(req);
    const result = await this.pool.query<{
      client_id: string;
      realm: "customer" | "workforce";
      release_channel: ReleaseChannel;
      environment: string | null;
      receiver_uri: string | null;
      enabled: boolean;
    }>(
      `select c.client_id,c.realm,c.release_channel,s.environment,r.receiver_uri,
      coalesce(s.enabled and ch.enabled and r.enabled,false) as enabled
      from appoidc.oidc_clients c left join session.identity_recovery_streams s on s.client_id=c.client_id
      left join session.identity_change_streams ch on ch.stream_id=s.stream_id
      left join session.identity_change_receivers r on r.stream_id=s.stream_id
      where c.client_id=$1 and c.client_kind='product'`,
      [clientId],
    );
    if (!result.rows[0])
      throw notFound("OIDC_CLIENT_NOT_FOUND", "Client not found");
    return result.rows[0];
  }

  /**
   * Register an immutable product receiver through the same step-up boundary as OIDC callbacks.
   * @returns The exact non-secret registration; enabling never creates product grants.
   * @throws {ApiError} For invalid, mismatched or unsupported registrations.
   */
  @Post(":clientId/identity-sync")
  @RequireStepUp()
  async registerIdentitySync(
    @Req() req: Request & RequestContext,
    @Param("clientId") clientId: string,
    @Body() body: unknown,
  ) {
    assertCanManage(req);
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).some((k) => k !== "receiverUri" && k !== "enabled") ||
      !("receiverUri" in body) ||
      !("enabled" in body) ||
      typeof body.receiverUri !== "string" ||
      body.receiverUri.length > 512 ||
      typeof body.enabled !== "boolean"
    )
      throw invalidRequest(
        "VALIDATION_INVALID_VALUE",
        "receiverUri and enabled are required",
        "identitySync",
      );
    const tx = await this.pool.connect();
    try {
      await tx.query("begin");
      const found = await tx.query<{
        realm: string;
        release_channel: string;
        back_channel_logout_uri: string;
        redirect_uris: string[];
        status: string;
        slo_participation: string;
        token_endpoint_auth_method: string;
        pkce_required: boolean;
        product_status: string;
      }>(
        `select c.*,p.status as product_status from appoidc.oidc_clients c join product.products p on p.id=c.product_id
        where c.client_id=$1 and c.client_kind='product' and p.deleted_at is null for share of c,p`,
        [clientId],
      );
      const client = found.rows[0];
      if (!client) throw notFound("OIDC_CLIENT_NOT_FOUND", "Client not found");
      if (
        client.status !== "active" ||
        client.token_endpoint_auth_method !== "client_secret_basic" ||
        client.slo_participation !== "back_channel" ||
        !client.back_channel_logout_uri ||
        !client.pkce_required ||
        (body.enabled && client.product_status !== "active")
      )
        throw conflict(
          "IDENTITY_CLIENT_NOT_READY",
          "Active confidential PKCE and back-channel client registration is required",
        );
      const environment =
        client.release_channel === "stable"
          ? "prod"
          : client.release_channel === "beta"
            ? "beta"
            : "dev";
      let receiver: URL, logout: URL;
      try {
        receiver = new URL(body.receiverUri);
        logout = new URL(client.back_channel_logout_uri);
        if (
          receiver.protocol !== "https:" ||
          logout.protocol !== "https:" ||
          receiver.origin !== logout.origin ||
          receiver.href === logout.href ||
          receiver.username ||
          receiver.password ||
          receiver.hash ||
          receiver.search ||
          logout.username ||
          logout.password ||
          logout.search ||
          logout.hash
        )
          throw new Error();
      } catch {
        throw invalidRequest(
          "VALIDATION_INVALID_URL",
          "Identity receiver must be a separate HTTPS endpoint on the registered logout origin",
          "receiverUri",
        );
      }
      await tx.query(
        `insert into session.identity_recovery_streams(client_id,issuer,realm,environment,release_channel,logout_uri,enabled)
        values($1,$2,$3,$4,$5,$6,false) on conflict(client_id) do nothing`,
        [
          clientId,
          this.rt.config.issuer,
          client.realm,
          environment,
          client.release_channel,
          client.back_channel_logout_uri,
        ],
      );
      const stream = await tx.query<{
        stream_id: string;
        issuer: string;
        realm: string;
        environment: string;
        release_channel: string;
        logout_uri: string;
      }>(
        "select * from session.identity_recovery_streams where client_id=$1 for update",
        [clientId],
      );
      const row = stream.rows[0]!;
      if (
        row.issuer !== this.rt.config.issuer ||
        row.realm !== client.realm ||
        row.environment !== environment ||
        row.release_channel !== client.release_channel ||
        row.logout_uri !== client.back_channel_logout_uri
      )
        throw conflict(
          "IDENTITY_SCOPE_IMMUTABLE",
          "Register a separate client for a different scope",
        );
      await tx.query(
        "insert into session.identity_change_streams(stream_id,enabled) values($1,false) on conflict(stream_id) do nothing",
        [row.stream_id],
      );
      await tx.query(
        "insert into session.identity_change_receivers(stream_id,receiver_uri,enabled) values($1,$2,false) on conflict(stream_id) do nothing",
        [row.stream_id, receiver.href],
      );
      const registered = await tx.query<{ receiver_uri: string }>(
        "select receiver_uri from session.identity_change_receivers where stream_id=$1 for update",
        [row.stream_id],
      );
      if (registered.rows[0]?.receiver_uri !== receiver.href)
        throw conflict(
          "IDENTITY_RECEIVER_IMMUTABLE",
          "Register a separate client for a different receiver",
        );
      await tx.query(
        "update session.identity_recovery_streams set enabled=$2 where stream_id=$1",
        [row.stream_id, body.enabled],
      );
      await tx.query(
        "update session.identity_change_streams set enabled=$2 where stream_id=$1",
        [row.stream_id, body.enabled],
      );
      await tx.query(
        "update session.identity_change_receivers set enabled=$2 where stream_id=$1",
        [row.stream_id, body.enabled],
      );
      await tx.query("commit");
      return {
        client_id: clientId,
        realm: client.realm,
        release_channel: client.release_channel,
        environment,
        receiver_uri: receiver.href,
        enabled: body.enabled,
      };
    } catch (error) {
      await tx.query("rollback");
      throw error;
    } finally {
      tx.release();
    }
  }

  /**
   * 轮换 client secret。
   *
   * **挂 @RequireStepUp()**：这是凭证材料的重新签发，旧密钥当场作废——产品侧
   * 当前的配置立即失效，直到他们换上新的。
   *
   * 此前它是裸的：`security:oidc_client.manage` 这个 step-up 码 2026-08-31 退役，
   * 理由是「admin 里没有任何路由检查它」——但 OIDC 客户端管理**搬到了 opera**，
   * step-up 没跟过来。于是有管理权限就能换，不需要二次验证本人在键盘前。
   * 形态照 atlas.router.ts 的密钥类写路由（同样是 opera-bff 执行）。
   */
  @Post(":clientId/rotate-secret")
  @RequireStepUp()
  async rotateSecret(
    @Req() req: Request & RequestContext,
    @Param("clientId") clientId: string,
  ): Promise<{ clientId: string; clientSecret: string }> {
    assertCanManage(req);
    const secret = generateSecret();
    const salt = await genSalt(BCRYPT_COST);
    const secretHash = await hash(secret, salt);
    const result = await this.pool.query(
      `UPDATE appoidc.oidc_clients
          SET client_secret_hash = $1, updated_at = now()
        WHERE client_id = $2 AND client_kind = 'product'
        RETURNING client_id`,
      [secretHash, clientId],
    );
    if (!result.rows[0]) {
      throw notFound("OIDC_CLIENT_NOT_FOUND", "Client not found");
    }
    return { clientId, clientSecret: secret };
  }

  /**
   * 二元开关走动作端点，不走「把目标值 PATCH 进去」（product_251 B-3）。
   *
   * 两者的差别不是风格：`PATCH :id/state {state}` 要求调用方知道合法值有哪些、
   * 并且自己拼对；而这是个只有两个位置的开关，能拼错的只有拼写本身。动作端点
   * 让「停用一个客户端」在审计里也是一个动词，而不是一次通用更新。
   */
  /**
   * 改展示物：授权页上的名字与 logo。
   *
   * 此前**建完就改不了**——批一把 `displayName` / `logoUrl` 加进了「注册」对话框，
   * 却没有对应的改。于是 vxtpl 的授权页一直显示 `Vxtpl`（seed 里的英文缩写），
   * 而它的中文主名早就改成了「专注训练智能体」。客户在授权页看到的是前者。
   *
   * **不挂 step-up**：这两项不是安全边界，改错了顶多难看。回调白名单是另一回事，
   * 见下面那个端点——把它们分成两个路由，是为了让「哪一个动作需要二次验证」在
   * 路由表上看得见，而不是藏在一个会读 body 的条件判断里。
   *
   * PATCH 语义：字段缺席 = 不动；显式 null = 清空。
   */
  @Patch(":clientId")
  async updateDisplay(
    @Req() req: Request & RequestContext,
    @Param("clientId") clientId: string,
    @Body() body: { displayName?: string | null; logoUrl?: string | null },
  ): Promise<OidcClientRecord> {
    assertCanManage(req);
    const touchesName = Object.prototype.hasOwnProperty.call(
      body,
      "displayName",
    );
    const touchesLogo = Object.prototype.hasOwnProperty.call(body, "logoUrl");
    if (!touchesName && !touchesLogo) {
      throw invalidRequest(
        "VALIDATION_REQUIRED",
        "displayName 与 logoUrl 至少给一个",
        "displayName",
      );
    }
    const record = await patchProductClientTx(this.pool, clientId, null, {
      ...(touchesName ? { displayName: body.displayName?.trim() || null } : {}),
      ...(touchesLogo ? { logoUrl: body.logoUrl?.trim() || null } : {}),
    });
    if (!record) {
      throw notFound("OIDC_CLIENT_NOT_FOUND", "Client not found");
    }
    return record;
  }

  /**
   * 改回调白名单（登录回调 + 登出回跳）。
   *
   * **挂 @RequireStepUp()**：这是安全边界，不是展示物。能往白名单里加一个地址的人，
   * 就能把授权码导到自己控制的端点上——那是账号接管，比轮换密钥还直接。
   * 同 `rotateSecret` 的判据。
   *
   * 两个数组**整组替换**，不做增量：增量语义要求调用方先读再合并，而「读到的那一份
   * 是不是最新的」没人保证；整组替换让界面上看到的就是将要写进去的。
   */
  @Put(":clientId/redirect-uris")
  @RequireStepUp()
  async updateRedirectUris(
    @Req() req: Request & RequestContext,
    @Param("clientId") clientId: string,
    @Body()
    body: {
      redirectUris?: string[];
      postLogoutRedirectUris?: string[];
      /**
       * 后端通道登出，和上面两个白名单同一道门（2026-09-30 新增）。
       *
       * 为什么挂在这条 PUT 上而不另开一个端点：它和登录回调、登出回跳是**同一类
       * 东西**——「IdP 会往哪个地址送东西」。通则也把这三样归在「改登录回调或
       * 登出回跳需要二次验证」一句里。而这条 PUT 已经 `@RequireStepUp()`、已经是
       * 整组替换语义，再开一个端点只会让同一个安全边界有两扇门。
       *
       * 字段缺席 = 不动（同 PATCH 语义）；显式 `null` = 清空。
       */
      backChannelLogoutUri?: string | null;
      sloParticipation?: "none" | "back_channel";
    },
  ): Promise<OidcClientRecord> {
    assertCanManage(req);
    const redirectUris = normalizeUriList(body.redirectUris);
    const postLogoutRedirectUris = normalizeUriList(
      body.postLogoutRedirectUris,
    );
    const touchesBclo = Object.prototype.hasOwnProperty.call(
      body,
      "backChannelLogoutUri",
    );
    const touchesSlo = Object.prototype.hasOwnProperty.call(
      body,
      "sloParticipation",
    );
    /*
     * 校验要拿**将要落库的那一对**去判，不是只拿这次送来的那一半。
     *
     * 只送 `sloParticipation: "back_channel"`、不送地址时，如果只看请求体就会判过，
     * 然后撞库上的 CHECK 冒 500。所以先读回现状，把没送的那一半补上再判——
     * 这也是「两处判据前面吃掉后面」那条教训的反面做法。
     */
    const current =
      touchesBclo && touchesSlo ? null : await this.currentSloPair(clientId);
    if (current === null && !(touchesBclo && touchesSlo)) {
      throw notFound("OIDC_CLIENT_NOT_FOUND", "Client not found");
    }
    const effectiveBclo = touchesBclo
      ? body.backChannelLogoutUri
      : current!.uri;
    const effectiveSlo: "none" | "back_channel" = touchesSlo
      ? (body.sloParticipation ?? "none")
      : current!.slo === "back_channel"
        ? "back_channel"
        : "none";
    validateClientInput(
      {
        clientId,
        redirectUris,
        postLogoutRedirectUris,
        ...(effectiveBclo === undefined
          ? {}
          : { backChannelLogoutUri: effectiveBclo }),
        sloParticipation: effectiveSlo,
      },
      { creating: false },
    );
    const record = await patchProductClientTx(this.pool, clientId, null, {
      redirectUris,
      postLogoutRedirectUris,
      ...(touchesBclo
        ? { backChannelLogoutUri: body.backChannelLogoutUri?.trim() || null }
        : {}),
      ...(touchesSlo ? { sloParticipation: body.sloParticipation } : {}),
    });
    if (!record) {
      throw notFound("OIDC_CLIENT_NOT_FOUND", "Client not found");
    }
    return record;
  }

  @Post(":clientId/activate")
  async activate(
    @Req() req: Request & RequestContext,
    @Param("clientId") clientId: string,
  ): Promise<OidcClientRecord> {
    return this.setState(req, clientId, "active");
  }

  @Post(":clientId/deactivate")
  async deactivate(
    @Req() req: Request & RequestContext,
    @Param("clientId") clientId: string,
  ): Promise<OidcClientRecord> {
    return this.setState(req, clientId, "inactive");
  }

  private async setState(
    req: Request & RequestContext,
    clientId: string,
    next: ClientState,
  ): Promise<OidcClientRecord> {
    assertCanManage(req);
    const result = await this.pool.query<ClientRow>(
      `UPDATE appoidc.oidc_clients c
          SET status = $1, updated_at = now()
        WHERE c.client_id = $2 AND c.client_kind = 'product'
        RETURNING ${RETURNING_COLUMNS}`,
      [next, clientId],
    );
    if (!result.rows[0]) {
      throw notFound("OIDC_CLIENT_NOT_FOUND", "Client not found");
    }
    const productCode = await this.resolveProductCode(
      result.rows[0].product_id,
    );
    return toRecord({ ...result.rows[0], product_code: productCode });
  }

  private async resolveProductCode(
    productId: string | null,
  ): Promise<string | null> {
    if (!productId) return null;
    const result = await this.pool.query<{ product_code: string }>(
      `SELECT product_code FROM product.products WHERE id = $1`,
      [productId],
    );
    return result.rows[0]?.product_code ?? null;
  }

  /**
   * 产品凭据只能挂在目录里**现存**的产品上——软删的行有 id 也不算。先在这里判、
   * 再写库：FK 撞了是一句 500 加约束名，这里回的是 `productId` 字段级 400。
   */
  private async requireRegisteredProduct(productId: string): Promise<string> {
    if (!UUID_RE.test(productId)) {
      throw invalidRequest(
        "VALIDATION_INVALID_VALUE",
        "productId must be a product id from the catalog",
        "productId",
      );
    }
    const result = await this.pool.query<{ product_code: string }>(
      `SELECT product_code FROM product.products
        WHERE id = $1 AND deleted_at IS NULL`,
      [productId],
    );
    const code = result.rows[0]?.product_code;
    if (!code) {
      throw invalidRequest(
        "VALIDATION_INVALID_VALUE",
        "productId does not reference a registered product",
        "productId",
      );
    }
    return code;
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertCanManage(req: Request & RequestContext): void {
  if (!req.operator) {
    throw unauthenticated("AUTH_NO_SESSION", "No active session");
  }
  if (!req.capabilities?.includes(PRODUCT_MANAGE)) {
    throw notEntitled(PRODUCT_MANAGE);
  }
}

function validateCreate(body: CreateClientBody): void {
  if (!body.productId?.trim()) {
    throw invalidRequest(
      "VALIDATION_REQUIRED",
      "productId is required",
      "productId",
    );
  }
  validateClientInput(body, { creating: true });
}

/**
 * 一个产品客户端的可写字段。
 *
 * **注册、改回调、改展示名、产品页合并保存共用这一份形状与校验。** 此前注册在「接入凭据」
 * 页、改回调与改展示名是详情页里的两个弹窗，校验各写各的——注册时判回调格式、改回调时
 * 只判非空，这类漂移只是时间问题。
 */
export interface ProductClientInput {
  realm?: "customer" | "workforce";
  clientId?: string;
  /** 见 `OidcClientRecord.backChannelLogoutUri`。写路径只收 none / back_channel。 */
  backChannelLogoutUri?: string | null;
  sloParticipation?: "none" | "back_channel";
  releaseChannel?: ReleaseChannel;
  name?: string;
  displayName?: string | null;
  logoUrl?: string | null;
  redirectUris?: string[];
  postLogoutRedirectUris?: string[];
  allowedScopes?: string[];
  pkceRequired?: boolean;
  tokenEndpointAuthMethod?: "client_secret_basic" | "none";
}

/** 合并保存一次带多个客户端，字段级 400 的 `field` 要能指到是哪一个。 */
function fieldOf(prefix: string | undefined, name: string): string {
  return prefix ? `${prefix}.${name}` : name;
}

function assertParsableUris(uris: readonly string[], field: string): void {
  for (const uri of uris) {
    /* 只判「是个 URL」，不判协议：原生应用（RFC 8252）的回调是 loopback 或自定义
       scheme，判严了会把合法的挡在外面。 */
    try {
      new URL(uri);
    } catch {
      throw invalidRequest(
        "VALIDATION_INVALID_URL",
        `不是合法的地址：${uri}`,
        field,
      );
    }
  }
}

/**
 * 客户端字段校验。
 *
 * `creating`：注册时 client_id 的格式、至少一个回调地址是硬要求；改已有客户端时
 * client_id 不再校验格式（存量客户端早于这条规则，而 client_id 本来就不可改）。
 */
export function validateClientInput(
  input: ProductClientInput,
  opts: { creating: boolean; fieldPrefix?: string },
): void {
  const f = (name: string) => fieldOf(opts.fieldPrefix, name);
  if (
    input.realm !== undefined &&
    input.realm !== "customer" &&
    input.realm !== "workforce"
  )
    throw invalidRequest(
      "VALIDATION_INVALID_VALUE",
      "Invalid realm",
      f("realm"),
    );
  if (
    input.realm === "workforce" &&
    (input.tokenEndpointAuthMethod === "none" ||
      input.pkceRequired === false ||
      input.allowedScopes?.some(
        (scope) => !["openid", "profile", "email"].includes(scope),
      ))
  )
    throw invalidRequest(
      "VALIDATION_INVALID_VALUE",
      "Workforce product RPs require confidential authentication, PKCE and identity-only scopes",
      f("tokenEndpointAuthMethod"),
    );
  const clientId = input.clientId?.trim() ?? "";
  if (!clientId) {
    throw invalidRequest(
      "VALIDATION_REQUIRED",
      "clientId is required",
      f("clientId"),
    );
  }
  if (opts.creating && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(clientId)) {
    throw invalidRequest(
      "VALIDATION_INVALID_VALUE",
      "clientId must be lowercase kebab (e.g. acme-agent, acme-agent-beta)",
      f("clientId"),
    );
  }
  const authMethod = input.tokenEndpointAuthMethod;
  if (
    authMethod &&
    authMethod !== "client_secret_basic" &&
    authMethod !== "none"
  ) {
    throw invalidRequest(
      "VALIDATION_ENUM",
      "认证方式取 client_secret_basic(机密) 或 none(公共客户端)",
      f("tokenEndpointAuthMethod"),
    );
  }
  /* 公共客户端（RFC 8252）三条绑死：零机密、强制 PKCE、回调是 loopback 或自定义
     scheme。前两条库上有 chk_oidc_clients_public_pkce 兜底，但那会冒成 500——
     这里先判，给的是字段级 400。 */
  if (authMethod === "none" && input.pkceRequired === false) {
    throw invalidRequest(
      "VALIDATION_CONFLICT",
      "公共客户端必须强制 PKCE（RFC 8252）——它没有 secret，PKCE 是唯一的防护",
      f("pkceRequired"),
    );
  }
  if (opts.creating || input.redirectUris !== undefined) {
    const redirects = normalizeUriList(input.redirectUris);
    if (redirects.length === 0) {
      throw invalidRequest(
        "VALIDATION_REQUIRED",
        "至少要有一个登录回调地址——没有它这个客户端登不进来",
        f("redirectUris"),
      );
    }
    assertParsableUris(redirects, f("redirectUris"));
  }
  if (input.postLogoutRedirectUris !== undefined) {
    assertParsableUris(
      normalizeUriList(input.postLogoutRedirectUris),
      f("postLogoutRedirectUris"),
    );
  }
  if (input.allowedScopes !== undefined) {
    const scopes = normalizeUriList(input.allowedScopes);
    if (!scopes.includes("openid")) {
      throw invalidRequest(
        "VALIDATION_REQUIRED",
        "allowedScopes 必须包含 openid——没有它就不是一次 OIDC 登录",
        f("allowedScopes"),
      );
    }
    const bad = scopes.find((sc) => !/^[a-z][a-z0-9_.:-]*$/.test(sc));
    if (bad !== undefined) {
      throw invalidRequest(
        "VALIDATION_INVALID_VALUE",
        `scope 只能是小写字母开头的标识：${bad}`,
        f("allowedScopes"),
      );
    }
  }
  /*
   * 后端通道登出：两个字段必须一起讲得通。
   *
   * 库上有 `chk_oidc_clients_bclo_uri`（back_channel ⟹ URI 非空）兜底，但它冒出来
   * 是一条看不懂的约束名 + 500。这里先判，给字段级 400——判据同 `pkceRequired`
   * 那一段的理由：**库上的不变式该在库上焊死，同时在入口给人话**。
   */
  const slo = input.sloParticipation;
  if (slo !== undefined && slo !== "none" && slo !== "back_channel") {
    throw invalidRequest(
      "VALIDATION_ENUM",
      // front_channel 在库的 CHECK 里，但全仓没有实现它的地方——不开放这一档。
      "单点登出参与方式取 none(不参与) 或 back_channel(后端通道)",
      f("sloParticipation"),
    );
  }
  const bclo = input.backChannelLogoutUri?.trim() || null;
  if (bclo) {
    assertParsableUris([bclo], f("backChannelLogoutUri"));
    /* 公共客户端（RFC 8252）没有服务端可以接这个 POST：回调是 loopback 或自定义
       scheme，IdP 从公网打不到它。seed 也刻意不给 ruyin 派 back-channel 端点。 */
    if (authMethod === "none") {
      throw invalidRequest(
        "VALIDATION_CONFLICT",
        "公共客户端没有服务端能接后端通道登出（回调是 loopback），不要登记这个地址",
        f("backChannelLogoutUri"),
      );
    }
  }
  if (slo === "back_channel" && !bclo) {
    throw invalidRequest(
      "VALIDATION_REQUIRED",
      "选了后端通道就必须给登出接收地址——否则 IdP 无处投递（库上 CHECK 也会拒）",
      f("backChannelLogoutUri"),
    );
  }
  if (
    input.releaseChannel &&
    (!(RELEASE_CHANNELS as readonly string[]).includes(input.releaseChannel) ||
      (opts.creating && input.releaseChannel === "canary"))
  ) {
    throw invalidRequest(
      "VALIDATION_INVALID_VALUE",
      "New clients support stable and beta; existing legacy channels remain editable",
      f("releaseChannel"),
    );
  }
}

/**
 * 注册一个产品客户端。调用方先跑过 `validateClientInput(input, { creating: true })`，
 * 并已确认 productId 指向现存目录行。在调用方的事务里跑传 PoolClient，单独跑传 pool。
 *
 * client_secret **只在这里明文返回一次**，库里只存 bcrypt 哈希。公共客户端不生成——
 * 生成再丢掉会白烧一次 bcrypt，而 cost=10 不便宜。
 */
export async function insertProductClientTx(
  q: Queryable,
  productId: string,
  productCode: string,
  input: ProductClientInput,
): Promise<{ record: OidcClientRecord; clientSecret: string }> {
  if (input.realm === "workforce") {
    const product = await q.query(
      "SELECT id FROM product.products WHERE id=$1 AND layer IN ('L2','L3') AND deleted_at IS NULL",
      [productId],
    );
    if (!product.rowCount)
      throw invalidRequest(
        "VALIDATION_INVALID_VALUE",
        "Operations require an L2/L3 product",
        "productId",
      );
  }
  const clientId = input.clientId!.trim();
  const authMethod = input.tokenEndpointAuthMethod ?? "client_secret_basic";
  const isPublic = authMethod === "none";
  const secret = isPublic ? null : generateSecret();
  const secretHash = secret
    ? await hash(secret, await genSalt(BCRYPT_COST))
    : null;
  let row: ClientRow;
  try {
    const result = await q.query<ClientRow>(
      `INSERT INTO appoidc.oidc_clients (
         client_id, client_secret_hash, realm, product_id, client_kind,
         release_channel, name, display_name, logo_url, redirect_uris,
         post_logout_redirect_uris, allowed_scopes, pkce_required,
         token_endpoint_auth_method, back_channel_logout_uri, slo_participation
       ) VALUES ($1, $2, $15, $3, 'product', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING id, realm, client_id, product_id, release_channel, name,
                 display_name, logo_url, redirect_uris, post_logout_redirect_uris,
                 allowed_scopes, pkce_required, back_channel_logout_uri,
                 slo_participation, token_endpoint_auth_method,
                 status, created_at, updated_at`,
      [
        clientId,
        /* 公共客户端**不持有 secret**——这是协议属性不是「没配」。 */
        secretHash,
        productId,
        input.releaseChannel ?? "stable",
        input.name?.trim() || clientId,
        input.displayName?.trim() || null,
        input.logoUrl?.trim() || null,
        normalizeUriList(input.redirectUris),
        normalizeUriList(input.postLogoutRedirectUris),
        input.allowedScopes
          ? normalizeUriList(input.allowedScopes)
          : input.realm === "workforce"
            ? ["openid", "profile", "email"]
            : DEFAULT_SCOPES,
        /* 公共客户端**强制** PKCE（RFC 8252）。机密客户端默认也开（OAuth 2.1
           对所有客户端的建议），调用方可以关。 */
        isPublic ? true : (input.pkceRequired ?? true),
        authMethod,
        /* 后端通道登出。公共客户端这里恒为 null：它没有服务端能接这个 POST
           （`validateClientInput` 已经把「公共 + 填了地址」挡成 400）。 */
        isPublic ? null : input.backChannelLogoutUri?.trim() || null,
        /* 参与方式与地址一起讲得通才写得进去（库上 chk_oidc_clients_bclo_uri）。
           调用方没声明时按地址推：给了地址就是要参与。 */
        isPublic
          ? "none"
          : (input.sloParticipation ??
            (input.backChannelLogoutUri?.trim() ? "back_channel" : "none")),
        input.realm ?? "customer",
      ],
    );
    row = { ...result.rows[0]!, product_code: productCode };
  } catch (error) {
    if (isUniqueViolation(error)) {
      /* 唯一约束撞了——是"这个值被别人占了"，不是"这个值写得不对"。 */
      throw conflict(
        "OIDC_CLIENT_ID_TAKEN",
        `client_id "${clientId}" already exists`,
      );
    }
    throw error;
  }
  return {
    record: toRecord(row),
    /* 公共客户端回空串而不是 null：调用方拿到的仍是 string，界面据「是否公共」
       决定显不显示那一栏，不靠判空。 */
    clientSecret: secret ?? "",
  };
}

/** 改已有客户端的可变字段。字段缺席 = 不动；显式 null（展示名 / logo）= 清空。 */
export interface ProductClientPatch {
  displayName?: string | null;
  logoUrl?: string | null;
  redirectUris?: string[];
  postLogoutRedirectUris?: string[];
  allowedScopes?: string[];
  pkceRequired?: boolean;
  backChannelLogoutUri?: string | null;
  sloParticipation?: "none" | "back_channel";
}

/**
 * 按字段改一个产品客户端。
 *
 * **SQL 保持静态**：每一列都恒在 SET 列表里，「这次写不写」体现在成对的布尔参数上
 * （`CASE WHEN $n::bool THEN 新值 ELSE 旧值 END`）。拼 SET 列表更短，但
 * `lint:anchor-writes` 是静态读 SQL 文本的，一插值它就抽到零列然后判过。
 *
 * `productId` 非空时只改挂在这个产品下的客户端——合并保存不能借一个产品页去改
 * 别的产品的客户端。返回 null = 没找到（或不属于这个产品）。
 *
 * 公共客户端关 PKCE 这类跨字段约束由调用方判（它手上有现状）；漏判会撞上库里的
 * CHECK，冒成 500。
 */
export async function patchProductClientTx(
  q: Queryable,
  clientId: string,
  productId: string | null,
  patch: ProductClientPatch,
): Promise<OidcClientRecord | null> {
  const has = (k: keyof ProductClientPatch) => patch[k] !== undefined;
  const result = await q.query<ClientRow>(
    `UPDATE appoidc.oidc_clients c
        SET display_name              = CASE WHEN  $2::bool THEN  $3         ELSE c.display_name              END,
            logo_url                  = CASE WHEN  $4::bool THEN  $5         ELSE c.logo_url                  END,
            redirect_uris             = CASE WHEN  $6::bool THEN  $7::text[] ELSE c.redirect_uris             END,
            post_logout_redirect_uris = CASE WHEN  $8::bool THEN  $9::text[] ELSE c.post_logout_redirect_uris END,
            allowed_scopes            = CASE WHEN $10::bool THEN $11::text[] ELSE c.allowed_scopes            END,
            pkce_required             = CASE WHEN $12::bool THEN $13::bool   ELSE c.pkce_required             END,
            back_channel_logout_uri   = CASE WHEN $15::bool THEN $16         ELSE c.back_channel_logout_uri   END,
            slo_participation         = CASE WHEN $17::bool THEN $18         ELSE c.slo_participation         END,
            updated_at = now()
      WHERE c.client_id = $1 AND c.client_kind = 'product'
        AND ($14::uuid IS NULL OR c.product_id = $14::uuid)
      RETURNING ${RETURNING_COLUMNS}`,
    [
      clientId,
      has("displayName"),
      patch.displayName ?? null,
      has("logoUrl"),
      patch.logoUrl ?? null,
      has("redirectUris"),
      patch.redirectUris ?? [],
      has("postLogoutRedirectUris"),
      patch.postLogoutRedirectUris ?? [],
      has("allowedScopes"),
      patch.allowedScopes ?? [],
      has("pkceRequired"),
      patch.pkceRequired ?? true,
      productId,
      has("backChannelLogoutUri"),
      patch.backChannelLogoutUri ?? null,
      has("sloParticipation"),
      patch.sloParticipation ?? "none",
    ],
  );
  const row = result.rows[0];
  return row ? toRecord(row) : null;
}

/**
 * 读出一个产品下的全部客户端并**锁行**（`FOR UPDATE OF c`）。
 *
 * 合并保存要先看现状再判「这次改没改安全边界」——不锁的话，读完到写之间另一个会话
 * 改了回调白名单，这边按旧现状判成「没改」，就会不经二次验证把旧值写回去。
 */
export async function lockProductClientsTx(
  q: Queryable,
  productId: string,
): Promise<OidcClientRecord[]> {
  const result = await q.query<ClientRow>(
    `SELECT ${SELECT_COLUMNS} FROM ${FROM_JOIN}
      WHERE c.product_id = $1 AND c.client_kind = 'product'
      ORDER BY c.client_id ASC
      FOR UPDATE OF c`,
    [productId],
  );
  return result.rows.map(toRecord);
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: unknown }).code === "23505"
  );
}
