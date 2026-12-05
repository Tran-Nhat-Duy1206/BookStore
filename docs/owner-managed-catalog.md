# Owner-managed catalog and purchase inquiries

This is the opt-in, read-only Cá Tỏ BookStore catalog. It does not create orders, hold stock, send messages, take payments, or write to a database. Validate it locally with test-only records and keys. Using real inventory, approving a real destination, and opening the storefront to the public are separate decisions; none is implied by successful local validation.

## Owner and operator responsibilities

- **Owner:** Confirm each edition and single-book sale unit. Assign stable public product IDs, slugs and offer IDs, and retain those IDs for the same edition or offer. Keep the sellable quantity and sale notes offline; group copies only when price, condition and seal status describe interchangeable copies. Approve a positive whole-VND selling price and review deadline, confirm zero before marking an offer sold out, and remove unresolved or stale offers from the reviewed input instead of implying zero. Decide explicitly whether to omit the description or approve its plain text; approve a neutral cover placeholder separately. The first real mode does not accept cover assets, suggested cover prices, or calculated discounts.
- **Signer:** The owner or expressly designated signer reviews the exact candidate, stock and publication approval, and contact configuration before signing. A digest identifies the bytes; the configured signing key provides authority only if its custody is trusted. Keep the Ed25519 private PKCS#8 PEM in signer-controlled private storage **outside the repository**, never in the selection directory, runtime configuration, logs, transcripts, or source control. Use a protected owner-only directory and file permissions (for example, mode `0600` on Unix; verify the ACL separately on Windows). The CLI reads an unencrypted PEM for this local workflow; use it only in the signer’s controlled process. Do not put the real private key on the web host or hand it to the routine operator.
- **Local operator:** Prepare candidates and verify or select only the owner's signed bytes using the pinned public verification key; do not grant approval. The operator can withdraw promptly after a sale, discrepancy, expiry, or contact issue. The storefront must not have write access. Keep the public SPKI PEM and deployment configuration outside the selection store and under separately trusted custody. Protect the parent-directory chain of both the store and the key so unauthorized principals cannot replace or redirect either path. Inspect Windows ACLs manually; the CLI does not establish or verify their permissions. Do not accept a public key next to a candidate as proof of authority.

## Prepare one candidate, then decide whether to approve it

Work in an ordinary local, private directory under your control, outside the checkout. Do not use a linked, shared, synchronized, or network directory. All CLI paths are explicit absolute paths; outputs must not already exist. The following PowerShell variables refer only to files you already control. For local development, use separately generated test-only keys and records, never real shop records.

```powershell
function Catalog { pnpm exec tsx scripts/manage-real-catalog.ts @args }
Catalog prepare --input $intakeCsv --intake-approvals $intakeDecisions `
  --snapshot-id $snapshotId --candidate $candidate
```

`prepare` re-runs the metadata-only v2 review against the **exact intake bytes and exact intake approval manifest**, rejects unresolved findings and synthetic cover decisions, and writes only proposed public fields. It uses the owner-approved public product ID to derive a stable public edition ID. Keep the same product ID for the same verified edition across revisions; the private intake edition key is never published. It omits exact quantities, reconciliation times, source references, and cover price. Displayed plain text (including any condition note) still requires human review for inadvertent private content. The review JSON and the resulting candidate are not owner authority and are not selection artifacts.

The signer must supply a **separate** publication approval file. Its exact fields are `schemaVersion: 1`, `decision: "approve_publication_candidate"`, `snapshotId`, `snapshotSha256` (lowercase SHA-256 of the candidate file bytes), `approvedAt`, `validUntil`, and `stock`. Each published offer requires exactly one `stock` entry with `offerId`, `quantity`, `reviewedAt`, and `validUntil`. Positive reconciled quantity must match `in_stock`; confirmed zero must match `sold_out`. Use UTC timestamps with milliseconds (`YYYY-MM-DDTHH:mm:ss.sssZ`). Use a review time at or before approval and explicit deadlines after approval. Choose a short and operationally meaningful deadline; do not reuse stock evidence after a known sale or discrepancy. The CLI does not create this file or decide the deadlines for the owner.

The owner must also approve a distinct contact document. Its exact v1 fields are `schemaVersion: 1`, `provider: "messenger"`, and `url`. Write compact UTF-8 JSON in that key order, with no BOM and at most one final LF. The URL is a literal `https://m.me/` URL with a single approved Messenger handle path, no query, fragment, credentials or alternate host. Supply a shop-controlled destination yourself; no account is assumed. The displayed inquiry references are public product and offer IDs; a shopper may compose a message themselves. Opening the approved destination never sends a message automatically.

## Sign, verify, and select

Sign on the signer-controlled machine only. Signing binds the precise candidate, approval and contact bytes to the snapshot ID, revision and signing window in a purpose-specific manifest. The signature file is raw Ed25519 bytes. The command validates the signed bundle before writing either output; do not edit or reserialize any signed input. Manifest and signature writes are exclusive, but not a multi-file transaction: an incomplete pair cannot be activated. A replacement must have a higher signed revision. The signer should keep a private ledger of revisions already issued; `status` does not reveal the stored high-water revision after withdrawal or expiry. Never reuse a revision for different data, and keep future signatures under signer control. Set `$issuedAt` and `$signatureDeadline` to explicit UTC times chosen by the signer. Signing does **not** activate or deploy anything.

```powershell
Catalog sign --candidate $candidate --publication-approval $publicationApproval `
  --contact $contact --private-key $signerKey --manifest $manifest --signature $signature `
  --revision $revision --issued-at $issuedAt --valid-until $signatureDeadline

# The operator uses only the trusted public key, never $signerKey.
$bundle = @('--candidate', $candidate, '--publication-approval', $publicationApproval,
  '--contact', $contact, '--public-key', $publicKey, '--manifest', $manifest,
  '--signature', $signature)
Catalog validate @bundle
Catalog init --root $selectionRoot --public-key $publicKey
Catalog activate --root $selectionRoot @bundle
Catalog status --root $selectionRoot --public-key $publicKey
```

Initialize once at a new path; the store marker pins the trusted public key’s SPKI SHA-256 fingerprint. The initial state is withdrawn, and withdrawal retains the highest accepted revision in that store. Missing, invalid, or unrecognizable storage is not an invitation to adopt an old store. Activation, replacement and withdrawal are local filesystem operations, not HTTP endpoints. A cooperating operator updates the selection atomically; the reader evaluates the current signed bundle and time on each request, not a cached or older selection. Signature validity cannot extend expired publication or stock evidence. A result of `status` is a point-in-time statement, not an inventory guarantee.

To handle a correction, withdraw first when the current public claims are no longer reliable. Prepare and sign the replacement separately with a new revision and fresh reconciliation; update `$bundle` before using it. Use `replace` to supersede a still-selected catalog, or `activate` after withdrawal when a new higher revision is ready. Do not edit the selection file, remove locks, revert to a backup directory, or overwrite the trusted key to bypass a failed operation. If a write cannot be confirmed or the lock remains, keep the source closed and investigate as the authorized operator.

```powershell
Catalog withdraw --root $selectionRoot --public-key $publicKey
# Or, for an explicitly approved replacement when a catalog is still selected:
Catalog replace --root $selectionRoot @bundle
```

## Check locally before separate release authorization

```powershell
$env:DATA_SOURCE = 'real'
$env:REAL_CATALOG_ENABLED = '1'
$env:REAL_CATALOG_SELECTION_DIR = $selectionRoot
$env:REAL_CATALOG_PUBLIC_KEY_PATH = $publicKey
pnpm exec next dev --hostname 127.0.0.1 --port 3101
```

Use an available loopback port other than 3000. `/` redirects to `/catalog`. The real document allowlist is `/catalog` and `/products/<slug>`; Next's required static assets remain available. Demo, editorial, preview, and rehearsal routes are not exposed in real mode. Real mode does not show demo shopping or fictional listings. Missing, malformed, expired, or withdrawn selections show an unavailable catalog; no old catalog or demo fixture is substituted. An already-open document can retain old prices, but the same-origin inquiry handoff revalidates the exact current offer before redirecting. The shop must still confirm price and availability; the storefront never reserves stock.

Before public deployment, establish a separate trusted deployment authority, a trustworthy clock, enforced custody and runtime read-only access, a prompt withdrawal procedure, and recovery that does not replay older approvals. An owner-controlled test directory is not evidence of multi-user isolation, protection from hostile directory replacement, power-loss durability, or production readiness. Do not expose the dev server or treat local signature verification as operational account authentication. Validate the exact relocated Linux release archive separately; no previous archive acceptance transfers to this graph.
