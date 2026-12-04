import { afterEach, describe, expect, it, vi } from "vitest";
import CatalogPreviewPage from "@/app/catalog-preview/page";
import CatalogPreviewProductPage from "@/app/catalog-preview/[slug]/page";
import { isCatalogPreviewEnabled } from "@/modules/catalog-preview/contracts";
import {
  discoverCatalogPreviewProducts,
  findCatalogPreviewProduct,
  getSyntheticCatalogPreview,
  projectSyntheticCatalog,
  readCatalogPreviewFilters,
  type SyntheticCatalogOffer,
  type SyntheticCatalogRecord,
} from "@/modules/catalog-preview/synthetic-projection";

// These are deliberately not callable from the synthetic projection. Reusing
// the pure Vietnamese search normalizer does not require loading either module.
vi.mock("@/modules/catalog/read-catalog", () => {
  throw new Error("The synthetic preview imported the live catalog read path.");
});
vi.mock("@/modules/catalog/data", () => {
  throw new Error("The synthetic preview imported the fixture catalog data.");
});

const { routeNotFound, routeNotFoundError } = vi.hoisted(() => {
  const error = new Error("Mock Next.js notFound");
  return {
    routeNotFoundError: error,
    routeNotFound: vi.fn((): never => {
      throw error;
    }),
  };
});

vi.mock("next/navigation", () => ({ notFound: routeNotFound }));
vi.mock("@/components/catalog-preview", () => ({
  CatalogPreviewIndex: () => null,
  CatalogPreviewDetail: () => null,
}));
vi.mock(
  import("@/modules/catalog-preview/synthetic-projection"),
  async (original) => {
    const model = await original();
    return {
      ...model,
      getSyntheticCatalogPreview: vi.fn(model.getSyntheticCatalogPreview),
    };
  },
);

function offer(
  overrides: Partial<SyntheticCatalogOffer> = {},
): SyntheticCatalogOffer {
  return {
    id: "offer-test-one",
    editionId: "edition-test-one",
    approval: "approved",
    priceVnd: 123000,
    condition: "new",
    sealStatus: "sealed",
    stock: { state: "verified", quantity: 2 },
    ...overrides,
  };
}

function record(
  overrides: Partial<SyntheticCatalogRecord> = {},
): SyntheticCatalogRecord {
  return {
    source: "synthetic",
    approval: "approved",
    id: "product-test-one",
    slug: "thu-nghiem-an-ban-mot",
    workId: "work-test-one",
    editionId: "edition-test-one",
    title: "Đèn Giấy Thử Nghiệm",
    authors: ["Mây Thử Nghiệm"],
    category: { id: "van-hoc-thu-nghiem", label: "Văn học thử nghiệm" },
    language: "Tiếng Việt",
    offers: [offer()],
    ...overrides,
  };
}

function secondRecord(
  overrides: Partial<SyntheticCatalogRecord> = {},
): SyntheticCatalogRecord {
  return record({
    id: "product-test-two",
    slug: "thu-nghiem-an-ban-hai",
    editionId: "edition-test-two",
    offers: [offer({ id: "offer-test-two", editionId: "edition-test-two" })],
    ...overrides,
  });
}

const stock = (quantity: number) => ({ state: "verified", quantity }) as const;

function syntheticRecord(value: unknown): SyntheticCatalogRecord {
  return value as SyntheticCatalogRecord;
}

function syntheticOffer(value: unknown): SyntheticCatalogOffer {
  return value as SyntheticCatalogOffer;
}

const developmentOptIn = {
  NODE_ENV: "development",
  CATALOG_SYNTHETIC_PREVIEW: "1",
};

describe("synthetic preview access gate", () => {
  it("requires the exact development mode and explicit flag", () => {
    expect(isCatalogPreviewEnabled(developmentOptIn)).toBe(true);
    expect(
      isCatalogPreviewEnabled({ ...developmentOptIn, DATA_SOURCE: "fixture" }),
    ).toBe(true);
  });

  it.each([
    {},
    { NODE_ENV: "development" },
    { CATALOG_SYNTHETIC_PREVIEW: "1" },
    { ...developmentOptIn, CATALOG_SYNTHETIC_PREVIEW: "" },
    { ...developmentOptIn, CATALOG_SYNTHETIC_PREVIEW: "0" },
    { ...developmentOptIn, CATALOG_SYNTHETIC_PREVIEW: "true" },
    { ...developmentOptIn, CATALOG_SYNTHETIC_PREVIEW: " 1 " },
    { ...developmentOptIn, NODE_ENV: "Development" },
    { ...developmentOptIn, NODE_ENV: "production" },
    { ...developmentOptIn, NODE_ENV: "test" },
    { NODE_ENV: "development", NEXT_PUBLIC_CATALOG_SYNTHETIC_PREVIEW: "1" },
  ])("rejects environment without the exact opt-in: %j", (env) => {
    expect(isCatalogPreviewEnabled(env)).toBe(false);
  });
});

describe("synthetic preview route boundaries", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  function mustNotAwait() {
    // A thenable is observable even when an async function awaits it directly.
    return {
      then() {
        throw new Error("The blocked route awaited request parameters.");
      },
    } as unknown as Promise<never>;
  }

  it.each([
    ["development", undefined],
    ["development", "0"],
    ["production", "1"],
  ] as const)(
    "blocks both routes before reading inputs or projection: %s + %s",
    async (mode, flag) => {
      vi.stubEnv("NODE_ENV", mode);
      vi.stubEnv("CATALOG_SYNTHETIC_PREVIEW", flag);
      await expect(
        CatalogPreviewPage({ searchParams: mustNotAwait() }),
      ).rejects.toBe(routeNotFoundError);
      await expect(
        CatalogPreviewProductPage({
          params: mustNotAwait(),
          searchParams: mustNotAwait(),
        }),
      ).rejects.toBe(routeNotFoundError);
      expect(routeNotFound).toHaveBeenCalledTimes(2);
      expect(getSyntheticCatalogPreview).not.toHaveBeenCalled();
    },
  );

  it.each([
    "unknown-preview-book",
    "ban-thao-chua-duyet",
    "../loi-gio-qua-doi",
  ])(
    "rejects unknown, draft and malformed slugs when enabled: %s",
    async (slug) => {
      vi.stubEnv("NODE_ENV", "development");
      vi.stubEnv("CATALOG_SYNTHETIC_PREVIEW", "1");
      await expect(
        CatalogPreviewProductPage({
          params: Promise.resolve({ slug }),
          searchParams: mustNotAwait(),
        }),
      ).rejects.toBe(routeNotFoundError);
      expect(routeNotFound).toHaveBeenCalledOnce();
      expect(getSyntheticCatalogPreview).toHaveBeenCalledOnce();
    },
  );
});

describe("synthetic public projection", () => {
  it("withholds draft and foreign products, offers, and category metadata", () => {
    const accepted = record({
      offers: [
        offer(),
        offer({ id: "draft-cheap-offer", approval: "draft", priceVnd: 1 }),
      ],
    });
    const draft = secondRecord({
      approval: "draft",
      category: { id: "draft-category", label: "Không công khai" },
    });
    const foreign = syntheticRecord({
      ...secondRecord(),
      source: "fixture",
      category: { id: "foreign-category", label: "Nguồn khác" },
    });
    const result = projectSyntheticCatalog([draft, foreign, accepted]);
    expect(result.products).toHaveLength(1);
    expect(result.products[0]).toMatchObject({
      id: accepted.id,
      offers: [{ id: "offer-test-one", priceVnd: 123000 }],
      priceSummary: { kind: "single", priceVnd: 123000 },
    });
    expect(result.categories).toEqual([accepted.category]);
    expect(
      findCatalogPreviewProduct(result.products, draft.slug),
    ).toBeUndefined();
  });

  it("keeps different editions of the same work distinct and separates their own offers", () => {
    const first = record();
    const second = secondRecord({ title: first.title });
    const { products } = projectSyntheticCatalog([first, second]);
    expect(
      products.map(({ slug, offers }) => [slug, offers.map(({ id }) => id)]),
    ).toEqual([
      [first.slug, ["offer-test-one"]],
      [second.slug, ["offer-test-two"]],
    ]);
    expect(
      findCatalogPreviewProduct(products, "unknown-preview-book"),
    ).toBeUndefined();
    expect(
      findCatalogPreviewProduct(products, "../thu-nghiem-an-ban-mot"),
    ).toBeUndefined();
  });

  it.each(["id", "slug", "editionId"] as const)(
    "withholds both products when their %s conflicts",
    (key) => {
      const first = record();
      const second = secondRecord({ [key]: first[key] });
      expect(projectSyntheticCatalog([first, second])).toEqual({
        products: [],
        categories: [],
      });
    },
  );

  it("withholds duplicate offer IDs globally and rejects offers linked to a different edition", () => {
    const first = record({
      offers: [
        offer({ id: "offer-conflict" }),
        offer({ id: "offer-wrong-edition", editionId: "edition-other" }),
        offer(),
      ],
    });
    const second = secondRecord({
      offers: [offer({ id: "offer-conflict", editionId: "edition-test-two" })],
    });
    const { products } = projectSyntheticCatalog([first, second]);
    expect(products.map(({ offers }) => offers.map(({ id }) => id))).toEqual([
      ["offer-test-one"],
      [],
    ]);
    expect(products[1]).toMatchObject({
      availability: "unconfirmed",
      priceSummary: { kind: "none" },
    });
  });

  it("rejects malformed product fields rather than extending the discovery list", () => {
    const knownInvalid = [
      record({ slug: "../sample" }),
      record({ title: "  " }),
      record({ language: "" }),
      record({ authors: [] }),
      record({ authors: ["Khoảng\u202elạ"] }),
      record({ category: { id: "all", label: "Không phải thể loại" } }),
      syntheticRecord(null),
    ];
    for (const invalid of knownInvalid) {
      expect(projectSyntheticCatalog([invalid])).toEqual({
        products: [],
        categories: [],
      });
    }
  });

  it.each([0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])(
    "excludes an offer with invalid VND price %s",
    (priceVnd) => {
      const { products } = projectSyntheticCatalog([
        record({ offers: [offer({ priceVnd })] }),
      ]);
      expect(products[0]).toMatchObject({
        offers: [],
        availability: "unconfirmed",
        priceSummary: { kind: "none" },
      });
    },
  );

  it.each([-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])(
    "does not convert invalid verified stock %s to in-stock or sold out",
    (quantity) => {
      const { products } = projectSyntheticCatalog([
        record({ offers: [offer({ stock: stock(quantity) })] }),
      ]);
      expect(products[0]).toMatchObject({
        offers: [],
        availability: "unconfirmed",
        priceSummary: { kind: "none" },
      });
    },
  );

  it("requires known condition and seal for a visible offer", () => {
    const { products } = projectSyntheticCatalog([
      record({
        offers: [
          syntheticOffer({ ...offer(), condition: "unknown" }),
          syntheticOffer({
            ...offer({ id: "other-test-offer" }),
            sealStatus: "unknown",
          }),
        ],
      }),
    ]);
    expect(products[0].offers).toEqual([]);
  });

  it("never copies internal IDs, counts, approval, or foreign fields into the public product and offers", () => {
    const internalOffer = {
      ...offer(),
      privateNote: "internal offer only",
      reconciledAt: "internal",
    };
    const internalProduct = {
      ...record({ offers: [internalOffer] }),
      privateNote: "internal product only",
      descriptionSource: "private source reference",
    };
    const {
      products: [product],
    } = projectSyntheticCatalog([internalProduct]);
    expect(Object.keys(product).sort()).toEqual([
      "authors",
      "availability",
      "category",
      "cover",
      "id",
      "language",
      "offers",
      "priceSummary",
      "slug",
      "title",
    ]);
    expect(product.offers[0]).toEqual({
      id: "offer-test-one",
      priceVnd: 123000,
      condition: "new",
      sealStatus: "sealed",
      availability: "in_stock",
    });
  });
});

describe("stock and offer summary", () => {
  it("takes its range only from approved in-stock offers with distinct conditions and seals", () => {
    const {
      products: [product],
    } = projectSyntheticCatalog([
      record({
        offers: [
          offer({ id: "offer-new", priceVnd: 115000 }),
          offer({
            id: "offer-used",
            priceVnd: 85000,
            condition: "used",
            sealStatus: "unsealed",
            stock: stock(1),
            conditionNote: "Nếp gấp mẫu",
          }),
          offer({ id: "offer-sold", priceVnd: 50000, stock: stock(0) }),
          offer({
            id: "offer-uncertain",
            priceVnd: 130000,
            stock: { state: "unconfirmed" },
          }),
          offer({ id: "offer-draft", priceVnd: 20000, approval: "draft" }),
        ],
      }),
    ]);
    expect(product.availability).toBe("in_stock");
    expect(product.priceSummary).toEqual({
      kind: "range",
      minVnd: 85000,
      maxVnd: 115000,
    });
    expect(product.offers).toMatchObject([
      {
        id: "offer-new",
        condition: "new",
        sealStatus: "sealed",
        availability: "in_stock",
      },
      {
        id: "offer-used",
        condition: "used",
        sealStatus: "unsealed",
        availability: "in_stock",
        conditionNote: "Nếp gấp mẫu",
      },
      { id: "offer-sold", availability: "sold_out" },
      { id: "offer-uncertain", availability: "unconfirmed" },
    ]);
  });

  it("uses a single price when the approved in-stock offers have the same price", () => {
    const {
      products: [product],
    } = projectSyntheticCatalog([
      record({
        offers: [
          offer(),
          offer({ id: "same-price-test-offer", sealStatus: "unsealed" }),
        ],
      }),
    ]);
    expect(product.priceSummary).toEqual({ kind: "single", priceVnd: 123000 });
  });

  it.each([
    { offers: [offer({ stock: stock(0) })], status: "sold_out" },
    {
      offers: [offer({ stock: { state: "unconfirmed" } })],
      status: "unconfirmed",
    },
    {
      offers: [
        offer({ stock: stock(0) }),
        offer({ id: "offer-uncertain", stock: { state: "unconfirmed" } }),
      ],
      status: "unconfirmed",
    },
    { offers: [], status: "unconfirmed" },
  ])(
    "renders no purchasing price summary when availability is $status",
    ({ offers, status }) => {
      const {
        products: [product],
      } = projectSyntheticCatalog([record({ offers })]);
      expect(product.availability).toBe(status);
      expect(product.priceSummary).toEqual({ kind: "none" });
    },
  );
});

describe("approved public metadata", () => {
  it("keeps optional verified metadata and projects approved content through a closed cover key", () => {
    const {
      products: [product],
    } = projectSyntheticCatalog([
      record({
        originalTitle: "Tựa gốc mẫu",
        publisher: "Nhà xuất bản mẫu",
        publishingPartner: "Đối tác mẫu",
        translator: "Dịch giả mẫu",
        editionLabel: "Ấn bản mẫu",
        publicationYear: 2024,
        isbn: "9781234567897",
        series: { title: "Bộ truyện mẫu", volumeLabel: "Tập 2" },
        description: { approval: "approved", text: "Mô tả tổng hợp" },
        cover: {
          approval: "approved",
          asset: "synthetic-book-cover",
          alt: "Bìa minh họa mẫu",
        },
        coverPrice: { approval: "approved", priceVnd: 160000 },
      }),
    ]);
    expect(product).toMatchObject({
      originalTitle: "Tựa gốc mẫu",
      publisher: "Nhà xuất bản mẫu",
      publishingPartner: "Đối tác mẫu",
      translator: "Dịch giả mẫu",
      editionLabel: "Ấn bản mẫu",
      publicationYear: 2024,
      isbn: "9781234567897",
      series: { title: "Bộ truyện mẫu", volumeLabel: "Tập 2" },
      description: "Mô tả tổng hợp",
      cover: {
        kind: "approved",
        asset: "synthetic-book-cover",
        alt: "Bìa minh họa mẫu",
      },
      coverPriceVnd: 160000,
    });
  });

  it("withholds uncleared content and invalid optional fields while retaining the product", () => {
    const {
      products: [product],
    } = projectSyntheticCatalog([
      record({
        description: { approval: "draft", text: "Mô tả chưa duyệt" },
        cover: {
          approval: "draft",
          asset: "synthetic-book-cover",
          alt: "Chưa duyệt",
        },
        coverPrice: { approval: "draft", priceVnd: 999 },
        editionLabel: "  ",
        isbn: "9781234567891",
        publicationYear: 10000,
      }),
    ]);
    expect(product.cover).toEqual({ kind: "placeholder" });
    for (const key of [
      "description",
      "coverPriceVnd",
      "editionLabel",
      "isbn",
      "publicationYear",
    ]) {
      expect(product).not.toHaveProperty(key);
    }
  });

  it("uses a placeholder and omits unverified cover price even for malformed approved inputs", () => {
    const {
      products: [product],
    } = projectSyntheticCatalog([
      syntheticRecord({
        ...record(),
        cover: {
          approval: "approved",
          asset: "https://cover.invalid/example.jpg",
          alt: "Không dùng",
        },
        coverPrice: { approval: "approved", priceVnd: 0.5 },
      }),
    ]);
    expect(product.cover).toEqual({ kind: "placeholder" });
    expect(product).not.toHaveProperty("coverPriceVnd");
  });
});

describe("synthetic discovery", () => {
  const second = secondRecord({
    title: "Ánh Thử Nghiệm",
    authors: ["Tùng Thử Nghiệm"],
    category: { id: "truyen-thu-nghiem", label: "Truyện thử nghiệm" },
  });
  const { products, categories } = projectSyntheticCatalog([record(), second]);

  it("normalizes Vietnamese title and author terms and applies the exact category filter", () => {
    const found = (q: string, category?: string) =>
      discoverCatalogPreviewProducts(
        products,
        readCatalogPreviewFilters({ q, category }, categories),
      ).map(({ id }) => id);
    expect(found("  DEN    mAY ")).toEqual(["product-test-one"]);
    expect(found("Mây Thử Nghiệm")).toEqual(["product-test-one"]);
    expect(found("thu nghiem", second.category.id)).toEqual([
      "product-test-two",
    ]);
    expect(found("den", second.category.id)).toEqual([]);
  });

  it("normalizes invalid, repeated, oversized and unsupported filters to the safe default", () => {
    expect(
      readCatalogPreviewFilters(
        { q: ["one", "two"], category: [second.category.id], sort: ["title"] },
        categories,
      ),
    ).toEqual({ q: "", category: "all", sort: "default" });
    expect(
      readCatalogPreviewFilters(
        {
          q: "x".repeat(121),
          category: "unknown-test-category",
          sort: "price",
        },
        categories,
      ),
    ).toEqual({ q: "", category: "all", sort: "default" });
    expect(readCatalogPreviewFilters({ q: "Đèn\u202elạ" }, categories).q).toBe(
      "",
    );
  });

  it("sorts by title without mutating the original catalog order", () => {
    const expected = ["product-test-one", "product-test-two"];
    expect(
      discoverCatalogPreviewProducts(
        products,
        readCatalogPreviewFilters({ sort: "title" }, categories),
      ).map(({ id }) => id),
    ).toEqual([...expected].reverse());
    expect(
      discoverCatalogPreviewProducts(
        products,
        readCatalogPreviewFilters({}, categories),
      ).map(({ id }) => id),
    ).toEqual(expected);
  });

  it("serves a deterministic, code-owned snapshot including sold-out and unconfirmed products", () => {
    const snapshot = getSyntheticCatalogPreview();
    expect(snapshot).toEqual(getSyntheticCatalogPreview());
    expect(snapshot.products.map(({ availability }) => availability)).toEqual(
      expect.arrayContaining(["in_stock", "sold_out", "unconfirmed"]),
    );
    expect(
      findCatalogPreviewProduct(snapshot.products, "ban-thao-chua-duyet"),
    ).toBeUndefined();
  });
});
