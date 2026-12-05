import { extname } from "node:path";
import { MAX_INPUT_BYTES } from "../src/modules/catalog-intake/validate";
import {
  MAX_APPROVAL_BYTES,
  reviewCatalogSnapshot,
} from "../src/modules/catalog-intake/snapshot-review";
import {
  readLocalInput,
  writeNewLocalOutput,
} from "../src/modules/catalog-publication/local-selection";

const marker = "REVIEW ONLY — NOT PUBLISHED";
const usage =
  "Usage: pnpm exec tsx scripts/review-catalog-metadata.ts --input <absolute.csv> --approvals <absolute.json> [--output <new-absolute.json>]";

async function main(args: string[]): Promise<number> {
  console.log(marker);
  if (
    (args.length !== 4 && args.length !== 6) ||
    args[0] !== "--input" ||
    args[2] !== "--approvals" ||
    (args.length === 6 && args[4] !== "--output") ||
    extname(args[1] ?? "").toLowerCase() !== ".csv" ||
    extname(args[3] ?? "").toLowerCase() !== ".json" ||
    (args.length === 6 && extname(args[5] ?? "").toLowerCase() !== ".json")
  ) {
    console.error(usage);
    return 2;
  }
  try {
    const intake = await readLocalInput(args[1], MAX_INPUT_BYTES);
    const approvals = await readLocalInput(args[3], MAX_APPROVAL_BYTES);
    const result = reviewCatalogSnapshot(intake, approvals, {
      contentPolicy: "metadata-only-v2",
    });
    const {
      intakeRows,
      productCount,
      offerCount,
      blockedProducts,
      blockedOffers,
    } = result.summary;
    console.log(
      `Rows: ${intakeRows}. Eligible products: ${productCount}; offers: ${offerCount}. Blocked products: ${blockedProducts}; offers: ${blockedOffers}. Intake findings: ${result.intake.findings.length}; review findings: ${result.findings.length}.`,
    );
    if (args.length === 6) {
      await writeNewLocalOutput(
        args[5],
        Buffer.from(`${JSON.stringify(result, null, 2)}\n`, "utf8"),
      );
      console.log("Private review written at the requested new path.");
    }
    return result.status === "reviewed" &&
      !result.findings.length &&
      !result.intake.findings.length &&
      productCount > 0 &&
      offerCount > 0
      ? 0
      : 1;
  } catch {
    console.error(
      "Could not read the explicit local inputs or exclusively create the private output. Existing files are not overwritten.",
    );
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
