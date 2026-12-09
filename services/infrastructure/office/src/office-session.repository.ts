/**
 * Resolve existing product identity and persist immutable Office save bindings.
 * @package @vxture/service-office
 * @layer Domain
 * @category repository
 * @author AI-Generated
 * @date 2026-12-09
 */
import type { Pool } from "pg";
import { isIP } from "node:net";
import type {
  OfficeCaller,
  OfficeEvent,
  OfficeSession,
  OfficeStore,
} from "./office.types";

// Identity and addressing only. Business permissions belong to the product.
export const OFFICE_PRODUCT_BINDING_SQL = `SELECT p.id AS product_id,c.redirect_uris,
coalesce(nullif(w.edge_domain,''),p.product_code||'.vxture.com') AS stable_domain
FROM product.products p
JOIN appoidc.oidc_clients c ON c.product_id=p.id AND c.client_id=$2
 AND c.client_kind='product' AND c.realm='customer' AND c.release_channel=$3
 AND c.status='active' AND c.token_endpoint_auth_method='client_secret_basic'
LEFT JOIN product.product_webhooks w ON w.product_id=p.id
WHERE p.product_code=$1 AND p.deleted_at IS NULL`;

/** Resolve only the matched client's registered HTTPS callback origins. */
function registeredOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.hash ||
      isIP(url.hostname) !== 0 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(
        url.hostname,
      ) ||
      /(?:^|\.)(?:localhost|local|internal|localdomain|lan|home)$/u.test(
        url.hostname,
      )
    )
      return null;
    return url.origin;
  } catch {
    return null;
  }
}

export class OfficeSessionRepository implements OfficeStore {
  constructor(private readonly pool: Pool) {}

  async productBinding(caller: OfficeCaller) {
    const row = (
      await this.pool.query<{
        product_id: string;
        redirect_uris: string[];
        stable_domain: string;
      }>(OFFICE_PRODUCT_BINDING_SQL, [
        caller.productCode,
        caller.clientId,
        caller.releaseChannel,
      ])
    ).rows[0];
    if (!row) return null;
    const origins = [
      ...new Set(
        row.redirect_uris
          .map(registeredOrigin)
          .filter((value): value is string => value !== null),
      ),
    ];
    // Preserve old stable registrations without lending that origin to another channel.
    if (caller.releaseChannel === "stable" && origins.length === 0) {
      const fallback = registeredOrigin(`https://${row.stable_domain}`);
      if (fallback) origins.push(fallback);
    }
    return { productId: row.product_id, origins };
  }

  async insert(session: OfficeSession, productId: string) {
    await this.pool.query(
      `INSERT INTO product.office_sessions
       (id,product_id,context,resource_id,resource_version,document_key,mode,save_callback_url)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        session.id,
        productId,
        JSON.stringify(session.caller),
        session.resourceId,
        session.version,
        session.documentKey,
        session.mode,
        session.saveCallbackUrl,
      ],
    );
  }

  async read(id: string): Promise<OfficeSession | null> {
    const row = (
      await this.pool.query<{
        id: string;
        product_id: string;
        context: OfficeCaller;
        resource_id: string;
        resource_version: string;
        document_key: string;
        mode: "view" | "edit";
        save_callback_url: string;
        callback_events: OfficeEvent[];
      }>(
        `SELECT id,product_id,context,resource_id,resource_version,document_key,mode,
         save_callback_url,callback_events FROM product.office_sessions WHERE id=$1`,
        [id],
      )
    ).rows[0];
    return row
      ? {
          id: row.id,
          productId: row.product_id,
          caller: row.context,
          resourceId: row.resource_id,
          version: row.resource_version,
          documentKey: row.document_key,
          mode: row.mode,
          saveCallbackUrl: row.save_callback_url,
          callbackEvents: row.callback_events,
        }
      : null;
  }

  // ========================================================================
  // Record only product-confirmed saves; retries retain the same receipt.
  // ========================================================================
  async append(id: string, event: OfficeEvent) {
    const result = await this.pool.query(
      `UPDATE product.office_sessions SET callback_events=callback_events||$2::jsonb
       WHERE id=$1 AND NOT callback_events @>
       jsonb_build_array(jsonb_build_object('eventId',$3::text)) RETURNING id`,
      [id, JSON.stringify([event]), event.eventId],
    );
    if (result.rowCount === 0) {
      const row = await this.read(id);
      if (!row?.callbackEvents.some((value) => value.eventId === event.eventId))
        throw new Error("Office save receipt unavailable");
    }
  }
}
