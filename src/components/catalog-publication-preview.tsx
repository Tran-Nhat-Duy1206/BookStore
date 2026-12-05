import type {
  PublicationCandidateProduct,
  PublicationCandidateSnapshot,
} from "@/modules/catalog-publication/validate-snapshot";
import styles from "./catalog-preview.module.css";

const money = new Intl.NumberFormat("vi-VN", {
  style: "currency",
  currency: "VND",
  maximumFractionDigits: 0,
});

function Disclosure() {
  return (
    <p className={styles.notice}>
      <strong>Diễn tập danh mục Cá Tỏ BookStore.</strong> Dữ liệu mẫu tổng hợp,
      không mở bán và không nhận đặt hàng.
    </p>
  );
}

function RehearsalCover({
  cover,
}: {
  cover: PublicationCandidateProduct["cover"];
}) {
  if (cover.kind === "placeholder") {
    return <p className={styles.cover}>Chưa có ảnh bìa</p>;
  }
  return (
    <svg
      className={styles.coverArt}
      viewBox="0 0 144 192"
      role="img"
      aria-label={cover.alt}
    >
      <rect width="144" height="192" fill="var(--cover-forest)" />
      <circle cx="72" cy="72" r="29" fill="var(--cover-ink)" />
      <path
        d="M30 145q22-12 42 0 20-12 42 0"
        fill="none"
        stroke="var(--cover-ink)"
        strokeWidth="4"
      />
    </svg>
  );
}

export function RehearsalCatalog({
  snapshot,
}: {
  snapshot?: PublicationCandidateSnapshot;
}) {
  return (
    <section className={styles.page} data-catalog-rehearsal="index">
      <Disclosure />
      <h1 className={styles.heading}>Danh mục diễn tập</h1>
      {!snapshot ? (
        <p>Chưa có danh mục diễn tập hợp lệ. Không xác nhận tình trạng hàng.</p>
      ) : (
        <ul className={styles.cards} role="list">
          {snapshot.products.map((product) => {
            const prices = product.offers
              .filter(({ availability }) => availability === "in_stock")
              .map(({ priceVnd }) => priceVnd);
            const min = Math.min(...prices);
            const max = Math.max(...prices);
            return (
              <li key={product.id} className={styles.card}>
                <article>
                  <RehearsalCover cover={product.cover} />
                  <h2>
                    <a
                      className={styles.cardLink}
                      href={`/catalog-rehearsal/${encodeURIComponent(product.slug)}`}
                    >
                      {product.title}
                      {product.editionLabel ? ` — ${product.editionLabel}` : ""}
                    </a>
                  </h2>
                  <p>
                    {product.authors.join(", ")} · {product.category.label}
                  </p>
                  <p className={styles.status}>
                    {prices.length ? "Còn hàng" : "Hết hàng"}
                  </p>
                  {prices.length ? (
                    <p className={styles.price}>
                      Giá bán:{" "}
                      {min === max
                        ? money.format(min)
                        : `${money.format(min)} – ${money.format(max)}`}
                    </p>
                  ) : null}
                </article>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function RehearsalEdition({
  product,
}: {
  product: PublicationCandidateProduct;
}) {
  const facts = [
    ["Tác giả", product.authors.join(", ")],
    ["Ấn bản", product.editionLabel],
    ["Tên gốc", product.originalTitle],
    ["Thể loại", product.category.label],
    ["Ngôn ngữ", product.language],
    ["Nhà xuất bản", product.publisher],
    ["Đơn vị liên kết / Nhãn sách", product.publishingPartner],
    ["Dịch giả", product.translator],
    ["Năm xuất bản", product.publicationYear],
    ["ISBN", product.isbn],
  ] as const;
  return (
    <section className={styles.page} data-catalog-rehearsal="detail">
      <Disclosure />
      {/* Use a document request so a previous router payload cannot outlive selection validity. */}
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
      <a className={styles.navLink} href="/catalog-rehearsal">
        ← Quay về danh mục diễn tập
      </a>
      <div className={styles.detail}>
        <RehearsalCover cover={product.cover} />
        <div>
          <h1 className={styles.heading}>{product.title}</h1>
          <dl className={styles.facts}>
            {facts
              .filter(([, value]) => value !== undefined)
              .map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
          </dl>
          {product.description ? (
            <section>
              <h2>Giới thiệu sách</h2>
              <p>{product.description}</p>
            </section>
          ) : null}
        </div>
      </div>
      <h2 className={styles.offerHeading}>Các lựa chọn theo tình trạng sách</h2>
      <ul className={styles.offers} role="list">
        {product.offers.map((offer) => (
          <li key={offer.id} className={styles.offer}>
            <h3>
              {offer.condition === "new" ? "Sách mới" : "Sách đã qua sử dụng"} ·{" "}
              {offer.sealStatus === "sealed" ? "Còn seal" : "Không còn seal"}
            </h3>
            <p className={styles.status}>
              {offer.availability === "in_stock" ? "Còn hàng" : "Hết hàng"}
            </p>
            {offer.availability === "in_stock" ? (
              <p className={styles.price}>
                Giá bán: {money.format(offer.priceVnd)}
              </p>
            ) : null}
            {offer.conditionNote ? <p>{offer.conditionNote}</p> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
