import { notFound } from "next/navigation";
import { RehearsalEdition } from "@/components/catalog-publication-preview";
import {
  isCatalogRehearsalEnabled,
  readSelectedCatalog,
} from "@/modules/catalog-publication/local-source";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export default async function CatalogRehearsalEditionPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  if (!isCatalogRehearsalEnabled()) notFound();
  const { slug } = await params;
  const result = await readSelectedCatalog();
  const product = result.ok
    ? result.snapshot.products.find((entry) => entry.slug === slug)
    : undefined;
  if (!product) notFound();
  return <RehearsalEdition product={product} />;
}
