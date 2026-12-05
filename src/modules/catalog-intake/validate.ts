export const MAX_INPUT_BYTES = 1024 * 1024;
export const MAX_ROWS = 1000;
export const MAX_FIELD_LENGTH = 4096;
export const CSV_HEADERS = [
  "work_key",
  "title_vi",
  "authors",
  "category_key",
  "original_title",
  "series_key",
  "volume_number",
  "edition_key",
  "language",
  "translator",
  "publisher",
  "publishing_partner_or_imprint",
  "edition_label",
  "publication_year",
  "isbn",
  "description",
  "description_source",
  "description_rights",
  "cover_ref",
  "cover_alt",
  "cover_rights",
  "offer_key",
  "condition",
  "seal_status",
  "selling_price_vnd",
  "available_qty",
  "availability",
  "condition_notes",
  "cover_price_vnd",
] as const;

const OPTIONAL_HEADER = "publication_status";
type Column = (typeof CSV_HEADERS)[number] | typeof OPTIONAL_HEADER;
type FindingField = Column | "source" | "header" | "row";
type Severity = "error" | "hold";

export type CatalogIntakeOptions = Readonly<{
  contentPolicy: "metadata-only-v2";
}>;

type ContentPolicy = "strict-v1" | "metadata-only-v2";

export function selectCatalogContentPolicy(
  options: unknown,
): ContentPolicy | null {
  if (options === undefined) return "strict-v1";
  if (
    typeof options !== "object" ||
    options === null ||
    Array.isArray(options) ||
    Reflect.ownKeys(options).length !== 1 ||
    Object.getOwnPropertyDescriptor(options, "contentPolicy")?.value !==
      "metadata-only-v2"
  )
    return null;
  return "metadata-only-v2";
}

const messages = {
  invalid_content_policy: "Select a recognized catalog intake content policy.",
  unsupported_input_buffer: "The v2 policy requires a non-shared input buffer.",
  input_too_large: "CSV exceeds the byte limit.",
  invalid_utf8: "CSV must be valid UTF-8.",
  invalid_csv: "Invalid CSV quoting, line ending, or control character.",
  too_many_rows: "CSV exceeds the data row limit.",
  field_too_long: "CSV field exceeds the character limit.",
  invalid_header: "CSV headers must match the documented column order.",
  missing_rows: "CSV must include at least one data row.",
  wrong_column_count: "The row does not match the header width.",
  required: "Supply the required draft value.",
  invalid_key:
    "Use a lowercase ASCII key with letters, digits, hyphens, or underscores.",
  invalid_choice: "Select a value listed in the intake guide.",
  invalid_integer: "Supply a bounded whole number using ASCII digits only.",
  invalid_isbn: "Supply a valid ISBN-13 with its checksum.",
  volume_without_series: "Supply a series key when entering a volume number.",
  unsafe_stock: "Known stock must agree with the availability status.",
  availability_review: "Owner must confirm stock before publication.",
  price_above_cover_review:
    "Selling price exceeds the stated cover price; confirm the exception before publication.",
  condition_review: "Owner must confirm the condition or seal status.",
  condition_notes_review:
    "Add a condition note for a used copy or stock group.",
  rights_review:
    "Review the rights and supply the supporting content or reference.",
  omission_conflict:
    "An omission request must not include content or supporting references.",
  publication_forbidden:
    "Only draft records are allowed; this tool cannot publish.",
  duplicate_offer_key: "The same offer key appears in more than one row.",
  conflicting_work: "Rows using this work key disagree about work metadata.",
  conflicting_edition:
    "Rows using this edition key disagree about edition metadata.",
  duplicate_isbn: "The same ISBN-13 is assigned to multiple edition keys.",
  possible_duplicate_edition:
    "The available metadata matches another edition; review rather than merging.",
} as const;

type FindingCode = keyof typeof messages;
export type IntakeFinding = {
  row: number;
  field: FindingField;
  code: FindingCode;
  severity: Severity;
  message: string;
};

const workFields = [
  "title_vi",
  "authors",
  "category_key",
  "original_title",
  "series_key",
] as const;
const editionFields = [
  "work_key",
  "volume_number",
  "language",
  "translator",
  "publisher",
  "publishing_partner_or_imprint",
  "edition_label",
  "publication_year",
  "isbn",
  "description",
  "description_source",
  "description_rights",
  "cover_ref",
  "cover_alt",
  "cover_rights",
] as const;
const offerFields = [
  "edition_key",
  "condition",
  "seal_status",
  "selling_price_vnd",
  "available_qty",
  "availability",
  "condition_notes",
  "cover_price_vnd",
] as const;

type DraftValue = string | number | null;
type DraftGroup<K extends Column> = {
  key: string;
  parentKey: string | null;
  sourceRows: number[];
  fields: Record<K, DraftValue>;
  status: "draft";
  hasFindings: boolean;
};
export type IntakeResult = {
  parsed: boolean;
  summary: {
    rows: number;
    works: number;
    editions: number;
    offers: number;
    errors: number;
    holds: number;
    draftComplete: number;
  };
  findings: IntakeFinding[];
  works: DraftGroup<(typeof workFields)[number]>[];
  editions: DraftGroup<(typeof editionFields)[number]>[];
  offers: DraftGroup<(typeof offerFields)[number]>[];
  unlinkedRows: number[];
};

type Row = {
  number: number;
  text: Record<Column, string>;
  values: Record<Column, DraftValue>;
};
type CsvResult = { records: string[][] } | { row: number; code: FindingCode };

function finding(
  row: number,
  field: FindingField,
  code: FindingCode,
  severity: Severity = "error",
): IntakeFinding {
  return { row, field, code, severity, message: messages[code] };
}

function fatal(issue: IntakeFinding): IntakeResult {
  return {
    parsed: false,
    summary: {
      rows: 0,
      works: 0,
      editions: 0,
      offers: 0,
      errors: 1,
      holds: 0,
      draftComplete: 0,
    },
    findings: [issue],
    works: [],
    editions: [],
    offers: [],
    unlinkedRows: [],
  };
}

/** Restricted comma-separated dialect: LF/CRLF, RFC-style quoted fields. */
function parseCsv(text: string): CsvResult {
  const records: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let state: "start" | "plain" | "quoted" | "closed" = "start";
  let rowStarted = false;
  function parseFailure(code: FindingCode): CsvResult {
    return { row: records.length + 1, code };
  }
  function endCell() {
    record.push(cell);
    cell = "";
    state = "start";
  }
  function endRecord() {
    endCell();
    records.push(record);
    record = [];
    rowStarted = false;
  }
  for (let index = 0; index < text.length; index++) {
    let ch = text[index];
    rowStarted = true;
    if (ch === "\r") {
      if (text[index + 1] !== "\n") return parseFailure("invalid_csv");
      ch = "\n";
      index++;
    }
    // Reject terminal controls and invisible bidi overrides; HT and LF remain
    // available in data and are rendered as escaped/inert preview text.
    if (
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(
        ch,
      )
    )
      return parseFailure("invalid_csv");
    if (state === "quoted") {
      if (ch !== '"') cell += ch;
      else if (text[index + 1] === '"') {
        cell += '"';
        index++;
      } else state = "closed";
    } else if (ch === ",") {
      if (record.length >= CSV_HEADERS.length)
        return parseFailure(
          records.length === 0 ? "invalid_header" : "wrong_column_count",
        );
      endCell();
    } else if (ch === "\n") {
      endRecord();
      if (records.length > MAX_ROWS + 1)
        return { row: records.length, code: "too_many_rows" };
    } else if (ch === '"' && state === "start") {
      state = "quoted";
    } else if (state === "closed" || ch === '"') {
      return parseFailure("invalid_csv");
    } else {
      state = "plain";
      cell += ch;
    }
    if (cell.length > MAX_FIELD_LENGTH) return parseFailure("field_too_long");
  }
  if (state === "quoted") return parseFailure("invalid_csv");
  if (rowStarted) endRecord();
  if (records.length > MAX_ROWS + 1)
    return { row: records.length, code: "too_many_rows" };
  return { records };
}

const keyPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const keyFields = [
  "work_key",
  "edition_key",
  "offer_key",
  "category_key",
  "series_key",
] as const;
const columns: readonly Column[] = [...CSV_HEADERS, OPTIONAL_HEADER];
const requiredFields: readonly Column[] = [
  "work_key",
  "edition_key",
  "offer_key",
  "category_key",
  "title_vi",
  "authors",
  "language",
  "condition",
  "seal_status",
  "selling_price_vnd",
  "availability",
];
const choices = {
  condition: ["new", "used", "unknown"],
  seal_status: ["sealed", "unsealed", "unknown"],
  availability: ["in_stock", "sold_out", "unconfirmed"],
  description_rights: ["owner_confirmed", "pending", "unknown"],
  cover_rights: ["owner_confirmed", "pending", "unknown"],
} as const satisfies Partial<Record<Column, readonly string[]>>;

function validIsbn(value: string): boolean {
  if (!/^97[89][0-9]{10}$/u.test(value)) return false;
  return (
    [...value].reduce(
      (sum, digit, i) => sum + Number(digit) * (i % 2 === 0 ? 1 : 3),
      0,
    ) %
      10 ===
    0
  );
}

function validateRow(row: Row, out: IntakeFinding[], policy: ContentPolicy) {
  const { text, values, number } = row;
  function add(field: Column, code: FindingCode, severity: Severity = "error") {
    out.push(finding(number, field, code, severity));
  }
  for (const field of requiredFields) if (!text[field]) add(field, "required");
  for (const field of keyFields)
    if (text[field] && !keyPattern.test(text[field])) add(field, "invalid_key");
  for (const [field, allowed] of Object.entries(choices) as [
    keyof typeof choices,
    readonly string[],
  ][]) {
    if (
      text[field] &&
      !allowed.includes(text[field]) &&
      !(
        policy === "metadata-only-v2" &&
        (field === "description_rights" || field === "cover_rights") &&
        text[field] === "omit_requested"
      )
    )
      add(field, "invalid_choice");
  }
  function integer(field: Column, min: number, max = Number.MAX_SAFE_INTEGER) {
    const value = text[field];
    if (!value) return;
    const n = Number(value);
    if (
      !/^[0-9]+$/u.test(value) ||
      !Number.isSafeInteger(n) ||
      n < min ||
      n > max
    )
      add(field, "invalid_integer");
    else values[field] = n;
  }
  integer("publication_year", 1, 9999);
  integer("volume_number", 1);
  integer("selling_price_vnd", 1);
  integer("cover_price_vnd", 1);
  integer("available_qty", 0);
  if (
    typeof values.selling_price_vnd === "number" &&
    typeof values.cover_price_vnd === "number" &&
    values.selling_price_vnd > values.cover_price_vnd
  )
    add("selling_price_vnd", "price_above_cover_review", "hold");
  if (text.volume_number && !text.series_key)
    add("series_key", "volume_without_series");
  if (text.isbn) {
    const isbn = text.isbn.replace(/[ -]/gu, "");
    if (!validIsbn(isbn)) add("isbn", "invalid_isbn");
    else values.isbn = isbn;
  }
  if (text.publication_status && text.publication_status !== "draft")
    add("publication_status", "publication_forbidden");
  if (
    !text.available_qty &&
    ["in_stock", "sold_out"].includes(text.availability)
  )
    add("available_qty", "required");
  if (
    typeof values.available_qty === "number" &&
    ((text.availability === "in_stock" && values.available_qty === 0) ||
      (text.availability === "sold_out" && values.available_qty > 0))
  )
    add("availability", "unsafe_stock");
  if (text.availability === "unconfirmed")
    add("availability", "availability_review", "hold");
  for (const k of ["condition", "seal_status"] as const)
    if (text[k] === "unknown") add(k, "condition_review", "hold");
  if (text.condition === "used" && !text.condition_notes)
    add("condition_notes", "condition_notes_review", "hold");
  function validateContent(
    field: "description_rights" | "cover_rights",
    content: string,
    supportingField: string,
  ) {
    if (policy === "metadata-only-v2" && text[field] === "omit_requested") {
      if (content || supportingField) add(field, "omission_conflict");
    } else if (
      text[field] !== "owner_confirmed" ||
      !content ||
      !supportingField
    ) {
      add(field, "rights_review", "hold");
    }
  }
  validateContent(
    "description_rights",
    text.description,
    text.description_source,
  );
  validateContent("cover_rights", text.cover_ref, text.cover_alt);
}

function append<K, T>(map: Map<K, T[]>, key: K, value: T) {
  const group = map.get(key);
  if (group) group.push(value);
  else map.set(key, [value]);
}

function selectFields<K extends Column>(
  values: Record<Column, DraftValue>,
  fields: readonly K[],
): Record<K, DraftValue> {
  return Object.fromEntries(
    fields.map((field) => [field, values[field]]),
  ) as Record<K, DraftValue>;
}

function conflicting<K extends Column>(
  rows: readonly Row[],
  fields: readonly K[],
): boolean {
  return rows.some((row) =>
    fields.some((field) => row.values[field] !== rows[0].values[field]),
  );
}

function makeDrafts<K extends Column>(
  groups: Map<string, Row[]>,
  fields: readonly K[],
  flagged: Set<number>,
  parentField?: "work_key" | "edition_key",
): DraftGroup<K>[] {
  return [...groups].map(([key, rows]) => ({
    key,
    parentKey:
      parentField &&
      keyPattern.test(rows[0].text[parentField]) &&
      rows.every((row) => row.text[parentField] === rows[0].text[parentField])
        ? rows[0].text[parentField]
        : null,
    sourceRows: rows.map((row) => row.number),
    fields: selectFields(rows[0].values, fields),
    status: "draft",
    hasFindings: rows.some((row) => flagged.has(row.number)),
  }));
}

function editionSignature(row: Row): string | undefined {
  // A title alone is not evidence an edition is duplicated.
  if (
    !row.text.title_vi ||
    !row.text.language ||
    !row.text.publisher ||
    !(typeof row.values.publication_year === "number" || row.text.edition_label)
  )
    return;
  return JSON.stringify(
    [
      row.text.title_vi,
      row.text.publisher,
      row.text.language,
      row.values.publication_year,
      row.text.edition_label,
      row.values.volume_number,
    ].map((value) =>
      typeof value === "string"
        ? value.toLocaleLowerCase("vi-VN").replace(/\s+/gu, " ")
        : value,
    ),
  );
}

export function validateCatalogIntake(
  bytes: Uint8Array,
  options?: CatalogIntakeOptions,
): IntakeResult {
  const policy = selectCatalogContentPolicy(options);
  if (policy === null)
    return fatal(finding(0, "source", "invalid_content_policy"));
  if (policy === "metadata-only-v2" && !(bytes.buffer instanceof ArrayBuffer))
    return fatal(finding(0, "source", "unsupported_input_buffer"));
  if (bytes.byteLength > MAX_INPUT_BYTES)
    return fatal(finding(0, "source", "input_too_large"));
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return fatal(finding(0, "source", "invalid_utf8"));
  }
  const csv = parseCsv(text);
  if ("code" in csv)
    return fatal(finding(csv.row, csv.row === 1 ? "header" : "row", csv.code));
  const [header, ...records] = csv.records;
  if (
    !header ||
    (header.length !== CSV_HEADERS.length &&
      header.length !== columns.length) ||
    !CSV_HEADERS.every((key, index) => header[index] === key) ||
    (header.length === columns.length && header.at(-1) !== OPTIONAL_HEADER)
  )
    return fatal(finding(1, "header", "invalid_header"));
  if (records.length === 0) return fatal(finding(1, "header", "missing_rows"));
  const findings: IntakeFinding[] = [];
  const works = new Map<string, Row[]>();
  const editions = new Map<string, Row[]>();
  const offers = new Map<string, Row[]>();
  const isbns = new Map<string, Row[]>();
  const signatures = new Map<string, Row[]>();
  for (const [index, record] of records.entries()) {
    const number = index + 2;
    if (record.length !== header.length)
      return fatal(finding(number, "row", "wrong_column_count"));
    const text = Object.fromEntries(
      columns.map((field, i) => [
        field,
        (record[i] ?? "").trim().normalize("NFC"),
      ]),
    ) as Record<Column, string>;
    const values = Object.fromEntries(
      columns.map((field) => [field, text[field] || null]),
    ) as Record<Column, DraftValue>;
    const row = { number, text, values };
    validateRow(row, findings, policy);
    if (keyPattern.test(text.work_key)) append(works, text.work_key, row);
    if (keyPattern.test(text.offer_key)) append(offers, text.offer_key, row);
    if (!keyPattern.test(text.edition_key)) continue;
    append(editions, text.edition_key, row);
    if (typeof values.isbn === "string" && validIsbn(values.isbn))
      append(isbns, values.isbn, row);
    const signature = editionSignature(row);
    if (signature) append(signatures, signature, row);
  }
  function flag(
    rows: readonly Row[],
    field: Column,
    code: FindingCode,
    severity: Severity = "error",
  ) {
    for (const row of rows)
      findings.push(finding(row.number, field, code, severity));
  }
  for (const rows of works.values())
    if (conflicting(rows, workFields))
      flag(rows, "work_key", "conflicting_work");
  for (const rows of editions.values())
    if (conflicting(rows, editionFields))
      flag(rows, "edition_key", "conflicting_edition");
  for (const rows of offers.values())
    if (rows.length > 1) flag(rows, "offer_key", "duplicate_offer_key");
  function keys(rows: readonly Row[]): Set<string> {
    return new Set(rows.map(({ text }) => text.edition_key));
  }
  const isbnConflicts = new Set<string>();
  const probableDuplicates = new Set<string>();
  for (const rows of isbns.values()) {
    const editionKeys = keys(rows);
    if (editionKeys.size > 1)
      for (const key of editionKeys) isbnConflicts.add(key);
  }
  for (const rows of signatures.values()) {
    const editionKeys = keys(rows);
    if (editionKeys.size > 1 && rows.some(({ text }) => !text.isbn))
      for (const key of editionKeys) probableDuplicates.add(key);
  }
  for (const [key, rows] of editions) {
    if (isbnConflicts.has(key)) flag(rows, "isbn", "duplicate_isbn");
    if (probableDuplicates.has(key))
      flag(rows, "edition_key", "possible_duplicate_edition", "hold");
  }
  findings.sort(
    (a, b) =>
      a.row - b.row ||
      (a.field < b.field ? -1 : a.field > b.field ? 1 : 0) ||
      (a.code < b.code ? -1 : a.code > b.code ? 1 : 0),
  );
  const uniqueFindings = findings.filter(
    (item, i) =>
      i === 0 ||
      item.row !== findings[i - 1].row ||
      item.field !== findings[i - 1].field ||
      item.code !== findings[i - 1].code,
  );
  const flagged = new Set(uniqueFindings.map(({ row }) => row));
  const workDrafts = makeDrafts(works, workFields, flagged);
  const editionDrafts = makeDrafts(
    editions,
    editionFields,
    flagged,
    "work_key",
  );
  const offerDrafts = makeDrafts(offers, offerFields, flagged, "edition_key");
  const linkedEditions = new Set(
    editionDrafts.flatMap(({ key, parentKey }) =>
      parentKey !== null && works.has(parentKey) ? [key] : [],
    ),
  );
  const linkedRows = new Set(
    offerDrafts.flatMap(({ parentKey, sourceRows }) =>
      parentKey !== null && linkedEditions.has(parentKey) ? sourceRows : [],
    ),
  );
  return {
    parsed: true,
    summary: {
      rows: records.length,
      works: works.size,
      editions: editions.size,
      offers: offers.size,
      errors: uniqueFindings.filter(({ severity }) => severity === "error")
        .length,
      holds: uniqueFindings.filter(({ severity }) => severity === "hold")
        .length,
      draftComplete: records.length - flagged.size,
    },
    findings: uniqueFindings,
    works: workDrafts,
    editions: editionDrafts,
    offers: offerDrafts,
    unlinkedRows: records.flatMap((_, index) =>
      linkedRows.has(index + 2) ? [] : [index + 2],
    ),
  };
}

const htmlEscape: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
function escape(value: string | number): string {
  return String(value).replace(/[&<>"']/gu, (ch) => htmlEscape[ch]);
}

export function renderCatalogPreview(result: IntakeResult): string {
  const { summary, findings } = result;
  function details<K extends Column>(
    group: DraftGroup<K>,
    fields: readonly K[],
  ) {
    return `<p>Draft${group.hasFindings ? " — review needed" : ""}. CSV rows: ${escape(group.sourceRows.join(", "))}. Showing values from row ${escape(group.sourceRows[0])}.</p><dl>${fields
      .map((field) => {
        const value = group.fields[field];
        return `<dt>${escape(field)}</dt><dd>${value === null ? "Unknown" : escape(value)}</dd>`;
      })
      .join("")}</dl>`;
  }
  const editionsByWork = new Map<string, IntakeResult["editions"]>();
  const offersByEdition = new Map<string, IntakeResult["offers"]>();
  const workKeys = new Set(result.works.map(({ key }) => key));
  const linkedEditionKeys = new Set<string>();
  const unlinkedEditions: IntakeResult["editions"] = [];
  const unlinkedOffers: IntakeResult["offers"] = [];
  for (const edition of result.editions) {
    if (edition.parentKey !== null && workKeys.has(edition.parentKey)) {
      append(editionsByWork, edition.parentKey, edition);
      linkedEditionKeys.add(edition.key);
    } else unlinkedEditions.push(edition);
  }
  for (const offer of result.offers) {
    if (offer.parentKey !== null && linkedEditionKeys.has(offer.parentKey))
      append(offersByEdition, offer.parentKey, offer);
    else unlinkedOffers.push(offer);
  }
  const nested = result.works
    .map(
      (work) =>
        `<section><h2>Work: ${escape(work.key)}</h2>${details(work, workFields)}${(editionsByWork.get(work.key) ?? []).map((edition) => `<section><h3>Edition: ${escape(edition.key)}</h3>${details(edition, editionFields)}${(offersByEdition.get(edition.key) ?? []).map((offer) => `<section><h4>Offer: ${escape(offer.key)}</h4>${details(offer, offerFields)}</section>`).join("")}</section>`).join("")}</section>`,
    )
    .join("");
  const unlinked =
    result.unlinkedRows.length > 0
      ? `<section><h2>Unlinked draft rows</h2><p>${escape(result.unlinkedRows.length)} row(s) could not be grouped through all three levels. CSV rows: ${escape(result.unlinkedRows.join(", "))}. Resolve the findings; these entries are not ready.</p>${unlinkedEditions.map((edition) => `<section><h3>Unlinked edition: ${escape(edition.key)}</h3>${details(edition, editionFields)}</section>`).join("")}${unlinkedOffers.map((offer) => `<section><h3>Unlinked offer: ${escape(offer.key)}</h3>${details(offer, offerFields)}</section>`).join("")}</section>`
      : "";
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'"><title>Cá Tỏ BookStore — Offline catalog draft preview</title></head>
<body><main><h1>Cá Tỏ BookStore — Offline catalog draft preview</h1>
<p><strong>Draft only — not published.</strong> Owner rights declarations are not verified. Do not distribute this preview.</p>
<p>${summary.errors > 0 ? "<strong>Errors found — fix before advancing drafts.</strong>" : summary.holds > 0 ? "<strong>Owner review required.</strong>" : "No errors or review holds detected. This is not publication approval."}</p>
<p>Rows: ${escape(summary.rows)}; works: ${escape(summary.works)}; editions: ${escape(summary.editions)}; offers: ${escape(summary.offers)}; errors: ${escape(summary.errors)}; holds: ${escape(summary.holds)}; draft-complete rows: ${escape(summary.draftComplete)}.</p>
<h2>Findings</h2><ul>${findings.map((item) => `<li>Row ${escape(item.row)} / ${escape(item.field)} / ${escape(item.severity)} (${escape(item.code)}): ${escape(item.message)}</li>`).join("") || "<li>None</li>"}</ul>
${result.parsed ? `<p>When rows disagree, the grouped view shows the first row’s values for inspection only. Review all identified rows before using the draft.</p>${nested}${unlinked}` : "<p>No draft groups: CSV could not be parsed.</p>"}
</main></body></html>\n`;
}
