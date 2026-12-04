# Cá Tỏ BookStore — private catalog snapshot review

**REVIEW ONLY — NOT PUBLISHED.** This offline tool composes the existing intake validator with a separate approval record and proposes fields matching the catalog preview's read contract. It does not generate a deployable catalog, write to a database, authenticate an owner, or change any storefront route. Use **synthetic input and approvals only** for this batch. Keep any output in a private local directory outside the repository.

## 1. Validate a normalized CSV

Save this example as `synthetic-intake.csv` in an existing, operator-controlled local directory. All book, stock, price, and rights values below are invented. The `synthetic-book-cover` token names the closed synthetic artwork representation, never a URL or real image asset.

```csv
work_key,title_vi,authors,category_key,original_title,series_key,volume_number,edition_key,language,translator,publisher,publishing_partner_or_imprint,edition_label,publication_year,isbn,description,description_source,description_rights,cover_ref,cover_alt,cover_rights,offer_key,condition,seal_status,selling_price_vnd,available_qty,availability,condition_notes,cover_price_vnd,publication_status
work-may,Vệt mây trên giấy,Tác giả Mẫu,van-hoc,,,,edition-may,Tiếng Việt,,,,Bản thử,,,Mô tả hư cấu,local-sample-note,owner_confirmed,synthetic-book-cover,Bìa mây minh họa,owner_confirmed,offer-may-moi,new,sealed,110000,2,in_stock,,,draft
work-may,Vệt mây trên giấy,Tác giả Mẫu,van-hoc,,,,edition-may,Tiếng Việt,,,,Bản thử,,,Mô tả hư cấu,local-sample-note,owner_confirmed,synthetic-book-cover,Bìa mây minh họa,owner_confirmed,offer-may-cu,used,unsealed,80000,0,sold_out,Góc bìa hơi cong,,draft
```

```powershell
$reviewDir = 'C:\CatalogReview' # Use an existing private local directory, not the repository.
$intake = Join-Path $reviewDir 'synthetic-intake.csv'
pnpm exec tsx scripts/preview-catalog-intake.ts --input $intake
$sha = (Get-FileHash -Algorithm SHA256 -LiteralPath $intake).Hash.ToLowerInvariant()
$sha
```

Resolve intake errors and holds before authorizing the affected records. Blank stock is not zero; do not use a spreadsheet row count as inventory. Optional cover price and series are not projected by this batch: the approval format does not verify a cover-price reference, and a series key is not an approved public series label. A reviewed category key is used as the proposed category identifier and label; a customer-facing taxonomy may be approved separately.

## 2. Record explicit decisions against those exact bytes

Save the example below as `synthetic-approvals.json`, replacing `CSV_SHA256_FROM_PREVIOUS_STEP` with the lowercase digest printed above. Values and decisions are **synthetic only**. For future private use, decisions must be intentionally supplied by the authorized owner through a separate process; the CLI never fills in approvals. A matching hash proves consistency with the reviewed bytes, not who reviewed them. Keep the decision file and hashes under controlled custody; someone who can rewrite both files can produce a different matching pair.

```json
{
  "schemaVersion": 1,
  "intakeSha256": "CSV_SHA256_FROM_PREVIOUS_STEP",
  "products": [
    {
      "editionKey": "edition-may",
      "publicId": "product-may-ban-thu",
      "slug": "vet-may-ban-thu",
      "decision": "approve",
      "editionConfirmed": true,
      "descriptionDecision": "approve",
      "coverDecision": "approve"
    }
  ],
  "offers": [
    {
      "offerKey": "offer-may-moi",
      "publicId": "offer-may-moi-public",
      "decision": "approve",
      "unit": "single_book",
      "reviewedAt": "2026-12-04T03:00:00Z",
      "priceVnd": 110000,
      "quantity": 2,
      "availability": "in_stock",
      "stockState": "confirmed_at_review"
    },
    {
      "offerKey": "offer-may-cu",
      "publicId": "offer-may-cu-public",
      "decision": "approve",
      "unit": "single_book",
      "reviewedAt": "2026-12-04T03:00:00Z",
      "priceVnd": 80000,
      "quantity": 0,
      "availability": "sold_out",
      "stockState": "confirmed_at_review"
    }
  ]
}
```

- Product decisions target a confirmed edition. Choose stable lowercase public IDs and slugs explicitly; do not derive permanent identities from row numbers, titles, or ISBNs. There is no automatic merge. Missing decisions block records. Repeated or unknown approval identities, malformed approval evidence, and digest mismatch reject the projection.
- Each offer needs a separate decision for a verified `single_book` sale unit and a UTC review time. Confirm price in whole VND, quantity, and availability against the intake. Positive count means `in_stock`; confirmed zero means `sold_out`. Mark a known stale review `stale` or remove the offer decision, rather than continuing to use an old count. No time-based assertion of freshness or default expiration policy is imposed: the result represents only the review time. Ambiguous bundles and prices per set do not belong in this contract.
- Product approval is not cover or description approval. Both intake rights declarations and separate decisions are required. Missing or withheld content does not clear rights. Neutral placeholders or missing descriptions for a real future catalog require a separately reviewed policy; this tool does not override intake holds.
- The exact CSV digest conservatively invalidates the whole approval file after **any** byte change, including price, quantity, edition, condition, seal, availability, or content changes. After a known sale or discrepancy, stop relying on the prior review. Update a working copy and re-review decisions; do not merely replace the digest. The approval file itself is not an operational signature or publication authorization.

## 3. Review the proposed fields privately

```powershell
$approvals = Join-Path $reviewDir 'synthetic-approvals.json'
$output = Join-Path $reviewDir 'synthetic-review.json'
pnpm exec tsx scripts/review-catalog-snapshot.ts --input $intake --approvals $approvals --output $output
```

| Exit | Meaning                                                                                                                                |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | The review has eligible records with no validation or approval findings. It is still not publication approval.                         |
| `1`  | Invalid input, mismatched or missing decisions, or blocked records. Read the findings; a requested review report can still be written. |
| `2`  | Invocation or local I/O error, including an existing output path. If a write failed partway through, do not use any partial file.      |

Omit `--output` for counts only. The CLI reads only the explicitly supplied UTF‑8 CSV and JSON (each at most 1 MiB), never fetches artwork, and creates only a requested new `.json` file. Use ordinary local storage you control, not network mounts, shared directories, symlinks, or a public/repository path. The report separates proposed public fields from private validation and reconciliation facts, including reviewed quantity and timestamps. Do not serve the report or copy it into the storefront. The unchanged `/catalog-preview` routes still use only hardcoded synthetic records, require `CATALOG_SYNTHETIC_PREVIEW=1` in development, and return 404 in production.

## Next decision

A later, separately authorized private review can use owner-confirmed records and the verified public contract. Before eventual publication, review all catalog tooling together through the normal quality gate and establish approved asset rights, secure publication and unpublication, and a reliable stock and price update process. The private snapshot is not a live stock source or a commerce interface.
