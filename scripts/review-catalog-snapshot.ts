import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { extname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_APPROVAL_BYTES,
  reviewCatalogSnapshot,
} from "../src/modules/catalog-intake/snapshot-review";
import { MAX_INPUT_BYTES } from "../src/modules/catalog-intake/validate";

const designation = "REVIEW ONLY — NOT PUBLISHED";
const repositoryPath = fileURLToPath(new URL("../", import.meta.url));
const usage =
  "Usage: pnpm exec tsx scripts/review-catalog-snapshot.ts --input <local.csv> --approvals <local.json> [--output <new-private.json>]";
class CliError extends Error {}

function localPath(value: string, extension: string): string {
  const drive = process.platform === "win32" && /^[a-z]:[\\/]/iu.test(value);
  if (
    !value ||
    /^(?:--|[\\/]{2})/u.test(value) ||
    (!drive && /^[a-z][a-z\d+.-]*:/iu.test(value)) ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    extname(value).toLowerCase() !== extension
  ) {
    throw new CliError(`Supply an explicit local ${extension} path.`);
  }
  if (process.platform === "win32") {
    const parts = (drive ? value.slice(3) : value).split(/[\\/]/u);
    if (
      parts.some(
        (part) =>
          /[:<>"|?*]/u.test(part) ||
          (/\p{White_Space}$|\.$/u.test(part) &&
            part !== "." &&
            part !== "..") ||
          /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]) *(?:\.|$)/iu.test(part),
      )
    ) {
      throw new CliError(
        "Device names and alternate streams are not supported.",
      );
    }
  }
  const path = resolve(value);
  if (/^[\\/]{2}/u.test(path))
    throw new CliError("Network paths are not supported.");
  return path;
}

function parseArgs(args: readonly string[]) {
  if (
    (args.length !== 4 && args.length !== 6) ||
    args[0] !== "--input" ||
    args[2] !== "--approvals" ||
    (args.length === 6 && args[4] !== "--output")
  ) {
    throw new CliError(usage);
  }
  const output = args.length === 6 ? localPath(args[5], ".json") : undefined;
  if (output) {
    const fromRepo = relative(repositoryPath, output);
    if (
      !isAbsolute(fromRepo) &&
      fromRepo !== ".." &&
      !fromRepo.startsWith(`..${sep}`)
    ) {
      throw new CliError(
        "The private review output must be outside the repository.",
      );
    }
  }
  return {
    intake: localPath(args[1], ".csv"),
    approvals: localPath(args[3], ".json"),
    output,
  };
}

async function inspectAncestors(path: string, privateOutput = false) {
  const repo = privateOutput
    ? await lstat(repositoryPath, { bigint: true })
    : undefined;
  if (repo && (!repo.isDirectory() || repo.ino === 0n)) {
    throw new CliError("Could not establish repository directory identity.");
  }
  const { root } = parse(path);
  let current = root;
  for (const part of ["", ...path.slice(root.length).split(sep).slice(0, -1)]) {
    current = resolve(current, part);
    const ancestor = await lstat(current, { bigint: true });
    if (!ancestor.isDirectory()) {
      throw new CliError(
        "Path ancestors must be ordinary directories, not links.",
      );
    }
    if (
      repo &&
      (ancestor.ino === 0n ||
        (ancestor.dev === repo.dev && ancestor.ino === repo.ino))
    ) {
      throw new CliError(
        "The private review output must be verifiably outside the repository.",
      );
    }
  }
}

async function readInput(path: string, limit: number) {
  try {
    await inspectAncestors(path);
    const expected = await lstat(path);
    if (!expected.isFile())
      throw new CliError("Inputs must be ordinary local files.");
    const safeFlags =
      process.platform === "win32"
        ? 0
        : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const file = await open(path, constants.O_RDONLY | safeFlags);
    try {
      const before = await file.stat();
      if (
        !before.isFile() ||
        before.dev !== expected.dev ||
        before.ino !== expected.ino
      ) {
        throw new CliError("An input changed before it could be read safely.");
      }
      // Give the reviewer a bounded sentinel to render a classified limit error.
      const buffer = Buffer.alloc(limit + 1);
      if (before.size > limit) return buffer;
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await file.read(
          buffer,
          size,
          buffer.length - size,
          size,
        );
        if (!bytesRead) break;
        size += bytesRead;
      }
      const after = await file.stat();
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        throw new CliError(
          "An input changed during review; use stable copies.",
        );
      }
      return buffer.subarray(0, size);
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("Could not read an explicitly supplied local input.");
  }
}

async function writeReview(path: string, report: string) {
  try {
    await inspectAncestors(path, true);
    const file = await open(path, "wx", 0o600);
    try {
      await file.writeFile(report, "utf8");
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new CliError(
        "Output already exists. Choose a new path; nothing was overwritten.",
      );
    }
    if (error instanceof CliError) throw error;
    throw new CliError(
      "Could not write the private review. If a partial file exists, do not use it.",
    );
  }
}

async function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    const csv = await readInput(args.intake, MAX_INPUT_BYTES);
    const approvals = await readInput(args.approvals, MAX_APPROVAL_BYTES);
    const result = reviewCatalogSnapshot(csv, approvals);
    const {
      intakeRows,
      productCount,
      offerCount,
      blockedProducts,
      blockedOffers,
    } = result.summary;
    const intakeFindings = result.intake.findings.length;
    console.log(designation);
    console.log(
      `Rows: ${intakeRows}. Eligible products: ${productCount}; offers: ${offerCount}. Blocked products: ${blockedProducts}; offers: ${blockedOffers}. Intake findings: ${intakeFindings}; review findings: ${result.findings.length}.`,
    );
    if (args.output) {
      await writeReview(args.output, `${JSON.stringify(result, null, 2)}\n`);
      console.log("Private review written at the requested path.");
    }
    return result.status === "reviewed" &&
      result.findings.length === 0 &&
      intakeFindings === 0 &&
      productCount > 0 &&
      offerCount > 0
      ? 0
      : 1;
  } catch (error) {
    console.error(designation);
    console.error(
      error instanceof CliError
        ? error.message
        : "Catalog snapshot review could not complete.",
    );
    return 2;
  }
}

process.exitCode = await main();
