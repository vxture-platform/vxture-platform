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
/**
 * @param view - Explicit status read; null means observation unavailable.
 * @returns A conservative display label that cannot imply production acceptance.
 */
export function edgeRouteLabel(view: EdgeRouteStatusView | null): string {
  if (!view) return "路由状态读取失败";
  return (
    {
      disabled: "已保存，动态同步未启用",
      external: "独立域名，需单独接线验收",
      pending: "已保存，等待节点应用",
      stale: "节点状态陈旧，生效情况待核对",
      failed: "节点应用失败",
      applied: "节点已应用，公网仍待验收",
    }[view.state] ?? "未知状态，待核对"
  );
}
