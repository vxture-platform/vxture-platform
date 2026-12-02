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
import { useTranslations } from "next-intl";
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
  const t = useTranslations("productEdgeStatus");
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
      <p>{loading ? t("loading") : t(edgeRouteLabel(view))}</p>
      {view && (
        <>
          <p>
            {t("desired", {
              revision: view.desiredRevision,
              count: view.nodes.length,
            })}
            {view.configured ? t("configured") : t("notConfigured")}
          </p>
          {view.nodes.map((node) => (
            <p key={node.nodeId}>
              {t("node", {
                id: node.nodeId,
                revision: node.appliedRevision ?? t("none"),
                error: node.errorCode ? ", " + node.errorCode : "",
                probe:
                  node.probe.ok === null
                    ? t("unobserved")
                    : node.probe.ok
                      ? t("pass")
                      : t("fail"),
                observedAt: node.probe.observedAt ?? t("noObservationTime"),
              })}
            </p>
          ))}
        </>
      )}
      <p>{t("acceptance")}</p>
    </div>
  );
}
