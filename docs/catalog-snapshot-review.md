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
- Product approval is not cover or description approval. In the default strict policy, both intake rights declarations and separate decisions are required. Missing or withheld content does not clear rights. See the separate module-only policy below for explicit omission.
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

## Module-only metadata policy

Call `validateCatalogIntake(input, { contentPolicy: 'metadata-only-v2' })` or `reviewCatalogSnapshot(intake, approvals, { contentPolicy: 'metadata-only-v2' })` explicitly. These are module APIs, not CLI options. Review under this mode requires an approval manifest with `schemaVersion: 2` and the SHA-256 of the exact intake bytes. The existing version 1 manifest and both existing CLI commands retain the strict policy. Neither mode falls back to the other.

| Channel     | CSV request                                                                           | Separate decision in the approved product entry | Result                                  |
| ----------- | ------------------------------------------------------------------------------------- | ----------------------------------------------- | --------------------------------------- |
| Cover       | `cover_rights=omit_requested` with blank `cover_ref` and `cover_alt`                  | `coverDecision: 'omit'`                         | Neutral placeholder, no asset reference |
| Description | `description_rights=omit_requested` with blank `description` and `description_source` | `descriptionDecision: 'omit'`                   | No description field                    |

The other channel may still use its own `approve` decision and existing content checks. Requests must agree with the exact reviewed source; blanks or unresolved rights alone never authorize omission. A placeholder or omitted description is a presentation decision, not a license. All bibliographic, sale-unit, price, condition, seal, and stock checks still apply. The review result remains private.

## Separate offline publication candidate validation

`validatePublicationSnapshot(candidateBytes, approvalBytes, evaluatedAt)` is a pure validation module, not a CLI option, export, loader, or publication command. Pass two bounded UTF-8 JSON documents (at most 1 MiB each). The candidate is **not** the private review result above. The approval is a separate record with decision `approve_publication_candidate`, the same `snapshotId`, and the lowercase hex SHA-256 of the **exact candidate bytes** as supplied. No canonical JSON reserialization is used for the digest: even whitespace, field order, or a BOM change requires a new decision. A digest checks consistency, not owner identity or trusted deployment authority.

A synthetic metadata-only candidate can be shaped like this:

```json
{
  "schemaVersion": 1,
  "snapshotId": "synthetic-snapshot-1",
  "products": [
    {
      "id": "product-sample",
      "editionId": "edition-sample",
      "slug": "ban-mau",
      "title": "Ấn bản mẫu",
      "authors": ["Tác giả Mẫu"],
      "category": { "id": "van-hoc", "label": "Văn học" },
      "language": "Tiếng Việt",
      "cover": { "kind": "placeholder" },
      "offers": [
        {
          "id": "offer-sample",
          "productId": "product-sample",
          "editionId": "edition-sample",
          "unit": "single_book",
          "priceVnd": 110000,
          "condition": "new",
          "sealStatus": "sealed",
          "availability": "in_stock"
        }
      ]
    }
  ]
}
```

Its separately supplied approval has this shape (replace the sample digest with the exact candidate byte digest):

```json
{
  "schemaVersion": 1,
  "decision": "approve_publication_candidate",
  "snapshotId": "synthetic-snapshot-1",
  "snapshotSha256": "CANDIDATE_SHA256",
  "approvedAt": "2026-12-04T03:30:00.000Z",
  "validUntil": "2026-12-04T04:30:00.000Z",
  "stock": [
    {
      "offerId": "offer-sample",
      "quantity": 2,
      "reviewedAt": "2026-12-04T03:00:00.000Z",
      "validUntil": "2026-12-04T04:00:00.000Z"
    }
  ]
}
```

For example, evaluate the synthetic pair at `2026-12-04T03:45:00.000Z`. Use canonical UTC timestamps with milliseconds. Require a stock review at or before approval and approval at or before evaluation; evaluation must be strictly before both the snapshot and relevant offer deadlines. These are explicit review decisions, not a built-in freshness duration. Positive quantity supports `in_stock`; confirmed zero supports `sold_out`; unknown or stale offers must be omitted from the candidate, not marketed as available or converted to sold out. Quantity and review evidence stay in the private approval input, not the validated public candidate.

A product represents exactly one verified edition, with independently identified `single_book` offers. Do not reuse IDs or slugs or include sets, ambiguous units, or private fields. Optional public metadata is limited to original title, publisher, publishing partner, translator, edition label, publication year, ISBN, and plain-text description. Use the neutral cover or the exact approved synthetic artwork token with alt text. No remote URL or private content-source reference is accepted as a cover. The result is a validation decision, not proof of content rights, publication, or live stock. Structural checks cannot establish the truth of a sale-unit claim or detect every sensitive detail in otherwise valid prose. Review all display text and confirm the actual sale unit before approving a candidate.

The future sequence is **private intake → owner review → public candidate → separate publication approval → controlled activation → withdrawal or approved replacement**. A future loader must fail closed for missing, invalid, withdrawn, or expired approved data; it must not fall back to fictional listings or an unapproved older snapshot. This batch adds no loader or activation and withdrawal mechanism.

## Next decision

A later, separately authorized private review can use owner-confirmed records and the verified public contract. Before eventual publication, review all catalog tooling together through the normal quality gate and establish approved asset rights, secure publication and unpublication, and a reliable stock and price update process. The private snapshot is not a live stock source or a commerce interface.
