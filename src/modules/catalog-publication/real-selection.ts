import {
  createHash,
  createPublicKey,
  randomUUID,
  verify,
  type KeyObject,
} from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, rename, rmdir, unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  validatePublicationSnapshot,
  type PublicationCandidateSnapshot,
} from "./validate-snapshot";

export const REAL_SELECTION_FILE = "real-selection.json";
export const REAL_SELECTION_LOCK = ".real-selection-lock";
const PURPOSE = "ca-to-bookstore:real-catalog:publish:v1";
const MARKER = ".real-selection-store";
const MAX_DOC = 1024 * 1024;
const MAX_CONTACT = 1024;
const MAX_MANIFEST = 4096;
const MAX_KEY = 4096;
const MAX_STATE = 2 * Math.ceil(MAX_DOC / 3) * 4 + 8192;
const SOURCE_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

export type RealCatalogContact = Readonly<{
  schemaVersion: 1;
  provider: "messenger";
  url: string;
}>;
export type RealCatalogDocuments = Readonly<{
  candidate: Uint8Array;
  approval: Uint8Array;
  contact: Uint8Array;
}>;
export type RealCatalogBundle = RealCatalogDocuments &
  Readonly<{
    manifest: Uint8Array;
    signature: Uint8Array;
  }>;
export type RealCatalogSelection = Readonly<{
  snapshot: PublicationCandidateSnapshot;
  contact: RealCatalogContact;
  revision: number;
}>;

type Manifest = Readonly<{
  schemaVersion: 1;
  purpose: typeof PURPOSE;
  revision: number;
  snapshotId: string;
  candidateSha256: string;
  approvalSha256: string;
  contactSha256: string;
  issuedAt: string;
  validUntil: string;
}>;

export class RealCatalogError extends Error {
  constructor(readonly code: string) {
    super(`Real catalog: ${code}.`);
    this.name = "RealCatalogError";
  }
}

function fail(code: string): never {
  throw new RealCatalogError(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function json(bytes: Uint8Array, code: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail(code);
  }
  if (!isRecord(value)) fail(code);
  return value;
}

function encode(value: object) {
  return Buffer.from(JSON.stringify(value), "utf8");
}

function copy(bytes: Uint8Array, max: number, code: string) {
  if (
    !(bytes instanceof Uint8Array) ||
    !(bytes.buffer instanceof ArrayBuffer) ||
    bytes.byteLength < 1 ||
    bytes.byteLength > max
  )
    fail(code);
  return Buffer.from(bytes);
}

function hash(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

function time(value: unknown): number {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value)
  )
    fail("invalid_time");
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value)
    fail("invalid_time");
  return parsed;
}

function isRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function contactValue(bytes: Uint8Array): RealCatalogContact {
  const value = json(bytes, "invalid_contact");
  if (
    Object.keys(value).length !== 3 ||
    value.schemaVersion !== 1 ||
    value.provider !== "messenger" ||
    typeof value.url !== "string" ||
    !/^https:\/\/m\.me\/[A-Za-z0-9](?:[A-Za-z0-9.]{0,62}[A-Za-z0-9])?(?![\s\S])/u.test(
      value.url,
    ) ||
    value.url.includes("..")
  )
    fail("invalid_contact");
  // JSON.parse by itself would accept duplicate keys. Compare to an exact
  // canonical encoding, allowing only the conventional optional final LF.
  const contact = {
    schemaVersion: 1,
    provider: "messenger",
    url: value.url,
  } as const;
  const canonical = JSON.stringify(contact);
  const text = Buffer.from(bytes).toString("utf8");
  if (text !== canonical && text !== `${canonical}\n`) fail("invalid_contact");
  return contact;
}

function checkedDocuments(docs: RealCatalogDocuments, evaluatedAt: string) {
  const result = validatePublicationSnapshot(
    docs.candidate,
    docs.approval,
    evaluatedAt,
  );
  if (!result.ok) fail(result.code);
  if (
    /^synthetic(?:-|$)/iu.test(result.snapshot.snapshotId) ||
    result.snapshot.products.some(
      (product) => product.cover.kind !== "placeholder",
    )
  )
    fail("invalid_real_candidate");
  return { snapshot: result.snapshot, contact: contactValue(docs.contact) };
}

function ownedDocuments(input: RealCatalogDocuments) {
  return {
    candidate: copy(input.candidate, MAX_DOC, "invalid_candidate_bytes"),
    approval: copy(input.approval, MAX_DOC, "invalid_approval_bytes"),
    contact: copy(input.contact, MAX_CONTACT, "invalid_contact"),
  };
}

function manifestValue(
  docs: RealCatalogDocuments,
  revision: number,
  snapshotId: string,
  issuedAt: string,
  validUntil: string,
): Manifest {
  if (!isRevision(revision)) fail("invalid_revision");
  const start = time(issuedAt);
  const end = time(validUntil);
  // The existing validator validates approval shape before this is called.
  const approval = json(docs.approval, "invalid_approval");
  if (
    start < time(approval.approvedAt) ||
    end <= start ||
    end > time(approval.validUntil)
  )
    fail("invalid_manifest_window");
  return {
    schemaVersion: 1,
    purpose: PURPOSE,
    revision,
    snapshotId,
    candidateSha256: hash(docs.candidate),
    approvalSha256: hash(docs.approval),
    contactSha256: hash(docs.contact),
    issuedAt,
    validUntil,
  };
}

/** Prepare bytes for an external owner signer. This neither signs nor activates. */
export function createRealCatalogManifest(
  input: RealCatalogDocuments,
  options: { revision: number; issuedAt: string; validUntil: string },
): Buffer {
  const docs = ownedDocuments(input);
  time(options.issuedAt);
  const { snapshot } = checkedDocuments(docs, options.issuedAt);
  return encode(
    manifestValue(
      docs,
      options.revision,
      snapshot.snapshotId,
      options.issuedAt,
      options.validUntil,
    ),
  );
}

function trustedKey(bytes: Uint8Array) {
  const pem = copy(bytes, MAX_KEY, "invalid_public_key").toString("utf8");
  // Only SPKI public PEM; createPublicKey would also accept private PEM by default.
  if (
    !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----(?:\r?\n)?(?![\s\S])/u.test(
      pem,
    )
  )
    fail("invalid_public_key");
  let key: KeyObject;
  try {
    key = createPublicKey(pem);
  } catch {
    return fail("invalid_public_key");
  }
  if (key.asymmetricKeyType !== "ed25519") fail("invalid_public_key");
  return key;
}

function ownedBundle(input: RealCatalogBundle) {
  const signature = copy(input.signature, 64, "invalid_signature");
  if (signature.length !== 64) fail("invalid_signature");
  return {
    ...ownedDocuments(input),
    manifest: copy(input.manifest, MAX_MANIFEST, "invalid_manifest"),
    signature,
  };
}

type OwnedBundle = ReturnType<typeof ownedBundle>;

function verifyBundle(
  bundle: OwnedBundle,
  key: KeyObject,
  evaluatedAt?: string,
): RealCatalogSelection {
  if (!verify(null, bundle.manifest, key, bundle.signature))
    fail("invalid_signature");
  const m = json(bundle.manifest, "invalid_manifest");
  if (
    !isRevision(m.revision) ||
    typeof m.issuedAt !== "string" ||
    typeof m.validUntil !== "string"
  )
    fail("invalid_manifest");
  // Without an evaluation time, authenticate old state as of issuance for its
  // high-water mark only. Never return that result through the reader.
  const checkedAt = evaluatedAt ?? m.issuedAt;
  if (
    time(checkedAt) < time(m.issuedAt) ||
    time(checkedAt) >= time(m.validUntil)
  )
    fail("manifest_inactive");
  const { snapshot, contact } = checkedDocuments(bundle, checkedAt);
  const canonical = encode(
    manifestValue(
      bundle,
      m.revision,
      snapshot.snapshotId,
      m.issuedAt,
      m.validUntil,
    ),
  );
  if (!bundle.manifest.equals(canonical)) fail("manifest_binding_mismatch");
  return { snapshot, contact, revision: m.revision };
}

export function verifyRealCatalogBundle(
  input: RealCatalogBundle,
  publicKeyPem: Uint8Array,
  evaluatedAt: string,
): RealCatalogSelection {
  time(evaluatedAt);
  return verifyBundle(
    ownedBundle(input),
    trustedKey(publicKeyPem),
    evaluatedAt,
  );
}

function ordinaryAbsolute(path: string) {
  const win = process.platform === "win32";
  if (
    !isAbsolute(path) ||
    path.length > 4096 ||
    /^[\\/]{2}/u.test(path) ||
    /\p{Cc}/u.test(path) ||
    (win && !/^[A-Za-z]:[\\/]/u.test(path))
  )
    fail("unsafe_path");
  const parts = path
    .slice(parse(path).root.length)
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
  return resolve(path);
}

function inside(dir: string, path: string) {
  const from = relative(dir, path);
  return (
    from === "" ||
    (!isAbsolute(from) && from !== ".." && !from.startsWith(`..${sep}`))
  );
}

function same(a: BigIntStats, b: BigIntStats) {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function stat(path: string) {
  return lstat(path, { bigint: true });
}

function isCode(error: unknown, code: string) {
  return isRecord(error) && error.code === code;
}

async function maybeStat(path: string) {
  try {
    return await stat(path);
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

function isFile(s: BigIntStats) {
  return s.isFile() && s.ino !== 0n && s.nlink === 1n;
}

function isDirectory(s: BigIntStats) {
  return s.isDirectory() && s.ino !== 0n;
}

function notPubliclyWritable(s: BigIntStats) {
  return process.platform === "win32" || (s.mode & 0o022n) === 0n;
}

function protectedAncestor(s: BigIntStats) {
  // Typical /tmp is root-owned and sticky; the isolated child stays private.
  return notPubliclyWritable(s) || (s.uid === 0n && (s.mode & 0o1000n) !== 0n);
}

async function verifyAncestors(path: string) {
  const excluded = [...new Set([process.cwd(), SOURCE_ROOT])];
  if (excluded.some((root) => inside(root, path))) fail("unsafe_path");
  const excludedIdentities = await Promise.all(excluded.map(maybeStat));
  const root = parse(path).root;
  let where = root;
  const parts = path.slice(root.length).split(sep).slice(0, -1);
  for (const part of ["", ...parts]) {
    where = join(where, part);
    const ancestor = await stat(where);
    if (
      !isDirectory(ancestor) ||
      !protectedAncestor(ancestor) ||
      excludedIdentities.some((entry) => entry && same(ancestor, entry))
    )
      fail("unsafe_path");
  }
}

async function boundedRead(path: string, max: number) {
  const expected = await stat(path);
  if (
    !isFile(expected) ||
    !notPubliclyWritable(expected) ||
    expected.size < 1n ||
    expected.size > BigInt(max)
  )
    fail("unsafe_file");
  const flags =
    process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await open(path, flags);
  try {
    const first = await file.stat({ bigint: true });
    if (
      !isFile(first) ||
      !same(first, expected) ||
      !notPubliclyWritable(first) ||
      first.size !== expected.size
    )
      fail("unsafe_file");
    const buffer = Buffer.alloc(Number(expected.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (
      BigInt(offset) !== expected.size ||
      !isFile(after) ||
      !same(first, after) ||
      !notPubliclyWritable(after) ||
      after.size !== first.size ||
      after.mtimeNs !== first.mtimeNs ||
      after.ctimeNs !== first.ctimeNs
    )
      fail("unsafe_file");
    return buffer.subarray(0, offset);
  } finally {
    await file.close();
  }
}

async function writeExclusive(
  path: string,
  data: Uint8Array,
  setIdentity?: (s: BigIntStats) => void,
) {
  const handle = await open(path, "wx", 0o640);
  try {
    const s = await handle.stat({ bigint: true });
    if (!isFile(s)) fail("unsafe_file");
    setIdentity?.(s);
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function trustedPaths(rootPath: string, keyPath: string) {
  const root = ordinaryAbsolute(rootPath);
  const keyFile = ordinaryAbsolute(keyPath);
  if (inside(root, keyFile) || inside(keyFile, root)) fail("unseparated_trust");
  await verifyAncestors(root);
  await verifyAncestors(keyFile);
  const key = trustedKey(await boundedRead(keyFile, MAX_KEY));
  return { root, key };
}

function markerValue(root: BigIntStats, key: KeyObject) {
  return Buffer.from(
    `ca-to-bookstore-real-selection-v1\n${root.dev}:${root.ino}\n${hash(key.export({ type: "spki", format: "der" }))}\n`,
    "utf8",
  );
}

async function configuredRoot(rootPath: string, keyPath: string) {
  const { root, key } = await trustedPaths(rootPath, keyPath);
  const identity = await stat(root);
  if (!isDirectory(identity) || !notPubliclyWritable(identity))
    fail("unsafe_root");
  if (
    !(await boundedRead(join(root, MARKER), 256)).equals(
      markerValue(identity, key),
    )
  )
    fail("unsafe_root");
  return { root, key, identity };
}

type State =
  | { revision: number; state: "withdrawn" }
  | { state: "selected"; bundle: OwnedBundle };

function stateBytes(state: State) {
  if (state.state === "withdrawn")
    return encode({
      schemaVersion: 1,
      state: "withdrawn",
      revision: state.revision,
    });
  const b = state.bundle;
  return encode({
    schemaVersion: 1,
    state: "selected",
    candidate: b.candidate.toString("base64"),
    approval: b.approval.toString("base64"),
    contact: b.contact.toString("base64"),
    manifest: b.manifest.toString("base64"),
    signature: b.signature.toString("base64"),
  });
}

function fromBase64(value: unknown, max: number) {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > Math.ceil(max / 3) * 4
  )
    fail("invalid_selection");
  const bytes = Buffer.from(value, "base64");
  if (
    bytes.length < 1 ||
    bytes.length > max ||
    bytes.toString("base64") !== value
  )
    fail("invalid_selection");
  return bytes;
}

function parseState(bytes: Buffer): State {
  const value = json(bytes, "invalid_selection");
  let state: State;
  if (
    value.state === "withdrawn" &&
    (value.revision === 0 || isRevision(value.revision))
  ) {
    state = { state: "withdrawn", revision: value.revision };
  } else if (value.state === "selected") {
    state = {
      state: "selected",
      bundle: ownedBundle({
        candidate: fromBase64(value.candidate, MAX_DOC),
        approval: fromBase64(value.approval, MAX_DOC),
        contact: fromBase64(value.contact, MAX_CONTACT),
        manifest: fromBase64(value.manifest, MAX_MANIFEST),
        signature: fromBase64(value.signature, 64),
      }),
    };
  } else {
    return fail("invalid_selection");
  }
  if (!bytes.equals(stateBytes(state))) fail("invalid_selection");
  return state;
}

async function sanitized<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof RealCatalogError) throw error;
    if (isCode(error, "ENOENT")) fail("selection_unavailable");
    if (isCode(error, "EEXIST")) fail("already_exists");
    return fail("io_failed");
  }
}

/** Initialize once at an operator-controlled path, never adopt an existing dir.
 * Missing/corrupt state is not an implicit reset of the high-water revision. */
export function initializeRealSelection(rootPath: string, keyPath: string) {
  return sanitized(async () => {
    const { root, key } = await trustedPaths(rootPath, keyPath);
    await mkdir(root, { mode: 0o750 });
    const identity = await stat(root);
    if (!isDirectory(identity) || !notPubliclyWritable(identity))
      fail("unsafe_root");
    await writeExclusive(
      join(root, REAL_SELECTION_FILE),
      stateBytes({ state: "withdrawn", revision: 0 }),
    );
    await writeExclusive(join(root, MARKER), markerValue(identity, key));
  });
}

export function readRealSelection(
  rootPath: string,
  keyPath: string,
  evaluatedAt?: string,
) {
  return sanitized(async () => {
    const { root, key, identity } = await configuredRoot(rootPath, keyPath);
    const lock = join(root, REAL_SELECTION_LOCK);
    const target = join(root, REAL_SELECTION_FILE);
    if (await maybeStat(lock)) fail("selection_busy");
    const before = await stat(target);
    const state = parseState(await boundedRead(target, MAX_STATE));
    if (state.state !== "selected") fail("selection_withdrawn");
    const verified = verifyBundle(
      state.bundle,
      key,
      evaluatedAt ?? new Date().toISOString(),
    );
    // A cooperating writer may have completed an entire replacement while
    // validation ran. Publish neither a stale descriptor nor a fallback.
    if (!same(identity, await stat(root)) || (await maybeStat(lock)))
      fail("selection_busy");
    const after = await stat(target);
    if (
      !isFile(after) ||
      !notPubliclyWritable(after) ||
      !same(before, after) ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      fail("selection_busy");
    return verified;
  });
}

/** Atomic on the same tested local filesystem. This is not protection against
 * privileged/out-of-band directory replacement, restores, or power loss. A
 * lock left by a dead operator fails closed; never auto-clear it. */
function mutate(
  rootPath: string,
  keyPath: string,
  operation: "activate" | "replace" | "withdraw",
  bundle?: OwnedBundle,
  evaluatedAt?: string,
) {
  return sanitized(async () => {
    const { root, key, identity } = await configuredRoot(rootPath, keyPath);
    const lock = join(root, REAL_SELECTION_LOCK);
    const target = join(root, REAL_SELECTION_FILE);
    const temp = join(root, `.real-selection-${randomUUID()}.pending`);
    try {
      await mkdir(lock, { mode: 0o750 });
    } catch (error) {
      if (isCode(error, "EEXIST")) fail("selection_busy");
      throw error;
    }
    const held = await stat(lock);
    if (!isDirectory(held) || !notPubliclyWritable(held))
      fail("selection_busy");
    let staged: BigIntStats | undefined;
    let committed = false;
    try {
      const prior = await stat(target);
      const current = parseState(await boundedRead(target, MAX_STATE));
      const currentRevision =
        current.state === "selected"
          ? verifyBundle(current.bundle, key).revision
          : current.revision;
      if (
        (operation === "activate" && current.state !== "withdrawn") ||
        (operation === "replace" && current.state !== "selected")
      )
        fail("invalid_transition");
      let next: State = { state: "withdrawn", revision: currentRevision };
      if (operation !== "withdraw") {
        if (!bundle) fail("invalid_selection");
        const now = evaluatedAt ?? new Date().toISOString();
        const signed = verifyBundle(bundle, key, now);
        if (signed.revision <= currentRevision) fail("revision_replay");
        next = { state: "selected", bundle };
      }
      await writeExclusive(temp, stateBytes(next), (s) => {
        staged = s;
      });
      if (
        !same(identity, await stat(root)) ||
        !same(held, await stat(lock)) ||
        !same(prior, await stat(target)) ||
        !staged ||
        !same(staged, await stat(temp))
      )
        fail("unsafe_selection_change");
      await rename(temp, target);
      committed = true;
    } finally {
      try {
        if (!same(identity, await stat(root)) || !same(held, await stat(lock)))
          fail("unsafe_selection_change");
        if (staged && !committed && same(staged, await stat(temp)))
          await unlink(temp);
        await rmdir(lock);
      } catch (error) {
        if (committed) fail("selection_committed_cleanup_failed");
        throw error;
      }
    }
  });
}

export async function activateRealSelection(
  rootPath: string,
  keyPath: string,
  input: RealCatalogBundle,
  evaluatedAt?: string,
) {
  return mutate(rootPath, keyPath, "activate", ownedBundle(input), evaluatedAt);
}

export async function replaceRealSelection(
  rootPath: string,
  keyPath: string,
  input: RealCatalogBundle,
  evaluatedAt?: string,
) {
  return mutate(rootPath, keyPath, "replace", ownedBundle(input), evaluatedAt);
}

export function withdrawRealSelection(rootPath: string, keyPath: string) {
  return mutate(rootPath, keyPath, "withdraw");
}
