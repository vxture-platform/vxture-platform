/**
 * Create a product from basic information before configuring its integration.
 * @package @vxture/opera
 * @layer Presentation
 * @category route
 * @author AI-Generated
 * @date 2026-11-29
 */

import { Suspense } from "react";
import { ProductDetailPage } from "@/features/product/ProductDetailPage";

export default function Page() {
  return (
    <Suspense fallback={null}>
      <ProductDetailPage productCode={null} />
    </Suspense>
  );
}
