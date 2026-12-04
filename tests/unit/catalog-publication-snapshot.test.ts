import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { validatePublicationSnapshot } from "../../src/modules/catalog-publication/validate-snapshot";

const now = "2026-12-04T05:05:00.000Z";
const approvedAt = "2026-12-04T05:00:00.000Z";
const earlier = "2026-12-04T04:45:00.000Z";
const deadline = "2026-12-04T05:10:00.000Z";
const encode = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));

function product(suffix = "one") {
  return {
    id: `product-${suffix}`,
    editionId: `edition-${suffix}`,
    slug: `sach-mau-${suffix}`,
    title: "Ánh đèn bên hồ",
    authors: ["Tác giả Mẫu"],
    category: { id: "van-hoc", label: "Văn học" },
    language: "Tiếng Việt",
    cover: { kind: "placeholder" },
    offers: [
      {
        id: `offer-${suffix}`,
        productId: `product-${suffix}`,
        editionId: `edition-${suffix}`,
        unit: "single_book",
        priceVnd: 115000,
        condition: "new",
        sealStatus: "sealed",
        availability: "in_stock",
      },
    ],
  };
}

function bundle() {
  return {
    schemaVersion: 1,
    snapshotId: "proposed-catalog-one",
    products: [product()],
  };
}

function stock(offerId = "offer-one", quantity = 3) {
  return { offerId, quantity, reviewedAt: earlier, validUntil: deadline };
}

function approval(candidate: Uint8Array) {
  return {
    schemaVersion: 1,
    decision: "approve_publication_candidate",
    snapshotId: "proposed-catalog-one",
    snapshotSha256: createHash("sha256").update(candidate).digest("hex"),
    approvedAt,
    validUntil: deadline,
    stock: [stock()],
  };
}

function review(
  candidate = bundle(),
  changes: Partial<ReturnType<typeof approval>> = {},
  evaluatedAt = now,
) {
  const bytes = encode(candidate);
  return validatePublicationSnapshot(
    bytes,
    encode({ ...approval(bytes), ...changes }),
    evaluatedAt,
  );
}

function alteredProduct(changes: Record<string, unknown>) {
  const candidate = bundle();
  candidate.products[0] = { ...candidate.products[0], ...changes };
  return candidate;
}

function alteredOffer(changes: Record<string, unknown>) {
  const candidate = bundle();
  const offers = candidate.products[0].offers;
  offers[0] = { ...offers[0], ...changes };
  return candidate;
}

describe("offline publication candidate validation", () => {
  it("validates exact approved bytes and does not expose private evidence", () => {
    const candidate = bundle();
    const outcome = review(candidate);
    expect(outcome).toEqual({ ok: true, snapshot: candidate });
    const serialized = JSON.stringify(outcome);
    for (const key of [
      "quantity",
      "reviewedAt",
      "approvedAt",
      "validUntil",
      "snapshotSha256",
      "stock",
    ]) {
      expect(serialized).not.toContain(`"${key}":`);
    }
  });

  it("allows multiple separately reconciled offers for one edition, including confirmed zero", () => {
    const candidate = bundle();
    const soldOutOffer = {
      ...candidate.products[0].offers[0],
      id: "offer-sold-out",
      condition: "used",
      conditionNote: "Góc bìa hơi cong.",
      sealStatus: "unsealed",
      availability: "sold_out",
    };
    candidate.products[0].offers.push(soldOutOffer);
    expect(
      review(candidate, { stock: [stock(), stock("offer-sold-out", 0)] }),
    ).toEqual({ ok: true, snapshot: candidate });
  });

  it("permits the closed synthetic cover representation and strictly plain text", () => {
    const candidate = alteredProduct({
      description: "Mô tả minh họa, không phải sách thật.",
      isbn: "9781234567897",
      publicationYear: 2025,
      cover: {
        kind: "approved",
        asset: "synthetic-book-cover",
        alt: "Bìa minh họa",
      },
    });
    expect(review(candidate).ok).toBe(true);
  });

  it("hashes the same owned bytes it parsed, even when the caller supplies shared bytes", () => {
    const candidate = bundle();
    const original = encode(candidate);
    const shared = new Uint8Array(new SharedArrayBuffer(original.byteLength));
    shared.set(original);
    const approved = encode(approval(original));
    const nativeDecode = TextDecoder.prototype.decode;
    const decode = vi
      .spyOn(TextDecoder.prototype, "decode")
      .mockImplementationOnce(function (this: TextDecoder, input, options) {
        const decoded = nativeDecode.call(this, input, options);
        shared[0] = 0;
        return decoded;
      });
    try {
      expect(validatePublicationSnapshot(shared, approved, now)).toEqual({
        ok: true,
        snapshot: candidate,
      });
      expect(shared[0]).toBe(0);
    } finally {
      decode.mockRestore();
    }
  });

  it("does not treat JSON formatting, BOM, or price changes as equivalent approved bytes", () => {
    const candidate = bundle();
    const original = encode(candidate);
    const approved = encode(approval(original));
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...original]);
    for (const unapproved of [
      new TextEncoder().encode(JSON.stringify(candidate, null, 2)),
      bom,
      encode(alteredOffer({ priceVnd: 116000 })),
    ]) {
      expect(validatePublicationSnapshot(unapproved, approved, now)).toEqual({
        ok: false,
        code: "snapshot_digest_mismatch",
      });
    }
  });

  it.each([{ snapshotId: "other-version" }])(
    "rejects a different explicit snapshot identity despite a matching digest",
    (changes) => {
      expect(review(bundle(), changes)).toEqual({
        ok: false,
        code: "snapshot_identity_mismatch",
      });
    },
  );

  it.each([
    { decision: "reviewed" },
    { snapshotSha256: "" },
    { snapshotSha256: "F".repeat(64) },
    { approvedAt: "2026-12-04T05:00:00Z" },
    { validUntil: "2026-02-30T05:00:00.000Z" },
    { stock: [] },
    { stock: [stock("offer-one", -1)] },
    { stock: [stock("offer-one", Number.MAX_SAFE_INTEGER + 1)] },
    { stock: [{ ...stock(), actor: "private" }] },
  ])("rejects invalid or extra approval fields: %o", (changes) => {
    expect(review(bundle(), changes)).toEqual({
      ok: false,
      code: "invalid_approval",
    });
  });

  it("requires an injected instant and rejects invalid calendar dates", () => {
    for (const time of [
      "",
      "2026-12-04T05:05:00+00:00",
      "2026-02-30T05:05:00.000Z",
      "0000-12-04T05:05:00.000Z",
    ]) {
      expect(review(bundle(), {}, time)).toEqual({
        ok: false,
        code: "invalid_evaluation_time",
      });
    }
  });

  it("rejects an approval that was not yet effective or does not expire after approval", () => {
    expect(review(bundle(), {}, earlier)).toEqual({
      ok: false,
      code: "invalid_review_chronology",
    });
    expect(review(bundle(), { validUntil: approvedAt })).toEqual({
      ok: false,
      code: "invalid_review_chronology",
    });
  });

  it("refuses the exact overall expiration boundary even while stock remains fresh", () => {
    expect(review(bundle(), { validUntil: now })).toEqual({
      ok: false,
      code: "snapshot_approval_expired",
    });
  });

  it("refuses the exact per-offer freshness boundary even with a current approval", () => {
    expect(
      review(bundle(), { stock: [{ ...stock(), validUntil: now }] }),
    ).toEqual({ ok: false, code: "stock_evidence_stale" });
  });

  it.each([{ reviewedAt: now }, { validUntil: approvedAt }])(
    "rejects invalid stock chronology: %o",
    (change) => {
      expect(review(bundle(), { stock: [{ ...stock(), ...change }] })).toEqual({
        ok: false,
        code: "invalid_review_chronology",
      });
    },
  );

  it.each([
    [stock("offer-one", 0)],
    [stock("offer-unknown")],
    [stock(), stock()],
    [stock(), stock("offer-unknown")],
  ])(
    "rejects mismatched, duplicate, or surplus stock evidence",
    (...reviews) => {
      expect(review(bundle(), { stock: reviews })).toEqual({
        ok: false,
        code: "stock_evidence_mismatch",
      });
    },
  );

  it("does not publish a subset when one offer lacks stock evidence", () => {
    const candidate = bundle();
    candidate.products[0].offers.push({
      ...candidate.products[0].offers[0],
      id: "offer-other",
    });
    expect(review(candidate)).toEqual({
      ok: false,
      code: "stock_evidence_mismatch",
    });
  });

  it.each([
    { availability: "unconfirmed" },
    { unit: "set" },
    { priceVnd: 0 },
    { priceVnd: -1 },
    { priceVnd: Number.MAX_SAFE_INTEGER + 1 },
    { condition: "unknown" },
    { sealStatus: "unknown" },
    { condition: "used" },
    { quantity: 3 },
    { approvedAt },
    { supplier: "private" },
    { conditionNote: "<script>ignored</script>" },
  ])("rejects invalid or extra offer fields: %o", (changes) => {
    expect(review(alteredOffer(changes))).toEqual({
      ok: false,
      code: "invalid_candidate",
    });
  });

  it.each([{ productId: "wrong-product" }, { editionId: "wrong-edition" }])(
    "rejects mismatched ownership: %o",
    (changes) => {
      expect(review(alteredOffer(changes))).toEqual({
        ok: false,
        code: "offer_linkage_mismatch",
      });
    },
  );

  it.each([
    { slug: "../path" },
    { title: "https://example.invalid" },
    { title: "Ảnh\u202edo" },
    { authors: [] },
    { authors: ["Tên", "Tên"] },
    { description: "<img src=x>" },
    { description: "Dữ liệu file://private" },
    { description: "" },
    { cover: { kind: "placeholder", alt: "extra" } },
    {
      cover: {
        kind: "approved",
        asset: "https://example.invalid/x",
        alt: "Ảnh",
      },
    },
    { isbn: "9781234567898" },
    { publicationYear: 10000 },
    { category: { id: "van-hoc", label: "Văn học", notes: "private" } },
    { intakeSha256: "private" },
    { rightsSource: "private" },
  ])("rejects invalid, unsafe, or extra product fields: %o", (changes) => {
    expect(review(alteredProduct(changes))).toEqual({
      ok: false,
      code: "invalid_candidate",
    });
  });

  it.each([
    { title: "Những ngày mưa - 3 cuốn" },
    { originalTitle: "Box set" },
    { editionLabel: "Tập 1–3" },
  ])(
    "retains conservative ambiguity blocks despite a single-book attestation: %o",
    (changes) => {
      expect(review(alteredProduct(changes))).toEqual({
        ok: false,
        code: "ambiguous_sale_unit",
      });
    },
  );

  it.each([
    { id: "product-one" },
    { editionId: "edition-one" },
    { slug: "sach-mau-one" },
  ])("rejects duplicate product, edition or slug identity: %o", (changes) => {
    const candidate = bundle();
    candidate.products.push({ ...product("two"), ...changes });
    expect(review(candidate)).toEqual({
      ok: false,
      code: "duplicate_identity",
    });
  });

  it("does not allow a public offer ID to collide with another identity or repeat", () => {
    for (const id of ["edition-one", "product-one", "proposed-catalog-one"]) {
      expect(review(alteredOffer({ id }))).toEqual({
        ok: false,
        code: "duplicate_identity",
      });
    }
    const candidate = bundle();
    candidate.products[0].offers.push({ ...candidate.products[0].offers[0] });
    expect(review(candidate)).toEqual({
      ok: false,
      code: "duplicate_identity",
    });
  });

  it("rejects category label drift across editions using the same category identity", () => {
    const candidate = bundle();
    candidate.products.push({
      ...product("two"),
      category: { id: "van-hoc", label: "Nhãn khác" },
    });
    expect(review(candidate)).toEqual({
      ok: false,
      code: "inconsistent_category",
    });
  });

  it("does not treat the private review envelope or an empty version as a public candidate", () => {
    const candidate = bundle();
    for (const invalid of [
      { ...candidate, reconciliation: {} },
      { ...candidate, products: [] },
      { ...candidate, schemaVersion: 2 },
    ]) {
      expect(review(invalid)).toEqual({ ok: false, code: "invalid_candidate" });
    }
  });

  it("rejects malformed UTF-8, oversized bytes, and deeply nested JSON", () => {
    const candidate = encode(bundle());
    const approved = encode(approval(candidate));
    const invalid = [
      Uint8Array.of(0xff),
      new Uint8Array(1024 * 1024 + 1),
      new TextEncoder().encode("[".repeat(40) + "1" + "]".repeat(40)),
    ];
    for (const bytes of invalid) {
      expect(validatePublicationSnapshot(bytes, approved, now)).toEqual({
        ok: false,
        code: "invalid_candidate_bytes",
      });
      expect(validatePublicationSnapshot(candidate, bytes, now)).toEqual({
        ok: false,
        code: "invalid_approval_bytes",
      });
    }
  });

  it("rejects duplicate decoded JSON object keys at every trust boundary", () => {
    const valid = JSON.stringify(bundle());
    const candidate = new TextEncoder().encode(valid);
    const dup = new TextEncoder().encode(
      valid.replace(
        '"priceVnd":115000',
        '"priceVnd":99000,"\\u0070riceVnd":115000',
      ),
    );
    const approvalDup = new TextEncoder().encode(
      JSON.stringify(approval(candidate)).replace(
        '"quantity":3',
        '"quantity":1,"\\u0071uantity":3',
      ),
    );
    expect(
      validatePublicationSnapshot(dup, encode(approval(dup)), now),
    ).toEqual({ ok: false, code: "invalid_candidate_bytes" });
    expect(validatePublicationSnapshot(candidate, approvalDup, now)).toEqual({
      ok: false,
      code: "invalid_approval_bytes",
    });
  });

  it.each(["115000.000000000001", "115e3", "-0"])(
    "rejects non-lexical integer spelling %s even when digest matches",
    (number) => {
      const candidate = new TextEncoder().encode(
        JSON.stringify(bundle()).replace(
          '"priceVnd":115000',
          `"priceVnd":${number}`,
        ),
      );
      expect(
        validatePublicationSnapshot(
          candidate,
          encode(approval(candidate)),
          now,
        ),
      ).toEqual({ ok: false, code: "invalid_candidate_bytes" });
    },
  );
});
