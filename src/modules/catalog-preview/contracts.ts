export type CatalogPreviewAvailability =
  "in_stock" | "sold_out" | "unconfirmed";

export type CatalogPreviewCategory = Readonly<{ id: string; label: string }>;

/** A closed asset key, not a URL, external source reference, or user markup. */
export type CatalogPreviewCover = Readonly<
  | { kind: "placeholder" }
  | { kind: "approved"; asset: "synthetic-book-cover"; alt: string }
>;

export type CatalogPreviewOffer = Readonly<{
  id: string;
  priceVnd: number;
  condition: "new" | "used";
  sealStatus: "sealed" | "unsealed";
  availability: CatalogPreviewAvailability;
  conditionNote?: string;
}>;

export type CatalogPreviewPriceSummary = Readonly<
  | { kind: "none" }
  | { kind: "single"; priceVnd: number }
  | { kind: "range"; minVnd: number; maxVnd: number }
>;

export type CatalogPreviewProduct = Readonly<{
  id: string;
  slug: string;
  title: string;
  authors: readonly string[];
  category: CatalogPreviewCategory;
  language: string;
  originalTitle?: string;
  publisher?: string;
  publishingPartner?: string;
  translator?: string;
  editionLabel?: string;
  publicationYear?: number;
  isbn?: string;
  series?: Readonly<{ title: string; volumeLabel?: string }>;
  description?: string;
  cover: CatalogPreviewCover;
  coverPriceVnd?: number;
  offers: readonly CatalogPreviewOffer[];
  availability: CatalogPreviewAvailability;
  priceSummary: CatalogPreviewPriceSummary;
}>;

export type CatalogPreviewSnapshot = Readonly<{
  products: readonly CatalogPreviewProduct[];
  categories: readonly CatalogPreviewCategory[];
}>;

export type CatalogPreviewSearchParams = Readonly<
  Record<string, string | readonly string[] | undefined>
>;

export type CatalogPreviewFilters = Readonly<{
  q: string;
  category: string;
  sort: "default" | "title";
}>;

/** The exact server-side opt-in is effective only in development. */
export function isCatalogPreviewEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return (
    env.NODE_ENV === "development" && env.CATALOG_SYNTHETIC_PREVIEW === "1"
  );
}
