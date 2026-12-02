"use client";
/**
 * Show desired generation, node confirmation and separate readiness evidence.
 * @package @vxture/opera
 * @layer Presentation
 * @category component
 * @author AI-Generated
 * @date 2026-12-01
 */
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { edgeRouteLabel, type EdgeRouteStatusView } from "./edge-route-status";

/** Display only; product registration is still saved by the parent transaction. */
export function EdgeRouteStatus({
  productId,
  refreshKey,
}: {
  productId: string;
  refreshKey: string;
}) {
  const [view, setView] = useState<EdgeRouteStatusView | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let disposed = false;
    const read = async () => {
      try {
        const next = await api.get<EdgeRouteStatusView>(
          `/api/products/${encodeURIComponent(productId)}/edge-status`,
        );
        if (!disposed) setView(next);
      } catch {
        if (!disposed) setView(null);
      } finally {
        if (!disposed) setLoading(false);
      }
    };
    setView(null);
    setLoading(true);
    void read();
    const timer = setInterval(() => void read(), 10000);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [productId, refreshKey]);
  return (
    <div role="status" aria-live="polite" className="space-y-sm text-sm">
      <p>{loading ? "正在核对路由状态…" : edgeRouteLabel(view)}</p>
      {view && (
        <>
          <p>
            期望版本：{view.desiredRevision}；节点 {view.nodes.length} 个。
            {view.configured ? "已登记上游。" : "未登记上游。"}
          </p>
          {view.nodes.map((node) => (
            <p key={node.nodeId}>
              {node.nodeId}：已应用 {node.appliedRevision ?? "无"}
              {node.errorCode ? `，${node.errorCode}` : ""}；上游就绪探测：
              {node.probe.ok === null
                ? "未观测"
                : node.probe.ok
                  ? "通过"
                  : "未通过"}
              （{node.probe.observedAt ?? "无观测时间"}）
            </p>
          ))}
        </>
      )}
      <p>
        节点应用与上游探测分别核对；公网 DNS、TLS、真实登录及旧域退役另行验收。
      </p>
    </div>
  );
}
