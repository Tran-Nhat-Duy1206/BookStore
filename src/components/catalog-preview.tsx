import type {
  CatalogPreviewFilters,
  CatalogPreviewProduct,
} from "@/modules/catalog-preview/contracts";
import styles from "./catalog-preview.module.css";

const previewPath = "/catalog-preview";
const availabilityLabels = {
  in_stock: "Còn hàng",
  sold_out: "Hết hàng",
  unconfirmed: "Chưa xác nhận tình trạng hàng",
} as const;
const vnd = new Intl.NumberFormat("vi-VN", {
  style: "currency",
  currency: "VND",
  maximumFractionDigits: 0,
});

type PreviewOffer = CatalogPreviewProduct["offers"][number];

function previewHref(slug?: string, filters?: CatalogPreviewFilters) {
  const path = slug
    ? `${previewPath}/${encodeURIComponent(slug)}`
    : previewPath;
  if (!filters) return path;

  const params = new URLSearchParams();
  if (filters.q) params.set("q", filters.q);
  if (filters.category !== "all") params.set("category", filters.category);
  if (filters.sort !== "default") params.set("sort", filters.sort);
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

function PreviewNotice() {
  return (
    <p className={styles.notice}>
      <strong>Bản xem trước nội bộ.</strong> Dữ liệu tổng hợp (hư cấu), không mở
      bán.
    </p>
  );
}

function Cover({ cover }: { cover: CatalogPreviewProduct["cover"] }) {
  if (cover.kind === "approved" && cover.asset === "synthetic-book-cover") {
    return (
      <svg
        className={styles.coverArt}
        viewBox="0 0 144 192"
        role="img"
        aria-label={cover.alt}
        focusable="false"
      >
        <rect width="144" height="192" fill="var(--cover-forest)" />
        <rect
          x="9"
          y="9"
          width="126"
          height="174"
          rx="2"
          fill="none"
          stroke="var(--cover-ink)"
        />
        <circle cx="72" cy="72" r="29" fill="var(--cover-ink)" />
        <path
          d="M72 90 49 108h46ZM72 88v57m-32 5c15-7 24-7 32 0 8-7 17-7 32 0"
          fill="none"
          stroke="var(--cover-ink)"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <p className={styles.cover}>
      <svg
        className={styles.coverIcon}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M12 6v13m0-13C8 3 5 4 2 5v13c3-1 6-2 10 1 4-3 7-2 10-1V5c-3-1-6-2-10 1Z" />
      </svg>
      <span>Chưa có ảnh bìa</span>
    </p>
  );
}

function PriceSummary({
  summary,
}: {
  summary: CatalogPreviewProduct["priceSummary"];
}) {
  if (summary.kind === "none") return null;
  return (
    <p className={styles.price}>
      Giá bán:{" "}
      {summary.kind === "single"
        ? vnd.format(summary.priceVnd)
        : `${vnd.format(summary.minVnd)} – ${vnd.format(summary.maxVnd)}`}
    </p>
  );
}

export function CatalogPreviewIndex({
  products,
  categories,
  filters,
}: {
  products: readonly CatalogPreviewProduct[];
  categories: readonly CatalogPreviewProduct["category"][];
  filters: CatalogPreviewFilters;
}) {
  return (
    <div className={styles.page} data-catalog-preview="index">
      <PreviewNotice />
      <h1 className={styles.heading}>Danh mục sách — bản xem trước</h1>
      <p className={styles.lede}>Tìm sách theo tên, tác giả hoặc thể loại.</p>
      <form action={previewPath} method="get" className={styles.filters}>
        <label className={styles.field}>
          <span>Tên sách hoặc tác giả</span>
          <input type="search" name="q" defaultValue={filters.q} />
        </label>
        <label className={styles.field}>
          <span>Thể loại</span>
          <select name="category" defaultValue={filters.category}>
            <option value="all">Tất cả thể loại</option>
            {categories.map((category) => (
              <option key={category.id} value={category.id}>
                {category.label}
              </option>
            ))}
          </select>
        </label>
        <label className={styles.field}>
          <span>Sắp xếp</span>
          <select name="sort" defaultValue={filters.sort}>
            <option value="default">Thứ tự mặc định</option>
            <option value="title">Tên sách A–Z</option>
          </select>
        </label>
        <button type="submit" className={styles.button}>
          Lọc danh mục
        </button>
      </form>
      {products.length > 0 ? (
        <ul className={styles.cards} role="list">
          {products.map((product) => (
            <li key={product.id} className={styles.card}>
              <article>
                <Cover cover={product.cover} />
                <h2>
                  <a
                    className={styles.cardLink}
                    href={previewHref(product.slug, filters)}
                    aria-label={
                      product.editionLabel
                        ? `${product.title} — ${product.editionLabel}`
                        : undefined
                    }
                  >
                    {product.title}
                  </a>
                </h2>
                <p>{product.authors.join(", ")}</p>
                <p className={styles.muted}>{product.category.label}</p>
                {product.editionLabel ? (
                  <p className={styles.muted}>{product.editionLabel}</p>
                ) : null}
                <p className={styles.status}>
                  {availabilityLabels[product.availability]}
                </p>
                <PriceSummary summary={product.priceSummary} />
              </article>
            </li>
          ))}
        </ul>
      ) : (
        <p>Không tìm thấy sách phù hợp với bộ lọc.</p>
      )}
    </div>
  );
}

function Offer({ offer }: { offer: PreviewOffer }) {
  return (
    <li className={styles.offer}>
      <h3>
        {offer.condition === "new" ? "Sách mới" : "Sách đã qua sử dụng"}
        {" · "}
        {offer.sealStatus === "sealed" ? "Còn seal" : "Không còn seal"}
      </h3>
      <p className={styles.status}>{availabilityLabels[offer.availability]}</p>
      {offer.availability === "in_stock" ? (
        <p className={styles.price}>Giá bán: {vnd.format(offer.priceVnd)}</p>
      ) : null}
      {offer.conditionNote ? <p>{offer.conditionNote}</p> : null}
    </li>
  );
}

export function CatalogPreviewDetail({
  product,
  filters,
}: {
  product: CatalogPreviewProduct;
  filters?: CatalogPreviewFilters;
}) {
  const facts: readonly [string, string | number | undefined][] = [
    ["Tác giả", product.authors.join(", ")],
    ["Tên gốc", product.originalTitle],
    ["Ấn bản", product.editionLabel],
    ["Ngôn ngữ", product.language],
    ["Nhà xuất bản", product.publisher],
    ["Đơn vị liên kết / Nhãn sách", product.publishingPartner],
    ["Dịch giả", product.translator],
    ["Năm xuất bản", product.publicationYear],
    ["ISBN", product.isbn],
    ["Thể loại", product.category.label],
    ["Bộ sách", product.series?.title],
    ["Tập", product.series?.volumeLabel],
    [
      "Giá bìa",
      product.coverPriceVnd === undefined
        ? undefined
        : vnd.format(product.coverPriceVnd),
    ],
  ];
  return (
    <div className={styles.page} data-catalog-preview="detail">
      <PreviewNotice />
      <a className={styles.navLink} href={previewHref(undefined, filters)}>
        ← Quay về danh mục xem trước
      </a>
      <div className={styles.detail}>
        <Cover cover={product.cover} />
        <div>
          <h1 className={styles.heading}>{product.title}</h1>
          <p className={styles.status}>
            {availabilityLabels[product.availability]}
          </p>
          <dl className={styles.facts}>
            {facts.map(([label, value]) =>
              value === undefined ? null : (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ),
            )}
          </dl>
          {product.description ? (
            <section aria-labelledby="catalog-preview-description">
              <h2 id="catalog-preview-description">Giới thiệu sách</h2>
              <p>{product.description}</p>
            </section>
          ) : null}
        </div>
      </div>
      <section aria-labelledby="catalog-preview-offers">
        <h2 id="catalog-preview-offers" className={styles.offerHeading}>
          Các lựa chọn theo tình trạng sách
        </h2>
        {product.offers.length ? (
          <ul className={styles.offers} role="list">
            {product.offers.map((offer) => (
              <Offer key={offer.id} offer={offer} />
            ))}
          </ul>
        ) : (
          <p>Chưa có lựa chọn nào được duyệt để hiển thị.</p>
        )}
      </section>
    </div>
  );
}
