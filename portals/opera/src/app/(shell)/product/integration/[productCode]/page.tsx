/**
 * Dedicated product integration route.
 * @package @vxture/opera
 * @layer Presentation
 * @category route
 * @author AI-Generated
 * @date 2026-11-29
 */
import { Suspense } from "react";
import { ProductDetailPage } from "@/features/product/ProductDetailPage";
export default async function Page({
  params,
}: {
  params: Promise<{ productCode: string }>;
}) {
  const { productCode } = await params;
  return (
    <Suspense fallback={null}>
      <ProductDetailPage
        productCode={decodeURIComponent(productCode)}
        surface="integration"
      />
    </Suspense>
  );
}
