import { spawnSync } from "node:child_process";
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
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  CSV_HEADERS,
  MAX_FIELD_LENGTH,
  MAX_INPUT_BYTES,
  MAX_ROWS,
  renderCatalogPreview,
  validateCatalogIntake,
} from "../../src/modules/catalog-intake/validate";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const tempParent = realpathSync(tmpdir());
const ownedDirectories = new Map<string, { dev: number; ino: number }>();
const synthetic = {
  work_key: "synthetic-work",
  title_vi: "Bản nháp thử nghiệm Đỏ",
  original_title: "Synthetic example",
  authors: "Tác giả giả lập",
  category_key: "van-hoc",
  series_key: "synthetic-series",
  volume_number: "1",
  edition_key: "synthetic-edition",
  language: "vi",
  translator: "Dịch giả giả lập",
  publisher: "Nhà xuất bản giả lập",
  publishing_partner_or_imprint: "Nhãn giả lập",
  edition_label: "Ấn bản thử nghiệm",
  publication_year: "2020",
  isbn: "978-0-00-000000-2",
  description: 'Dòng một, "trích dẫn".\r\nDòng hai.',
  description_source: "Tự viết để kiểm thử",
  description_rights: "owner_confirmed",
  cover_ref: "https://example.invalid/synthetic.jpg",
  cover_alt: "Bìa giả lập",
  cover_rights: "owner_confirmed",
  offer_key: "synthetic-offer",
  condition: "new",
  seal_status: "sealed",
  selling_price_vnd: "89000",
  available_qty: "2",
  availability: "in_stock",
  cover_price_vnd: "99000",
  condition_notes: "",
  publication_status: "draft",
};

function quote(value: string) {
  return `"${value.replaceAll('"', '""')}"`;
}

function csv(...overrides: Record<string, string>[]) {
  return makeCsv([...CSV_HEADERS, "publication_status"], overrides);
}

function makeCsv(
  headers: readonly string[],
  overrides: Record<string, string>[],
) {
  return Buffer.from(
    [
      headers.join(","),
      ...overrides.map((override) => {
        const row: Record<string, string> = { ...synthetic, ...override };
        return headers.map((key) => quote(row[key] ?? "")).join(",");
      }),
    ].join("\r\n") + "\r\n",
    "utf8",
  );
}

function setup() {
  const directory = mkdtempSync(join(tempParent, "catalog-intake-unit-"));
  const { dev, ino } = lstatSync(directory);
  ownedDirectories.set(directory, { dev, ino });
  return {
    directory,
    input: join(directory, "synthetic input.csv"),
    output: join(directory, "private preview.html"),
  };
}

afterEach(() => {
  for (const [directory, identity] of ownedDirectories) {
    const current = lstatSync(directory);
    if (
      !isAbsolute(directory) ||
      dirname(directory) !== tempParent ||
      !current.isDirectory() ||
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
    ["--import", "tsx", "scripts/preview-catalog-intake.ts", ...args],
    {
      cwd: repo,
      encoding: "utf8",
      timeout: 8_000,
      maxBuffer: 256_000,
      env: {
        ...process.env,
        DATA_SOURCE: "database",
        DATABASE_URL: "not-a-database-url",
        TEST_DATABASE_URL: "not-a-database-url",
      },
    },
  );
  expect(child.error).toBeUndefined();
  expect(child.signal).toBeNull();
  return child;
}

function validate(...overrides: Record<string, string>[]) {
  return validateCatalogIntake(csv(...overrides));
}

describe("explicit metadata-only intake policy", () => {
  const options = { contentPolicy: "metadata-only-v2" } as const;
  const coverOmission = {
    cover_rights: "omit_requested",
    cover_ref: "",
    cover_alt: "",
  };
  const descriptionOmission = {
    description_rights: "omit_requested",
    description: "",
    description_source: "",
  };

  it.each([
    coverOmission,
    descriptionOmission,
    { ...coverOmission, ...descriptionOmission },
  ])(
    "recognizes explicit blank omission only when the v2 policy is selected ($cover_rights $description_rights)",
    (changes) => {
      const input = csv(changes);
      expect(validateCatalogIntake(input).findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "invalid_choice",
            severity: "error",
          }),
          expect.objectContaining({ code: "rights_review", severity: "hold" }),
        ]),
      );
      const result = validateCatalogIntake(input, options);
      expect(result.findings).toEqual([]);
      expect(result.summary.draftComplete).toBe(1);
    },
  );

  it.each([
    [
      "cover_rights",
      { ...coverOmission, cover_ref: "https://example.invalid/unused" },
    ],
    ["cover_rights", { ...coverOmission, cover_alt: "Unapproved caption" }],
    [
      "description_rights",
      { ...descriptionOmission, description: "Unapproved prose" },
    ],
    [
      "description_rights",
      { ...descriptionOmission, description_source: "Unapproved source" },
    ],
  ] as const)("rejects contradictory content for %s", (field, changes) => {
    expect(
      validateCatalogIntake(csv(changes), options).findings,
    ).toContainEqual(
      expect.objectContaining({
        field,
        severity: "error",
        code: "omission_conflict",
      }),
    );
  });

  it("keeps unknown rights and unrelated holds unresolved in v2", () => {
    const result = validateCatalogIntake(
      csv({
        ...coverOmission,
        ...descriptionOmission,
        description_rights: "unknown",
        condition: "unknown",
      }),
      options,
    );
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: "description_rights",
          code: "rights_review",
        }),
        expect.objectContaining({
          field: "condition",
          code: "condition_review",
        }),
      ]),
    );
    expect(result.summary.draftComplete).toBe(0);
  });

  it("fails closed for an unrecognized policy", () => {
    const result = validateCatalogIntake(csv({}), {
      contentPolicy: "unknown",
    } as unknown as typeof options);
    expect(result.parsed).toBe(false);
    expect(result.findings).toContainEqual(
      expect.objectContaining({ code: "invalid_content_policy" }),
    );
  });
});

function fields(result: ReturnType<typeof validateCatalogIntake>) {
  return result.findings.map(({ row, field, severity }) => ({
    row,
    field,
    severity,
  }));
}

describe("offline catalog intake validator", () => {
  it("accepts BOM, Vietnamese, commas, escaped quotes and multiline CSV records", () => {
    const result = validateCatalogIntake(
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), csv({})]),
    );
    expect(result.parsed).toBe(true);
    expect(result.summary).toMatchObject({
      rows: 1,
      works: 1,
      editions: 1,
      offers: 1,
      errors: 0,
      holds: 0,
      draftComplete: 1,
    });
    expect(result.findings).toEqual([]);
    const preview = renderCatalogPreview(result);
    expect(preview).toContain(synthetic.title_vi);
    expect(preview).toContain("Dòng một,");
    expect(preview).toContain("Dòng hai.");
  });

  it.each([
    ["empty input", Buffer.alloc(0)],
    ["invalid UTF-8", Buffer.concat([csv({}), Buffer.from([0xc3, 0x28])])],
    ["NUL", Buffer.concat([csv({}), Buffer.from([0])])],
    ["unclosed quoted field", Buffer.from(`${CSV_HEADERS.join(",")}\n"oops`)],
    [
      "junk after closing quote",
      Buffer.from(`${CSV_HEADERS.join(",")}\n"x"oops`),
    ],
    [
      "unknown header",
      Buffer.from(`${CSV_HEADERS.join(",")},private_column\nx`),
    ],
    ["missing header", Buffer.from(`${CSV_HEADERS.slice(1).join(",")}\nx`)],
    [
      "duplicate header",
      Buffer.from(`${CSV_HEADERS.join(",")},${CSV_HEADERS[0]}\nx`),
    ],
    ["oversize", Buffer.alloc(MAX_INPUT_BYTES + 1, 65)],
  ])("rejects %s without exposing raw content", (_, bytes) => {
    const result = validateCatalogIntake(bytes);
    expect(result.parsed).toBe(false);
    expect(result.summary.errors).toBeGreaterThan(0);
    expect(JSON.stringify(result.findings)).not.toContain("private_column");
  });

  it("accepts LF and a sheet without the optional publication column", () => {
    const rows = makeCsv(CSV_HEADERS, [{}]).toString("utf8");
    const result = validateCatalogIntake(
      Buffer.from(rows.replaceAll("\r\n", "\n")),
    );
    expect(result.summary).toMatchObject({ rows: 1, draftComplete: 1 });
    expect(result.offers[0].status).toBe("draft");
  });

  it("reports a short row at its logical row after a multiline record", () => {
    const result = validateCatalogIntake(
      Buffer.concat([csv({}), Buffer.from("too,few\n")]),
    );
    expect(result.parsed).toBe(false);
    expect(result.summary).toMatchObject({ rows: 0, offers: 0 });
    expect(result.findings).toEqual([
      expect.objectContaining({
        row: 3,
        field: "row",
        code: "wrong_column_count",
        severity: "error",
      }),
    ]);
  });

  it("accepts a field at the size limit and rejects one over it", () => {
    expect(
      validate({ description: "a".repeat(MAX_FIELD_LENGTH) }).summary
        .draftComplete,
    ).toBe(1);
    const result = validate({ description: "a".repeat(MAX_FIELD_LENGTH + 1) });
    expect(result.parsed).toBe(false);
    expect(result.findings).toEqual([
      expect.objectContaining({ row: 2, code: "field_too_long" }),
    ]);
  });

  it("limits record count even when input fits the byte budget", () => {
    const rows = Array.from({ length: MAX_ROWS + 1 }, (_, i) => ({
      offer_key: `synthetic-offer-${i}`,
    }));
    expect(validate(...rows.slice(0, MAX_ROWS)).summary.draftComplete).toBe(
      MAX_ROWS,
    );
    const tooMany = csv(...rows);
    expect(tooMany.byteLength).toBeLessThan(MAX_INPUT_BYTES);
    const result = validateCatalogIntake(tooMany);
    expect(result.parsed).toBe(false);
    expect(result.findings).toEqual([
      expect.objectContaining({ row: MAX_ROWS + 2, code: "too_many_rows" }),
    ]);
  });

  it("keeps same-edition offers separate and distinguishes another edition", () => {
    const result = validate(
      {},
      {
        offer_key: "synthetic-used",
        condition: "used",
        seal_status: "unsealed",
        condition_notes: "Vết xước giả lập",
        selling_price_vnd: "32000",
        available_qty: "1",
      },
      {
        offer_key: "synthetic-other-edition-offer",
        edition_key: "synthetic-edition-two",
        isbn: "978-0-00-000001-9",
        edition_label: "Ấn bản thử nghiệm thứ hai",
        available_qty: "0",
        availability: "sold_out",
      },
    );
    expect(result.summary).toMatchObject({
      rows: 3,
      works: 1,
      editions: 2,
      offers: 3,
      errors: 0,
      holds: 0,
    });
    const html = renderCatalogPreview(result);
    expect(html).toContain("synthetic-used");
    expect(html).toContain("Vết xước giả lập");
    expect(html).toContain("sold_out");
  });

  it("normalizes ISBN consistently for repeated offers and rejects conflicting identities", () => {
    const result = validate(
      {},
      { offer_key: "other-offer", isbn: "9780000000002" },
      {
        offer_key: "conflicting-offer",
        edition_key: "other-edition",
        isbn: "9780000000002",
      },
    );
    expect(result.summary.errors).toBeGreaterThan(0);
    expect(fields(result)).toContainEqual({
      row: 4,
      field: "isbn",
      severity: "error",
    });
  });

  it("holds likely no-ISBN duplicates without merging supplied work or edition keys", () => {
    const result = validate(
      { isbn: "" },
      {
        isbn: "",
        work_key: "second-work",
        edition_key: "second-edition",
        offer_key: "second-offer",
      },
    );
    expect(result.summary).toMatchObject({
      rows: 2,
      works: 2,
      editions: 2,
      offers: 2,
      errors: 0,
    });
    expect(result.findings).toEqual(
      [2, 3].map((row) =>
        expect.objectContaining({
          row,
          field: "edition_key",
          code: "possible_duplicate_edition",
          severity: "hold",
        }),
      ),
    );
    expect(result.works.map(({ key }) => key)).toEqual([
      "synthetic-work",
      "second-work",
    ]);
  });

  it("does not equate matching titles when edition metadata differs", () => {
    const result = validate(
      { isbn: "" },
      {
        isbn: "",
        work_key: "second-work",
        edition_key: "second-edition",
        offer_key: "second-offer",
        publisher: "Nhà xuất bản khác",
      },
    );
    expect(result.summary).toMatchObject({
      works: 2,
      editions: 2,
      offers: 2,
      errors: 0,
      holds: 0,
    });
  });

  it("reports duplicate offer keys and inconsistent same-edition metadata beside row numbers", () => {
    const duplicateOffer = validate({}, {});
    expect(fields(duplicateOffer)).toContainEqual({
      row: 3,
      field: "offer_key",
      severity: "error",
    });
    const conflictingEdition = validate(
      {},
      { offer_key: "second-offer", publisher: "Nhà xuất bản giả lập khác" },
    );
    expect(conflictingEdition.summary.errors).toBeGreaterThan(0);
    expect(fields(conflictingEdition)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ row: 3, severity: "error" }),
      ]),
    );
  });

  it.each([
    ["title_vi", ""],
    ["authors", ""],
    ["isbn", "9780000000003"],
    ["publication_year", "20XX"],
    ["selling_price_vnd", "89.000"],
    ["selling_price_vnd", "1e4"],
    ["selling_price_vnd", "Infinity"],
    ["selling_price_vnd", "NaN"],
    ["selling_price_vnd", "-9"],
    ["selling_price_vnd", "9007199254740992"],
    ["available_qty", "-1"],
    ["available_qty", "1.5"],
    ["available_qty", "0"],
    ["availability", "sold_out"],
    ["condition", "not-a-condition"],
    ["seal_status", "not-a-seal"],
    ["publication_status", "published"],
  ])("rejects invalid %s (%j)", (field, value) => {
    const result = validate({ [field]: value });
    expect(result.parsed).toBe(true);
    expect(result.summary.errors).toBeGreaterThan(0);
    expect(fields(result)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ row: 2, severity: "error" }),
      ]),
    );
  });

  it("keeps the largest safe integer price exact without inventing a cover price", () => {
    const result = validate({
      selling_price_vnd: "9007199254740991",
      cover_price_vnd: "",
    });
    expect(result.summary.draftComplete).toBe(1);
    expect(result.offers[0].fields).toMatchObject({
      selling_price_vnd: Number.MAX_SAFE_INTEGER,
      cover_price_vnd: null,
    });
  });

  it("holds used copies missing notes, unknown condition or seal, and prices above cover for review", () => {
    const used = validate({
      condition: "used",
      seal_status: "unknown",
      selling_price_vnd: "99001",
    });
    expect(used.summary).toMatchObject({
      errors: 0,
      holds: 3,
      draftComplete: 0,
    });
    expect(used.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: "condition_notes",
          code: "condition_notes_review",
          severity: "hold",
        }),
        expect.objectContaining({
          field: "seal_status",
          code: "condition_review",
          severity: "hold",
        }),
        expect.objectContaining({
          field: "selling_price_vnd",
          code: "price_above_cover_review",
          severity: "hold",
        }),
      ]),
    );
    expect(validate({ condition: "unknown" }).findings).toEqual([
      expect.objectContaining({
        field: "condition",
        code: "condition_review",
        severity: "hold",
      }),
    ]);
  });

  it("holds unknown stock and rights without inventing zero stock or approval", () => {
    const result = validate({
      available_qty: "",
      availability: "unconfirmed",
      description_rights: "",
      cover_rights: "",
    });
    expect(result.parsed).toBe(true);
    expect(result.summary.errors).toBe(0);
    expect(result.summary.holds).toBeGreaterThan(0);
    expect(result.summary.draftComplete).toBe(0);
  });

  it("produces deterministic, escaped, non-interactive previews", () => {
    const hostile = `</h2><script>alert('x')</script><img src=x onerror="x"> & x`;
    const result = validate({
      title_vi: hostile,
      cover_ref: "https://example.invalid/untrusted-image.svg",
      description: `=HYPERLINK("https://example.invalid/formula","Do not execute")`,
      description_source: "https://example.invalid/description",
    });
    expect(result.parsed).toBe(true);
    const html = renderCatalogPreview(result);
    expect(renderCatalogPreview(result)).toBe(html);
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&amp; x");
    expect(html).toContain("https://example.invalid/untrusted-image.svg");
    expect(html).toContain("=HYPERLINK(");
    expect(html).toContain("https://example.invalid/formula");
    expect(html).not.toMatch(/<\/?(?:script|img|iframe|object|form|a)\b/iu);
    expect(html).not.toMatch(/\b(?:src|href|onerror)\s*=\s*["']/iu);
    expect(html).toMatch(/draft|chưa xuất bản/iu);
  });
});

describe("offline catalog intake CLI (real process)", () => {
  it("reads only the explicit input and creates nothing without --preview", () => {
    const { directory, input } = setup();
    const data = csv({});
    writeFileSync(input, data);
    writeFileSync(join(directory, "unrelated.csv"), "not even a CSV header");
    const args = ["--input", input];
    const first = runCli(...args);
    expect(first.status, `${first.stdout}\n${first.stderr}`).toBe(0);
    expect(first.stdout).toMatch(/DRAFT \/ NOT PUBLISHED/u);
    expect(first.stdout).toMatch(/Rows processed: 1\b/u);
    expect(first.stdout).not.toContain(synthetic.title_vi);
    expect(readdirSync(directory).sort()).toEqual([
      "synthetic input.csv",
      "unrelated.csv",
    ]);
    expect(readFileSync(input)).toEqual(data);
  });

  it("creates a deterministic private HTML preview and refuses to overwrite it", () => {
    const { input, output } = setup();
    const data = csv({});
    writeFileSync(input, data);
    const args = ["--input", input, "--preview", output];
    const first = runCli(...args);
    expect(first.status, `${first.stdout}\n${first.stderr}`).toBe(0);
    const artifact = readFileSync(output, "utf8");
    expect(artifact).toBe(renderCatalogPreview(validateCatalogIntake(data)));
    const second = runCli(...args);
    expect(second.status).toBe(2);
    expect(second.stderr).toMatch(/already exists/u);
    expect(readFileSync(output, "utf8")).toBe(artifact);
    expect(readFileSync(input)).toEqual(data);
  });

  it("does not truncate a hard link to input or another existing file", () => {
    const { input, output } = setup();
    const data = csv({});
    writeFileSync(input, data);
    linkSync(input, output);
    expect(runCli("--input", input, "--preview", output).status).toBe(2);
    expect(readFileSync(input)).toEqual(data);
    expect(readFileSync(output)).toEqual(data);
  });

  it("rejects linked input/output ancestors without visiting or changing their target", () => {
    const { directory, input } = setup();
    const target = join(directory, "owned-target");
    const alias = join(directory, "linked-ancestor");
    mkdirSync(target);
    symlinkSync(
      target,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    const data = csv({});
    writeFileSync(input, data);
    const targetCsv = join(target, "input.csv");
    writeFileSync(targetCsv, data);
    expect(runCli("--input", join(alias, "input.csv")).status).toBe(2);
    expect(
      runCli("--input", input, "--preview", join(alias, "preview.html")).status,
    ).toBe(2);
    expect(readdirSync(target)).toEqual(["input.csv"]);
    expect(readFileSync(targetCsv)).toEqual(data);
    expect(readFileSync(input)).toEqual(data);
  });

  it("reports parsed validation errors and optionally writes a draft preview", () => {
    const { input, output } = setup();
    writeFileSync(input, csv({ selling_price_vnd: "not money" }));
    const child = runCli("--input", input, "--preview", output);
    expect(child.status, `${child.stdout}\n${child.stderr}`).toBe(1);
    expect(child.stdout).toMatch(/Row 2 \[selling_price_vnd\] ERROR/u);
    expect(child.stdout).not.toContain("not money");
    expect(readFileSync(output, "utf8")).toMatch(/draft|chưa xuất bản/iu);
  });

  it("does not write a preview for malformed or oversized CSV", () => {
    const { input, output } = setup();
    writeFileSync(input, `${CSV_HEADERS.join(",")}\n"unfinished`);
    const args = ["--input", input, "--preview", output];
    expect(runCli(...args).status).toBe(1);
    expect(existsSync(output)).toBe(false);
    writeFileSync(input, Buffer.alloc(MAX_INPUT_BYTES + 1, 65));
    expect(runCli(...args).status).toBe(1);
    expect(existsSync(output)).toBe(false);
  });

  it("uses exit 3 for review holds, which are not publication", () => {
    const { input, output } = setup();
    writeFileSync(
      input,
      csv({ available_qty: "", availability: "unconfirmed" }),
    );
    const child = runCli("--input", input, "--preview", output);
    expect(child.status, `${child.stdout}\n${child.stderr}`).toBe(3);
    expect(child.stdout).toMatch(/Errors: 0 \| Review holds: [1-9]/u);
    expect(readFileSync(output, "utf8")).toMatch(/draft|chưa xuất bản/iu);
  });

  it("uses exit 2 for usage errors, missing local input, URLs and unsupported extensions", () => {
    const { input, directory } = setup();
    expect(runCli().status).toBe(2);
    expect(runCli("--input", input).status).toBe(2);
    expect(runCli("--input", "https://example.invalid/input.csv").status).toBe(
      2,
    );
    expect(runCli("--input", join(directory, "not-csv.xlsx")).status).toBe(2);
    expect(readdirSync(directory)).toEqual([]);
  });
});
