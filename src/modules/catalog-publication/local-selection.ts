import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, rename, rmdir, unlink } from "node:fs/promises";
import {
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { isExactSyntheticPublication } from "./synthetic-snapshots";
import {
  validatePublicationSnapshot,
  type PublicationCandidateSnapshot,
  type PublicationSnapshotResult,
} from "./validate-snapshot";

export const SELECTION_FILE = "selection.json";
export const SELECTION_LOCK = ".catalog-rehearsal-lock";
export const SELECTION_OWNER_FILE = ".catalog-rehearsal-owner";
const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_BASE64 = 4 * Math.ceil(MAX_INPUT_BYTES / 3);
const MAX_SELECTION_BYTES = 2 * MAX_BASE64 + 512;
const MAX_OWNER_BYTES = 256;
const moduleRepo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export type CatalogSelectionFailure =
  | "invalid_root"
  | "root_already_exists"
  | "lock_held"
  | "unsafe_path"
  | "unsafe_entry"
  | "selection_missing"
  | "selection_invalid"
  | "selection_withdrawn"
  | "selection_already_active"
  | "selection_not_active"
  | "selection_committed_cleanup_failed"
  | "not_synthetic"
  | "io_failed"
  | Extract<PublicationSnapshotResult, { ok: false }>["code"];

export class CatalogSelectionError extends Error {
  constructor(readonly code: CatalogSelectionFailure) {
    super(`Catalog rehearsal: ${code}.`);
    this.name = "CatalogSelectionError";
  }
}

function fail(code: CatalogSelectionFailure): never {
  throw new CatalogSelectionError(code);
}

function errno(error: unknown, code: string) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

function fixedError(error: unknown): never {
  if (error instanceof CatalogSelectionError) throw error;
  return fail("io_failed");
}

function ordinaryAbsolute(value: string): string {
  const win = process.platform === "win32";
  if (
    typeof value !== "string" ||
    value.length > 4096 ||
    !isAbsolute(value) ||
    /^[\\/]{2}/u.test(value) ||
    /[\p{Cc}]/u.test(value) ||
    (win && !/^[A-Za-z]:[\\/]/u.test(value))
  )
    fail("unsafe_path");
  const parts = value
    .slice(parse(value).root.length)
    .split(win ? /[\\/]/u : /\//u);
  if (
    parts.some(
      (part) =>
        part === "." ||
        part === ".." ||
        (win &&
          (/[:<>"|?*]/u.test(part) ||
            /[ .]$/u.test(part) ||
            /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]) *(?:\.|$)/iu.test(
              part,
            ))),
    )
  )
    fail("unsafe_path");
  return resolve(value);
}

function same(left: BigIntStats, right: BigIntStats) {
  return left.ino !== 0n && left.dev === right.dev && left.ino === right.ino;
}

async function stat(path: string) {
  return lstat(path, { bigint: true });
}

async function statIfPresent(path: string) {
  try {
    return await stat(path);
  } catch (error) {
    if (errno(error, "ENOENT")) return undefined;
    throw error;
  }
}

function inside(root: string, value: string) {
  const from = relative(root, value);
  return !isAbsolute(from) && from !== ".." && !from.startsWith(`..${sep}`);
}

/** Requires every ancestor to be an ordinary local directory. This is a
 * private operator-owned directory contract, not sandboxing against OS admins
 * or an adversary able to rename its ancestors concurrently. */
async function checkAncestors(path: string, outsideRepo = false) {
  const root = parse(path).root;
  const dirs = path.slice(root.length).split(sep).slice(0, -1);
  const repos = outsideRepo ? [...new Set([moduleRepo, process.cwd()])] : [];
  if (repos.some((repo) => inside(repo, path))) fail("unsafe_path");
  // At runtime cwd is the Next project; in direct tsx invocations the module
  // location also guards the checkout if the caller launched from elsewhere.
  const repoStats = await Promise.all(repos.map((repo) => statIfPresent(repo)));
  let current = root;
  let entry = await stat(current);
  function check(value: BigIntStats) {
    if (
      !value.isDirectory() ||
      value.ino === 0n ||
      repoStats.some((repo) => repo !== undefined && same(repo, value))
    )
      fail("unsafe_path");
  }
  check(entry);
  for (const part of dirs) {
    current = join(current, part);
    entry = await stat(current);
    check(entry);
  }
  return entry;
}

function regular(entry: BigIntStats) {
  return entry.isFile() && entry.nlink === 1n && entry.ino !== 0n;
}

async function readBounded(path: string, maxBytes: number) {
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > MAX_SELECTION_BYTES
  )
    fail("unsafe_entry");
  const expected = await stat(path);
  if (!regular(expected) || expected.size > BigInt(maxBytes))
    fail("unsafe_entry");
  const flags =
    process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0);
  const file = await open(path, flags);
  try {
    const initial = await file.stat({ bigint: true });
    if (
      !regular(initial) ||
      !same(expected, initial) ||
      initial.size > BigInt(maxBytes)
    )
      fail("unsafe_entry");
    const buffer = Buffer.alloc(maxBytes + 1);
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
    const end = await file.stat({ bigint: true });
    if (
      size > maxBytes ||
      !regular(end) ||
      !same(initial, end) ||
      end.size !== initial.size ||
      BigInt(size) !== end.size ||
      end.mtimeNs !== initial.mtimeNs ||
      end.ctimeNs !== initial.ctimeNs
    )
      fail("unsafe_entry");
    // An open handle is one coherent version even if a cooperating writer
    // replaces the directory entry while the read is in progress.
    return buffer.subarray(0, size);
  } finally {
    await file.close();
  }
}

export async function readLocalInput(
  path: string,
  maxBytes: number,
): Promise<Uint8Array> {
  try {
    const full = ordinaryAbsolute(path);
    await checkAncestors(full);
    return await readBounded(full, maxBytes);
  } catch (error) {
    return fixedError(error);
  }
}

async function writeExclusive(
  path: string,
  bytes: Uint8Array,
  identify?: (entry: BigIntStats) => void,
) {
  const file = await open(path, "wx", 0o600);
  try {
    const entry = await file.stat({ bigint: true });
    if (!regular(entry)) fail("unsafe_entry");
    identify?.(entry);
    await file.writeFile(bytes);
    await file.sync();
    return entry;
  } finally {
    await file.close();
  }
}

export async function writeNewLocalOutput(
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  try {
    const full = ordinaryAbsolute(path);
    await checkAncestors(full, true);
    await writeExclusive(full, bytes);
  } catch (error) {
    if (errno(error, "EEXIST")) fail("unsafe_entry");
    return fixedError(error);
  }
}

function marker(entry: BigIntStats) {
  return Buffer.from(
    `catalog-publication-rehearsal-v1\n${entry.dev}:${entry.ino}\n`,
  );
}

function privateDirectory(entry: BigIntStats) {
  return (
    entry.isDirectory() &&
    entry.ino !== 0n &&
    (process.platform === "win32" ||
      (entry.uid === BigInt(process.geteuid?.() ?? -1) &&
        (entry.mode & 0o077n) === 0n))
  );
}

export async function initializeSelectionRoot(root: string): Promise<void> {
  try {
    const full = ordinaryAbsolute(root);
    await checkAncestors(full, true);
    await mkdir(full, { mode: 0o700 });
    const self = await stat(full);
    if (!privateDirectory(self)) fail("invalid_root");
    // Never adopt existing directories, even those left by a failed init.
    await writeExclusive(join(full, SELECTION_OWNER_FILE), marker(self));
  } catch (error) {
    if (errno(error, "EEXIST")) fail("root_already_exists");
    return fixedError(error);
  }
}

async function readRoot(root: string) {
  const full = ordinaryAbsolute(root);
  await checkAncestors(full, true);
  const self = await statIfPresent(full);
  if (!self || !privateDirectory(self)) fail("invalid_root");
  const owner = join(full, SELECTION_OWNER_FILE);
  if (!(await statIfPresent(owner))) fail("invalid_root");
  if (!(await readBounded(owner, MAX_OWNER_BYTES)).equals(marker(self)))
    fail("invalid_root");
  if (!same(self, await stat(full))) fail("invalid_root");
  return { full, self };
}

type Envelope =
  | { schemaVersion: 1; state: "withdrawn" }
  | {
      schemaVersion: 1;
      state: "selected";
      candidateBase64: string;
      approvalBase64: string;
    };

function selectionBytes(value: Envelope) {
  return Buffer.from(JSON.stringify(value));
}

function decodeBase64(value: string) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_BASE64
  )
    fail("selection_invalid");
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > MAX_INPUT_BYTES || bytes.toString("base64") !== value)
    fail("selection_invalid");
  return bytes;
}

function bytesCopy(value: Uint8Array) {
  if (
    !(value instanceof Uint8Array) ||
    !(value.buffer instanceof ArrayBuffer) ||
    value.byteLength === 0 ||
    value.byteLength > MAX_INPUT_BYTES
  )
    fail("not_synthetic");
  return Buffer.from(Uint8Array.from(value));
}

function validateSynthetic(
  candidate: Uint8Array,
  approval: Uint8Array,
  evaluatedAt: string,
) {
  if (!isExactSyntheticPublication(candidate, approval)) fail("not_synthetic");
  const checked = validatePublicationSnapshot(candidate, approval, evaluatedAt);
  if (!checked.ok) fail(checked.code);
  return checked.snapshot;
}

function parseEnvelope(bytes: Buffer): Envelope {
  let envelope: unknown;
  try {
    envelope = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    return fail("selection_invalid");
  }
  if (
    !envelope ||
    typeof envelope !== "object" ||
    !("schemaVersion" in envelope) ||
    envelope.schemaVersion !== 1 ||
    !("state" in envelope)
  )
    fail("selection_invalid");
  if (envelope.state === "withdrawn") {
    if (!bytes.equals(selectionBytes({ schemaVersion: 1, state: "withdrawn" })))
      fail("selection_invalid");
    return { schemaVersion: 1, state: "withdrawn" };
  }
  if (
    envelope.state !== "selected" ||
    !("candidateBase64" in envelope) ||
    !("approvalBase64" in envelope) ||
    typeof envelope.candidateBase64 !== "string" ||
    typeof envelope.approvalBase64 !== "string"
  )
    fail("selection_invalid");
  const { candidateBase64, approvalBase64 } = envelope;
  if (
    !bytes.equals(
      selectionBytes({
        schemaVersion: 1,
        state: "selected",
        candidateBase64,
        approvalBase64,
      }),
    )
  )
    fail("selection_invalid");
  return {
    schemaVersion: 1,
    state: "selected",
    candidateBase64,
    approvalBase64,
  };
}

function unpackSelected(envelope: Extract<Envelope, { state: "selected" }>) {
  return [
    decodeBase64(envelope.candidateBase64),
    decodeBase64(envelope.approvalBase64),
  ] as const;
}

export async function readSelection(
  root: string,
  evaluatedAt: string,
): Promise<PublicationCandidateSnapshot> {
  try {
    const { full, self } = await readRoot(root);
    const path = join(full, SELECTION_FILE);
    const lock = join(full, SELECTION_LOCK);
    if (await statIfPresent(lock)) fail("lock_held");
    let bytes: Buffer;
    try {
      bytes = await readBounded(path, MAX_SELECTION_BYTES);
    } catch (error) {
      if (errno(error, "ENOENT")) fail("selection_missing");
      throw error;
    }
    if (!same(self, await stat(full))) fail("invalid_root");
    if (await statIfPresent(lock)) fail("lock_held");
    const envelope = parseEnvelope(bytes);
    if (envelope.state === "withdrawn") fail("selection_withdrawn");
    return validateSynthetic(...unpackSelected(envelope), evaluatedAt);
  } catch (error) {
    return fixedError(error);
  }
}

async function replaceSelection(
  root: string,
  envelope: Envelope,
  operation: "activate" | "replace" | "withdraw",
) {
  const { full, self } = await readRoot(root);
  const lock = join(full, SELECTION_LOCK);
  const target = join(full, SELECTION_FILE);
  const pending = join(full, `.catalog-rehearsal-pending-${randomUUID()}`);
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (errno(error, "EEXIST")) fail("lock_held");
    throw error;
  }
  const held = await stat(lock);
  if (!privateDirectory(held)) fail("unsafe_entry");
  let staged: BigIntStats | undefined;
  let committed = false;
  try {
    const prior = await statIfPresent(target);
    if (prior && !regular(prior)) fail("unsafe_entry");
    if (operation !== "withdraw") {
      const previous = prior
        ? parseEnvelope(await readBounded(target, MAX_SELECTION_BYTES))
        : undefined;
      if (operation === "activate" && previous?.state === "selected")
        fail("selection_already_active");
      if (operation === "replace") {
        if (previous?.state !== "selected") fail("selection_not_active");
        // Recognition is separate from freshness: replace may deliberately
        // supersede an expired but exact synthetic selection.
        if (!isExactSyntheticPublication(...unpackSelected(previous)))
          fail("not_synthetic");
      }
    }
    const written = await writeExclusive(
      pending,
      selectionBytes(envelope),
      (entry) => {
        staged = entry;
      },
    );
    const seen = await statIfPresent(target);
    const stagedNow = await stat(pending);
    if (
      !same(self, await stat(full)) ||
      !same(held, await stat(lock)) ||
      !regular(stagedNow) ||
      !same(written, stagedNow) ||
      (prior
        ? !seen || !regular(seen) || !same(prior, seen)
        : seen !== undefined)
    )
      fail("unsafe_entry");
    // Same-directory replacement only. Never unlink the old selection or
    // recover a stale lock or stage. On a rename error the previous state stays.
    await rename(pending, target);
    committed = true;
    staged = undefined;
  } finally {
    try {
      if (!same(self, await stat(full)) || !same(held, await stat(lock)))
        fail("unsafe_entry");
      if (staged) {
        const current = await statIfPresent(pending);
        if (current) {
          if (!regular(current) || !same(staged, current)) fail("unsafe_entry");
          await unlink(pending);
        }
      }
      await rmdir(lock);
    } catch (error) {
      // Never say the old selection survived if rename already committed.
      if (committed) fail("selection_committed_cleanup_failed");
      throw error;
    }
  }
}

async function selectSynthetic(
  root: string,
  candidateBytes: Uint8Array,
  approvalBytes: Uint8Array,
  evaluatedAt: string,
  operation: "activate" | "replace",
): Promise<PublicationCandidateSnapshot> {
  try {
    const candidate = bytesCopy(candidateBytes);
    const approval = bytesCopy(approvalBytes);
    const snapshot = validateSynthetic(candidate, approval, evaluatedAt);
    await replaceSelection(
      root,
      {
        schemaVersion: 1,
        state: "selected",
        candidateBase64: candidate.toString("base64"),
        approvalBase64: approval.toString("base64"),
      },
      operation,
    );
    return snapshot;
  } catch (error) {
    return fixedError(error);
  }
}

export function activateSelection(
  root: string,
  candidate: Uint8Array,
  approval: Uint8Array,
  evaluatedAt: string,
) {
  return selectSynthetic(root, candidate, approval, evaluatedAt, "activate");
}

export function replaceActiveSelection(
  root: string,
  candidate: Uint8Array,
  approval: Uint8Array,
  evaluatedAt: string,
) {
  return selectSynthetic(root, candidate, approval, evaluatedAt, "replace");
}

export async function withdrawSelection(root: string): Promise<void> {
  try {
    await replaceSelection(
      root,
      { schemaVersion: 1, state: "withdrawn" },
      "withdraw",
    );
  } catch (error) {
    return fixedError(error);
  }
}
