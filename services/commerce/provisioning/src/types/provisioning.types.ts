/**
 * provisioning.types.ts - provisioning dispatcher contracts (P4)
 * @package @vxture/service-provisioning
 *
 * See docs/design/identity-platform-rp-integration.md for the wire
 * contract these types implement (payload, signature, idempotency, ordering).
 */

/** Webhook event kinds that drive the provisioning state machine. */
export type ProvisioningEventType =
  | "tenant.provisioned"
  | "tenant.deprovisioned";

/**
 * All event kinds carried by provisioning.webhook_deliveries. The two
 * lifecycle kinds bump provisionings.version (seq); the invalidate kinds are
 * version-less notifications riding the same queue (data_commerce_220 §2 left
 * provisioning_id/version NULL-able for exactly this): subscription_changed =
 * C2 entitlement cache-bust (product_200 §4.2, closes the P2.4 downgrade
 * debt), grant.invalidated = sharing grant revoked/expired (data_sharing_200 §4).
 */
export type DeliveryEventType =
  | ProvisioningEventType
  | "subscription_changed"
  | "grant.invalidated";

/** The signed JSON body POSTed to the app's webhook_url. */
export interface ProvisioningPayload {
  /** = webhook_deliveries.id; the app's idempotency key. */
  id: string;
  type: ProvisioningEventType;
  /** Commercial lifecycle events are delivered only to the stable receiver. */
  release_channel?: "stable";
  /** epoch seconds */
  occurred_at: number;
  /** = provisionings.version; monotonic per (workspace, product). */
  seq: number;
  /** = provisionings.workspace_id; the provisioned subject. */
  workspace_id: string;
  tenant_id: string;
  /** = products.product_code */
  application: string;
  /** present on provisioned; may be null on deprovisioned */
  plan?: string | null;
  /** forward-compat extension slot */
  data: Record<string, unknown>;
}

/** The signed JSON body of a version-less notification event (no seq). */
export interface GenericEventPayload {
  /** = webhook_deliveries.id; the app's idempotency key. */
  id: string;
  type: Exclude<DeliveryEventType, ProvisioningEventType>;
  /** epoch seconds */
  occurred_at: number;
  workspace_id: string;
  tenant_id: string;
  /** = products.product_code (the receiving product) */
  application: string;
  /** event-specific body (products list / grant descriptor …) */
  data: Record<string, unknown>;
}

/** Input to enqueue a version-less notification event. */
export interface EnqueueEventInput {
  workspaceId: string;
  tenantId: string;
  /** product.products.id of the receiving product. */
  applicationId: string;
  /** products.product_code (carried into the payload). */
  appCode: string;
  event: Exclude<DeliveryEventType, ProvisioningEventType>;
  /**
   * Caller-derived deterministic key. Version-less events do not get seq
   * uniqueness, so the key MUST embed an event-instance discriminator
   * (data_commerce_220 §2), e.g. `${grantId}:grant.invalidated:revoked`.
   */
  idempotencyKey: string;
  data: Record<string, unknown>;
  /** epoch seconds; defaults to now. */
  occurredAt?: number;
}

/** Input to enqueue a provisioning event (called by the commerce lifecycle). */
export interface EnqueueProvisioningInput {
  /** provisionings.workspace_id — the provisioned subject (UNIQUE per product). */
  workspaceId: string;
  tenantId: string;
  /** provisionings.product_id (a product.products id). */
  applicationId: string;
  /** products.product_code (carried into the payload). */
  appCode: string;
  event: ProvisioningEventType;
  /** plan_id (uuid) stored on the provisioning row; informational. */
  planId?: string | null;
  /** plan code carried into the payload (e.g. "pro"). */
  plan?: string | null;
  /** epoch seconds; defaults to now. */
  occurredAt?: number;
}

/** A delivery claimed for dispatch, joined with its app's webhook config. */
export interface ClaimedDelivery {
  id: string;
  /** Identifies this claim across lease recovery and reclaims. */
  leaseId: string;
  workspaceId: string;
  tenantId: string;
  applicationId: string;
  eventType: DeliveryEventType;
  payload: ProvisioningPayload | GenericEventPayload;
  attempts: number;
  webhookUrl: string | null;
  /**
   * 旧路径：密钥引用名 → `process.env[ref]`。
   * 每接一个产品就要往容器环境塞一个 `{CODE}_PROVISION_WEBHOOK_SECRET`,
   * 改 .env + 重新部署——这正是「接一个智能体必须改代码/改环境」的最后一环。
   */
  webhookSecretRef: string | null;
  /**
   * 新路径：密钥**密文**（AES-256-GCM），由运营者在 opera 产品目录里登记。
   * 与 `webhookUrl` 同一次查询取回，不多一次往返;解密在服务层做,所以
   * `WebhookSecretResolver` 那个**同步**接口一个字都不用改。
   *
   * 两条路径并存:优先密文,为空回落到 ref→env。存量产品(karda/arda/vxtpl)
   * 还在用 ref,等它们迁完再退役旧路——一次改动里既开新路又拆旧路,
   * 出问题时分不清是哪一半。
   */
  webhookSecretEnc: string | null;
}

/** Dispatcher tuning (env-driven; see provisioning.module). */
export interface DispatchConfig {
  maxAttempts: number;
  backoffBaseSec: number;
  backoffCapSec: number;
  leaseSeconds: number;
  batchSize: number;
  timeoutMs: number;
}

/** Resolves a webhook_secret_ref to the raw HMAC secret. Returns null if unknown. */
export interface WebhookSecretResolver {
  resolve(secretRef: string): string | null;
}

/** Receives alerts when a delivery exhausts its retries. */
export interface ProvisioningAlertSink {
  deliveryFailed(input: {
    deliveryId: string;
    tenantId: string;
    appCode: string;
    eventType: DeliveryEventType;
    attempts: number;
    lastResponseCode: number | null;
  }): void | Promise<void>;
}

/** Outcome of one dispatch pass (for logging / tests). */
export interface DispatchResult {
  recovered: number;
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
}

/**
 * 产品侧的开通回执 —— 「这个工作区的空间，我建好了」。
 *
 * 平台一直只有单向信号:`provisionings.status` 回答的是**平台已下令**，不是产品已就绪
 * （`enqueue` 的 upsert 当场就写 `provisioned`）。通则把对账义务整个压在产品侧
 * （「webhook 是提示，不是权威……启动时与定期各对账一次」），平台这边没有任何反向证据。
 * 回执补的就是这一侧。
 */
export interface ProvisioningAckInput {
  /** provisionings.workspace_id —— 以调用方 token 里的为准，不认请求体声明的。 */
  workspaceId: string;
  /** provisionings.product_id（product.products.id）。 */
  applicationId: string;
  /** Optional lifecycle delivery; validated against the same locked provisioning row. */
  deliveryId?: string | null;
  /** Explicit lifecycle generation read from the webhook or reconciliation page. */
  seq?: number;
  /** Set only after the router verifies the signed stable-client binding. */
  releaseChannel?: "stable";
  /** `ready` = 空间已就绪;`failed` = 产品侧建不起来（回执也要能说坏消息）。 */
  status: "ready" | "failed";
  /** 产品侧的上下文（space_id 等）。`54_provisioning.sql` 给 metadata 写的注释预留的就是它。 */
  detail?: Record<string, unknown>;
}

/** 回执的结果。`replayed` 与 C3 consume 同义:这一条之前已经记过。 */
export interface ProvisioningAckResult {
  /** 首次回执的时间;重放时返回的是**原来那一次**的时间——这正是它对账有用的原因。 */
  ackedAt: string;
  replayed: boolean;
  seq: number | null;
  currentSeq: number;
  binding: "bound" | "legacy";
}

/** A rejected ACK never changes lifecycle state or previously accepted evidence. */
export class ProvisioningAckConflict extends Error {
  constructor(
    readonly code:
      | "PROVISIONING_ACK_STALE"
      | "PROVISIONING_ACK_STATE_CONFLICT"
      | "PROVISIONING_ACK_DELIVERY_INVALID"
      | "PROVISIONING_ACK_REPLAY_CONFLICT",
    readonly currentSeq: number,
  ) {
    super(code);
    this.name = "ProvisioningAckConflict";
  }
}
