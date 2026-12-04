import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { extname, parse, resolve, sep } from "node:path";
import {
  MAX_INPUT_BYTES,
  renderCatalogPreview,
  validateCatalogIntake,
} from "../src/modules/catalog-intake/validate";

const USAGE =
  "Usage: pnpm exec tsx scripts/preview-catalog-intake.ts --input <local.csv> [--preview <new-local.html>]";

class IntakeCliError extends Error {}

function parseArgs(args: readonly string[]) {
  if (args.length !== 2 && args.length !== 4) throw new IntakeCliError(USAGE);
  if (args[0] !== "--input" || (args.length === 4 && args[2] !== "--preview")) {
    throw new IntakeCliError(USAGE);
  }
  return {
    input: localPath(args[1], ".csv"),
    preview: args.length === 4 ? localPath(args[3], ".html") : undefined,
  };
}

function localPath(value: string, extension: string) {
  // Reject URLs, remote/device paths and, on Windows, alternate data streams
  // and ambiguous device names instead of letting the OS reinterpret them.
  const hasDrive = process.platform === "win32" && /^[a-z]:[\\/]/iu.test(value);
  if (
    !value ||
    /^(?:--|[\\/]{2})/u.test(value) ||
    (!hasDrive && /^[a-z][a-z\d+.-]*:/iu.test(value)) ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    extname(value).toLowerCase() !== extension
  ) {
    throw new IntakeCliError(`Supply an explicit local ${extension} path.`);
  }
  if (process.platform === "win32") {
    const components = (hasDrive ? value.slice(3) : value).split(/[\\/]/u);
    if (
      components.some(
        (part) =>
          /[:<>"|?*]/u.test(part) ||
          (/\p{White_Space}$|\.$/u.test(part) &&
            part !== "." &&
            part !== "..") ||
          /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]) *(?:\.|$)/iu.test(part),
      )
    ) {
      throw new IntakeCliError(`Supply an explicit local ${extension} path.`);
    }
  }
  const path = resolve(value);
  if (/^[\\/]{2}/u.test(path)) {
    throw new IntakeCliError("Network paths are not supported.");
  }
  return path;
}

async function inspectPath(path: string, input: boolean) {
  const { root } = parse(path);
  const components = path.slice(root.length).split(sep);
  let current = root;
  if (!(await lstat(root)).isDirectory()) {
    throw new IntakeCliError("The local path root is not a directory.");
  }
  for (const part of components.slice(0, -1)) {
    current = resolve(current, part);
    if (!(await lstat(current)).isDirectory()) {
      throw new IntakeCliError(
        "Path ancestors must be ordinary directories, not links.",
      );
    }
  }
  if (!input) return;
  const stat = await lstat(path);
  if (!stat.isFile()) {
    throw new IntakeCliError(
      "Input must be a regular CSV file, not a link or device.",
    );
  }
  return stat;
}

async function readInput(path: string) {
  try {
    const expected = await inspectPath(path, true);
    if (!expected)
      throw new IntakeCliError("A regular input file is required.");
    const optionalFlags =
      process.platform === "win32"
        ? 0
        : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await open(path, constants.O_RDONLY | optionalFlags);
    try {
      const before = await handle.stat();
      if (
        !before.isFile() ||
        before.dev !== expected.dev ||
        before.ino !== expected.ino
      ) {
        throw new IntakeCliError(
          "Input changed before it could be read safely.",
        );
      }
      // The validator owns the input-size policy. Give it a bounded sentinel
      // byte count for oversized files, without ever loading the rest.
      const buffer = Buffer.alloc(MAX_INPUT_BYTES + 1);
      if (before.size > MAX_INPUT_BYTES) return buffer;
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(
          buffer,
          size,
          buffer.length - size,
          size,
        );
        if (!bytesRead) break;
        size += bytesRead;
      }
      const after = await handle.stat();
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        throw new IntakeCliError(
          "Input changed while being read; validate a stable copy.",
        );
      }
      return buffer.subarray(0, size);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof IntakeCliError) throw error;
    throw new IntakeCliError(
      "Could not read the explicitly supplied local CSV file.",
    );
  }
}

async function writePreview(path: string, html: string) {
  try {
    await inspectPath(path, false);
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.writeFile(html, "utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new IntakeCliError(
        "Preview path already exists; choose a new file. No overwrite was performed.",
      );
    }
    if (error instanceof IntakeCliError) throw error;
    throw new IntakeCliError(
      "Could not create the requested preview. If a partial file was created, review it before removing it.",
    );
  }
}

async function main() {
  try {
    const { input, preview } = parseArgs(process.argv.slice(2));
    const result = validateCatalogIntake(await readInput(input));
    const { rows, works, editions, offers, errors, holds, draftComplete } =
      result.summary;
    console.log("Cá Tỏ BookStore — DRAFT / NOT PUBLISHED");
    console.log(
      `Rows processed: ${rows} | Distinct works: ${works} | Distinct editions: ${editions} | Distinct offers: ${offers}`,
    );
    console.log(
      `Errors: ${errors} | Review holds: ${holds} | Draft-complete rows: ${draftComplete}`,
    );
    for (const { row, field, severity, code, message } of result.findings) {
      const location = row === 0 ? "File" : `Row ${row}`;
      console.log(
        `${location} [${field}] ${severity.toUpperCase()} ${code}: ${message}`,
      );
    }
    if (preview && result.parsed) {
      await writePreview(preview, renderCatalogPreview(result));
      console.log("Draft preview created at the requested output path.");
    } else if (preview) {
      console.log(
        "No preview written: the file could not be parsed as the supported CSV schema.",
      );
    }
    return errors ? 1 : holds ? 3 : 0;
  } catch (error) {
    console.error(
      error instanceof IntakeCliError
        ? error.message
        : "Catalog intake could not complete.",
    );
    return 2;
  }
}

process.exitCode = await main();
