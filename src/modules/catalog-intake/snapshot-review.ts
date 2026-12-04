import { createHash } from "node:crypto";
import type {
  CatalogPreviewOffer,
  CatalogPreviewProduct,
  CatalogPreviewSnapshot,
} from "../catalog-preview/contracts";
import {
  MAX_INPUT_BYTES,
  MAX_ROWS,
  selectCatalogContentPolicy,
  validateCatalogIntake,
  type CatalogIntakeOptions,
  type IntakeResult,
} from "./validate";

export const MAX_APPROVAL_BYTES = 1024 * 1024;
const DESIGNATION = "REVIEW ONLY — NOT PUBLISHED" as const;
const COVER_ASSET = "synthetic-book-cover" as const;

type ProductApproval = {
  editionKey: string;
  publicId: string;
  slug: string;
  decision: "approve";
  editionConfirmed: true;
  descriptionDecision: "approve" | "omit";
  coverDecision: "approve" | "omit";
};

type OfferApproval = {
  offerKey: string;
  publicId: string;
  decision: "approve";
  unit: "single_book";
  reviewedAt: string;
  priceVnd: number;
  quantity: number;
  availability: "in_stock" | "sold_out";
  stockState: "confirmed_at_review" | "stale";
};

type ApprovalManifest = {
  schemaVersion: 1 | 2;
  intakeSha256: string;
  products: ProductApproval[];
  offers: OfferApproval[];
};

type InputCode =
  | "invalid_intake"
  | "unsupported_approval_buffer"
  | "approval_too_large"
  | "invalid_approval_json"
  | "invalid_approval_schema"
  | "intake_digest_mismatch"
  | "unknown_approval_target"
  | "duplicate_approval_identity";

type RecordCode =
  | "missing_product_approval"
  | "missing_offer_approval"
  | "intake_findings"
  | "unapproved_content"
  | "conflicting_cover_price"
  | "sale_unit_ambiguous"
  | "stale_stock"
  | "evidence_mismatch"
  | "no_reviewed_offers"
  | "product_blocked";

type Finding =
  | { code: InputCode; scope: "input" }
  | { code: RecordCode; scope: "product" | "offer"; key: string; row: number };

export type CatalogSnapshotReview = {
  designation: typeof DESIGNATION;
  status: "reviewed" | "invalid_input";
  intake: Pick<IntakeResult, "summary" | "findings">;
  summary: {
    intakeRows: number;
    productCount: number;
    offerCount: number;
    blockedProducts: number;
    blockedOffers: number;
  };
  findings: Finding[];
  projection: CatalogPreviewSnapshot;
  reconciliation: {
    intakeSha256: string | null;
    products: ({ editionKey: string; publicId?: string } & Partial<
      Pick<ProductApproval, "coverDecision" | "descriptionDecision">
    >)[];
    offers: (Pick<OfferApproval, "offerKey"> &
      Partial<Omit<OfferApproval, "offerKey" | "decision">>)[];
  };
};

function key(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(value);
}

function slug(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 64 &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value)
  );
}

function whole(value: unknown, min: number): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= min
  );
}

function utc(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{3})?Z$/u.test(
      value,
    ) ||
    value.startsWith("0000-")
  )
    return false;
  const date = new Date(value);
  return (
    Number.isFinite(date.valueOf()) &&
    date.toISOString() ===
      (value.length === 20 ? `${value.slice(0, -1)}.000Z` : value)
  );
}

/** JSON.parse proves grammar; this bounded pass rejects duplicate decoded keys,
 * excessive nesting, and integer fields written as rounded decimals/exponents. */
function unambiguousJson(text: string): boolean {
  let offset = 0;
  const whitespace = /[\t\n\r ]*/y;
  const stringToken = /"(?:[^"\\]|\\.)*"/sy;
  const primitive =
    /(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/y;
  function take(token: RegExp) {
    token.lastIndex = offset;
    const result = token.exec(text)?.[0];
    if (result !== undefined) offset = token.lastIndex;
    return result;
  }
  function consume(char: string) {
    take(whitespace);
    if (text[offset] !== char) return false;
    offset++;
    return true;
  }
  function value(depth: number): boolean {
    if (depth > 8) return false;
    take(whitespace);
    switch (text[offset]) {
      case "{": {
        offset++;
        const keys = new Set<string>();
        if (consume("}")) return true;
        do {
          take(whitespace);
          const quoted = take(stringToken);
          if (!quoted) return false;
          const decoded: string = JSON.parse(quoted);
          if (keys.has(decoded) || !consume(":") || !value(depth + 1))
            return false;
          keys.add(decoded);
        } while (consume(","));
        return consume("}");
      }
      case "[":
        offset++;
        if (consume("]")) return true;
        do {
          if (!value(depth + 1)) return false;
        } while (consume(","));
        return consume("]");
      case '"':
        return take(stringToken) !== undefined;
      default: {
        const token = take(primitive);
        return (
          token !== undefined &&
          /^(?:true|false|null|0|[1-9][0-9]*)$/u.test(token)
        );
      }
    }
  }
  return value(0) && consumeEnd();
  function consumeEnd() {
    take(whitespace);
    return offset === text.length;
  }
}

function fields<const K extends string>(
  value: unknown,
  names: readonly K[],
): value is Record<K, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === names.length &&
    names.every((name) => Object.hasOwn(value, name))
  );
}

function productApproval(
  value: unknown,
  schemaVersion: 1 | 2,
): value is ProductApproval {
  return (
    fields(value, [
      "editionKey",
      "publicId",
      "slug",
      "decision",
      "editionConfirmed",
      "descriptionDecision",
      "coverDecision",
    ]) &&
    key(value.editionKey) &&
    key(value.publicId) &&
    slug(value.slug) &&
    value.decision === "approve" &&
    value.editionConfirmed === true &&
    (value.descriptionDecision === "approve" ||
      (schemaVersion === 2 && value.descriptionDecision === "omit")) &&
    (value.coverDecision === "approve" ||
      (schemaVersion === 2 && value.coverDecision === "omit"))
  );
}

function offerApproval(value: unknown): value is OfferApproval {
  return (
    fields(value, [
      "offerKey",
      "publicId",
      "decision",
      "unit",
      "reviewedAt",
      "priceVnd",
      "quantity",
      "availability",
      "stockState",
    ]) &&
    key(value.offerKey) &&
    key(value.publicId) &&
    value.decision === "approve" &&
    value.unit === "single_book" &&
    utc(value.reviewedAt) &&
    whole(value.priceVnd, 1) &&
    whole(value.quantity, 0) &&
    (value.availability === "in_stock" || value.availability === "sold_out") &&
    (value.stockState === "confirmed_at_review" || value.stockState === "stale")
  );
}

function loadApprovals(
  bytes: Uint8Array,
  schemaVersion: 1 | 2,
): ApprovalManifest | InputCode {
  if (bytes.byteLength > MAX_APPROVAL_BYTES) return "approval_too_large";
  let parsed: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parsed = JSON.parse(text);
    if (!unambiguousJson(text)) return "invalid_approval_json";
  } catch {
    return "invalid_approval_json";
  }
  if (
    !fields(parsed, ["schemaVersion", "intakeSha256", "products", "offers"]) ||
    parsed.schemaVersion !== schemaVersion ||
    typeof parsed.intakeSha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(parsed.intakeSha256) ||
    !Array.isArray(parsed.products) ||
    parsed.products.length > MAX_ROWS ||
    !Array.isArray(parsed.offers) ||
    parsed.offers.length > MAX_ROWS ||
    !parsed.products.every((product) =>
      productApproval(product, schemaVersion),
    ) ||
    !parsed.offers.every(offerApproval)
  )
    return "invalid_approval_schema";
  return {
    schemaVersion,
    intakeSha256: parsed.intakeSha256,
    products: parsed.products,
    offers: parsed.offers,
  };
}

function duplicates(values: readonly string[]) {
  return new Set(values).size !== values.length;
}

// Attestation in the manifest, not the title, determines unit. An explicit
// pack marker is an unresolved conflict, not evidence of any particular unit.
function ambiguousUnit(value: string) {
  return /(?:^|[^\p{L}\p{N}])(?:combo|bộ\s+[0-9]+|[0-9]+\s*(?:cuốn|quyển))(?=$|[^\p{L}\p{N}])/iu.test(
    value,
  );
}

function summarize(
  offers: readonly CatalogPreviewOffer[],
  allOffersReviewed: boolean,
): Pick<CatalogPreviewProduct, "availability" | "priceSummary"> {
  const prices = offers
    .filter((o) => o.availability === "in_stock")
    .map((o) => o.priceVnd);
  if (!prices.length)
    return {
      availability: allOffersReviewed ? "sold_out" : "unconfirmed",
      priceSummary: { kind: "none" },
    };
  const minVnd = Math.min(...prices);
  const maxVnd = Math.max(...prices);
  return {
    availability: "in_stock",
    priceSummary:
      minVnd === maxVnd
        ? { kind: "single", priceVnd: minVnd }
        : { kind: "range", minVnd, maxVnd },
  };
}

/** Review only: the manifest is a caller-supplied assertion about a particular
 * CSV, not an authenticated, current owner decision or publication authority. */
export function reviewCatalogSnapshot(
  input: Uint8Array,
  approvals: Uint8Array,
  options?: CatalogIntakeOptions,
): CatalogSnapshotReview {
  const policy = selectCatalogContentPolicy(options);
  const intake = validateCatalogIntake(
    input,
    policy === "metadata-only-v2" ? { contentPolicy: policy } : options,
  );
  const intakeSha256 =
    (policy !== "metadata-only-v2" || input.buffer instanceof ArrayBuffer) &&
    input.byteLength <= MAX_INPUT_BYTES
      ? createHash("sha256").update(input).digest("hex")
      : null;
  const result: CatalogSnapshotReview = {
    designation: DESIGNATION,
    status: "invalid_input",
    intake: { summary: intake.summary, findings: intake.findings },
    summary: {
      intakeRows: intake.summary.rows,
      productCount: 0,
      offerCount: 0,
      blockedProducts: intake.summary.editions,
      blockedOffers: intake.summary.offers,
    },
    findings: [],
    projection: { products: [], categories: [] },
    reconciliation: { intakeSha256, products: [], offers: [] },
  };
  function reject(code: InputCode) {
    result.findings.push({ code, scope: "input" });
    return result;
  }
  if (policy === null || !intake.parsed) return reject("invalid_intake");
  if (
    policy === "metadata-only-v2" &&
    !(approvals.buffer instanceof ArrayBuffer)
  )
    return reject("unsupported_approval_buffer");
  const manifest = loadApprovals(
    approvals,
    policy === "metadata-only-v2" ? 2 : 1,
  );
  if (typeof manifest === "string") return reject(manifest);
  if (manifest.intakeSha256 !== intakeSha256)
    return reject("intake_digest_mismatch");
  const productApprovals = new Map(
    manifest.products.map((p) => [p.editionKey, p]),
  );
  const offerApprovals = new Map(manifest.offers.map((o) => [o.offerKey, o]));
  if (
    productApprovals.size !== manifest.products.length ||
    offerApprovals.size !== manifest.offers.length ||
    duplicates(manifest.products.map((p) => p.slug)) ||
    duplicates(
      [...manifest.products, ...manifest.offers].map((item) => item.publicId),
    )
  )
    return reject("duplicate_approval_identity");
  const works = new Map(intake.works.map((w) => [w.key, w]));
  const editionKeys = new Set(intake.editions.map((e) => e.key));
  const offerKeys = new Set(intake.offers.map((o) => o.key));
  if (
    manifest.products.some((p) => !editionKeys.has(p.editionKey)) ||
    manifest.offers.some((o) => !offerKeys.has(o.offerKey))
  )
    return reject("unknown_approval_target");

  result.status = "reviewed";
  result.reconciliation.products = intake.editions.map(
    ({ key: editionKey }) => {
      const approval = productApprovals.get(editionKey);
      return {
        editionKey,
        ...(approval ? { publicId: approval.publicId } : {}),
        ...(approval && manifest.schemaVersion === 2
          ? {
              coverDecision: approval.coverDecision,
              descriptionDecision: approval.descriptionDecision,
            }
          : {}),
      };
    },
  );
  result.reconciliation.offers = intake.offers.map(({ key: offerKey }) => {
    const approval = offerApprovals.get(offerKey);
    if (!approval) return { offerKey };
    const {
      publicId,
      unit,
      reviewedAt,
      priceVnd,
      quantity,
      availability,
      stockState,
    } = approval;
    return {
      offerKey,
      publicId,
      unit,
      reviewedAt,
      priceVnd,
      quantity,
      availability,
      stockState,
    };
  });
  type DraftOffer = IntakeResult["offers"][number];
  const offersByEdition = new Map<string, DraftOffer[]>();
  for (const offer of intake.offers) {
    if (!offer.parentKey || !editionKeys.has(offer.parentKey)) {
      result.findings.push({
        scope: "offer",
        key: offer.key,
        row: offer.sourceRows[0],
        code: "intake_findings",
      });
      continue;
    }
    const group = offersByEdition.get(offer.parentKey);
    if (group) group.push(offer);
    else offersByEdition.set(offer.parentKey, [offer]);
  }
  const products: CatalogPreviewProduct[] = [];
  const categories = new Map<string, CatalogPreviewProduct["category"]>();
  for (const edition of intake.editions) {
    const approval = productApprovals.get(edition.key);
    const work =
      edition.parentKey === null ? undefined : works.get(edition.parentKey);
    const sourceOffers = offersByEdition.get(edition.key) ?? [];
    const {
      cover_alt,
      cover_ref,
      cover_rights,
      description,
      description_rights,
      description_source,
    } = edition.fields;
    const productFinding = (code: RecordCode) =>
      result.findings.push({
        scope: "product",
        key: edition.key,
        row: edition.sourceRows[0],
        code,
      });
    let blocked = false;
    function block(code: RecordCode) {
      blocked = true;
      productFinding(code);
    }
    if (!approval) block("missing_product_approval");
    if (
      !work ||
      work.hasFindings ||
      edition.hasFindings ||
      !sourceOffers.length
    )
      block("intake_findings");
    const omitCover = approval?.coverDecision === "omit";
    const omitDescription = approval?.descriptionDecision === "omit";
    const coverMatches = omitCover
      ? cover_rights === "omit_requested" &&
        cover_ref === null &&
        cover_alt === null
      : cover_ref === COVER_ASSET &&
        cover_rights === "owner_confirmed" &&
        typeof cover_alt === "string" &&
        !!cover_alt;
    const descriptionMatches = omitDescription
      ? description_rights === "omit_requested" &&
        description === null &&
        description_source === null
      : description_rights === "owner_confirmed" &&
        typeof description === "string" &&
        !!description &&
        typeof description_source === "string" &&
        !!description_source;
    if (!coverMatches || !descriptionMatches) block("unapproved_content");
    // No cover price is emitted without explicit verification separate from the
    // supplied intake. A known/missing or numeric disagreement still blocks review.
    if (
      new Set(sourceOffers.map((offer) => offer.fields.cover_price_vnd)).size >
      1
    )
      block("conflicting_cover_price");
    if (
      [
        work?.fields.title_vi,
        work?.fields.original_title,
        edition.fields.edition_label,
      ].some((value) => typeof value === "string" && ambiguousUnit(value))
    )
      block("sale_unit_ambiguous");

    const offers: CatalogPreviewOffer[] = [];
    for (const offer of sourceOffers) {
      const evidence = offerApprovals.get(offer.key);
      const {
        condition,
        seal_status,
        condition_notes,
        selling_price_vnd,
        available_qty,
        availability,
      } = offer.fields;
      const offerFinding = (code: RecordCode) =>
        result.findings.push({
          scope: "offer",
          key: offer.key,
          row: offer.sourceRows[0],
          code,
        });
      if (!evidence) offerFinding("missing_offer_approval");
      else if (
        offer.hasFindings ||
        offer.sourceRows.length !== 1 ||
        (condition !== "new" && condition !== "used") ||
        (seal_status !== "sealed" && seal_status !== "unsealed")
      )
        offerFinding("intake_findings");
      else if (evidence.stockState === "stale") offerFinding("stale_stock");
      else if (
        evidence.priceVnd !== selling_price_vnd ||
        evidence.quantity !== available_qty ||
        evidence.availability !== availability ||
        evidence.availability !==
          (evidence.quantity > 0 ? "in_stock" : "sold_out")
      )
        offerFinding("evidence_mismatch");
      else if (blocked) offerFinding("product_blocked");
      else
        offers.push({
          id: evidence.publicId,
          priceVnd: evidence.priceVnd,
          condition,
          sealStatus: seal_status,
          availability: evidence.availability,
          ...(typeof condition_notes === "string"
            ? { conditionNote: condition_notes }
            : {}),
        });
    }
    if (!blocked && !offers.length) productFinding("no_reviewed_offers");
    const cover: CatalogPreviewProduct["cover"] | undefined = omitCover
      ? { kind: "placeholder" }
      : typeof cover_alt === "string"
        ? { kind: "approved", asset: COVER_ASSET, alt: cover_alt }
        : undefined;
    if (
      blocked ||
      !approval ||
      !work ||
      !offers.length ||
      (!omitDescription && typeof description !== "string") ||
      !cover
    )
      continue;
    const { title_vi, authors, category_key, original_title } = work.fields;
    const {
      language,
      publisher,
      publishing_partner_or_imprint,
      translator,
      edition_label,
      publication_year,
      isbn,
    } = edition.fields;
    if (
      typeof title_vi !== "string" ||
      typeof authors !== "string" ||
      !key(category_key) ||
      typeof language !== "string"
    ) {
      productFinding("intake_findings");
      continue;
    }
    const category = { id: category_key, label: category_key };
    categories.set(category.id, category);
    products.push({
      id: approval.publicId,
      slug: approval.slug,
      title: title_vi,
      // Intake stores display credit, not a contributor list; don't guess names.
      authors: [authors],
      category,
      language,
      ...(typeof original_title === "string"
        ? { originalTitle: original_title }
        : {}),
      ...(typeof publisher === "string" ? { publisher } : {}),
      ...(typeof publishing_partner_or_imprint === "string"
        ? { publishingPartner: publishing_partner_or_imprint }
        : {}),
      ...(typeof translator === "string" ? { translator } : {}),
      ...(typeof edition_label === "string"
        ? { editionLabel: edition_label }
        : {}),
      ...(typeof publication_year === "number"
        ? { publicationYear: publication_year }
        : {}),
      ...(typeof isbn === "string" ? { isbn } : {}),
      ...(!omitDescription && typeof description === "string"
        ? { description }
        : {}),
      cover,
      offers,
      ...summarize(offers, offers.length === sourceOffers.length),
    });
  }
  result.projection = { products, categories: [...categories.values()] };
  result.summary.productCount = products.length;
  result.summary.offerCount = products.reduce(
    (count, product) => count + product.offers.length,
    0,
  );
  result.summary.blockedProducts -= result.summary.productCount;
  result.summary.blockedOffers -= result.summary.offerCount;
  return result;
}
