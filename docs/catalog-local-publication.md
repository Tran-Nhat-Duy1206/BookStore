# Cá Tỏ BookStore — synthetic local publication rehearsal

**Synthetic exercise only. Not a deployment artifact, owner authentication, or live stock.** Do not use these commands on real inventory or serve the exercise over a public interface. The existing `/catalog-preview` remains a separate, hardcoded synthetic preview.

## Prepare two fixed synthetic examples

Run in PowerShell from the repository. Use a private, ordinary local directory you control, outside the repository. Do not use a shared, synchronized, network-mounted, or linked path.

```powershell
$dir = Join-Path $env:TEMP ('catalog-rehearsal-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $dir | Out-Null
$root = Join-Path $dir 'selection'
pnpm exec tsx scripts/rehearse-catalog-publication.ts init --root $root
foreach ($fixture in 'a', 'b') {
  pnpm exec tsx scripts/rehearse-catalog-publication.ts materialize --fixture $fixture `
    --input "$dir/$fixture.csv" --intake-approvals "$dir/$fixture-intake.json"
  pnpm exec tsx scripts/review-catalog-metadata.ts --input "$dir/$fixture.csv" `
    --approvals "$dir/$fixture-intake.json" --output "$dir/$fixture-review.json"
  $at = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
  pnpm exec tsx scripts/rehearse-catalog-publication.ts prepare --fixture $fixture `
    --input "$dir/$fixture.csv" --intake-approvals "$dir/$fixture-intake.json" `
    --candidate "$dir/$fixture-candidate.json" --publication-approval "$dir/$fixture-publication.json" `
    --approved-at $at --window-seconds 900
}
```

The metadata review command selects `metadata-only-v2` explicitly. It reports only counts to the terminal; its optional new output file is **REVIEW ONLY — NOT PUBLISHED**. Exit `0` means an eligible review with no findings, `1` means invalid or blocked, and `2` means invocation or local I/O failure. The existing intake and review CLIs still use strict v1. This command does not generate approvals.

`materialize` and `prepare` create only the two known synthetic exercises. The latter independently revalidates the exact synthetic CSV and intake manifest and writes two separate new files: a versioned public candidate and a digest-bound synthetic publication decision. The candidate contains a snapshot ID, edition products and linked single-book offers with whole-VND prices, condition, seal and confirmed availability. Its neutral covers have no external references; exact stock quantities and review dates stay in the private decision file. The decision explicitly expires after the supplied 1–3600 second exercise window. This is not independent owner approval. A changed candidate is not a recognized exercise and cannot reuse the prior approval. Do not use the review JSON as an activation input.

## Activate and open the browser

```powershell
$now = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
pnpm exec tsx scripts/rehearse-catalog-publication.ts activate --root $root `
  --candidate "$dir/a-candidate.json" --publication-approval "$dir/a-publication.json" --evaluated-at $now
$env:DATA_SOURCE = 'fixture'
$env:CATALOG_PUBLICATION_REHEARSAL = '1'
$env:CATALOG_PUBLICATION_REHEARSAL_ROOT = $root
pnpm exec next dev --hostname 127.0.0.1 --port 3101
```

[Catalog](http://127.0.0.1:3101/catalog-rehearsal) · [Edition A](http://127.0.0.1:3101/catalog-rehearsal/an-ban-tong-hop-a) · [Edition B](http://127.0.0.1:3101/catalog-rehearsal/an-ban-tong-hop-b). Use an available loopback port other than 3000. In a separate PowerShell terminal from the same repository, set `$dir` to the exact path printed by the first terminal if necessary (`$dir`), then set `$root = Join-Path $dir 'selection'`:

```powershell
$now = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
pnpm exec tsx scripts/rehearse-catalog-publication.ts replace --root $root `
  --candidate "$dir/b-candidate.json" --publication-approval "$dir/b-publication.json" --evaluated-at $now
pnpm exec tsx scripts/rehearse-catalog-publication.ts withdraw --root $root
```

`activate` accepts a missing or withdrawn selection; `replace` requires an existing recognized synthetic selection, which may already be expired. Input and approval files are written exclusively at new paths, but creating a pair is not a two-file transaction: if the second file fails, the first may remain. Use fresh paths for a new pair.

Open or refresh the catalog after each operation. The server samples the wall clock once per fresh read. Edition A has confirmed stock; B is confirmed sold out. The previous edition URL must return 404 after replacement. Withdrawal leaves an unavailable catalog and both old detail URLs return 404. To observe expiry without restarting Next.js, prepare a new synthetic pair at new paths with a short exercise window after warming the server, activate it, and refresh before and after the deadline. A fresh request after expiry must show the unavailable state, not sold-out stock or fallback listings. An already-open document is not a live inventory subscription.

## Local safety boundaries

The isolated source requires exact `CATALOG_PUBLICATION_REHEARSAL=1` in actual development mode, an explicit selection root, and a currently valid selected envelope before displaying products. Disabled and production requests are 404. With the dev flag enabled, an absent, withdrawn, expired or invalid selection displays only an unavailable catalog; unavailable details return 404. The unchanged shared root layout still loads fixtures in fixture mode and retains demo shopping navigation. Rehearsal listings do not enter that state and provide no contact or purchase controls.

Only a freshly created dedicated selection directory can be initialized. Operators must control its parent and access permissions. Mutation takes an exclusive local lock, stages a complete envelope beside the active selection, then uses same-directory rename to replace it; it never unlinks a previous selection to make room. A competing or interrupted writer can leave a lock or scratch file. The source reports unavailable while the lock exists; do not bypass it or guess ownership. Use a new dedicated directory for another exercise. If a command reports `selection_committed_cleanup_failed`, the atomic replacement already occurred, but lock cleanup was not confirmed; do not assume the old selection is still active. Withdrawal commits a tombstone, not a fallback. These controls are not a guarantee against administrators, hostile directory races, mutable mounts, or power loss. Windows mode bits do not establish ACL privacy. If a filesystem cannot safely support the operation, stop; never copy over the active file. Preserve only intended synthetic evidence, and stop only the Next.js process you started.

Before any real catalog can be considered, separately review genuine owner approval custody, eligible records and assets, reconciliation deadlines, and publication and withdrawal permissions. This rehearsal cannot admit a real snapshot, reserve stock, create an order, or collect payment.
