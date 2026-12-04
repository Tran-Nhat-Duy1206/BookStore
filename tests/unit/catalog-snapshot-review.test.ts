import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CSV_HEADERS } from "../../src/modules/catalog-intake/validate";
import {
  MAX_APPROVAL_BYTES,
  reviewCatalogSnapshot,
} from "../../src/modules/catalog-intake/snapshot-review";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const tempParent = realpathSync(tmpdir());
const ownedDirectories = new Map<string, { dev: number; ino: number }>();
const reviewedAt = "2026-01-20T08:00:00Z";
const draft: Record<string, string> = {
  work_key: "test-fiction-work",
  title_vi: "Đồi giấy mô phỏng",
  original_title: "An Imaginary Test Book",
  authors: "An Giấy Mẫu",
  category_key: "van-hoc",
  edition_key: "test-edition-a",
  language: "Tiếng Việt",
  publisher: "Nhà xuất bản Kiểm Thử Mẫu",
  publishing_partner_or_imprint: "Ấn hiệu Mẫu",
  translator: "Sương Giấy Mẫu",
  edition_label: "Ấn bản thử nghiệm 1",
  publication_year: "2025",
  description: "Một mô tả kiểm thử chỉ dùng văn bản thuần.",
  description_source: "private-description-source-marker",
  description_rights: "owner_confirmed",
  cover_ref: "synthetic-book-cover",
  cover_alt: "Bìa mô phỏng hình cuốn sách",
  cover_rights: "owner_confirmed",
  offer_key: "test-offer-a",
  condition: "new",
  seal_status: "sealed",
  selling_price_vnd: "81000",
  available_qty: "3",
  availability: "in_stock",
  cover_price_vnd: "130000",
  publication_status: "draft",
};

function csv(...overrides: Record<string, string>[]) {
  const fields = [...CSV_HEADERS, "publication_status"];
  const rows = overrides.map((override) => {
    const row = { ...draft, ...override };
    return fields
      .map((field) => `"${(row[field] ?? "").replaceAll('"', '""')}"`)
      .join(",");
  });
  return Buffer.from([fields.join(","), ...rows, ""].join("\r\n"), "utf8");
}

function product(overrides: Record<string, unknown> = {}) {
  return {
    editionKey: "test-edition-a",
    publicId: "snapshot-test-product-a",
    slug: "doi-giay-test-a",
    decision: "approve",
    editionConfirmed: true,
    descriptionDecision: "approve",
    coverDecision: "approve",
    ...overrides,
  };
}

function offer(overrides: Record<string, unknown> = {}) {
  return {
    offerKey: "test-offer-a",
    publicId: "snapshot-test-offer-a",
    decision: "approve",
    unit: "single_book",
    reviewedAt,
    priceVnd: 81000,
    quantity: 3,
    availability: "in_stock",
    stockState: "confirmed_at_review",
    ...overrides,
  };
}

function approvals(input: Uint8Array, overrides: Record<string, unknown> = {}) {
  return Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      intakeSha256: createHash("sha256").update(input).digest("hex"),
      products: [product()],
      offers: [offer()],
      ...overrides,
    }),
    "utf8",
  );
}

function review(input = csv({}), overrides: Record<string, unknown> = {}) {
  return reviewCatalogSnapshot(input, approvals(input, overrides));
}

describe("digest-bound v2 metadata-only review", () => {
  const options = { contentPolicy: "metadata-only-v2" } as const;
  const omitCover = {
    cover_rights: "omit_requested",
    cover_ref: "",
    cover_alt: "",
  };
  const omitDescription = {
    description_rights: "omit_requested",
    description: "",
    description_source: "",
  };

  it.each([
    { cover: true, description: true },
    { cover: true, description: false },
    { cover: false, description: true },
  ])(
    "applies independent approved omissions: cover=$cover description=$description",
    ({ cover, description }) => {
      const input = csv({
        ...(cover ? omitCover : {}),
        ...(description ? omitDescription : {}),
      });
      const coverDecision = cover ? "omit" : "approve";
      const descriptionDecision = description ? "omit" : "approve";
      const evidence = approvals(input, {
        schemaVersion: 2,
        products: [product({ coverDecision, descriptionDecision })],
      });
      const result = reviewCatalogSnapshot(input, evidence, options);
      expect(result.status).toBe("reviewed");
      expect(result.findings).toEqual([]);
      expect(result.intake.findings).toEqual([]);
      expect(result.projection.products).toHaveLength(1);
      const projected = result.projection.products[0];
      expect(projected.cover).toEqual(
        cover
          ? { kind: "placeholder" }
          : {
              kind: "approved",
              asset: "synthetic-book-cover",
              alt: draft.cover_alt,
            },
      );
      expect(Object.hasOwn(projected, "description")).toBe(!description);
      expect(projected.description).toBe(
        description ? undefined : draft.description,
      );
      expect(projected.offers).toHaveLength(1);
      expect(JSON.stringify(result.projection)).not.toContain("omit_requested");
      expect(JSON.stringify(result.projection)).not.toContain(
        "private-description-source-marker",
      );
      expect(result.reconciliation.products).toEqual([
        expect.objectContaining({ coverDecision, descriptionDecision }),
      ]);
    },
  );

  it("neither opts in using the manifest alone nor falls back to v1", () => {
    const input = csv({ ...omitCover, ...omitDescription });
    const v2 = approvals(input, {
      schemaVersion: 2,
      products: [
        product({ coverDecision: "omit", descriptionDecision: "omit" }),
      ],
    });
    for (const result of [
      reviewCatalogSnapshot(input, v2),
      reviewCatalogSnapshot(input, approvals(input), options),
    ]) {
      expect(result.status).toBe("invalid_input");
      expect(result.findings).toContainEqual({
        scope: "input",
        code: "invalid_approval_schema",
      });
      expect(result.projection.products).toEqual([]);
    }
  });

  it.each([
    { row: omitCover, decision: {} },
    { row: omitDescription, decision: {} },
    { row: {}, decision: { coverDecision: "omit" } },
    { row: {}, decision: { descriptionDecision: "omit" } },
    {
      row: { ...omitCover, cover_rights: "unknown" },
      decision: { coverDecision: "omit" },
    },
    {
      row: { ...omitDescription, description_rights: "unknown" },
      decision: { descriptionDecision: "omit" },
    },
  ])("blocks disconnected request and approval %#", ({ row, decision }) => {
    const input = csv(row);
    const evidence = approvals(input, {
      schemaVersion: 2,
      products: [product(decision)],
    });
    const result = reviewCatalogSnapshot(input, evidence, options);
    expect(result.findings).toContainEqual(
      expect.objectContaining({ code: "unapproved_content", scope: "product" }),
    );
    expect(result.projection.products).toEqual([]);
  });

  it("does not bind a v2 decision to concurrently mutable shared bytes", () => {
    const share = (bytes: Uint8Array) => {
      const view = new Uint8Array(new SharedArrayBuffer(bytes.byteLength));
      view.set(bytes);
      return view;
    };
    const input = csv({ ...omitCover, ...omitDescription });
    const evidence = approvals(input, {
      schemaVersion: 2,
      products: [
        product({ coverDecision: "omit", descriptionDecision: "omit" }),
      ],
    });
    const sharedInput = reviewCatalogSnapshot(share(input), evidence, options);
    expect(sharedInput.reconciliation.intakeSha256).toBeNull();
    expect(sharedInput.intake.findings).toContainEqual(
      expect.objectContaining({ code: "unsupported_input_buffer" }),
    );
    expect(sharedInput.projection.products).toEqual([]);
    const sharedApproval = reviewCatalogSnapshot(
      input,
      share(evidence),
      options,
    );
    expect(sharedApproval.findings).toContainEqual({
      scope: "input",
      code: "unsupported_approval_buffer",
    });
    expect(sharedApproval.projection.products).toEqual([]);
  });

  it("rejects an accessor-based policy option without invoking it", () => {
    let reads = 0;
    const deceptive = {
      get contentPolicy() {
        reads++;
        return options.contentPolicy;
      },
    };
    const input = csv({});
    const result = reviewCatalogSnapshot(
      input,
      approvals(input, { schemaVersion: 2 }),
      deceptive,
    );
    expect(result.projection.products).toEqual([]);
    expect(result.status).toBe("invalid_input");
    expect(reads).toBe(0);
  });

  it("binds omissions and all other fields to the exact CSV digest", () => {
    const input = csv({ ...omitCover, ...omitDescription });
    const evidence = approvals(input, {
      schemaVersion: 2,
      products: [
        product({ coverDecision: "omit", descriptionDecision: "omit" }),
      ],
    });
    const changed = csv({
      ...omitCover,
      ...omitDescription,
      available_qty: "2",
    });
    const result = reviewCatalogSnapshot(changed, evidence, options);
    expect(result.findings).toContainEqual({
      scope: "input",
      code: "intake_digest_mismatch",
    });
    expect(result.projection.products).toEqual([]);
  });

  it.each([
    { ...omitCover, cover_alt: "Contradictory cover text", ...omitDescription },
    {
      ...omitCover,
      ...omitDescription,
      description_source: "Contradictory source",
    },
    { ...omitCover, ...omitDescription, condition: "unknown" },
    { ...omitCover, ...omitDescription, title_vi: "Bộ 2 Sách Mẫu" },
  ])("does not bypass contradictory or unrelated gates %#", (row) => {
    const input = csv(row);
    const evidence = approvals(input, {
      schemaVersion: 2,
      products: [
        product({ coverDecision: "omit", descriptionDecision: "omit" }),
      ],
    });
    const result = reviewCatalogSnapshot(input, evidence, options);
    expect(result.findings.length).toBeGreaterThan(0);
    expect(result.projection.products).toEqual([]);
  });
});

function setup(input = csv({}), evidence = approvals(input)) {
  const directory = mkdtempSync(join(tempParent, "bookstore-catalog-review-"));
  const { dev, ino } = lstatSync(directory);
  ownedDirectories.set(directory, { dev, ino });
  const files = {
    directory,
    input: join(directory, "approved synthetic input.csv"),
    approvals: join(directory, "synthetic approvals.json"),
    output: join(directory, "private review.json"),
  };
  writeFileSync(files.input, input, { flag: "wx" });
  writeFileSync(files.approvals, evidence, { flag: "wx" });
  return files;
}

afterEach(() => {
  for (const [directory, identity] of ownedDirectories) {
    const current = lstatSync(directory);
    if (
      dirname(directory) !== tempParent ||
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      current.dev !== identity.dev ||
      current.ino !== identity.ino
    ) {
      throw new Error("Refusing to remove an unrelated test directory.");
    }
    rmSync(directory, { recursive: true, force: true });
    ownedDirectories.delete(directory);
  }
});

function runCli(...args: string[]) {
  const child = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/review-catalog-snapshot.ts", ...args],
    {
      cwd: repo,
      encoding: "utf8",
      timeout: 8_000,
      maxBuffer: 128_000,
      env: {
        ...process.env,
        DATA_SOURCE: "database",
        DATABASE_URL: "intentionally-not-a-database-url",
        TEST_DATABASE_URL: "intentionally-not-a-database-url",
      },
    },
  );
  expect(child.error).toBeUndefined();
  expect(child.signal).toBeNull();
  return child;
}

function runFiles(files: ReturnType<typeof setup>, output = true) {
  return runCli(
    "--input",
    files.input,
    "--approvals",
    files.approvals,
    ...(output ? ["--output", files.output] : []),
  );
}

function outputOf(files: ReturnType<typeof setup>) {
  return JSON.parse(readFileSync(files.output, "utf8"));
}

const secondRow = {
  offer_key: "test-offer-b",
  condition: "used",
  seal_status: "unsealed",
  selling_price_vnd: "63000",
  available_qty: "1",
  condition_notes: "Mẹ́p bìa hơi cong trong dữ liệu kiểm thử.",
};
const secondOffer = offer({
  offerKey: "test-offer-b",
  publicId: "snapshot-test-offer-b",
  priceVnd: 63000,
  quantity: 1,
});

function expectBlocked(result: ReturnType<typeof review>, code: string) {
  expect(result.findings).toContainEqual(expect.objectContaining({ code }));
  expect(result.projection.products).toEqual([]);
}

describe("offline catalog snapshot review", () => {
  it("builds deterministic review-only products from explicitly approved editions and offers", () => {
    const input = csv({}, secondRow);
    const evidence = { offers: [offer(), secondOffer] };
    const result = review(input, evidence);
    expect(result).toEqual(review(input, evidence));
    expect(result.designation).toBe("REVIEW ONLY — NOT PUBLISHED");
    expect(result.status).toBe("reviewed");
    expect(result.findings).toEqual([]);
    expect(result.summary).toMatchObject({
      intakeRows: 2,
      productCount: 1,
      offerCount: 2,
      blockedProducts: 0,
      blockedOffers: 0,
    });
    expect(result.projection.products).toEqual([
      expect.objectContaining({
        id: "snapshot-test-product-a",
        slug: "doi-giay-test-a",
        title: "Đồi giấy mô phỏng",
        authors: ["An Giấy Mẫu"],
        description: draft.description,
        cover: {
          kind: "approved",
          asset: "synthetic-book-cover",
          alt: draft.cover_alt,
        },
        priceSummary: { kind: "range", minVnd: 63000, maxVnd: 81000 },
        offers: expect.arrayContaining([
          expect.objectContaining({
            id: "snapshot-test-offer-a",
            priceVnd: 81000,
            condition: "new",
            sealStatus: "sealed",
          }),
          expect.objectContaining({
            id: "snapshot-test-offer-b",
            priceVnd: 63000,
            condition: "used",
            sealStatus: "unsealed",
          }),
        ]),
      }),
    ]);
    const exposed = JSON.stringify(result.projection);
    for (const value of [
      "test-fiction-work",
      "test-edition-a",
      "private-description-source-marker",
      "reviewedAt",
      "quantity",
      "intakeSha256",
      "coverPriceVnd",
      "stockState",
      "editionConfirmed",
      "offerKey",
      "descriptionDecision",
      reviewedAt,
    ]) {
      expect(exposed).not.toContain(value);
    }
    expect(result.reconciliation.intakeSha256).toBe(
      createHash("sha256").update(input).digest("hex"),
    );
  });

  it("keeps two confirmed editions of a work as separate products", () => {
    const result = review(
      csv(
        {},
        {
          ...secondRow,
          edition_key: "test-edition-b",
          edition_label: "Ấn bản thử nghiệm khác",
          publication_year: "2026",
        },
      ),
      {
        products: [
          product(),
          product({
            editionKey: "test-edition-b",
            publicId: "snapshot-test-product-b",
            slug: "doi-giay-test-b",
          }),
        ],
        offers: [offer(), secondOffer],
      },
    );
    expect(result.findings).toEqual([]);
    expect(
      result.projection.products.map(({ id, offers }) => [
        id,
        offers.map((item) => item.id),
      ]),
    ).toEqual([
      ["snapshot-test-product-a", ["snapshot-test-offer-a"]],
      ["snapshot-test-product-b", ["snapshot-test-offer-b"]],
    ]);
  });

  it("does not inherit offer approval from an approved product", () => {
    const result = review(csv({}, secondRow));
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        code: "missing_offer_approval",
        scope: "offer",
        key: "test-offer-b",
      }),
    );
    expect(result.projection.products[0]?.offers.map(({ id }) => id)).toEqual([
      "snapshot-test-offer-a",
    ]);
    expect(result.projection.products[0]?.priceSummary).toEqual({
      kind: "single",
      priceVnd: 81000,
    });
    expect(result.summary.blockedOffers).toBe(1);
  });

  it("does not inherit product approval from an approved offer", () => {
    expectBlocked(
      review(csv({}), { products: [] }),
      "missing_product_approval",
    );
  });

  it("does not advertise a sold-out offer's lower price", () => {
    const result = review(
      csv({}, { ...secondRow, available_qty: "0", availability: "sold_out" }),
      {
        offers: [
          offer(),
          { ...secondOffer, quantity: 0, availability: "sold_out" },
        ],
      },
    );
    expect(result.findings).toEqual([]);
    expect(result.projection.products[0]?.offers).toContainEqual(
      expect.objectContaining({
        id: "snapshot-test-offer-b",
        availability: "sold_out",
      }),
    );
    expect(result.projection.products[0]?.priceSummary).toEqual({
      kind: "single",
      priceVnd: 81000,
    });
  });

  it("projects confirmed sold-out without an eligible price", () => {
    const result = review(
      csv({ available_qty: "0", availability: "sold_out" }),
      {
        offers: [offer({ quantity: 0, availability: "sold_out" })],
      },
    );
    expect(result.findings).toEqual([]);
    expect(result.projection.products[0]).toMatchObject({
      availability: "sold_out",
      priceSummary: { kind: "none" },
    });
  });

  it.each([
    ["price change", { priceVnd: 83000 }],
    ["unreconciled quantity", { quantity: 2 }],
    [
      "sold label cannot confirm availability",
      { quantity: 0, availability: "sold_out" },
    ],
  ])("blocks an offer when approval has a %s", (_, patch) => {
    expectBlocked(
      review(csv({}), { offers: [offer(patch)] }),
      "evidence_mismatch",
    );
  });

  it("blocks stale stock even when price, quantity, and availability match", () => {
    expectBlocked(
      review(csv({}), { offers: [offer({ stockState: "stale" })] }),
      "stale_stock",
    );
  });

  it.each([
    ["unconfirmed stock", { available_qty: "", availability: "unconfirmed" }],
    ["false sold-out state", { available_qty: "2", availability: "sold_out" }],
    ["unknown physical condition", { condition: "unknown" }],
    ["unknown seal", { seal_status: "unknown" }],
    ["negative price", { selling_price_vnd: "-81000" }],
    ["unsafe price", { selling_price_vnd: "9007199254740992" }],
    ["missing author", { authors: "" }],
    ["published intake row", { publication_status: "published" }],
    ["unresolved description rights", { description_rights: "pending" }],
    ["unresolved cover rights", { cover_rights: "unknown" }],
  ])("cannot approve away %s in the intake", (_, patch) => {
    const result = review(csv(patch));
    expect(result.intake.findings.length).toBeGreaterThan(0);
    expect(result.projection.products).toEqual([]);
  });

  it("does not project an offer for an ambiguous or unsupported sale unit", () => {
    const result = review(csv({}), { offers: [offer({ unit: "bundle" })] });
    expect(result.findings.length).toBeGreaterThan(0);
    expect(result.projection.products).toEqual([]);
  });

  it.each(["coverDecision", "descriptionDecision"])(
    "requires separate %s evidence before projecting approved content",
    (field) => {
      const result = review(csv({}), {
        products: [product({ [field]: "reject" })],
      });
      expect(result.findings.length).toBeGreaterThan(0);
      expect(result.projection.products).toEqual([]);
    },
  );

  it("holds a remote cover reference even if marked approved", () => {
    const mark = "https://example.invalid/private-cover-reference.png";
    const result = review(csv({ cover_ref: mark }));
    expect(result.projection.products).toEqual([]);
    expect(JSON.stringify(result.projection)).not.toContain(mark);
  });

  it("does not bind approvals to re-encoded CSV with identical rows", () => {
    const input = csv({});
    const reencoded = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), input]);
    const result = reviewCatalogSnapshot(reencoded, approvals(input));
    expect(result.status).toBe("invalid_input");
    expectBlocked(result, "intake_digest_mismatch");
  });

  it.each([
    ["unknown schema version", { schemaVersion: 2 }],
    ["unknown top-level metadata", { privateNote: "never echo this" }],
    ["null content decision", { products: [product({ coverDecision: null })] }],
    [
      "malformed public slug",
      { products: [product({ slug: "../../preview" })] },
    ],
    ["unsafe price approval", { offers: [offer({ priceVnd: "81000" })] }],
    [
      "unsafe quantity approval",
      { offers: [offer({ quantity: 9007199254740992 })] },
    ],
    [
      "impossible date",
      { offers: [offer({ reviewedAt: "2026-02-30T08:00:00Z" })] },
    ],
    [
      "unknown edition",
      { products: [product({ editionKey: "other-edition" })] },
    ],
    ["unknown offer", { offers: [offer({ offerKey: "other-offer" })] }],
    ["duplicate product approval", { products: [product(), product()] }],
    ["duplicate offer approval", { offers: [offer(), offer()] }],
  ])("fails closed on %s", (_, patch) => {
    const result = review(csv({}), patch);
    expect(result.status).toBe("invalid_input");
    expect(result.findings.length).toBeGreaterThan(0);
    expect(result.projection.products).toEqual([]);
    expect(JSON.stringify(result.findings)).not.toContain("never echo this");
  });

  it("rejects duplicate public offer IDs across distinct approved offers", () => {
    const result = review(csv({}, secondRow), {
      offers: [offer(), { ...secondOffer, publicId: offer().publicId }],
    });
    expect(result.status).toBe("invalid_input");
    expect(result.projection.products).toEqual([]);
  });

  it("rejects repeated approval keys even if the last value would pass", () => {
    const input = csv({});
    const ambiguous = approvals(input)
      .toString("utf8")
      .replace(
        '"decision":"approve"',
        '"decision":"reject","decis\\u0069on":"approve"',
      );
    const result = reviewCatalogSnapshot(input, Buffer.from(ambiguous));
    expect(result.status).toBe("invalid_input");
    expect(result.findings.length).toBeGreaterThan(0);
    expect(result.projection.products).toEqual([]);
  });

  it("does not transfer approval to a changed offer even when keys stay stable", () => {
    const input = csv({});
    const edited = csv({ selling_price_vnd: "89000" });
    expectBlocked(
      reviewCatalogSnapshot(edited, approvals(input)),
      "intake_digest_mismatch",
    );
  });

  it.each([
    ["bad JSON", Buffer.from('{"unexpected":')],
    ["bad UTF-8", Buffer.from([0xc3, 0x28])],
    ["oversize evidence", Buffer.alloc(MAX_APPROVAL_BYTES + 1, 32)],
  ])("rejects %s without attempting to project rows", (_, evidence) => {
    const result = reviewCatalogSnapshot(csv({}), evidence);
    expect(result.status).toBe("invalid_input");
    expect(result.findings.length).toBeGreaterThan(0);
    expect(result.projection.products).toEqual([]);
  });
});

describe("offline snapshot review real CLI", () => {
  it("reports all eligible with exit 0 and does not write unless requested", () => {
    const files = setup();
    const before = readdirSync(files.directory);
    const child = runFiles(files, false);
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toContain("REVIEW ONLY");
    expect(readdirSync(files.directory)).toEqual(before);
    expect(existsSync(files.output)).toBe(false);
  });

  it("writes private deterministic JSON and refuses an existing output", () => {
    const files = setup();
    const inputBefore = readFileSync(files.input);
    const approvalBefore = readFileSync(files.approvals);
    expect(runFiles(files).status).toBe(0);
    const written = readFileSync(files.output);
    expect(outputOf(files)).toMatchObject({
      status: "reviewed",
      designation: "REVIEW ONLY — NOT PUBLISHED",
    });
    const freshPath = join(files.directory, "another private review.json");
    expect(
      runCli(
        "--input",
        files.input,
        "--approvals",
        files.approvals,
        "--output",
        freshPath,
      ).status,
    ).toBe(0);
    expect(readFileSync(freshPath)).toEqual(written);
    expect(runFiles(files).status).toBe(2);
    expect(readFileSync(files.output)).toEqual(written);
    expect(readFileSync(files.input)).toEqual(inputBefore);
    expect(readFileSync(files.approvals)).toEqual(approvalBefore);
  });

  it("does not overwrite input aliases or write into a missing directory", () => {
    const files = setup();
    const before = readFileSync(files.approvals);
    const alias = join(files.directory, "approval-hard-link.json");
    linkSync(files.approvals, alias);
    const outputAttempts = [
      files.approvals,
      alias,
      join(files.directory, "new-dir", "out.json"),
    ];
    for (const path of outputAttempts) {
      expect(
        runCli(
          "--input",
          files.input,
          "--approvals",
          files.approvals,
          "--output",
          path,
        ).status,
      ).toBe(2);
    }
    expect(readFileSync(files.approvals)).toEqual(before);
    expect(readFileSync(alias)).toEqual(before);
    expect(existsSync(join(files.directory, "new-dir"))).toBe(false);
  });

  it("rejects linked input and output ancestry without changing the linked target", () => {
    const files = setup();
    const alias = join(files.directory, "linked-parent");
    const target = join(files.directory, "owned-target");
    mkdirSync(target);
    const original = join(target, "in.csv");
    writeFileSync(original, csv({}), { flag: "wx" });
    symlinkSync(
      target,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(
      runCli("--input", join(alias, "in.csv"), "--approvals", files.approvals)
        .status,
    ).toBe(2);
    expect(
      runCli(
        "--input",
        files.input,
        "--approvals",
        files.approvals,
        "--output",
        join(alias, "out.json"),
      ).status,
    ).toBe(2);
    expect(readdirSync(target)).toEqual(["in.csv"]);
    expect(readFileSync(original)).toEqual(csv({}));
  });

  it("cannot use a directory as an input", () => {
    const files = setup();
    const directory = join(files.directory, "not-an-input.csv");
    mkdirSync(directory);
    expect(
      runCli("--input", directory, "--approvals", files.approvals).status,
    ).toBe(2);
  });

  it("returns exit 1 for some blocked records and still writes the review", () => {
    const input = csv({}, secondRow);
    const files = setup(input);
    const child = runFiles(files);
    expect(child.status, child.stderr).toBe(1);
    const output = outputOf(files);
    expect(output.status).toBe("reviewed");
    expect(
      output.projection.products[0].offers.map(({ id }: { id: string }) => id),
    ).toEqual(["snapshot-test-offer-a"]);
    expect(output.summary.blockedOffers).toBe(1);
  });

  it("returns exit 1 with no eligible projection for malformed approvals", () => {
    const files = setup(csv({}), Buffer.from('{"never echo this":'));
    const child = runFiles(files);
    expect(child.status, child.stderr).toBe(1);
    expect(`${child.stdout}${child.stderr}`).not.toContain("never echo this");
    expect(outputOf(files)).toMatchObject({
      status: "invalid_input",
      projection: { products: [] },
    });
  });

  it.each([
    [],
    ["--input", "missing.csv"],
    [
      "--input",
      "https://example.invalid/input.csv",
      "--approvals",
      "missing.json",
    ],
    ["--input", "missing.csv", "--approvals", "missing.json"],
    [
      "--input",
      "missing.csv",
      "--approvals",
      "missing.json",
      "--target",
      "invalid.json",
    ],
  ])(
    "returns exit 2 for unavailable or unsupported arguments (%j)",
    (...args) => {
      expect(runCli(...args).status).toBe(2);
    },
  );
});
