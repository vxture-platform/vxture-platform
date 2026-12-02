/**
 * Edge observations never stand in for public availability.
 * @package @vxture/opera
 * @layer Presentation
 * @category model
 * @author AI-Generated
 * @date 2026-12-01
 */
export interface EdgeRouteStatusView {
  productId: string;
  domain: string | null;
  configured: boolean;
  desiredRevision: string;
  state: "disabled" | "external" | "pending" | "stale" | "failed" | "applied";
  nodes: {
    nodeId: string;
    appliedRevision: string | null;
    status: string;
    errorCode: string | null;
    heartbeatAt: string | null;
    probe: { scope: string; ok: boolean | null; observedAt: string | null };
  }[];
  asOf: string;
  publicVerification: "not_performed";
}
export type EdgeRouteLabelKey =
  | EdgeRouteStatusView["state"]
  | "unavailable"
  | "unknown";

/**
 * @param view - Explicit status read; null means observation unavailable.
 * @returns A conservative translation key that cannot imply production acceptance.
 */
export function edgeRouteLabel(
  view: EdgeRouteStatusView | null,
): EdgeRouteLabelKey {
  if (!view) return "unavailable";
  return [
    "disabled",
    "external",
    "pending",
    "stale",
    "failed",
    "applied",
  ].includes(view.state)
    ? view.state
    : "unknown";
}
