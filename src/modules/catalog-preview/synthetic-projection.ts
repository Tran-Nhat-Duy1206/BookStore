import { normalizeSearch } from "../catalog/search";
import type {
  CatalogPreviewAvailability,
  CatalogPreviewCategory,
  CatalogPreviewCover,
  CatalogPreviewFilters,
  CatalogPreviewOffer,
  CatalogPreviewPriceSummary,
  CatalogPreviewProduct,
  CatalogPreviewSearchParams,
  CatalogPreviewSnapshot,
} from "./contracts";

export type SyntheticApproval = "approved" | "draft";

export type SyntheticCatalogOffer = Readonly<{
  id: string;
  editionId: string;
  approval: SyntheticApproval;
  priceVnd: number;
  condition: CatalogPreviewOffer["condition"];
  sealStatus: CatalogPreviewOffer["sealStatus"];
  stock: Readonly<
    { state: "verified"; quantity: number } | { state: "unconfirmed" }
  >;
  conditionNote?: string;
}>;

export type SyntheticCatalogRecord = Readonly<{
  source: "synthetic";
  approval: SyntheticApproval;
  id: string;
  slug: string;
  workId: string;
  editionId: string;
  title: string;
  authors: readonly string[];
  category: CatalogPreviewCategory;
  language: string;
  offers: readonly SyntheticCatalogOffer[];
  originalTitle?: string;
  publisher?: string;
  publishingPartner?: string;
  translator?: string;
  editionLabel?: string;
  publicationYear?: number;
  isbn?: string;
  series?: Readonly<{ title: string; volumeLabel?: string }>;
  description?: Readonly<{ approval: SyntheticApproval; text: string }>;
  cover?: Readonly<{
    approval: SyntheticApproval;
    asset: "synthetic-book-cover";
    alt: string;
  }>;
  coverPrice?: Readonly<{ approval: SyntheticApproval; priceVnd: number }>;
}>;

const publicId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const unsafeText = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

function validId(value: unknown): value is string {
  return (
    typeof value === "string" && value.length <= 64 && publicId.test(value)
  );
}

function checkedText(value: unknown, maximum = 240): string | undefined {
  if (
    typeof value !== "string" ||
    value.length > maximum ||
    unsafeText.test(value)
  )
    return undefined;
  return value.trim().normalize("NFC") || undefined;
}

function validVnd(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validIsbn(value: unknown): value is string {
  if (typeof value !== "string" || !/^97[89][0-9]{10}$/u.test(value))
    return false;
  return (
    [...value].reduce(
      (sum, digit, i) => sum + Number(digit) * (i % 2 ? 3 : 1),
      0,
    ) %
      10 ===
    0
  );
}

function objectValue<T>(value: T): value is NonNullable<T> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function countId(counts: Map<string, number>, value: unknown) {
  if (validId(value)) counts.set(value, (counts.get(value) ?? 0) + 1);
}

function offerAvailability(
  stock: SyntheticCatalogOffer["stock"],
): CatalogPreviewAvailability | undefined {
  if (!objectValue(stock)) return undefined;
  if (stock.state === "unconfirmed") return "unconfirmed";
  if (
    stock.state !== "verified" ||
    !Number.isSafeInteger(stock.quantity) ||
    stock.quantity < 0
  )
    return undefined;
  return stock.quantity > 0 ? "in_stock" : "sold_out";
}

function projectOffer(
  offer: SyntheticCatalogOffer,
  editionId: string,
  counts: ReadonlyMap<string, number>,
): CatalogPreviewOffer | undefined {
  if (
    !objectValue(offer) ||
    offer.approval !== "approved" ||
    !validId(offer.id) ||
    counts.get(offer.id) !== 1 ||
    offer.editionId !== editionId ||
    !validVnd(offer.priceVnd) ||
    (offer.condition !== "new" && offer.condition !== "used") ||
    (offer.sealStatus !== "sealed" && offer.sealStatus !== "unsealed")
  )
    return undefined;
  const availability = offerAvailability(offer.stock);
  if (!availability) return undefined;
  const conditionNote = checkedText(offer.conditionNote);
  return {
    id: offer.id,
    priceVnd: offer.priceVnd,
    condition: offer.condition,
    sealStatus: offer.sealStatus,
    availability,
    ...(conditionNote ? { conditionNote } : {}),
  };
}

function summarizeOffers(
  offers: readonly CatalogPreviewOffer[],
): Pick<CatalogPreviewProduct, "availability" | "priceSummary"> {
  let minVnd = Infinity;
  let maxVnd = 0;
  for (const offer of offers) {
    if (offer.availability === "in_stock") {
      minVnd = Math.min(minVnd, offer.priceVnd);
      maxVnd = Math.max(maxVnd, offer.priceVnd);
    }
  }
  if (!maxVnd) {
    return {
      availability:
        offers.length > 0 &&
        offers.every(({ availability }) => availability === "sold_out")
          ? "sold_out"
          : "unconfirmed",
      priceSummary: { kind: "none" },
    };
  }
  const priceSummary: CatalogPreviewPriceSummary =
    minVnd === maxVnd
      ? { kind: "single", priceVnd: minVnd }
      : { kind: "range", minVnd, maxVnd };
  return { availability: "in_stock", priceSummary };
}

const optionalTextFields = [
  "originalTitle",
  "publisher",
  "publishingPartner",
  "translator",
  "editionLabel",
] as const;

function projectProduct(
  record: SyntheticCatalogRecord,
  category: CatalogPreviewCategory,
  offerIds: ReadonlyMap<string, number>,
): CatalogPreviewProduct | undefined {
  const title = checkedText(record.title);
  const language = checkedText(record.language, 80);
  if (
    !title ||
    !language ||
    !Array.isArray(record.authors) ||
    !record.authors.length ||
    record.authors.length > 20 ||
    !Array.isArray(record.offers)
  )
    return undefined;
  const authors: string[] = [];
  for (const author of record.authors) {
    const value = checkedText(author);
    if (!value) return undefined;
    authors.push(value);
  }
  const offers = record.offers.flatMap((offer) => {
    const approved = projectOffer(offer, record.editionId, offerIds);
    return approved ? [approved] : [];
  });

  const alt =
    record.cover?.approval === "approved" &&
    record.cover.asset === "synthetic-book-cover"
      ? checkedText(record.cover.alt)
      : undefined;
  const cover: CatalogPreviewCover = alt
    ? { kind: "approved", asset: "synthetic-book-cover", alt }
    : { kind: "placeholder" };
  const description =
    record.description?.approval === "approved"
      ? checkedText(record.description.text, 2000)
      : undefined;
  const coverPriceVnd =
    record.coverPrice?.approval === "approved" &&
    validVnd(record.coverPrice.priceVnd)
      ? record.coverPrice.priceVnd
      : undefined;
  const publicationYear =
    typeof record.publicationYear === "number" &&
    Number.isInteger(record.publicationYear) &&
    record.publicationYear >= 1 &&
    record.publicationYear <= 9999
      ? record.publicationYear
      : undefined;
  const seriesTitle = checkedText(record.series?.title);
  const volumeLabel = checkedText(record.series?.volumeLabel);
  const optional: Partial<Record<(typeof optionalTextFields)[number], string>> =
    {};
  for (const field of optionalTextFields) {
    const value = checkedText(record[field]);
    if (value) optional[field] = value;
  }

  // Explicit projection: never spread the source product, content, or offer.
  return {
    id: record.id,
    slug: record.slug,
    title,
    authors,
    category,
    language,
    ...optional,
    ...(publicationYear ? { publicationYear } : {}),
    ...(validIsbn(record.isbn) ? { isbn: record.isbn } : {}),
    ...(seriesTitle
      ? {
          series: {
            title: seriesTitle,
            ...(volumeLabel ? { volumeLabel } : {}),
          },
        }
      : {}),
    ...(description ? { description } : {}),
    cover,
    ...(coverPriceVnd !== undefined ? { coverPriceVnd } : {}),
    offers,
    ...summarizeOffers(offers),
  };
}

/** Pure projection for code-owned synthetic input only; no file, DB or network adapter. */
export function projectSyntheticCatalog(
  records: readonly SyntheticCatalogRecord[],
): CatalogPreviewSnapshot {
  const source = records.filter(
    (record) => objectValue(record) && record.source === "synthetic",
  );
  const ids = new Map<string, number>();
  const slugs = new Map<string, number>();
  const editions = new Map<string, number>();
  const offerIds = new Map<string, number>();
  const categoryLabels = new Map<string, Set<string>>();
  for (const record of source) {
    countId(ids, record.id);
    countId(slugs, record.slug);
    countId(editions, record.editionId);
    if (Array.isArray(record.offers)) {
      for (const offer of record.offers)
        if (objectValue(offer)) countId(offerIds, offer.id);
    }
    if (
      record.approval === "approved" &&
      validId(record.category?.id) &&
      record.category.id !== "all"
    ) {
      const label = checkedText(record.category.label);
      if (label) {
        const labels =
          categoryLabels.get(record.category.id) ?? new Set<string>();
        labels.add(label);
        categoryLabels.set(record.category.id, labels);
      }
    }
  }
  const products: CatalogPreviewProduct[] = [];
  const categories = new Map<string, CatalogPreviewCategory>();
  for (const record of source) {
    if (
      record.approval !== "approved" ||
      !validId(record.workId) ||
      ids.get(record.id) !== 1 ||
      slugs.get(record.slug) !== 1 ||
      editions.get(record.editionId) !== 1 ||
      !validId(record.category?.id) ||
      categoryLabels.get(record.category.id)?.size !== 1
    )
      continue;
    const label = checkedText(record.category.label);
    if (!label) continue;
    const category = { id: record.category.id, label };
    const product = projectProduct(record, category, offerIds);
    if (product) {
      products.push(product);
      categories.set(category.id, category);
    }
  }
  return { products, categories: [...categories.values()] };
}

export function findCatalogPreviewProduct(
  products: readonly CatalogPreviewProduct[],
  slug: string,
): CatalogPreviewProduct | undefined {
  return validId(slug)
    ? products.find((product) => product.slug === slug)
    : undefined;
}

export function readCatalogPreviewFilters(
  params: CatalogPreviewSearchParams,
  categories: readonly CatalogPreviewCategory[],
): CatalogPreviewFilters {
  const category =
    typeof params.category === "string" &&
    categories.some(({ id }) => id === params.category)
      ? params.category
      : "all";
  return {
    q: checkedText(params.q, 120) ?? "",
    category,
    sort: params.sort === "title" ? "title" : "default",
  };
}

export function discoverCatalogPreviewProducts(
  products: readonly CatalogPreviewProduct[],
  filters: CatalogPreviewFilters,
): CatalogPreviewProduct[] {
  const terms = normalizeSearch(filters.q).split(" ").filter(Boolean);
  const result = products.filter((product) => {
    if (filters.category !== "all" && product.category.id !== filters.category)
      return false;
    const searchText = normalizeSearch(
      [product.title, ...product.authors].join(" "),
    );
    return terms.every((term) => searchText.includes(term));
  });
  if (filters.sort === "title") {
    result.sort(
      (a, b) =>
        a.title.localeCompare(b.title, "vi-VN") ||
        a.slug.localeCompare(b.slug, "en"),
    );
  }
  return result;
}

function exampleOffer(
  id: string,
  editionId: string,
  priceVnd: number,
  stock: SyntheticCatalogOffer["stock"],
  details: Partial<
    Pick<
      SyntheticCatalogOffer,
      "approval" | "condition" | "sealStatus" | "conditionNote"
    >
  > = {},
): SyntheticCatalogOffer {
  return {
    id,
    editionId,
    priceVnd,
    stock,
    approval: "approved",
    condition: "new",
    sealStatus: "sealed",
    ...details,
  };
}

const fiction = { id: "van-hoc-mau", label: "Văn học mẫu" } as const;
const shortStories = {
  id: "truyen-ngan-mau",
  label: "Truyện ngắn mẫu",
} as const;

const records: readonly SyntheticCatalogRecord[] = [
  {
    source: "synthetic",
    approval: "approved",
    id: "synthetic-product-01",
    slug: "ben-ho-den-giay-an-ban-1",
    workId: "synthetic-work-01",
    editionId: "synthetic-edition-01",
    title: "Bên hồ đèn giấy",
    authors: ["An Mây Giấy"],
    category: fiction,
    language: "Tiếng Việt",
    originalTitle: "Hồ của những ngọn đèn",
    publisher: "Nhà xuất bản Mẫu",
    publishingPartner: "Ấn hiệu Trang Mẫu",
    translator: "Sương Giấy Mẫu",
    editionLabel: "Ấn bản mô phỏng 1",
    publicationYear: 2025,
    series: { title: "Chuyện hồ giấy (mẫu)", volumeLabel: "Tập mẫu 1" },
    description: {
      approval: "approved",
      text: "Một câu chuyện hư cấu dùng để minh họa cách trình bày sách và chào bán.",
    },
    cover: {
      approval: "approved",
      asset: "synthetic-book-cover",
      alt: "Minh họa mẫu: đèn giấy bên bờ hồ",
    },
    coverPrice: { approval: "approved", priceVnd: 140000 },
    offers: [
      exampleOffer(
        "synthetic-offer-01",
        "synthetic-edition-01",
        85000,
        { state: "verified", quantity: 1 },
        {
          condition: "used",
          sealStatus: "unsealed",
          conditionNote: "Góc bìa hơi cong (mô phỏng).",
        },
      ),
      exampleOffer("synthetic-offer-02", "synthetic-edition-01", 115000, {
        state: "verified",
        quantity: 2,
      }),
      exampleOffer(
        "synthetic-offer-03",
        "synthetic-edition-01",
        50000,
        { state: "verified", quantity: 0 },
        { condition: "used", sealStatus: "unsealed" },
      ),
      exampleOffer("synthetic-offer-04", "synthetic-edition-01", 70000, {
        state: "unconfirmed",
      }),
      exampleOffer(
        "synthetic-offer-draft",
        "synthetic-edition-01",
        10000,
        { state: "verified", quantity: 1 },
        { approval: "draft" },
      ),
    ],
  },
  {
    source: "synthetic",
    approval: "approved",
    id: "synthetic-product-02",
    slug: "ben-ho-den-giay-an-ban-2",
    workId: "synthetic-work-01",
    editionId: "synthetic-edition-02",
    title: "Bên hồ đèn giấy",
    authors: ["An Mây Giấy"],
    category: fiction,
    language: "Tiếng Việt",
    editionLabel: "Ấn bản mô phỏng 2",
    description: { approval: "draft", text: "Mô tả mẫu chưa được duyệt." },
    cover: {
      approval: "draft",
      asset: "synthetic-book-cover",
      alt: "Bìa mẫu chưa được duyệt",
    },
    coverPrice: { approval: "draft", priceVnd: 155000 },
    offers: [
      exampleOffer("synthetic-offer-05", "synthetic-edition-02", 125000, {
        state: "verified",
        quantity: 1,
      }),
    ],
  },
  {
    source: "synthetic",
    approval: "approved",
    id: "synthetic-product-03",
    slug: "loi-gio-qua-doi",
    workId: "synthetic-work-02",
    editionId: "synthetic-edition-03",
    title: "Lời gió qua đồi",
    authors: ["Đỗ Mây Mẫu"],
    category: shortStories,
    language: "Tiếng Việt",
    offers: [
      exampleOffer("synthetic-offer-06", "synthetic-edition-03", 65000, {
        state: "verified",
        quantity: 1,
      }),
    ],
  },
  {
    source: "synthetic",
    approval: "approved",
    id: "synthetic-product-04",
    slug: "suong-som-tren-doc",
    workId: "synthetic-work-03",
    editionId: "synthetic-edition-04",
    title: "Sương sớm trên dốc",
    authors: ["Lam Hư Cấu"],
    category: shortStories,
    language: "Tiếng Việt",
    offers: [
      exampleOffer("synthetic-offer-07", "synthetic-edition-04", 55000, {
        state: "verified",
        quantity: 0,
      }),
    ],
  },
  {
    source: "synthetic",
    approval: "approved",
    id: "synthetic-product-05",
    slug: "thu-vien-cua-may",
    workId: "synthetic-work-04",
    editionId: "synthetic-edition-05",
    title: "Thư viện của mây",
    authors: ["Đỗ Mây Mẫu"],
    category: fiction,
    language: "Tiếng Việt",
    offers: [
      exampleOffer("synthetic-offer-08", "synthetic-edition-05", 75000, {
        state: "unconfirmed",
      }),
    ],
  },
  {
    source: "synthetic",
    approval: "draft",
    id: "synthetic-product-draft",
    slug: "ban-thao-chua-duyet",
    workId: "synthetic-work-draft",
    editionId: "synthetic-edition-draft",
    title: "Bản thảo chưa duyệt",
    authors: ["Tác giả Mẫu"],
    category: { id: "muc-chua-duyet", label: "Mục chưa duyệt" },
    language: "Tiếng Việt",
    offers: [
      exampleOffer(
        "synthetic-offer-withheld",
        "synthetic-edition-draft",
        42000,
        { state: "verified", quantity: 1 },
      ),
    ],
  },
];

export function getSyntheticCatalogPreview(): CatalogPreviewSnapshot {
  return projectSyntheticCatalog(records);
}
