import type { ReactNode } from "react";
import type {
  PublicationCandidateProduct,
  PublicationCandidateSnapshot,
} from "@/modules/catalog-publication/validate-snapshot";
import { site } from "@/config/site";
import styles from "./catalog-preview.module.css";

const money = new Intl.NumberFormat("vi-VN", {
  style: "currency",
  currency: "VND",
  maximumFractionDigits: 0,
});
const sortVi = new Intl.Collator("vi-VN");
function fold(value: string) {
  return value
    .toLocaleLowerCase("vi-VN")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/đ/gu, "d");
}

// Real catalog navigation deliberately uses document loads so the client router
// cannot revive old prefetched stock or inquiry links after selection changes.
function CatalogLink({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}) {
  return (
    <a className={styles.navLink} href={href}>
      {children}
    </a>
  );
}

export function RealCatalogShell({ children }: { children: ReactNode }) {
  return (
    <>
      <a className="skip-link" href="#main-content">
        Bỏ qua đến nội dung
      </a>
      <header className="container">
        <nav aria-label="Điều hướng cửa hàng">
          <CatalogLink href="/catalog">{site.name}</CatalogLink>
        </nav>
      </header>
      <main id="main-content" tabIndex={-1}>
        {children}
      </main>
      <footer className="container">
        <p>{site.name} · Danh mục sách</p>
      </footer>
    </>
  );
}

function Placeholder() {
  return <p className={styles.cover}>Chưa có ảnh bìa</p>;
}

type Filters = Readonly<Record<string, string | readonly string[] | undefined>>;
export function RealCatalogIndex({
  snapshot,
  filters,
}: {
  snapshot?: PublicationCandidateSnapshot;
  filters: Filters;
}) {
  const q = typeof filters.q === "string" ? filters.q.trim().slice(0, 160) : "";
  const terms = fold(q).split(/\s+/u).filter(Boolean);
  const categories = new Map(
    snapshot?.products.map(
      ({ category }) => [category.id, category.label] as const,
    ),
  );
  const category =
    typeof filters.category === "string" && categories.has(filters.category)
      ? filters.category
      : "";
  const byTitle = filters.sort === "title";
  const products =
    snapshot?.products.filter((product) => {
      const text = fold(`${product.title} ${product.authors.join(" ")}`);
      return (
        (!category || product.category.id === category) &&
        terms.every((term) => text.includes(term))
      );
    }) ?? [];
  if (byTitle)
    products.sort(
      (a, b) =>
        sortVi.compare(a.title, b.title) || a.slug.localeCompare(b.slug),
    );
  return (
    <section className={styles.page} data-real-catalog="index">
      <h1 className={styles.heading}>Danh mục sách</h1>
      {!snapshot ? (
        <p>Danh mục hiện không khả dụng. Tiệm chưa xác nhận tình trạng sách.</p>
      ) : (
        <>
          <form action="/catalog" className={styles.filters}>
            <label className={styles.field}>
              Tên sách hoặc tác giả
              <input type="search" name="q" defaultValue={q} maxLength={160} />
            </label>
            <label className={styles.field}>
              Thể loại
              <select name="category" defaultValue={category}>
                <option value="">Tất cả thể loại</option>
                {[...categories]
                  .sort((a, b) => sortVi.compare(a[1], b[1]))
                  .map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
              </select>
            </label>
            <label className={styles.field}>
              Sắp xếp
              <select name="sort" defaultValue={byTitle ? "title" : ""}>
                <option value="">Thứ tự danh mục</option>
                <option value="title">Tên sách A–Z</option>
              </select>
            </label>
            <button className={styles.button} type="submit">
              Tìm &amp; lọc
            </button>
          </form>
          {!products.length ? (
            <p>Không tìm thấy sách phù hợp.</p>
          ) : (
            <ul className={styles.cards} role="list">
              {products.map((product) => {
                const prices = product.offers
                  .filter((offer) => offer.availability === "in_stock")
                  .map((offer) => offer.priceVnd);
                const low = prices.length ? Math.min(...prices) : undefined;
                const high = prices.length ? Math.max(...prices) : undefined;
                return (
                  <li className={styles.card} key={product.id}>
                    <article>
                      <Placeholder />
                      <h2>
                        <CatalogLink
                          href={`/products/${encodeURIComponent(product.slug)}`}
                        >
                          {product.title}
                        </CatalogLink>
                      </h2>
                      <p>
                        {product.authors.join(", ")} · {product.category.label}
                      </p>
                      {product.editionLabel ? (
                        <p>{product.editionLabel}</p>
                      ) : null}
                      <p className={styles.status}>
                        {low !== undefined ? "Còn hàng" : "Hết hàng"}
                      </p>
                      {low !== undefined && high !== undefined ? (
                        <p className={styles.price}>
                          Giá bán:{" "}
                          {low === high
                            ? money.format(low)
                            : `${money.format(low)} – ${money.format(high)}`}
                        </p>
                      ) : null}
                    </article>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

export function RealCatalogEdition({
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
    <section className={styles.page} data-real-catalog="detail">
      <CatalogLink href="/catalog">← Về danh mục</CatalogLink>
      <div className={styles.detail}>
        <Placeholder />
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
          <li className={styles.offer} key={offer.id}>
            <h3>
              {offer.condition === "new" ? "Sách mới" : "Sách đã qua sử dụng"} ·{" "}
              {offer.sealStatus === "sealed" ? "Còn seal" : "Không còn seal"}
            </h3>
            <p className={styles.status}>
              {offer.availability === "in_stock" ? "Còn hàng" : "Hết hàng"}
            </p>
            {offer.conditionNote ? <p>{offer.conditionNote}</p> : null}
            {offer.availability === "in_stock" ? (
              <>
                <p className={styles.price}>
                  Giá bán: {money.format(offer.priceVnd)}
                </p>
                <details>
                  <summary>
                    Hỏi mua — tiệm sẽ xác nhận giá và tình trạng
                  </summary>
                  <label className={styles.field}>
                    Nội dung hỏi mua
                    <textarea
                      className="w-full"
                      rows={4}
                      defaultValue={`Mã sách: ${product.id}\nMã lựa chọn: ${offer.id}`}
                    />
                  </label>
                  <p>
                    Bạn có thể sửa và sao chép nội dung. Tiệm không nhận được
                    tin nhắn cho đến khi bạn tự gửi.
                  </p>
                  <a
                    className={styles.navLink}
                    href={`/products/${encodeURIComponent(product.slug)}?inquire=${encodeURIComponent(offer.id)}`}
                    rel="noreferrer noopener"
                  >
                    Mở kênh liên hệ
                  </a>
                </details>
              </>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
