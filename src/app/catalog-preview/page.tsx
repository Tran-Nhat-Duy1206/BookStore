import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CatalogPreviewIndex } from "@/components/catalog-preview";
import {
  isCatalogPreviewEnabled,
  type CatalogPreviewSearchParams,
} from "@/modules/catalog-preview/contracts";

export const metadata: Metadata = { title: "Danh mục sách — Bản xem trước" };

export default async function CatalogPreviewPage({
  searchParams,
}: {
  searchParams: Promise<CatalogPreviewSearchParams>;
}) {
  if (!isCatalogPreviewEnabled()) notFound();

  const {
    discoverCatalogPreviewProducts,
    getSyntheticCatalogPreview,
    readCatalogPreviewFilters,
  } = await import("@/modules/catalog-preview/synthetic-projection");
  const { products, categories } = getSyntheticCatalogPreview();
  const filters = readCatalogPreviewFilters(await searchParams, categories);
  return (
    <CatalogPreviewIndex
      products={discoverCatalogPreviewProducts(products, filters)}
      categories={categories}
      filters={filters}
    />
  );
}
