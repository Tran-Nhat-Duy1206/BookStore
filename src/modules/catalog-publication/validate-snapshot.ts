import { createHash } from "node:crypto";

const MAX_BYTES = 1024 * 1024;
const MAX_PRODUCTS = 500;
const MAX_OFFERS = 1000;
const MAX_OFFERS_PER_PRODUCT = 50;
const MAX_DEPTH = 12;

/** Proposed read-only payload, not an active storefront snapshot. */
export type PublicationCandidateOffer = Readonly<{
  id: string;
  productId: string;
  editionId: string;
  unit: "single_book";
  priceVnd: number;
  condition: "new" | "used";
  sealStatus: "sealed" | "unsealed";
  availability: "in_stock" | "sold_out";
  conditionNote?: string;
}>;
export type PublicationCandidateProduct = Readonly<{
  id: string;
  editionId: string;
  slug: string;
  title: string;
  authors: readonly string[];
  category: Readonly<{ id: string; label: string }>;
  language: string;
  originalTitle?: string;
  publisher?: string;
  publishingPartner?: string;
  translator?: string;
  editionLabel?: string;
  publicationYear?: number;
  isbn?: string;
  description?: string;
  cover: Readonly<
    | { kind: "placeholder" }
    | { kind: "approved"; asset: "synthetic-book-cover"; alt: string }
  >;
  offers: readonly PublicationCandidateOffer[];
}>;
export type PublicationCandidateSnapshot = Readonly<{
  schemaVersion: 1;
  snapshotId: string;
  products: readonly PublicationCandidateProduct[];
}>;

export type PublicationSnapshotResult =
  | { ok: true; snapshot: PublicationCandidateSnapshot }
  | { ok: false; code: PublicationSnapshotFailure };
type PublicationSnapshotFailure =
  | "invalid_evaluation_time"
  | "invalid_candidate_bytes"
  | "invalid_approval_bytes"
  | "invalid_candidate"
  | "invalid_approval"
  | "snapshot_digest_mismatch"
  | "snapshot_identity_mismatch"
  | "snapshot_approval_expired"
  | "invalid_review_chronology"
  | "duplicate_identity"
  | "inconsistent_category"
  | "offer_linkage_mismatch"
  | "ambiguous_sale_unit"
  | "stock_evidence_mismatch"
  | "stock_evidence_stale";

type Fields = Record<string, unknown>;

// Parse and hash the same owned bytes, including when the caller's view is shared.
function ownedBytes(input: Uint8Array): Uint8Array<ArrayBuffer> | undefined {
  if (!(input instanceof Uint8Array)) return undefined;
  const length = input.byteLength;
  if (length > MAX_BYTES) return undefined;
  try {
    const bytes = new Uint8Array(length);
    bytes.set(input);
    return bytes;
  } catch {
    return undefined;
  }
}

/** Parse bounded, strict UTF-8 JSON; refuse duplicate decoded keys and
 * non-integer numeric tokens instead of letting JSON.parse round silently. */
function boundedJson(input: Uint8Array<ArrayBuffer>): unknown {
  try {
    const source = new TextDecoder("utf-8", { fatal: true }).decode(input);
    const result: unknown = JSON.parse(source);
    let at = 0;
    const space = /[\t\n\r ]*/y;
    const str = /"(?:[^"\\]|\\.)*"/sy;
    const atom = /(?:true|false|null|-?(?:0|[1-9][0-9]*))/y;
    function take(pattern: RegExp) {
      pattern.lastIndex = at;
      const matched = pattern.exec(source)?.[0];
      if (matched !== undefined) at = pattern.lastIndex;
      return matched;
    }
    function eat(token: string) {
      take(space);
      if (source[at] !== token) return false;
      at++;
      return true;
    }
    function value(depth: number): boolean {
      if (depth > MAX_DEPTH) return false;
      take(space);
      if (eat("{")) {
        const seen = new Set<string>();
        if (eat("}")) return true;
        do {
          take(space);
          const encoded = take(str);
          if (encoded === undefined) return false;
          const key: string = JSON.parse(encoded);
          if (seen.has(key) || !eat(":") || !value(depth + 1)) return false;
          seen.add(key);
        } while (eat(","));
        return eat("}");
      }
      if (eat("[")) {
        if (eat("]")) return true;
        do {
          if (!value(depth + 1)) return false;
        } while (eat(","));
        return eat("]");
      }
      if (source[at] === '"') return take(str) !== undefined;
      const token = take(atom);
      return (
        token !== undefined &&
        token !== "-0" &&
        !/[.eE]/u.test(source[at] ?? "")
      );
    }
    if (!value(0)) return undefined;
    take(space);
    return at === source.length ? result : undefined;
  } catch {
    return undefined;
  }
}

function fields(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): value is Fields {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    required.every((name) => Object.hasOwn(value, name)) &&
    Object.keys(value).every(
      (name) => required.includes(name) || optional.includes(name),
    )
  );
}

function token(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(value);
}

function slug(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 64 &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value)
  );
}

function text(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    value === value.trim() &&
    !/[<>\p{Cc}\p{Cf}\p{Cs}]/u.test(value) &&
    !/(?:https?:|ftp:|mailto:|tel:|javascript:|data:|file:|www\.|\/\/|\\\\)/iu.test(
      value,
    )
  );
}

function integer(value: unknown, minimum: number): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= minimum
  );
}

function isoUtc(value: unknown): number | null {
  if (
    typeof value !== "string" ||
    !/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)
  )
    return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value
    ? ms
    : null;
}

function isbn13(value: unknown): boolean {
  return (
    typeof value === "string" &&
    /^97[89][0-9]{10}$/u.test(value) &&
    [...value].reduce(
      (sum, digit, index) => sum + Number(digit) * (index % 2 ? 3 : 1),
      0,
    ) %
      10 ===
      0
  );
}

function bundleMarker(...values: (string | undefined)[]): boolean {
  return values.some((value) =>
    /(?:^|\b)(?:combo|bundle|box[ -]?set|(?:bo|set)\s+(?:sach|truyen|\d+)|\d+\s*(?:cuon|quyen|books|copies)|(?:tap|vol(?:ume)?)\s*\d+\s*[-–—/+&]\s*(?:tap\s*)?\d+)\b/u.test(
      (value ?? "")
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/đ/gu, "d"),
    ),
  );
}

const offerRequired = [
  "id",
  "productId",
  "editionId",
  "unit",
  "priceVnd",
  "condition",
  "sealStatus",
  "availability",
];
function isOffer(value: unknown): value is PublicationCandidateOffer {
  return (
    fields(value, offerRequired, ["conditionNote"]) &&
    token(value.id) &&
    token(value.productId) &&
    token(value.editionId) &&
    value.unit === "single_book" &&
    integer(value.priceVnd, 1) &&
    (value.condition === "new" || value.condition === "used") &&
    (value.sealStatus === "sealed" || value.sealStatus === "unsealed") &&
    (value.availability === "in_stock" || value.availability === "sold_out") &&
    (Object.hasOwn(value, "conditionNote")
      ? text(value.conditionNote, 300)
      : value.condition === "new")
  );
}

const productRequired = [
  "id",
  "editionId",
  "slug",
  "title",
  "authors",
  "category",
  "language",
  "cover",
  "offers",
];
const optionalText = [
  "originalTitle",
  "publisher",
  "publishingPartner",
  "translator",
  "editionLabel",
];
function isProduct(value: unknown): value is PublicationCandidateProduct {
  if (
    !fields(value, productRequired, [
      ...optionalText,
      "publicationYear",
      "isbn",
      "description",
    ])
  )
    return false;
  const { id, editionId, title, authors, category, language, cover, offers } =
    value;
  return (
    token(id) &&
    token(editionId) &&
    slug(value.slug) &&
    text(title, 200) &&
    Array.isArray(authors) &&
    authors.length >= 1 &&
    authors.length <= 12 &&
    authors.every((author) => text(author, 120)) &&
    new Set(authors).size === authors.length &&
    fields(category, ["id", "label"]) &&
    token(category.id) &&
    text(category.label, 100) &&
    text(language, 80) &&
    optionalText.every(
      (name) => !Object.hasOwn(value, name) || text(value[name], 200),
    ) &&
    (!Object.hasOwn(value, "publicationYear") ||
      (integer(value.publicationYear, 1) && value.publicationYear <= 9999)) &&
    (!Object.hasOwn(value, "isbn") || isbn13(value.isbn)) &&
    (!Object.hasOwn(value, "description") || text(value.description, 2000)) &&
    ((fields(cover, ["kind"]) && cover.kind === "placeholder") ||
      (fields(cover, ["kind", "asset", "alt"]) &&
        cover.kind === "approved" &&
        cover.asset === "synthetic-book-cover" &&
        text(cover.alt, 160))) &&
    Array.isArray(offers) &&
    offers.length >= 1 &&
    offers.length <= MAX_OFFERS_PER_PRODUCT &&
    offers.every(isOffer)
  );
}

type StockReview = Readonly<{
  offerId: string;
  quantity: number;
  reviewedAt: string;
  validUntil: string;
}>;
type Approval = Readonly<{
  schemaVersion: 1;
  decision: "approve_publication_candidate";
  snapshotId: string;
  snapshotSha256: string;
  approvedAt: string;
  validUntil: string;
  stock: readonly StockReview[];
}>;
function isStockReview(value: unknown): value is StockReview {
  return (
    fields(value, ["offerId", "quantity", "reviewedAt", "validUntil"]) &&
    token(value.offerId) &&
    integer(value.quantity, 0) &&
    isoUtc(value.reviewedAt) !== null &&
    isoUtc(value.validUntil) !== null
  );
}

function isApproval(value: unknown): value is Approval {
  return (
    fields(value, [
      "schemaVersion",
      "decision",
      "snapshotId",
      "snapshotSha256",
      "approvedAt",
      "validUntil",
      "stock",
    ]) &&
    value.schemaVersion === 1 &&
    value.decision === "approve_publication_candidate" &&
    token(value.snapshotId) &&
    typeof value.snapshotSha256 === "string" &&
    /^[a-f0-9]{64}$/u.test(value.snapshotSha256) &&
    isoUtc(value.approvedAt) !== null &&
    isoUtc(value.validUntil) !== null &&
    Array.isArray(value.stock) &&
    value.stock.length >= 1 &&
    value.stock.length <= MAX_OFFERS &&
    value.stock.every(isStockReview)
  );
}

/** Digest consistency is not authentication. Success is a point-in-time offline
 * validation only, not a publication, live stock, or contact authorization. */
export function validatePublicationSnapshot(
  candidateBytes: Uint8Array,
  approvalBytes: Uint8Array,
  evaluatedAt: string,
): PublicationSnapshotResult {
  const fail = (
    code: PublicationSnapshotFailure,
  ): PublicationSnapshotResult => ({ ok: false, code });
  const now = isoUtc(evaluatedAt);
  if (now === null) return fail("invalid_evaluation_time");
  const candidateCopy = ownedBytes(candidateBytes);
  if (!candidateCopy) return fail("invalid_candidate_bytes");
  const candidate = boundedJson(candidateCopy);
  if (candidate === undefined) return fail("invalid_candidate_bytes");
  if (
    !fields(candidate, ["schemaVersion", "snapshotId", "products"]) ||
    candidate.schemaVersion !== 1 ||
    !token(candidate.snapshotId) ||
    !Array.isArray(candidate.products) ||
    candidate.products.length === 0 ||
    candidate.products.length > MAX_PRODUCTS ||
    !candidate.products.every(isProduct)
  )
    return fail("invalid_candidate");
  const approvalCopy = ownedBytes(approvalBytes);
  if (!approvalCopy) return fail("invalid_approval_bytes");
  const approval = boundedJson(approvalCopy);
  if (approval === undefined) return fail("invalid_approval_bytes");
  if (!isApproval(approval)) return fail("invalid_approval");
  if (
    createHash("sha256").update(candidateCopy).digest("hex") !==
    approval.snapshotSha256
  )
    return fail("snapshot_digest_mismatch");
  if (approval.snapshotId !== candidate.snapshotId)
    return fail("snapshot_identity_mismatch");
  const approvedAt = isoUtc(approval.approvedAt)!;
  const approvalDeadline = isoUtc(approval.validUntil)!;
  if (approvedAt > now || approvedAt >= approvalDeadline)
    return fail("invalid_review_chronology");
  if (now >= approvalDeadline) return fail("snapshot_approval_expired");

  const ids = new Set<string>([candidate.snapshotId]);
  const slugs = new Set<string>();
  const categoryLabels = new Map<string, string>();
  const isbns = new Set<string>();
  const offers = new Map<string, PublicationCandidateOffer>();
  for (const product of candidate.products) {
    if (
      slugs.has(product.slug) ||
      (product.isbn !== undefined && isbns.has(product.isbn))
    )
      return fail("duplicate_identity");
    slugs.add(product.slug);
    if (product.isbn !== undefined) isbns.add(product.isbn);
    for (const id of [
      product.id,
      product.editionId,
      ...product.offers.map((offer) => offer.id),
    ]) {
      if (ids.has(id)) return fail("duplicate_identity");
      ids.add(id);
    }
    const { id, label } = product.category;
    if (categoryLabels.has(id) && categoryLabels.get(id) !== label)
      return fail("inconsistent_category");
    categoryLabels.set(id, label);
    if (
      bundleMarker(product.title, product.originalTitle, product.editionLabel)
    )
      return fail("ambiguous_sale_unit");
    for (const offer of product.offers) {
      if (
        offer.productId !== product.id ||
        offer.editionId !== product.editionId
      )
        return fail("offer_linkage_mismatch");
      offers.set(offer.id, offer);
    }
    if (offers.size > MAX_OFFERS) return fail("invalid_candidate");
  }

  const witnessed = new Set<string>();
  for (const stock of approval.stock) {
    const offer = offers.get(stock.offerId);
    if (
      !offer ||
      witnessed.has(stock.offerId) ||
      (stock.quantity > 0 ? "in_stock" : "sold_out") !== offer.availability
    )
      return fail("stock_evidence_mismatch");
    witnessed.add(stock.offerId);
    const reviewedAt = isoUtc(stock.reviewedAt)!;
    const validUntil = isoUtc(stock.validUntil)!;
    if (reviewedAt > approvedAt || validUntil <= approvedAt)
      return fail("invalid_review_chronology");
    if (now >= validUntil) return fail("stock_evidence_stale");
  }
  if (witnessed.size !== offers.size) return fail("stock_evidence_mismatch");
  // Construct an explicit envelope; no approval facts, timestamps or stock counts
  // are returned and the nested data already passed exact field validation.
  return {
    ok: true,
    snapshot: {
      schemaVersion: 1,
      snapshotId: candidate.snapshotId,
      products: candidate.products,
    },
  };
}
