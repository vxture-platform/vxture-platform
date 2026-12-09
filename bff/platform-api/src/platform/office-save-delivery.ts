/**
 * Reuse product webhook credentials to confirm synchronous Office file saves.
 * @package @vxture/bff-platform-api
 * @layer Application
 * @category adapter
 * @author AI-Generated
 * @date 2026-12-09
 */
import { isIP } from "node:net";
import { decryptSecret, deriveSecretKey } from "@vxture/core-utils";
import { signWebhook } from "@vxture/service-provisioning";
import {
  OfficeError,
  type OfficeSaveDelivery,
  type OfficeSaveTransport,
  type OfficeSession,
} from "@vxture/service-office";
import type { Pool } from "pg";

interface ProductWebhook {
  webhook_secret_enc: string | null;
  webhook_secret_ref: string | null;
}
interface DeliveryOptions {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}
const unavailable = (): never => {
  throw new OfficeError(503, "office_product_save_unconfirmed");
};

/**
 * Bind delivery to an immutable product callback using its existing webhook key.
 * @param pool - Existing platform database pool for product credentials.
 * @param options - Host transport and clock overrides.
 * @returns A transport that requires an explicit durable product receipt.
 * @throws OfficeError when delivery or the receipt cannot be confirmed.
 */
export function officeSaveDelivery(
  pool: Pool,
  options: DeliveryOptions = {},
): OfficeSaveTransport {
  return {
    async deliver(
      session: OfficeSession,
      event: OfficeSaveDelivery,
      signal?: AbortSignal,
    ) {
      signal?.throwIfAborted();
      const row = (
        await pool.query<ProductWebhook>(
          `SELECT w.webhook_secret_enc,w.webhook_secret_ref FROM product.products p
         JOIN product.product_webhooks w ON w.product_id=p.id
         WHERE p.id=$1`,
          [session.productId],
        )
      ).rows[0];
      signal?.throwIfAborted();
      if (!row) return unavailable();
      const target = new URL(session.saveCallbackUrl);
      if (
        target.protocol !== "https:" ||
        target.username ||
        target.password ||
        target.hash ||
        isIP(target.hostname) !== 0
      )
        return unavailable();
      const env = options.env ?? process.env;
      let secret: string | undefined;
      if (row.webhook_secret_enc) {
        if (!env["PLATFORM_WEBHOOK_ENC_KEY"]) return unavailable();
        try {
          secret = decryptSecret(
            row.webhook_secret_enc,
            deriveSecretKey(env["PLATFORM_WEBHOOK_ENC_KEY"]),
          );
        } catch {
          return unavailable();
        }
      } else if (row.webhook_secret_ref) secret = env[row.webhook_secret_ref];
      if (!secret) return unavailable();
      const raw = JSON.stringify(event),
        now = Math.floor((options.now ?? Date.now)() / 1000);
      let response: Response;
      try {
        response = await (options.fetch ?? fetch)(target, {
          method: "POST",
          redirect: "error",
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(25000)])
            : AbortSignal.timeout(25000),
          headers: {
            "content-type": "application/json",
            "x-vxture-event": event.type,
            "x-vxture-delivery": event.id,
            "x-vxture-signature": signWebhook(secret, raw, now).header,
          },
          body: raw,
        });
      } catch {
        return unavailable();
      }
      if (!response.ok || !response.body) return unavailable();
      // Bound acknowledgement parsing independently of a consumer's behavior.
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          size += next.value.byteLength;
          if (size > 8192) {
            await reader.cancel();
            return unavailable();
          }
          chunks.push(next.value);
        }
      } finally {
        reader.releaseLock();
      }
      let ack: unknown;
      try {
        ack = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return unavailable();
      }
      if (!ack || typeof ack !== "object" || Array.isArray(ack))
        return unavailable();
      const result = ack as Record<string, unknown>;
      if (result["eventId"] !== event.id) return unavailable();
      if (event.status === 2 || event.status === 6) {
        if (
          result["saved"] !== true ||
          result["resourceId"] !== event.resourceId ||
          !(
            (typeof result["version"] === "number" &&
              Number.isSafeInteger(result["version"]) &&
              result["version"] > 0) ||
            (typeof result["version"] === "string" &&
              /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(result["version"]))
          )
        )
          return unavailable();
      } else if (result["received"] !== true) return unavailable();
    },
  };
}
