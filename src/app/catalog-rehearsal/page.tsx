import { notFound } from "next/navigation";
import { RehearsalCatalog } from "@/components/catalog-publication-preview";
import {
  isCatalogRehearsalEnabled,
  readSelectedCatalog,
} from "@/modules/catalog-publication/local-source";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function CatalogRehearsalPage() {
  if (!isCatalogRehearsalEnabled()) notFound();
  const result = await readSelectedCatalog();
  return (
    <RehearsalCatalog snapshot={result.ok ? result.snapshot : undefined} />
  );
}
