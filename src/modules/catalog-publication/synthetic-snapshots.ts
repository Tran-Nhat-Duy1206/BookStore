import { createHash } from "node:crypto";
import { reviewCatalogSnapshot } from "../catalog-intake/snapshot-review";
import { CSV_HEADERS } from "../catalog-intake/validate";
import {
  validatePublicationSnapshot,
  type PublicationCandidateSnapshot,
} from "./validate-snapshot";

export const SYNTHETIC_FIXTURE_IDS = ["a", "b"] as const;
export type SyntheticFixtureId = (typeof SYNTHETIC_FIXTURE_IDS)[number];
export const SYNTHETIC_EVALUATED_AT = "2026-12-04T09:00:00.000Z";
const REVIEWED_AT = "2026-12-04T08:00:00.000Z";
const DEFAULT_WINDOW_SECONDS = 900;
const MAX_WINDOW_SECONDS = 3600;

function utc(value: unknown): number | undefined {
  if (
    typeof value !== "string" ||
    !/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)
  )
    return;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value
    ? time
    : undefined;
}

function deadline(
  approvedAt: string,
  windowSeconds: number,
): string | undefined {
  const start = utc(approvedAt);
  if (
    start === undefined ||
    start < Date.parse(REVIEWED_AT) ||
    !Number.isInteger(windowSeconds) ||
    windowSeconds < 1 ||
    windowSeconds > MAX_WINDOW_SECONDS
  )
    return;
  const expiration = new Date(start + windowSeconds * 1000).toISOString();
  if (utc(expiration) !== undefined) return expiration;
}

const seeds = {
  a: {
    title: "Ấn bản tổng hợp A",
    price: 120000,
    quantity: 2,
    availability: "in_stock",
    seal: "sealed",
  },
  b: {
    title: "Ấn bản tổng hợp B",
    price: 145000,
    quantity: 0,
    availability: "sold_out",
    seal: "unsealed",
  },
} as const;

export function isSyntheticFixtureId(
  value: string,
): value is SyntheticFixtureId {
  return value === "a" || value === "b";
}

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function json(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function keys(id: SyntheticFixtureId) {
  return {
    snapshot: `synthetic-rehearsal-${id}`,
    work: `work-rehearsal-${id}`,
    edition: `edition-rehearsal-${id}`,
    product: `product-rehearsal-${id}`,
    offer: `offer-rehearsal-${id}`,
    slug: `an-ban-tong-hop-${id}`,
  };
}

type SyntheticIntake = Readonly<{
  intakeBytes: Buffer;
  intakeApprovalBytes: Buffer;
}>;

type SyntheticPublication = Readonly<{
  candidateBytes: Buffer;
  publicationApprovalBytes: Buffer;
}>;

/** Fixed exercise inputs only; these decisions do not attest to real ownership. */
export function createSyntheticIntake(id: SyntheticFixtureId): SyntheticIntake {
  const seed = seeds[id];
  const k = keys(id);
  const fields: Partial<Record<(typeof CSV_HEADERS)[number], string>> = {
    work_key: k.work,
    title_vi: seed.title,
    authors: "Tác giả Tổng hợp",
    category_key: "mau-doc-lap",
    edition_key: k.edition,
    language: "Tiếng Việt",
    edition_label: "Ấn bản mô phỏng",
    cover_rights: "omit_requested",
    description_rights: "omit_requested",
    offer_key: k.offer,
    condition: "new",
    seal_status: seed.seal,
    selling_price_vnd: String(seed.price),
    available_qty: String(seed.quantity),
    availability: seed.availability,
  };
  const intakeBytes = Buffer.from(
    `${CSV_HEADERS.join(",")},publication_status\n${CSV_HEADERS.map((field) => fields[field] ?? "").join(",")},draft\n`,
    "utf8",
  );
  const intakeApprovalBytes = json({
    schemaVersion: 2,
    intakeSha256: sha256(intakeBytes),
    products: [
      {
        editionKey: k.edition,
        publicId: k.product,
        slug: k.slug,
        decision: "approve",
        editionConfirmed: true,
        coverDecision: "omit",
        descriptionDecision: "omit",
      },
    ],
    offers: [
      {
        offerKey: k.offer,
        publicId: k.offer,
        decision: "approve",
        unit: "single_book",
        reviewedAt: REVIEWED_AT,
        priceVnd: seed.price,
        quantity: seed.quantity,
        availability: seed.availability,
        stockState: "confirmed_at_review",
      },
    ],
  });
  return { intakeBytes, intakeApprovalBytes };
}

/** This transformation accepts only the exact fixed pair, not arbitrary
 * review exports or a merely well-formed catalog. */
export function prepareSyntheticPublication(
  id: SyntheticFixtureId,
  intakeBytes: Uint8Array,
  intakeApprovalBytes: Uint8Array,
  approvedAt = SYNTHETIC_EVALUATED_AT,
  windowSeconds = DEFAULT_WINDOW_SECONDS,
): SyntheticPublication | undefined {
  const validUntil = deadline(approvedAt, windowSeconds);
  if (!validUntil) return;
  const known = createSyntheticIntake(id);
  if (
    !known.intakeBytes.equals(intakeBytes) ||
    !known.intakeApprovalBytes.equals(intakeApprovalBytes)
  )
    return;

  // Review the owned canonical bytes that matched the supplied inputs.
  const reviewed = reviewCatalogSnapshot(
    known.intakeBytes,
    known.intakeApprovalBytes,
    {
      contentPolicy: "metadata-only-v2",
    },
  );
  const k = keys(id);
  const product = reviewed.projection.products[0];
  const evidence = reviewed.reconciliation.products[0];
  const offer = product?.offers[0];
  const stock = reviewed.reconciliation.offers[0];
  const seed = seeds[id];
  if (
    reviewed.status !== "reviewed" ||
    reviewed.intake.findings.length ||
    reviewed.findings.length ||
    reviewed.summary.productCount !== 1 ||
    reviewed.summary.offerCount !== 1 ||
    reviewed.summary.blockedProducts !== 0 ||
    reviewed.summary.blockedOffers !== 0 ||
    product?.id !== k.product ||
    product.slug !== k.slug ||
    evidence?.editionKey !== k.edition ||
    evidence.publicId !== k.product ||
    evidence.coverDecision !== "omit" ||
    evidence.descriptionDecision !== "omit" ||
    product.cover.kind !== "placeholder" ||
    product.description !== undefined ||
    offer?.id !== k.offer ||
    offer.priceVnd !== seed.price ||
    offer.availability !== seed.availability ||
    stock?.offerKey !== k.offer ||
    stock.publicId !== k.offer ||
    stock.unit !== "single_book" ||
    stock.stockState !== "confirmed_at_review" ||
    stock.reviewedAt !== REVIEWED_AT ||
    stock.quantity !== seed.quantity
  )
    return;

  const candidate: PublicationCandidateSnapshot = {
    schemaVersion: 1,
    snapshotId: k.snapshot,
    products: [
      {
        id: product.id,
        editionId: evidence.editionKey,
        slug: product.slug,
        title: product.title,
        authors: product.authors,
        category: { id: product.category.id, label: product.category.label },
        language: product.language,
        ...(product.editionLabel ? { editionLabel: product.editionLabel } : {}),
        cover: { kind: "placeholder" },
        offers: [
          {
            id: offer.id,
            productId: product.id,
            editionId: evidence.editionKey,
            unit: stock.unit,
            priceVnd: offer.priceVnd,
            condition: offer.condition,
            sealStatus: offer.sealStatus,
            availability: offer.availability,
          },
        ],
      },
    ],
  };
  const candidateBytes = json(candidate);
  // Separate deterministic exercise decision, restricted by the fixed pair
  // above. It is not authenticated and cannot authorize a real snapshot.
  const publicationApprovalBytes = json({
    schemaVersion: 1,
    decision: "approve_publication_candidate",
    snapshotId: candidate.snapshotId,
    snapshotSha256: sha256(candidateBytes),
    approvedAt,
    validUntil,
    stock: [
      {
        offerId: offer.id,
        quantity: stock.quantity,
        reviewedAt: approvedAt,
        validUntil,
      },
    ],
  });
  if (
    !validatePublicationSnapshot(
      candidateBytes,
      publicationApprovalBytes,
      approvedAt,
    ).ok
  )
    return;
  return { candidateBytes, publicationApprovalBytes };
}

export function createSyntheticFixture(
  id: SyntheticFixtureId,
  approvedAt = SYNTHETIC_EVALUATED_AT,
  windowSeconds = DEFAULT_WINDOW_SECONDS,
): SyntheticIntake & SyntheticPublication {
  const intake = createSyntheticIntake(id);
  const publication = prepareSyntheticPublication(
    id,
    intake.intakeBytes,
    intake.intakeApprovalBytes,
    approvedAt,
    windowSeconds,
  );
  if (!publication)
    throw new Error("Fixed synthetic fixture failed contract validation.");
  return { ...intake, ...publication };
}

/** Revalidate separately at activation/read time; this proves the static allowlist only. */
export function isExactSyntheticPublication(
  candidateBytes: Uint8Array,
  approvalBytes: Uint8Array,
): boolean {
  // These fixed objects are tiny. The untrusted dates are used only after the
  // canonical bounds check; exact byte equality then rejects all other fields,
  // duplicate keys, reordered/unknown fields, and mismatched stock witnesses.
  if (approvalBytes.byteLength === 0 || approvalBytes.byteLength > 4096)
    return false;
  let approvedAt: unknown;
  let validUntil: unknown;
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(approvalBytes),
    );
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("approvedAt" in parsed) ||
      !("validUntil" in parsed)
    )
      return false;
    ({ approvedAt, validUntil } = parsed);
  } catch {
    return false;
  }
  const start = utc(approvedAt);
  const end = utc(validUntil);
  if (
    typeof approvedAt !== "string" ||
    start === undefined ||
    end === undefined
  )
    return false;
  const seconds = (end - start) / 1000;
  if (deadline(approvedAt, seconds) !== validUntil) return false;
  return SYNTHETIC_FIXTURE_IDS.some((id) => {
    const fixed = createSyntheticFixture(id, approvedAt, seconds);
    return (
      fixed.candidateBytes.equals(candidateBytes) &&
      fixed.publicationApprovalBytes.equals(approvalBytes)
    );
  });
}
