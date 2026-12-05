# Offline catalog intake — Cá Tỏ BookStore

This tool reviews proposed book editions and sale offers from an explicit local CSV export. It does not read Google Sheets, contact a server, import stock, or publish anything. Use synthetic rows only for this development batch. A preview is private draft material, not an approved catalog or a list of books for sale.

## Run locally

From the project directory, using the existing local tools:

```powershell
pnpm exec tsx scripts/preview-catalog-intake.ts --input "C:\CatalogReview\synthetic-books.csv"
pnpm exec tsx scripts/preview-catalog-intake.ts --input "C:\CatalogReview\synthetic-books.csv" --preview "C:\CatalogReview\draft-preview.html"
```

Omit `--preview` to print counts and findings without writing anything. The optional output must name a **new** `.html` file in an existing local directory. Use ordinary local storage you control, not a shared, synced, or network-mounted directory. Do not place previews under a public or tracked repository directory. The CLI refuses to overwrite an existing file and rejects links and device paths. Close or save the spreadsheet export before validation; do not edit the CSV while it is being read.

| Exit | Meaning                                                                                                                                                                                 |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | No validation errors or review holds. All rows are still draft-only.                                                                                                                    |
| `1`  | Invalid CSV or at least one validation error. No preview is written for malformed or unsupported CSV; a parsed but invalid batch can produce a preview marked with its findings.        |
| `2`  | Invocation or local input/output failure, including a path that already exists. If a write failed partway through, inspect any partial file rather than treating it as a valid preview. |
| `3`  | No errors, but at least one owner review hold. A requested preview can still be written.                                                                                                |

## CSV template

Use one row per offer. A **work** identifies the story; an **edition** is a specific publication of it; an **offer** represents interchangeable copies of that edition with one condition, one seal status, and one selling price. Separate copies with different prices or condition into different offers. Reuse the same edition key and consistent metadata on offers for the same edition. A supplied key is an identity, not a title or an author name. Use 1–64 characters, starting with a lowercase ASCII letter or digit. After that, lowercase letters, digits, hyphens, and underscores are allowed.

| Group              | Headers                                                                                                                             |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Work               | `work_key`, `title_vi`, `original_title`, `authors`, `category_key`, `series_key`, `volume_number`                                  |
| Edition            | `edition_key`, `language`, `translator`, `publisher`, `publishing_partner_or_imprint`, `edition_label`, `publication_year`, `isbn`  |
| Content and rights | `description`, `description_source`, `description_rights`, `cover_ref`, `cover_alt`, `cover_rights`                                 |
| Offer              | `offer_key`, `condition`, `seal_status`, `condition_notes`, `cover_price_vnd`, `selling_price_vnd`, `available_qty`, `availability` |
| Publication        | `publication_status` is optional as a header. The tool cannot approve publication.                                                  |

This is a fixed template, not automatic worksheet mapping. Keep all 29 base headers in the order shown in the example; `publication_status` may be appended as the last header and its only allowed values are blank and `draft`. Keep the headers even when a cell is optional. CSV uses comma delimiters and double quotes: put values containing a comma, quote, or newline in quotes and double a literal quote. UTF‑8 BOM, LF, and CRLF are supported. Limits: 1 MiB per file, 1,000 data rows, 30 columns including the optional status, and 4,096 UTF‑16 code units per decoded cell. The tool rejects malformed or oversized input; it does not guess the schema or discard an invalid tail.

- For a complete draft, supply `work_key`, `title_vi`, `authors`, `category_key`, `edition_key`, `language`, and `offer_key`. Original title, series, volume, translator, publisher, partner or imprint, edition label, year, ISBN, and cover price can be blank if truly unavailable or not applicable. A blank value is never treated as a verified fact. ISBN must be a supported ISBN‑13 with a valid checksum when present; that does not prove its assignment to the book. Duplicate checks cover only the input batch, and likely ISBN-less duplicates are flagged, never merged automatically.
- `condition` is `new`, `used`, or `unknown`; `seal_status` is `sealed`, `unsealed`, or `unknown`. These are separate fields. `unknown` requires review, and used offers require condition notes. `selling_price_vnd` must be a positive whole number; use plain digits without grouping separators or currency symbols. A known cover price must also be a positive whole number. A selling price above the cover price is flagged for review, not rejected. No discount is inferred.
- `availability` is `in_stock`, `sold_out`, or `unconfirmed`. Use a positive integer quantity for in-stock and `0` for sold-out. All confirmed quantities must be safe nonnegative integers. `unconfirmed` is a hold even if a preliminary quantity was supplied; leave the cell empty when the count is unknown.
- Description and cover rights each use `owner_confirmed`, `pending`, or `unknown`. `owner_confirmed` is the owner's declaration, not independent licensing evidence. A complete draft also needs the corresponding description and source, and cover reference and alt text. Missing information or unresolved rights keeps the offer on review. References are displayed as text, never fetched.

### Explicit omission policy (module only)

The CLI and default validator still apply the strict rules above. A programmatic caller can explicitly select `metadata-only-v2` in `validateCatalogIntake` for a draft that intentionally leaves out content. Use `omit_requested` independently in `cover_rights` or `description_rights`. For cover omission, leave `cover_ref` and `cover_alt` blank; for description omission, leave `description` and `description_source` blank. Keep the other field group on its own content/rights rules. `unknown`, `pending`, and mere blanks are not omission requests. A request is not approval or licensing evidence; the [snapshot review policy](docs/catalog-snapshot-review.md) requires a separate, matching decision for each omission.

### Synthetic example

Save the following as `synthetic-books.csv` in an owned local directory. All names, cover material, rights declarations, prices, and stock below are invented for the example and do not describe bookstore inventory.

```csv
work_key,title_vi,authors,category_key,original_title,series_key,volume_number,edition_key,language,translator,publisher,publishing_partner_or_imprint,edition_label,publication_year,isbn,description,description_source,description_rights,cover_ref,cover_alt,cover_rights,offer_key,condition,seal_status,selling_price_vnd,available_qty,availability,condition_notes,cover_price_vnd
work-mau,Đèn giấy bên sông,Tác giả Mẫu,van-hoc,,,,edition-mau,Tiếng Việt,,,,Bản mẫu,,,"Một tựa mẫu, không bán.",Nội dung mẫu,owner_confirmed,Bìa mẫu nội bộ,Bìa minh họa mẫu,owner_confirmed,offer-moi,new,sealed,95000,2,in_stock,,100000
work-mau,Đèn giấy bên sông,Tác giả Mẫu,van-hoc,,,,edition-mau,Tiếng Việt,,,,Bản mẫu,,,"Một tựa mẫu, không bán.",Nội dung mẫu,owner_confirmed,Bìa mẫu nội bộ,Bìa minh họa mẫu,owner_confirmed,offer-cu,used,unsealed,70000,0,sold_out,Góc bìa hơi cong,100000
```

The preview should show one work, one edition, and two separate draft offers: two new sealed copies at 95,000 VND and a sold-out unsealed used offer at 70,000 VND.

## Review in six steps

1. Export an approved **copy** of the source worksheet as comma-separated UTF‑8 CSV. Export values, not formulas or private supplier/customer information. Do not change the source spreadsheet to run the tool.
2. Validate the CSV and use the row and field names in the findings to locate problems. A row number identifies a CSV record, counting the header as row 1; an embedded newline does not start a new record.
3. Correct errors in the working copy and resolve review holds with the owner. Unknown authors, publishing details, prices, stock, or rights must not be guessed.
4. Request a new preview and open it locally. It groups rows by the supplied work and edition keys, then shows separate offers. Cover and description references appear as text only.
5. Confirm conditions, seals, whole-VND prices, and actual available stock against information you are authorized to use. Zero known stock means sold out; unknown stock does not.
6. Keep the reviewed drafts private pending a separate publication decision. An accepted draft has no effect on the storefront or on any database.
