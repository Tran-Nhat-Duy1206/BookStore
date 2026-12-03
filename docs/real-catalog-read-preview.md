# Cá Tỏ BookStore — synthetic catalog preview

This local, read-only preview shows an edition-level product with separate synthetic offers. It does not use real inventory, write to a database, reserve stock, send inquiries, accept payments, or add anything to the demo cart.

## Open locally

In a fresh PowerShell terminal from the repository, choose an unused loopback port other than 3000. The example uses 3101:

```powershell
$env:DATA_SOURCE = 'fixture'
$env:CATALOG_SYNTHETIC_PREVIEW = '1'
pnpm exec next dev --hostname 127.0.0.1 --port 3101
```

- Catalog: <http://127.0.0.1:3101/catalog-preview>
- Mixed-offer example: <http://127.0.0.1:3101/catalog-preview/ben-ho-den-giay-an-ban-1>

Stop the process you started with Ctrl+C. Remove the opt-in with `Remove-Item Env:CATALOG_SYNTHETIC_PREVIEW` and restart to check that both paths return HTTP 404. The exact value `1` is accepted only in actual Next.js development mode. Missing, empty, alternative or whitespace-padded values are rejected. Do not set `NODE_ENV` by hand. Production builds reject these routes even with the flag; the flag is not a public feature switch or a client-side guard. Unknown and unpublished synthetic slugs are also not found. There are no links to the preview from the normal site navigation.

The shared Next.js root layout is unchanged: it still reads the fixture catalog in fixture mode and renders the existing demo shell, including its demo navigation and disclosures. Preview products are projected separately and do not enter that fixture snapshot, provider, cart, or wishlist. Run this preview on loopback with `DATA_SOURCE=fixture`.

## What to inspect

- Browse and filter by title, author, category, and Vietnamese title order. Search accepts Vietnamese text without accents; the GET form keeps the submitted filters and works without client-side form state.
- Each product represents one edition. Multiple offers can describe copies of that edition with different conditions, seals, and prices. The offer list is informational; there is no purchase or contact control.
- Only approved in-stock offers contribute to a card price or range. Sold-out and unconfirmed offers are not purchasable. Unknown stock is not zero. A verified cover price is labeled separately as **Giá bìa**; no discounts, exact stock counts, or urgency claims are implied.
- A product's approval does not approve offers, descriptions, or covers. Unapproved descriptions are omitted. Neutral placeholders and the approved local synthetic illustration do not require remote images.

## Before real publication

The offline intake candidate and this preview should be brought together through a separately reviewed repository change. Draft rows are not public records. Require verified edition and offer identities, explicit owner approval of each public product and offer, separate image and description rights checks, and an allowlisted read snapshot. Address stock and price reconciliation, stale-offer suppression, and unpublication before real exposure. A later contact workflow should use only an approved public offer reference and must not imply a reservation or order.
