import { notFound } from "next/navigation";
import { CatalogPreviewDetail } from "@/components/catalog-preview";
import {
  isCatalogPreviewEnabled,
  type CatalogPreviewSearchParams,
} from "@/modules/catalog-preview/contracts";

export default async function CatalogPreviewProductPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<CatalogPreviewSearchParams>;
}) {
  if (!isCatalogPreviewEnabled()) notFound();

  const {
    findCatalogPreviewProduct,
    getSyntheticCatalogPreview,
    readCatalogPreviewFilters,
  } = await import("@/modules/catalog-preview/synthetic-projection");
  const { products, categories } = getSyntheticCatalogPreview();
  const product = findCatalogPreviewProduct(products, (await params).slug);
  if (!product) notFound();

  return (
    <CatalogPreviewDetail
      product={product}
      filters={readCatalogPreviewFilters(await searchParams, categories)}
    />
  );
}
