/**
 * OpenAPI metadata for the three existing C3 consume shapes.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category contract
 * @author AI-Generated
 * @date 2026-12-29
 */
import {
  ApiBody,
  ApiConflictResponse,
  ApiOkResponse,
  ApiOperation,
} from "@nestjs/swagger";
import type { SchemaObject } from "@nestjs/swagger/dist/interfaces/open-api-spec.interface";
import { applyDecorators } from "@nestjs/common";
import { PRODUCT_CODE_RE } from "./product-code";

// ============================================================================
// Request shapes
// ============================================================================

const uuid: SchemaObject = { type: "string", format: "uuid" };
const printableKey: SchemaObject = {
  type: "string",
  pattern: "^[!-~]{1,128}$",
};
const dateTime: SchemaObject = { type: "string", format: "date-time" };
const attribution: Record<string, SchemaObject> = {
  workspace_id: uuid,
  product: { type: "string", pattern: PRODUCT_CODE_RE.source },
};
const endUser: SchemaObject = {
  type: "string",
  nullable: true,
  description:
    "Customer UUID. Empty, null and omitted values are unattributed.",
};
const tokenCountFormats: SchemaObject[] = [
  { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  { type: "string", pattern: "^[0-9]{1,18}$" },
];
const tokenCount: SchemaObject = { oneOf: tokenCountFormats };

const commercialRequest: SchemaObject = {
  title: "CommercialUsageRequest",
  type: "object",
  required: ["workspace_id", "product", "metric", "amount", "idempotency_key"],
  not: { required: ["capability_usage"] },
  properties: {
    ...attribution,
    metric: { type: "string", pattern: "^[a-z][a-z0-9_.-]{0,63}$" },
    amount: {
      oneOf: [
        { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        { type: "string", pattern: "^[1-9][0-9]{0,17}$" },
      ],
    },
    idempotency_key: printableKey,
    end_user_id: endUser,
    intent: { type: "string", enum: ["report", "reserve"], default: "report" },
    tokens: { type: "object", nullable: true, enum: [null] },
  },
};

const tokenRequest: SchemaObject = {
  title: "AtlasTokenUsageRequest",
  type: "object",
  required: ["workspace_id", "product", "request_id", "occurred_at", "tokens"],
  not: {
    anyOf: [
      { required: ["metric"] },
      { required: ["amount"] },
      { required: ["capability_usage"] },
    ],
  },
  properties: {
    ...attribution,
    end_user_id: endUser,
    request_id: printableKey,
    attempt_index: {
      type: "integer",
      minimum: 0,
      maximum: 32767,
      default: 0,
      nullable: true,
    },
    occurred_at: dateTime,
    outcome: { type: "string", enum: ["served", "failed"], default: "served" },
    model_code: { type: "string", nullable: true, maxLength: 128 },
    provider_code: { type: "string", nullable: true, maxLength: 64 },
    tokens: {
      type: "object",
      required: ["input", "output", "cache_write", "cache_read"],
      properties: {
        input: tokenCount,
        output: tokenCount,
        cache_write: tokenCount,
        cache_read: tokenCount,
      },
    },
    reasoning_tokens: {
      description:
        "Optional subset of output tokens. Null is treated as omitted.",
      oneOf: [
        ...tokenCountFormats,
        { type: "integer", nullable: true, enum: [null] },
      ],
    },
    rerank_candidates: {
      type: "integer",
      minimum: 0,
      maximum: 2147483647,
      nullable: true,
    },
    parse_pages: {
      type: "integer",
      minimum: 0,
      maximum: 2147483647,
      nullable: true,
    },
    backfill: { type: "boolean", default: false },
  },
};

const capabilityRequest: SchemaObject = {
  title: "RunosCapabilityUsageRequest",
  type: "object",
  additionalProperties: false,
  required: ["workspace_id", "product", "capability_usage"],
  properties: {
    ...attribution,
    capability_usage: {
      type: "object",
      additionalProperties: false,
      required: [
        "event_id",
        "call_id",
        "capability_id",
        "metric",
        "amount",
        "unit",
        "occurred_at",
      ],
      properties: {
        event_id: uuid,
        call_id: { type: "string", pattern: "^[!-~]{1,256}$" },
        capability_id: { type: "string", pattern: "^[!-~]{1,256}$" },
        metric: { type: "string", enum: ["runos.call", "runos.sandbox_mb_ms"] },
        amount: { type: "string", pattern: "^(0|[1-9][0-9]{0,18})$" },
        unit: { type: "string", enum: ["call", "mb_ms"] },
        occurred_at: dateTime,
      },
      oneOf: [
        {
          properties: {
            metric: { type: "string", enum: ["runos.call"] },
            unit: { type: "string", enum: ["call"] },
            amount: { type: "string", enum: ["1"] },
          },
        },
        {
          properties: {
            metric: { type: "string", enum: ["runos.sandbox_mb_ms"] },
            unit: { type: "string", enum: ["mb_ms"] },
          },
        },
      ],
    },
  },
};

// ============================================================================
// Receipt shapes
// ============================================================================

const usageReceipt: SchemaObject = {
  type: "object",
  required: ["gated", "consumed", "remaining_total", "per_pool_breakdown"],
  properties: {
    gated: { type: "boolean" },
    consumed: { type: "integer" },
    remaining_total: { type: "integer" },
    per_pool_breakdown: {
      type: "array",
      items: {
        type: "object",
        required: ["subscription_id", "metric", "took", "remaining"],
        properties: {
          subscription_id: { ...uuid, nullable: true },
          metric: { type: "string" },
          took: { type: "integer" },
          remaining: { type: "integer" },
        },
      },
    },
    event_id: {
      ...uuid,
      description: "Original commercial event, when recorded.",
    },
    replayed: { type: "boolean" },
    reason: { type: "string", enum: ["quota_exhausted"] },
  },
};

const tokenReceiptFields = [
  { required: ["token_event_id"] },
  { required: ["credits_micro"] },
  { required: ["credits_deducted"] },
  { required: ["credit_skip_reason"] },
];

const amountReceipt: SchemaObject = {
  ...usageReceipt,
  title: "CommercialUsageReceipt",
  not: { anyOf: tokenReceiptFields },
};

const tokenReceipt: SchemaObject = {
  ...usageReceipt,
  title: "AtlasTokenUsageReceipt",
  anyOf: tokenReceiptFields,
  properties: {
    ...usageReceipt.properties,
    token_event_id: {
      ...uuid,
      description:
        "Original raw Token event, including on replay. Historical receipts can lack the link.",
    },
    credits_micro: { type: "integer" },
    credits_deducted: {
      type: "integer",
      description:
        "Actual whole credits deducted. Omitted while pending or when settlement detail cannot be read. Zero is a known result.",
    },
    credit_skip_reason: {
      type: "string",
      enum: ["pre_cutover", "failed_attempt", "no_rate"],
    },
  },
};

const capabilityReceipt: SchemaObject = {
  title: "RunosCapabilityUsageReceipt",
  type: "object",
  required: [
    "recorded",
    "source_event_id",
    "capability_event_id",
    "replayed",
    "settlement",
  ],
  properties: {
    recorded: { type: "boolean", enum: [true] },
    source_event_id: uuid,
    capability_event_id: uuid,
    replayed: { type: "boolean" },
    settlement: { type: "string", enum: ["not_configured"] },
  },
};

const deniedReserve: SchemaObject = {
  ...amountReceipt,
  title: "CommercialReserveDenied",
  required: [...(amountReceipt.required ?? []), "enforcement", "reason"],
  not: { anyOf: [...tokenReceiptFields, { required: ["event_id"] }] },
  properties: {
    ...amountReceipt.properties,
    gated: { type: "boolean", enum: [true] },
    consumed: { type: "integer", enum: [0] },
    enforcement: { type: "string", enum: ["hard"] },
  },
};

// ============================================================================
// Route metadata
// ============================================================================

/** @returns OpenAPI metadata for the live consume route and its existing receipts. */
export function ApiConsumeContract(): MethodDecorator {
  return applyDecorators(
    ApiOperation({
      summary: "Record usage or reserve commercial quota",
      description: [
        "Commercial usage uses idempotency_key. Reserve requires a workspace and product-bound credential. Legacy credentials cannot reserve quota.",
        "The dedicated Atlas delegated ticket accepts Token reports only. Replay using the same request_id and attempt_index when deduction detail is missing.",
        "The dedicated Runos delegated ticket accepts capability_usage only. Replay the same capability_usage.event_id. Its persistence receipt does not imply settlement.",
      ].join(" "),
    }),
    ApiBody({
      required: true,
      schema: { oneOf: [commercialRequest, tokenRequest, capabilityRequest] },
    }),
    ApiOkResponse({
      description:
        "Read Token completion from the deduction fields, not HTTP status. Historical responses without Token fields have the same shape as a commercial receipt.",
      schema: { oneOf: [amountReceipt, tokenReceipt, capabilityReceipt] },
    }),
    ApiConflictResponse({
      description:
        "Hard quota rejected a reserve without writing usage, or the source event ID was reused with different capability facts.",
      schema: {
        oneOf: [
          deniedReserve,
          {
            title: "CapabilityUsageIdempotencyConflict",
            type: "object",
            required: ["message"],
            properties: {
              message: {
                type: "string",
                enum: ["capability_usage_idempotency_conflict"],
              },
            },
          },
        ],
      },
    }),
  );
}
