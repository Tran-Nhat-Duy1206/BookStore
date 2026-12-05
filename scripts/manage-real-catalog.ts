import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
} from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_APPROVAL_BYTES,
  reviewCatalogSnapshot,
} from "../src/modules/catalog-intake/snapshot-review";
import { MAX_INPUT_BYTES } from "../src/modules/catalog-intake/validate";
import {
  readLocalInput,
  writeNewLocalOutput,
} from "../src/modules/catalog-publication/local-selection";
import {
  activateRealSelection,
  createRealCatalogManifest,
  initializeRealSelection,
  readRealSelection,
  RealCatalogError,
  replaceRealSelection,
  verifyRealCatalogBundle,
  withdrawRealSelection,
  type RealCatalogBundle,
} from "../src/modules/catalog-publication/real-selection";
import type { PublicationCandidateSnapshot } from "../src/modules/catalog-publication/validate-snapshot";

const usage = `Local owner-managed catalog — no database operations
  prepare --input ABS.csv --intake-approvals ABS.json --snapshot-id ID --candidate NEW-ABS.json
  sign --candidate ABS.json --publication-approval ABS.json --contact ABS.json --private-key ABS.pem --manifest NEW-ABS.json --signature NEW-ABS.sig --revision N --issued-at ISO --valid-until ISO
  validate --candidate ABS.json --publication-approval ABS.json --contact ABS.json --public-key ABS.pem --manifest ABS.json --signature ABS.sig
  activate|replace --root ABS --candidate ABS.json --publication-approval ABS.json --contact ABS.json --public-key ABS.pem --manifest ABS.json --signature ABS.sig
  init|withdraw|status --root ABS --public-key ABS.pem`;

class UsageError extends Error {}
class InvalidReviewError extends Error {}

function flags(args: readonly string[], required: readonly string[]) {
  if (args.length !== required.length * 2) throw new UsageError();
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i];
    const value = args[i + 1];
    if (
      !required.includes(name) ||
      values.has(name) ||
      !value ||
      value.startsWith("--")
    ) {
      throw new UsageError();
    }
    values.set(name, value);
  }
  return (key: string) => {
    const value = values.get(key);
    if (value === undefined) throw new UsageError();
    return value;
  };
}

function filePaths(
  values: readonly (readonly [string, ".csv" | ".json" | ".pem" | ".sig"])[],
): string[] {
  const seen = new Set<string>();
  return values.map(([input, extension]) => {
    if (!isAbsolute(input) || extname(input).toLowerCase() !== extension) {
      throw new UsageError();
    }
    const full = resolve(input);
    const identity = process.platform === "win32" ? full.toLowerCase() : full;
    if (seen.has(identity)) throw new UsageError();
    seen.add(identity);
    // The filesystem boundary must see the original path, not its resolved alias.
    return input;
  });
}

function publicEditionId(publicProductId: string) {
  return `edition-${createHash("sha256")
    .update("ca-to-bookstore-public-edition-id-v1\0", "utf8")
    .update(publicProductId, "utf8")
    .digest("hex")
    .slice(0, 56)}`;
}

function makeCandidate(
  input: Uint8Array,
  approvals: Uint8Array,
  snapshotId: string,
): PublicationCandidateSnapshot {
  const review = reviewCatalogSnapshot(input, approvals, {
    contentPolicy: "metadata-only-v2",
  });
  if (
    review.status !== "reviewed" ||
    review.findings.length ||
    review.intake.findings.length ||
    review.summary.blockedProducts ||
    review.summary.blockedOffers ||
    !review.summary.productCount ||
    !review.summary.offerCount
  )
    throw new InvalidReviewError();

  const reviewedProducts = new Map(
    review.reconciliation.products.map((product) => [
      product.publicId,
      product,
    ]),
  );
  const reviewedOffers = new Map(
    review.reconciliation.offers.map((offer) => [offer.publicId, offer]),
  );
  const editionKeys = new Set<string>();
  const ids = new Set<string>([snapshotId]);
  function claim(id: string) {
    if (ids.has(id)) throw new InvalidReviewError();
    ids.add(id);
  }
  return {
    schemaVersion: 1,
    snapshotId,
    products: review.projection.products.map((product) => {
      const evidence = reviewedProducts.get(product.id);
      if (
        !evidence ||
        editionKeys.has(evidence.editionKey) ||
        evidence.coverDecision !== "omit" ||
        product.cover.kind !== "placeholder" ||
        (product.description === undefined
          ? evidence.descriptionDecision !== "omit"
          : evidence.descriptionDecision !== "approve")
      )
        throw new InvalidReviewError();
      editionKeys.add(evidence.editionKey);
      const editionId = publicEditionId(product.id);
      claim(product.id);
      claim(editionId);
      return {
        id: product.id,
        editionId,
        slug: product.slug,
        title: product.title,
        authors: product.authors,
        category: { id: product.category.id, label: product.category.label },
        language: product.language,
        ...(product.originalTitle !== undefined
          ? { originalTitle: product.originalTitle }
          : {}),
        ...(product.publisher !== undefined
          ? { publisher: product.publisher }
          : {}),
        ...(product.publishingPartner !== undefined
          ? { publishingPartner: product.publishingPartner }
          : {}),
        ...(product.translator !== undefined
          ? { translator: product.translator }
          : {}),
        ...(product.editionLabel !== undefined
          ? { editionLabel: product.editionLabel }
          : {}),
        ...(product.publicationYear !== undefined
          ? { publicationYear: product.publicationYear }
          : {}),
        ...(product.isbn !== undefined ? { isbn: product.isbn } : {}),
        ...(product.description !== undefined
          ? { description: product.description }
          : {}),
        cover: { kind: "placeholder" },
        offers: product.offers.map((offer) => {
          const stock = reviewedOffers.get(offer.id);
          if (
            stock?.unit !== "single_book" ||
            stock.stockState !== "confirmed_at_review" ||
            stock.priceVnd !== offer.priceVnd ||
            stock.availability !== offer.availability ||
            (offer.availability !== "in_stock" &&
              offer.availability !== "sold_out")
          )
            throw new InvalidReviewError();
          claim(offer.id);
          return {
            id: offer.id,
            productId: product.id,
            editionId,
            unit: "single_book",
            priceVnd: offer.priceVnd,
            condition: offer.condition,
            sealStatus: offer.sealStatus,
            availability: offer.availability,
            ...(offer.conditionNote !== undefined
              ? { conditionNote: offer.conditionNote }
              : {}),
          };
        }),
      };
    }),
  };
}

async function prepare(args: readonly string[]) {
  const get = flags(args, [
    "--input",
    "--intake-approvals",
    "--snapshot-id",
    "--candidate",
  ]);
  const [input, intakeApprovals, candidate] = filePaths([
    [get("--input"), ".csv"],
    [get("--intake-approvals"), ".json"],
    [get("--candidate"), ".json"],
  ]);
  const snapshotId = get("--snapshot-id");
  if (
    !/^[a-z0-9][a-z0-9_-]{0,63}(?![\s\S])/u.test(snapshotId) ||
    /^synthetic(?:-|$)/u.test(snapshotId)
  )
    throw new UsageError();
  const projection = makeCandidate(
    await readLocalInput(input, MAX_INPUT_BYTES),
    await readLocalInput(intakeApprovals, MAX_APPROVAL_BYTES),
    snapshotId,
  );
  const bytes = Buffer.from(`${JSON.stringify(projection, null, 2)}\n`, "utf8");
  if (bytes.length > MAX_INPUT_BYTES) throw new InvalidReviewError();
  await writeNewLocalOutput(candidate, bytes);
  console.log("Candidate written. Not signed, selected, or published.");
}

const inputFlags = [
  "--candidate",
  "--publication-approval",
  "--contact",
] as const;
const signedFlags = [
  ...inputFlags,
  "--public-key",
  "--manifest",
  "--signature",
] as const;
const SMALL_MAX_BYTES = 16 * 1024;

async function bundleInputs(
  candidate: string,
  approval: string,
  contact: string,
) {
  return {
    candidate: await readLocalInput(candidate, MAX_INPUT_BYTES),
    approval: await readLocalInput(approval, MAX_APPROVAL_BYTES),
    contact: await readLocalInput(contact, SMALL_MAX_BYTES),
  };
}

function isInside(root: string, path: string) {
  const difference = relative(root, path);
  return (
    !isAbsolute(difference) &&
    difference !== ".." &&
    !difference.startsWith(`..${sep}`)
  );
}

async function privateKeyBytes(path: string) {
  const location = await realpath(path);
  const repository = await realpath(
    fileURLToPath(new URL("../", import.meta.url)),
  );
  if (isInside(repository, location)) throw new UsageError();
  const info = await lstat(path);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    (process.platform !== "win32" &&
      (info.uid !== process.geteuid?.() || (info.mode & 0o077) !== 0))
  ) {
    throw new UsageError();
  }
  // readLocalInput also rejects linked paths and bounds the actual open file.
  return readLocalInput(path, SMALL_MAX_BYTES);
}

async function signBundle(args: readonly string[]) {
  const get = flags(args, [
    ...inputFlags,
    "--private-key",
    "--manifest",
    "--signature",
    "--revision",
    "--issued-at",
    "--valid-until",
  ]);
  const [candidate, approval, contact, keyPath, manifestPath, signaturePath] =
    filePaths([
      [get("--candidate"), ".json"],
      [get("--publication-approval"), ".json"],
      [get("--contact"), ".json"],
      [get("--private-key"), ".pem"],
      [get("--manifest"), ".json"],
      [get("--signature"), ".sig"],
    ]);
  const revisionText = get("--revision");
  const revision = Number(revisionText);
  if (
    !/^[1-9][0-9]{0,15}$/u.test(revisionText) ||
    !Number.isSafeInteger(revision)
  )
    throw new UsageError();
  const inputs = await bundleInputs(candidate, approval, contact);
  const manifest = createRealCatalogManifest(inputs, {
    revision,
    issuedAt: get("--issued-at"),
    validUntil: get("--valid-until"),
  });
  const bytes = await privateKeyBytes(keyPath);
  try {
    const key = createPrivateKey(
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    );
    if (key.asymmetricKeyType !== "ed25519") throw new UsageError();
    const signature = sign(null, manifest, key);
    const publicKey = Buffer.from(
      createPublicKey(key).export({ type: "spki", format: "pem" }),
    );
    verifyRealCatalogBundle(
      { ...inputs, manifest, signature },
      publicKey,
      new Date().toISOString(),
    );
    // Exclusive writes, not a multi-file transaction. An incomplete pair is unusable.
    await writeNewLocalOutput(manifestPath, manifest);
    await writeNewLocalOutput(signaturePath, signature);
    console.log("Signed bundle written. No selection changed.");
  } finally {
    bytes.fill(0);
  }
}

async function signedBundle(get: (key: string) => string) {
  const [candidate, approval, contact, keyPath, manifest, signature] =
    filePaths([
      [get("--candidate"), ".json"],
      [get("--publication-approval"), ".json"],
      [get("--contact"), ".json"],
      [get("--public-key"), ".pem"],
      [get("--manifest"), ".json"],
      [get("--signature"), ".sig"],
    ]);
  const bundle: RealCatalogBundle = {
    ...(await bundleInputs(candidate, approval, contact)),
    manifest: await readLocalInput(manifest, SMALL_MAX_BYTES),
    signature: await readLocalInput(signature, 64),
  };
  return { bundle, keyPath };
}

function selectionRoot(path: string) {
  if (!isAbsolute(path)) throw new UsageError();
  return path;
}

async function main(argv: string[]) {
  const [command, ...args] = argv;
  if (command === "prepare") return prepare(args);
  if (command === "sign") return signBundle(args);
  if (
    command === "validate" ||
    command === "activate" ||
    command === "replace"
  ) {
    const get = flags(
      args,
      command === "validate" ? signedFlags : [...signedFlags, "--root"],
    );
    const { bundle, keyPath } = await signedBundle(get);
    if (command === "validate") {
      verifyRealCatalogBundle(
        bundle,
        await readLocalInput(keyPath, SMALL_MAX_BYTES),
        new Date().toISOString(),
      );
      console.log(
        "Signature and publication data are valid now. No selection changed.",
      );
    } else {
      const root = selectionRoot(get("--root"));
      const publish =
        command === "activate" ? activateRealSelection : replaceRealSelection;
      await publish(root, keyPath, bundle);
      console.log(
        `Local selection ${command === "activate" ? "activated" : "replaced"}.`,
      );
    }
    return;
  }
  if (command === "init" || command === "withdraw" || command === "status") {
    const get = flags(args, ["--root", "--public-key"]);
    const root = selectionRoot(get("--root"));
    const [keyPath] = filePaths([[get("--public-key"), ".pem"]]);
    if (command === "init") {
      await initializeRealSelection(root, keyPath);
      console.log("Local selection store initialized. No catalog is active.");
    } else if (command === "withdraw") {
      await withdrawRealSelection(root, keyPath);
      console.log("Local selection withdrawn.");
    } else {
      const active = await readRealSelection(root, keyPath);
      console.log(
        `Active revision ${active.revision}. Signature and availability valid now.`,
      );
    }
    return;
  }
  throw new UsageError();
}

void main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof UsageError) {
    console.error(usage);
    process.exitCode = 2;
  } else if (error instanceof InvalidReviewError) {
    console.error(
      "Candidate refused: resolve review findings, require an approved placeholder, and use distinct public identities.",
    );
    process.exitCode = 1;
  } else if (error instanceof RealCatalogError) {
    console.error(`Local catalog command refused: ${error.code}`);
    process.exitCode = 1;
  } else {
    // Do not print raw file content, PEMs, operator paths or parser errors.
    console.error(
      "Local catalog command failed; check the approved inputs and owned paths.",
    );
    process.exitCode = 1;
  }
});
