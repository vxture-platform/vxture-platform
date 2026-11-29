/**
 * Product-specific deployment configuration for operations clients.
 * @package @vxture/opera
 * @layer Presentation
 * @category Features - Product
 * @author AI-Generated
 * @date 2026-11-29
 */

import type { ClientRecord } from "./onboarding-model";

type OperationsClient = Pick<
  ClientRecord,
  "realm" | "clientId" | "tokenEndpointAuthMethod"
>;

function envValue(value: string): string {
  return /^[A-Za-z0-9_./:@+-]+$/.test(value) ? value : JSON.stringify(value);
}

/**
 * Build one channel's server-side operations configuration without tenant fallback.
 * The enabled flag is a deployment instruction, not observed product runtime state.
 *
 * @param productCode - Registered product code used as the environment prefix.
 * @param productId - Authoritative product UUID, rather than its display code.
 * @param client - Client whose explicit workforce realm controls eligibility.
 * @param clientSecret - Newly issued secret; omitted for a safe reusable template.
 * @returns Four dotenv lines, or null for customer, legacy or public clients.
 */
export function buildOperationsConfig(
  productCode: string,
  productId: string,
  client: OperationsClient,
  clientSecret?: string,
): string[] | null {
  if (
    client.realm !== "workforce" ||
    client.tokenEndpointAuthMethod !== "client_secret_basic"
  ) {
    return null;
  }

  const normalized = productCode.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  const prefix = /^\d/.test(normalized) ? `PRODUCT_${normalized}` : normalized;
  return [
    `${prefix}_OPS_CLIENT_ID=${envValue(client.clientId)}`,
    `${prefix}_OPS_CLIENT_SECRET=${envValue(clientSecret ?? "__SET_CLIENT_SECRET__")}`,
    `${prefix}_OPS_PRODUCT_ID=${envValue(productId)}`,
    `${prefix}_OPS_ENABLED=on`,
  ];
}
