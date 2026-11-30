/**
 * Governance-only supplier evidence verification with exact monetary validation.
 * @package @vxture/service-subscription
 * @layer Domain
 * @category service
 * @author AI-Generated
 * @date 2026-11-30
 */
import type { Pool } from "pg";
import { OperationsEvidenceRepository } from "../repository/operations-evidence.repository";
import {
  costBody,
  costEnvironment,
  costText,
  costUuid,
  invalidCostInput,
} from "./operations-cost.validation";

export class OperationsEvidenceService {
  private readonly repository: OperationsEvidenceRepository;
  constructor(pool: Pool) {
    this.repository = new OperationsEvidenceRepository(pool);
  }
  /** @param actor Governance session actor. @param productId Product scope. @param environment Stable/beta. @param value Independently reviewed receipt. @returns Immutable verification receipt; no cost is posted here. */
  verify(
    actor: string,
    productId: string,
    environment: string,
    value: unknown,
  ) {
    const id = costUuid(productId),
      env = costEnvironment(environment);
    costUuid(actor);
    const b = costBody(value, [
      "receipt_ref",
      "reservation_id",
      "billing_status",
      "currency",
      "amount",
      "provider_request_id",
      "source_uri",
      "source_sha256",
      "reason",
    ]);
    const receipt = costText(b.receipt_ref, "receipt_ref", 128),
      provider = costText(b.provider_request_id, "provider_request_id", 128);
    if (!/^[\x21-\x7e]+$/.test(receipt) || !/^[\x21-\x7e]+$/.test(provider))
      return invalidCostInput("receipt_ref");
    if (b.billing_status !== "charged" && b.billing_status !== "not_charged")
      return invalidCostInput("billing_status");
    if (typeof b.currency !== "string" || !/^[A-Z]{3}$/.test(b.currency))
      return invalidCostInput("currency");
    if (
      typeof b.amount !== "string" ||
      !/^(0|[1-9][0-9]{0,17})(\.[0-9]{1,6})?$/.test(b.amount) ||
      (b.billing_status === "not_charged" && !/^0(\.0+)?$/.test(b.amount))
    )
      return invalidCostInput("amount");
    const source = costText(b.source_uri, "source_uri", 2048);
    let uri: URL;
    try {
      uri = new URL(source);
    } catch {
      return invalidCostInput("source_uri");
    }
    if (uri.protocol !== "https:" || uri.username || uri.password)
      return invalidCostInput("source_uri");
    if (
      typeof b.source_sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(b.source_sha256)
    )
      return invalidCostInput("source_sha256");
    return this.repository.verify(actor, id, env, {
      receipt_ref: receipt,
      reservation_id: costUuid(b.reservation_id),
      billing_status: b.billing_status,
      currency: b.currency,
      amount: b.amount,
      provider_request_id: provider,
      source_uri: source,
      source_sha256: b.source_sha256,
      reason: costText(b.reason, "reason", 500),
    });
  }
}
