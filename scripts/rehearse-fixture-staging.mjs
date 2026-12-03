import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, readSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { isAbsolute, join, posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createGunzip, gzipSync } from "node:zlib";
import { sha256File, verifyRuntimeTree } from "./package-staging-demo.mjs";

const BASE = "/var/lib/bookstore-fixture";
const RELEASES = `${BASE}/releases`;
const ACTIVE = `${BASE}/active`;
const LOCK = `${BASE}/rehearsal.lock`;
const NODE = "/opt/bookstore-fixture/node/bin/node";
const UNIT = "bookstore-fixture.service";
const FRAGMENT = `/etc/systemd/system/${UNIT}`;
const TEMPLATE = fileURLToPath(
  new URL(`../ops/fixture-staging/${UNIT}`, import.meta.url),
);
const SOURCE = "cf4effd47a50c94b7c03845ce3765eee8ce1fddf";
const TREE = "5cdf19629fe743ae495465b88f3d194a3cebafbe";
const START = [
  "/usr/bin/env",
  "-i",
  "DATA_SOURCE=fixture",
  "NODE_ENV=production",
  "NEXT_TELEMETRY_DISABLED=1",
  "PATH=/nonexistent",
  "HOME=/nonexistent",
  NODE,
  "scripts/start-release.js",
  "staging-demo",
];
let interrupted = false;
const PORT = 3001;
const CATALOG = "/catalog?q=Lam+Kh%C3%AA&category=light-novel&sort=title";
const TITLES = ["Người giữ những vì sao", "Tiệm trà cuối chân trời"];
const DEPENDENCY_FILES = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
];
const COMMAND_ENV = {
  PATH: "/usr/bin:/bin",
  LANG: "C",
  LC_ALL: "C",
  HOME: "/nonexistent",
};
const MAX_RECEIPT = 20 * 1024 * 1024;
const MAX_COMPRESSED = 320 * 1024 * 1024;
const MAX_TAR = 1024 * 1024 * 1024;
const HEX40 = /^[a-f0-9]{40}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const EPHEMERAL_REPOSITORY = "Tran-Nhat-Duy1206/BookStore";
const EPHEMERAL_REFS = [
  "refs/heads/experiment/fixture-systemd-recovery",
  "refs/heads/experiment/fixture-systemd-recovery-followup",
];
const EPHEMERAL_MODE = "ephemeral-runner";
const EPHEMERAL_CUSTODY = "runner-local-temporary";
const EPHEMERAL_EXPIRY_MS = 30 * 60 * 1000;
const RUNNER_KEYS = ["repository", "ref", "runId", "attempt", "bootId"];
const BOOT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const CONTROL = /[\\\x00-\x1F\x7F:]/u;
const exec = promisify(execFile);

class RehearsalError extends Error {}
function check(value, message) {
  if (!value) throw new RehearsalError(message);
}
const sameKeys = (value, keys) =>
  value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).sort().join("\n") === [...keys].sort().join("\n");
function bytes(value) {
  return createHash("sha256").update(value).digest("hex");
}
function safePath(raw) {
  return (
    typeof raw === "string" &&
    raw.length > 0 &&
    raw.length <= 4096 &&
    !CONTROL.test(raw) &&
    raw.split("/").every((part) => part && part !== "." && part !== "..")
  );
}
function safeTarget(raw) {
  return (
    typeof raw === "string" &&
    raw.length > 0 &&
    raw.length <= 4096 &&
    !CONTROL.test(raw) &&
    !raw.startsWith("/") &&
    raw.split("/").every(Boolean)
  );
}

function inventoryMap(inventory) {
  check(
    sameKeys(inventory, ["entries", "totalBytes"]) &&
      Array.isArray(inventory.entries) &&
      inventory.entries.length > 0 &&
      inventory.entries.length <= 50000 &&
      Number.isSafeInteger(inventory.totalBytes) &&
      inventory.totalBytes >= 0 &&
      inventory.totalBytes < MAX_TAR,
    "Invalid runtime inventory.",
  );
  const map = new Map();
  let total = 0;
  for (const entry of inventory.entries) {
    check(
      entry && safePath(entry.path) && !map.has(entry.path),
      "Unsafe or duplicate inventory path.",
    );
    switch (entry.type) {
      case "directory":
        check(
          sameKeys(entry, ["path", "type"]),
          "Invalid runtime inventory directory.",
        );
        break;
      case "file":
        check(
          sameKeys(entry, ["path", "type", "size", "sha256"]) &&
            typeof entry.sha256 === "string" &&
            HEX64.test(entry.sha256) &&
            Number.isSafeInteger(entry.size) &&
            entry.size >= 0,
          "Invalid runtime inventory file.",
        );
        total += entry.size;
        check(total < MAX_TAR, "Runtime inventory exceeds the byte budget.");
        break;
      case "symlink":
        check(
          sameKeys(entry, ["path", "type", "target"]) &&
            safeTarget(entry.target),
          "Unsafe inventory link.",
        );
        break;
      default:
        throw new RehearsalError("Unsupported runtime inventory entry.");
    }
    map.set(entry.path, entry);
  }
  check(
    total === inventory.totalBytes,
    "Runtime inventory byte total differs.",
  );
  for (const [path, entry] of map) {
    const parent = posix.dirname(path);
    check(
      parent === "." || map.get(parent)?.type === "directory",
      "Unsafe or missing inventory path prefix.",
    );
    if (entry.type !== "symlink") continue;
    const lexical = posix.normalize(posix.join(parent, entry.target));
    check(
      lexical !== ".." && !lexical.startsWith("../"),
      "Inventory link leaves the release root.",
    );
    // Resolve every component *before* interpreting ../ in the next component,
    // as the filesystem does. No archive entry can itself have a symlink prefix.
    const todo = entry.target.split("/");
    const resolved = parent === "." ? [] : parent.split("/");
    let links = 0;
    while (todo.length) {
      const part = todo.shift();
      if (part === ".") continue;
      if (part === "..") {
        check(resolved.length, "Inventory link leaves the release root.");
        resolved.pop();
        continue;
      }
      const candidate = map.get([...resolved, part].join("/"));
      check(candidate, "Inventory link target is missing.");
      if (candidate.type === "symlink") {
        check(++links <= 40, "Inventory link cycle or depth limit.");
        todo.unshift(...candidate.target.split("/"));
      } else {
        check(
          !todo.length || candidate.type === "directory",
          "Inventory link traverses a non-directory.",
        );
        resolved.push(part);
      }
    }
  }
  return map;
}

/** Validate the builder receipt; trust comes separately from the pinned attestation. */
export function validateReceipt(receipt, expectedSourceSha) {
  check(
    sameKeys(receipt, [
      "schemaVersion",
      "artifact",
      "sha256",
      "provenance",
      "inventory",
      "shimOmission",
    ]) &&
      receipt.schemaVersion === 1 &&
      receipt.artifact === "staging-demo.tar.gz" &&
      typeof receipt.sha256 === "string" &&
      HEX64.test(receipt.sha256),
    "Invalid package receipt.",
  );
  const p = receipt.provenance;
  check(
    sameKeys(p, [
      "sourceSha",
      "sourceTree",
      "buildId",
      "node",
      "pnpm",
      "next",
      "typescript",
      "platform",
      "arch",
      "dependencyInputs",
      "buildSourceBinding",
    ]) &&
      typeof expectedSourceSha === "string" &&
      HEX40.test(expectedSourceSha) &&
      p.sourceSha === expectedSourceSha &&
      typeof p.sourceTree === "string" &&
      HEX40.test(p.sourceTree) &&
      typeof p.buildId === "string" &&
      /^[A-Za-z0-9_-]{1,128}$/.test(p.buildId) &&
      p.node === "v24.19.0" &&
      p.pnpm === "11.7.0" &&
      p.next === "16.4.5" &&
      p.typescript === "6.0.3" &&
      p.platform === "linux" &&
      p.arch === "x64" &&
      p.buildSourceBinding ===
        "Existing fixture build from this isolated checkout; build ID does not independently attest provenance." &&
      sameKeys(p.dependencyInputs, DEPENDENCY_FILES) &&
      DEPENDENCY_FILES.every(
        (name) =>
          typeof p.dependencyInputs[name] === "string" &&
          HEX64.test(p.dependencyInputs[name]),
      ),
    "Invalid or unexpected package provenance.",
  );
  check(
    sameKeys(receipt.shimOmission, ["schemaVersion", "count", "entries"]) &&
      receipt.shimOmission.schemaVersion === 1 &&
      receipt.shimOmission.count === 5 &&
      Array.isArray(receipt.shimOmission.entries) &&
      receipt.shimOmission.entries.length === 5,
    "Missing exact shim omission receipt.",
  );
  inventoryMap(receipt.inventory);
  return receipt;
}

export function validateTrust(acceptanceBytes, receiptBytes, acceptanceSha256) {
  let acceptance, receipt;
  check(
    Buffer.isBuffer(acceptanceBytes) &&
      acceptanceBytes.length <= 8192 &&
      Buffer.isBuffer(receiptBytes) &&
      receiptBytes.length <= MAX_RECEIPT &&
      typeof acceptanceSha256 === "string" &&
      HEX64.test(acceptanceSha256) &&
      bytes(acceptanceBytes) === acceptanceSha256,
    "Trusted acceptance digest mismatch.",
  );
  try {
    acceptance = JSON.parse(acceptanceBytes.toString("utf8"));
    receipt = JSON.parse(receiptBytes.toString("utf8"));
  } catch {
    throw new RehearsalError("Invalid acceptance or package receipt JSON.");
  }
  check(
    sameKeys(acceptance, [
      "schemaVersion",
      "sourceSha",
      "sourceTree",
      "archiveSha256",
      "receiptSha256",
      "relocatedAcceptance",
      "custody",
      "custodyApproval",
      "custodian",
      "archiveSizeBytes",
      "retentionExpiresUtc",
    ]) &&
      acceptance.schemaVersion === 1 &&
      acceptance.relocatedAcceptance === "PASS" &&
      acceptance.custody === "private" &&
      acceptance.custodyApproval === "approved" &&
      typeof acceptance.custodian === "string" &&
      /^[a-z][a-z0-9-]{2,63}$/.test(acceptance.custodian) &&
      Number.isSafeInteger(acceptance.archiveSizeBytes) &&
      acceptance.archiveSizeBytes > 0 &&
      acceptance.archiveSizeBytes <= MAX_COMPRESSED &&
      typeof acceptance.retentionExpiresUtc === "string" &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(
        acceptance.retentionExpiresUtc,
      ) &&
      Date.parse(acceptance.retentionExpiresUtc) > Date.now() &&
      new Date(acceptance.retentionExpiresUtc).toISOString() ===
        acceptance.retentionExpiresUtc &&
      acceptance.receiptSha256 === bytes(receiptBytes),
    "Trusted acceptance does not bind the package receipt.",
  );
  validateReceipt(receipt, acceptance.sourceSha);
  check(
    acceptance.sourceTree === receipt.provenance.sourceTree &&
      acceptance.archiveSha256 === receipt.sha256,
    "Trusted acceptance does not bind package provenance.",
  );
  return receipt;
}

function isEphemeralRunner(runner) {
  return (
    sameKeys(runner, RUNNER_KEYS) &&
    runner.repository === EPHEMERAL_REPOSITORY &&
    EPHEMERAL_REFS.includes(runner.ref) &&
    typeof runner.runId === "string" &&
    /^[1-9][0-9]{0,19}$/u.test(runner.runId) &&
    runner.attempt === "1" &&
    typeof runner.bootId === "string" &&
    BOOT_ID.test(runner.bootId) &&
    runner.bootId !== "00000000-0000-0000-0000-000000000000"
  );
}

/** Runner-local attestation, not independent approval or a durable custody receipt. */
export function validateEphemeralTrust(
  attestationBytes,
  receiptBytes,
  attestationSha256,
  identity,
  now = Date.now(),
) {
  check(
    Buffer.isBuffer(attestationBytes) &&
      attestationBytes.length <= 8192 &&
      Buffer.isBuffer(receiptBytes) &&
      receiptBytes.length <= MAX_RECEIPT &&
      typeof attestationSha256 === "string" &&
      HEX64.test(attestationSha256) &&
      bytes(attestationBytes) === attestationSha256,
    "Ephemeral attestation digest mismatch.",
  );
  let attestation, receipt;
  try {
    attestation = JSON.parse(attestationBytes.toString("utf8"));
    receipt = JSON.parse(receiptBytes.toString("utf8"));
  } catch {
    throw new RehearsalError(
      "Invalid ephemeral attestation or package receipt JSON.",
    );
  }
  check(
    sameKeys(attestation, [
      "schemaVersion",
      "mode",
      "sourceSha",
      "sourceTree",
      "archiveSha256",
      "receiptSha256",
      "archiveSizeBytes",
      "relocatedAcceptance",
      "custody",
      "runner",
      "expiresUtc",
    ]) &&
      attestation.schemaVersion === 1 &&
      attestation.mode === EPHEMERAL_MODE &&
      attestation.custody === EPHEMERAL_CUSTODY &&
      attestation.relocatedAcceptance === "PASS" &&
      attestation.sourceSha === SOURCE &&
      attestation.sourceTree === TREE &&
      typeof attestation.archiveSha256 === "string" &&
      HEX64.test(attestation.archiveSha256) &&
      attestation.receiptSha256 === bytes(receiptBytes) &&
      Number.isSafeInteger(attestation.archiveSizeBytes) &&
      attestation.archiveSizeBytes > 0 &&
      attestation.archiveSizeBytes <= MAX_COMPRESSED,
    "Ephemeral attestation does not bind the approved package receipt.",
  );
  check(
    isEphemeralRunner(identity) &&
      isEphemeralRunner(attestation.runner) &&
      RUNNER_KEYS.every((key) => attestation.runner[key] === identity[key]),
    "Ephemeral attestation runner identity differs.",
  );
  const expiry = Date.parse(attestation.expiresUtc);
  check(
    typeof attestation.expiresUtc === "string" &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(
        attestation.expiresUtc,
      ) &&
      Number.isFinite(now) &&
      expiry > now &&
      expiry - now <= EPHEMERAL_EXPIRY_MS &&
      new Date(expiry).toISOString() === attestation.expiresUtc,
    "Ephemeral attestation expiry is invalid.",
  );
  validateReceipt(receipt, SOURCE);
  check(
    receipt.provenance.sourceTree === TREE &&
      receipt.sha256 === attestation.archiveSha256,
    "Ephemeral attestation does not bind approved package provenance.",
  );
  return receipt;
}

async function ephemeralRunnerIdentity() {
  check(
    process.platform === "linux" &&
      process.arch === "x64" &&
      process.env.GITHUB_ACTIONS === "true" &&
      process.env.RUNNER_ENVIRONMENT === "github-hosted",
    "Ephemeral mode requires the isolated GitHub-hosted Linux runner.",
  );
  const identity = {
    repository: process.env.GITHUB_REPOSITORY,
    ref: process.env.GITHUB_REF,
    runId: process.env.GITHUB_RUN_ID,
    attempt: process.env.GITHUB_RUN_ATTEMPT,
    bootId: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
  };
  check(
    isEphemeralRunner(identity),
    "Ephemeral runner identity is not eligible.",
  );
  return identity;
}

const decoder = new TextDecoder("utf-8", { fatal: true });
function field(buffer) {
  const zero = buffer.indexOf(0);
  if (zero < 0) return decoder.decode(buffer);
  check(
    buffer.subarray(zero).every((value) => value === 0),
    "Ambiguous tar field padding.",
  );
  return decoder.decode(buffer.subarray(0, zero));
}
function octal(buffer) {
  const raw = buffer
    .toString("latin1")
    .replace(/[\x00 ]+$/u, "")
    .replace(/^ +/u, "");
  check(/^[0-7]+$/.test(raw), "Unsupported tar numeric field.");
  const n = Number.parseInt(raw, 8);
  check(Number.isSafeInteger(n), "Tar field exceeds the numeric budget.");
  return n;
}

/** Inspect uncompressed GNU tar before extraction; compare every payload and link. */
export function inspectTar(source, inventory) {
  const reader = Buffer.isBuffer(source)
    ? {
        size: source.length,
        read: (offset, length) => source.subarray(offset, offset + length),
      }
    : source;
  try {
    const expected = inventoryMap(inventory);
    check(
      reader &&
        Number.isSafeInteger(reader.size) &&
        reader.size >= 1536 &&
        reader.size <= MAX_TAR &&
        reader.size % 512 === 0,
      "Invalid tar archive size.",
    );
    const read = (offset, length) => {
      check(offset + length <= reader.size, "Truncated tar archive.");
      const result = reader.read(offset, length);
      check(
        Buffer.isBuffer(result) && result.length === length,
        "Truncated tar archive.",
      );
      return result;
    };
    let offset = 0,
      longName,
      longLink,
      sawRoot = false,
      ended = false;
    const seen = new Set();
    while (offset + 512 <= reader.size) {
      const h = read(offset, 512);
      offset += 512;
      if (h.every((value) => value === 0)) {
        check(
          offset + 512 <= reader.size && !longName && !longLink,
          "Invalid tar terminator.",
        );
        while (offset < reader.size) {
          const len = Math.min(65536, reader.size - offset);
          check(
            read(offset, len).every((value) => value === 0),
            "Unexpected data after tar terminator.",
          );
          offset += len;
        }
        ended = true;
        break;
      }
      const sum = h.reduce(
        (total, value, i) => total + (i >= 148 && i < 156 ? 32 : value),
        0,
      );
      check(
        sum === octal(h.subarray(148, 156)),
        "Tar header checksum mismatch.",
      );
      const magic = h.subarray(257, 265).toString("latin1");
      check(
        magic === "ustar  \0" || magic === "ustar\x0000",
        "Unsupported tar header format.",
      );
      const mode = octal(h.subarray(100, 108));
      const len = octal(h.subarray(124, 136));
      const flag = String.fromCharCode(h[156]);
      check(
        mode <= 0o777 && len <= MAX_TAR,
        "Unsafe tar mode or payload size.",
      );
      const next = offset + Math.ceil(len / 512) * 512;
      check(next <= reader.size, "Truncated tar payload.");
      const shortName = field(h.subarray(0, 100));
      if (flag === "L" || flag === "K") {
        check(
          magic === "ustar  \0" &&
            shortName === "././@LongLink" &&
            len > 1 &&
            len <= 4097 &&
            (flag === "L" ? !longName : !longLink),
          "Invalid GNU tar long field.",
        );
        const payload = read(offset, len);
        check(
          payload.at(-1) === 0 && !payload.subarray(0, -1).includes(0),
          "Invalid GNU tar long field.",
        );
        if (flag === "L") longName = field(payload);
        else longLink = field(payload);
      } else {
        const type =
          flag === "5"
            ? "directory"
            : flag === "2"
              ? "symlink"
              : flag === "0" || flag === "\0"
                ? "file"
                : null;
        check(
          type &&
            (!longLink || type === "symlink") &&
            (type === "file" || len === 0),
          "Unsupported tar entry type; hard links and special entries are forbidden.",
        );
        const prefix =
          magic === "ustar\x0000" ? field(h.subarray(345, 500)) : "";
        const raw = longName ?? (prefix ? `${prefix}/${shortName}` : shortName);
        const rawTarget = longLink ?? field(h.subarray(157, 257));
        longName = longLink = undefined;
        if (raw === "." || raw === "./") {
          check(
            !sawRoot && seen.size === 0 && type === "directory" && !rawTarget,
            "Unexpected archive root header.",
          );
          sawRoot = true;
        } else {
          const path = raw
            .replace(/^\.\//u, "")
            .replace(type === "directory" ? /\/$/u : /$^/u, "");
          const entry = expected.get(path);
          check(
            sawRoot &&
              safePath(path) &&
              !seen.has(path) &&
              entry?.type === type,
            "Unsafe, duplicate, or unexpected tar inventory entry.",
          );
          seen.add(path);
          if (type === "symlink")
            check(
              safeTarget(rawTarget) && rawTarget === entry.target,
              "Tar link target differs from trusted inventory.",
            );
          else check(!rawTarget, "Unexpected tar link target.");
          if (type === "file") {
            check(
              len === entry.size,
              "Tar file size differs from trusted inventory.",
            );
            const hash = createHash("sha256");
            for (let i = 0; i < len; i += 65536)
              hash.update(read(offset + i, Math.min(65536, len - i)));
            check(
              hash.digest("hex") === entry.sha256,
              "Tar file hash differs from trusted inventory.",
            );
          }
        }
      }
      if (next > offset + len)
        check(
          read(offset + len, next - offset - len).every((value) => value === 0),
          "Nonzero tar payload padding.",
        );
      offset = next;
    }
    check(
      ended && sawRoot && seen.size === expected.size,
      "Incomplete tar inventory.",
    );
    return seen.size;
  } catch (error) {
    if (error instanceof RehearsalError) throw error;
    throw new RehearsalError("Invalid or unreadable tar archive.");
  }
}

export function assertOwned(actual, expected) {
  check(
    actual &&
      expected &&
      actual.dev === expected.dev &&
      actual.ino === expected.ino &&
      actual.ino > 0 &&
      actual.isDirectory() &&
      expected.isDirectory(),
    "Owned directory identity changed.",
  );
}

export function assertReady(status, body) {
  check(
    status === 200 &&
      typeof body === "string" &&
      body.includes("Cá Tỏ BookStore") &&
      /hư cấu|đều là minh họa/iu.test(body) &&
      /chưa mở bán/iu.test(body) &&
      TITLES.every((title) => body.includes(title)),
    "Fixture catalog readiness failed.",
  );
}

/** Ordered lifecycle with explicit owned collision proof, never an automatic retry. */
export async function rehearse(ops, { healthy }) {
  await ops.select(healthy);
  try {
    await ops.start();
    await ops.ready();
    await ops.stop();
    const close = await ops.conflict();
    try {
      await ops.reject();
    } finally {
      await close();
    }
    await ops.start();
    await ops.ready();
  } finally {
    await ops.stop();
  }
}

async function run(path, args, timeout = 5000) {
  try {
    return await exec(path, args, {
      env: COMMAND_ENV,
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
      encoding: "utf8",
      cwd: "/",
    });
  } catch {
    throw new RehearsalError("A bounded operational command failed.");
  }
}
async function exists(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
const PATH_ROLES = [
  "acceptance-record",
  "attestation-record",
  "builder-receipt",
  "runtime-archive",
  "fixture-base",
  "release-parent",
  "node-executable",
  "systemd-fragment",
  "rehearsal-lock",
];
const PATH_INVOCATIONS = [
  "host-path-diagnostic",
  "independent-rehearsal",
  "ephemeral-rehearsal",
];
/** @typedef {{uid: number, mode: number, isDirectory(): boolean, isFile(): boolean, isSymbolicLink(): boolean}} PathStat */
/** @typedef {{realpath(path: string): Promise<string>, lstat(path: string): Promise<PathStat>}} PathIO */
/** @type {PathIO} */
const PATH_IO = { realpath, lstat };

// Report only fixed classifications. In particular, do not attach or stringify
// the underlying filesystem error (its message can contain private paths).
export async function trustedPath(
  path,
  directory,
  role,
  invocation,
  io = PATH_IO,
) {
  check(
    PATH_ROLES.includes(role) && PATH_INVOCATIONS.includes(invocation),
    "Invalid trusted path diagnostic context.",
  );
  function reject(predicate, depth = 0, stat) {
    let ownership = "unknown",
      type = "unknown",
      mode = "unknown";
    if (stat) {
      ownership = stat.uid === 0 ? "root" : "non-root";
      type = stat.isDirectory()
        ? "directory"
        : stat.isFile()
          ? "regular-file"
          : stat.isSymbolicLink()
            ? "symbolic-link"
            : "other";
      const groupWritable = (stat.mode & 0o020) !== 0;
      const otherWritable = (stat.mode & 0o002) !== 0;
      mode =
        groupWritable && otherWritable
          ? "group-and-other-writable"
          : groupWritable
            ? "group-writable"
            : otherWritable
              ? "other-writable"
              : "not-group-or-other-writable";
    }
    const failure = new RehearsalError(
      predicate === "absolute-path" ||
        predicate === "realpath-equals-input" ||
        predicate === "no-symbolic-link"
        ? "A trusted operational path is not canonical."
        : predicate === "realpath-available" || predicate === "lstat-available"
          ? "A trusted operational path could not be inspected."
          : "A trusted operational path is not root-owned or safe.",
    );
    failure.pathDiagnostic = {
      invocation,
      role,
      component: depth === 0 ? "target" : "ancestor",
      depth,
      ownership,
      expectedOwnership: "root",
      type,
      expectedType: depth > 0 || directory ? "directory" : "regular-file",
      mode,
      expectedMode: "not-group-or-other-writable",
      predicate,
      failureCode: `trusted-path-${predicate}-failed`,
    };
    throw failure;
  }
  if (!posix.isAbsolute(path)) reject("absolute-path");
  // The original realpath equality already excludes noncanonical spelling and
  // links. Walk root-first with lstat before realpath so diagnostics do not
  // inspect descendants of a rejected ancestor or follow an unsafe link.
  if (posix.resolve(path) !== path) reject("realpath-equals-input");
  const components = [];
  for (let p = path; ; p = posix.dirname(p)) {
    components.push(p);
    if (p === "/") break;
  }
  for (let depth = components.length - 1; depth >= 0; depth--) {
    let stat;
    try {
      stat = await io.lstat(components[depth]);
    } catch {
      reject("lstat-available", depth);
    }
    if (stat.isSymbolicLink()) reject("no-symbolic-link", depth, stat);
    if (stat.uid !== 0) reject("root-owned", depth, stat);
    if ((stat.mode & 0o022) !== 0)
      reject("no-group-or-other-write", depth, stat);
    const needsDirectory = depth > 0 || directory;
    if (!(needsDirectory ? stat.isDirectory() : stat.isFile()))
      reject(needsDirectory ? "directory" : "regular-file", depth, stat);
  }
  let canonical;
  try {
    canonical = await io.realpath(path);
  } catch {
    reject("realpath-available");
  }
  if (canonical !== path) reject("realpath-equals-input");
}

function sanitizedPathFailure(error) {
  return error instanceof RehearsalError && error.pathDiagnostic
    ? { pathDiagnostic: error.pathDiagnostic }
    : {};
}
export function assertEphemeralFileCustody(info, limit) {
  check(
    info?.isFile?.() === true &&
      info.uid === 0 &&
      info.nlink === 1 &&
      Number.isInteger(info.mode) &&
      (info.mode & 0o7077) === 0 &&
      Number.isSafeInteger(info.size) &&
      info.size > 0 &&
      info.size <= limit,
    "A private input is not a bounded, single-link file.",
  );
}

export function ephemeralEvidenceLabels() {
  return {
    mode: EPHEMERAL_MODE,
    custody: EPHEMERAL_CUSTODY,
    attestation: "runner-local-not-independent",
    independentAcceptance: false,
    durableRetention: false,
    deployment: false,
    productionReadiness: false,
  };
}

async function privateFile(path, limit, role, invocation) {
  await trustedPath(path, false, role, invocation);
  const info = await lstat(path);
  assertEphemeralFileCustody(info, limit);
  return info;
}
async function boundedFile(path, limit, role, invocation) {
  await privateFile(path, limit, role, invocation);
  return readFile(path);
}
async function stageArchive(input, scratch, receipt, invocation) {
  await privateFile(input, MAX_COMPRESSED, "runtime-archive", invocation);
  const copy = join(scratch, "trusted.tar.gz");
  const tar = join(scratch, "inspected.tar");
  const runtime = join(scratch, "runtime");
  await copyFile(input, copy);
  check(
    (await sha256File(copy)) === receipt.sha256,
    "Runtime archive digest mismatch.",
  );
  let decompressed = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      decompressed += chunk.length;
      if (decompressed > MAX_TAR)
        callback(new RehearsalError("Tar decompression budget exceeded."));
      else callback(null, chunk);
    },
  });
  await pipeline(
    createReadStream(copy),
    createGunzip(),
    limiter,
    createWriteStream(tar, { flags: "wx", mode: 0o600 }),
  );
  const handle = await open(tar, "r");
  try {
    inspectTar(
      {
        size: decompressed,
        read(offset, length) {
          const buffer = Buffer.allocUnsafe(length);
          const actual = readSync(handle.fd, buffer, 0, length, offset);
          return buffer.subarray(0, actual);
        },
      },
      receipt.inventory,
    );
  } finally {
    await handle.close();
  }
  await mkdir(runtime, { mode: 0o700 });
  await run(
    "/usr/bin/tar",
    [
      "--extract",
      `--file=${tar}`,
      `--directory=${runtime}`,
      "--no-same-owner",
      "--no-same-permissions",
      "--keep-old-files",
    ],
    60000,
  );
  const extracted = await verifyRuntimeTree(runtime);
  check(
    JSON.stringify(extracted) === JSON.stringify(receipt.inventory) &&
      (await readFile(join(runtime, ".next/BUILD_ID"), "utf8")).trim() ===
        receipt.provenance.buildId,
    "Extracted runtime differs from trusted inventory.",
  );
  for (const entry of [...extracted.entries].reverse()) {
    const path = join(runtime, entry.path);
    if (entry.type !== "symlink") {
      const info = await lstat(path);
      check(
        info.uid === 0 && (info.mode & 0o6000) === 0,
        "Extracted runtime ownership is unsafe.",
      );
      await chmod(
        path,
        entry.type === "directory" || info.mode & 0o111 ? 0o555 : 0o444,
      );
    }
  }
  await chmod(runtime, 0o555);
  return runtime;
}

const properties = [
  "Id",
  "FragmentPath",
  "DropInPaths",
  "LoadState",
  "UnitFileState",
  "ActiveState",
  "SubState",
  "ControlGroup",
  "MainPID",
  "InvocationID",
  "Result",
  "ExecMainCode",
  "ExecMainStatus",
  "Type",
  "User",
  "Group",
  "Restart",
  "KillMode",
  "NeedDaemonReload",
  "TriggeredBy",
  "Names",
];
async function show() {
  const r = await run("/usr/bin/systemctl", [
    "--system",
    "show",
    "--no-pager",
    "--property=" + properties.join(","),
    UNIT,
  ]);
  const fields = Object.fromEntries(
    r.stdout
      .trimEnd()
      .split("\n")
      .map((row) => {
        const i = row.indexOf("=");
        return [row.slice(0, i), row.slice(i + 1)];
      }),
  );
  check(
    Object.keys(fields).length === properties.length &&
      properties.every((p) => Object.hasOwn(fields, p)),
    "Incomplete fixture unit status.",
  );
  check(
    fields.Id === UNIT &&
      fields.Names === UNIT &&
      fields.FragmentPath === FRAGMENT &&
      fields.LoadState === "loaded" &&
      ["disabled", "static"].includes(fields.UnitFileState) &&
      fields.DropInPaths === "" &&
      fields.TriggeredBy === "" &&
      fields.Type === "exec" &&
      fields.User === "bookstore-fixture" &&
      fields.Group === "bookstore-fixture" &&
      fields.Restart === "no" &&
      fields.KillMode === "mixed" &&
      fields.NeedDaemonReload === "no",
    "Unexpected fixture unit configuration.",
  );
  return fields;
}
const CGROUP = `/system.slice/${UNIT}`;
async function members() {
  const path = `/sys/fs/cgroup${CGROUP}`;
  if (!(await exists(path))) return [];
  const children = await readdir(path, { withFileTypes: true });
  check(
    !children.some((entry) => entry.isDirectory()),
    "Unexpected nested fixture service cgroup.",
  );
  const text = await readFile(`${path}/cgroup.procs`, "utf8");
  const ids = text.trim() ? text.trim().split("\n") : [];
  check(
    ids.length <= 128 && ids.every((id) => /^[1-9][0-9]*$/.test(id)),
    "Invalid fixture cgroup process list.",
  );
  return ids;
}
async function listeners() {
  const result = [];
  for (const [version, file] of [
    [4, "/proc/net/tcp"],
    [6, "/proc/net/tcp6"],
  ]) {
    const lines = (await readFile(file, "utf8")).split("\n").slice(1);
    for (const line of lines) {
      const columns = line.trim().split(/\s+/u);
      if (
        columns[3] === "0A" &&
        columns[1]?.endsWith(
          `:${PORT.toString(16).toUpperCase().padStart(4, "0")}`,
        )
      )
        result.push({
          version,
          address: columns[1].split(":")[0],
          inode: columns[9],
        });
    }
  }
  return result;
}
async function processOwns(pid, inode) {
  for (const fd of await readdir(`/proc/${pid}/fd`)) {
    try {
      if ((await readlink(`/proc/${pid}/fd/${fd}`)) === `socket:[${inode}]`)
        return true;
    } catch (error) {
      if (!["ESRCH", "ENOENT"].includes(error.code)) throw error;
    }
  }
  return false;
}
async function eventually(test, seconds, message) {
  const deadline = performance.now() + seconds * 1000;
  do {
    if (await test()) return;
    await sleep(200);
  } while (performance.now() < deadline);
  throw new RehearsalError(message);
}
function get(path) {
  return new Promise((resolve, reject) => {
    const fail = () =>
      reject(new RehearsalError("Loopback readiness HTTP request failed."));
    const req = request(
      { host: "127.0.0.1", port: PORT, path, method: "GET", agent: false },
      (res) => {
        const parts = [];
        let len = 0;
        res.on("data", (chunk) => {
          len += chunk.length;
          if (len > 4 * 1024 * 1024) req.destroy();
          else parts.push(chunk);
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            body: Buffer.concat(parts).toString("utf8"),
          }),
        );
        res.on("error", fail);
      },
    );
    const timer = setTimeout(() => req.destroy(), 2500);
    req.on("close", () => clearTimeout(timer));
    req.on("error", fail);
    req.end();
  });
}

function assertFree(sockets) {
  check(sockets.length === 0, "The fixture loopback port is already occupied.");
}
function isLoopback(row) {
  return (
    row.version === 4 &&
    row.address === "0100007F" &&
    /^[1-9][0-9]*$/.test(row.inode)
  );
}
const validInvocation = (id) =>
  typeof id === "string" && /^[a-f0-9]{32}$/.test(id) && !/^0+$/.test(id);
async function proveRuntime(state, selected, account) {
  check(
    state.ActiveState === "active" &&
      state.SubState === "running" &&
      state.ControlGroup === CGROUP &&
      /^[1-9][0-9]*$/.test(state.MainPID) &&
      validInvocation(state.InvocationID),
    "Fixture launcher is not an active owned systemd process.",
  );
  const pid = state.MainPID;
  const pids = await members();
  check(
    pids.includes(pid) &&
      pids.length >= 2 &&
      (await readlink(`/proc/${pid}/cwd`)) === selected &&
      (await readlink(`/proc/${pid}/exe`)) === NODE,
    "Fixture launcher identity is not proven.",
  );
  // /proc reflects the original kernel argv; Node expands argv[1] internally.
  const expectedCmd = [
    NODE,
    "scripts/start-release.js",
    "staging-demo",
    "",
  ].join("\0");
  const expectedEnv = START.slice(2, 7).sort().join("\0");
  check(
    (await readFile(`/proc/${pid}/cmdline`, "utf8")) === expectedCmd &&
      (await readFile(`/proc/${pid}/environ`, "utf8"))
        .split("\0")
        .filter(Boolean)
        .sort()
        .join("\0") === expectedEnv,
    "Fixture launcher command or environment differs.",
  );
  const proc = await readFile(`/proc/${pid}/status`, "utf8");
  check(
    new RegExp(
      `^Uid:\\s+${account.uid}\\s+${account.uid}\\s+${account.uid}\\s+${account.uid}$`,
      "m",
    ).test(proc) &&
      new RegExp(
        `^Gid:\\s+${account.gid}\\s+${account.gid}\\s+${account.gid}\\s+${account.gid}$`,
        "m",
      ).test(proc),
    "Fixture launcher account differs.",
  );
  const sockets = await listeners();
  check(
    sockets.length === 1 && isLoopback(sockets[0]),
    "Fixture listener is not exclusively on the expected loopback address.",
  );
  let owned = false;
  for (const member of pids)
    if (member !== pid && (await processOwns(member, sockets[0].inode)))
      owned = true;
  const current = await show();
  check(
    owned &&
      current.InvocationID === state.InvocationID &&
      current.MainPID === pid,
    "Fixture listener is not owned by the verified invocation.",
  );
  return { invocation: state.InvocationID, pid, inode: sockets[0].inode };
}

function assertHostProcess() {
  check(
    process.platform === "linux" &&
      process.arch === "x64" &&
      process.getuid?.() === 0 &&
      process.version === "v24.19.0" &&
      process.execPath === NODE,
    "This rehearsal requires the approved Ubuntu x64 host and pinned absolute Node under explicit operator control.",
  );
}

async function preflight(invocation) {
  assertHostProcess();
  check(
    (await readFile("/etc/os-release", "utf8"))
      .split("\n")
      .some((line) => line === "ID=ubuntu") &&
      (await readFile("/etc/os-release", "utf8"))
        .split("\n")
        .some((line) => line === 'VERSION_ID="24.04"'),
    "Unsupported rehearsal OS.",
  );
  check(
    (await readFile("/proc/1/comm", "utf8")).trim() === "systemd",
    "The disposable host is not systemd-booted.",
  );
  const version = /^systemd ([0-9]+) /.exec(
    (await run("/usr/bin/systemctl", ["--version"])).stdout,
  )?.[1];
  check(version === "255", "Unsupported systemd version.");
  await trustedPath(BASE, true, "fixture-base", invocation);
  await trustedPath(RELEASES, true, "release-parent", invocation);
  await trustedPath(NODE, false, "node-executable", invocation);
  await trustedPath(FRAGMENT, false, "systemd-fragment", invocation);
  check(
    (await readFile(FRAGMENT)).equals(await readFile(TEMPLATE)),
    "Installed fixture unit differs from the reviewed template.",
  );
  const account = (
    await run("/usr/bin/getent", ["passwd", "bookstore-fixture"])
  ).stdout
    .trim()
    .split(":");
  const group = (
    await run("/usr/bin/getent", ["group", "bookstore-fixture"])
  ).stdout
    .trim()
    .split(":");
  check(
    account.length === 7 &&
      account[0] === "bookstore-fixture" &&
      /^[1-9][0-9]*$/.test(account[2]) &&
      /^[1-9][0-9]*$/.test(account[3]) &&
      ["/usr/sbin/nologin", "/bin/false"].includes(account[6]) &&
      group.length === 4 &&
      group[0] === "bookstore-fixture" &&
      group[2] === account[3] &&
      group[3] === "",
    "Dedicated unprivileged fixture account is not verified.",
  );
  const initial = await show();
  check(
    initial.ActiveState === "inactive" &&
      initial.MainPID === "0" &&
      !validInvocation(initial.InvocationID) &&
      !(await members()).length &&
      !(await exists(ACTIVE)),
    "A prior fixture activation exists; refusing to take over.",
  );
  assertFree(await listeners());
  return { version, uid: account[2], gid: account[3] };
}

export function parseRehearsalArgs(args) {
  const ephemeral = args[0] === "--mode" && args[1] === EPHEMERAL_MODE;
  const fields = ephemeral ? args.slice(2) : args;
  const flags = [
    "--archive",
    "--receipt",
    ephemeral ? "--attestation" : "--acceptance",
    ephemeral ? "--attestation-sha256" : "--acceptance-sha256",
  ];
  check(
    fields.length === 8 &&
      flags.every((f, i) => fields[2 * i] === f) &&
      [fields[1], fields[3], fields[5]].every(
        (p) =>
          typeof p === "string" &&
          isAbsolute(p) &&
          !CONTROL.test(
            p.slice(process.platform === "win32" ? 2 : 0).replaceAll("\\", "/"),
          ),
      ) &&
      typeof fields[7] === "string" &&
      HEX64.test(fields[7]),
    "Invalid fixture rehearsal arguments; use the documented explicit mode and receipt flags.",
  );
  return {
    mode: ephemeral ? EPHEMERAL_MODE : "private-retention",
    archive: fields[1],
    receipt: fields[3],
    acceptance: fields[5],
    hash: fields[7],
  };
}

const HOST_PATH_DIAGNOSTIC = "--diagnose-host-paths";

export function parseHostPathDiagnosticArgs(args) {
  check(
    args.length === 7 &&
      args[0] === HOST_PATH_DIAGNOSTIC &&
      args[1] === "--archive" &&
      args[3] === "--receipt" &&
      args[5] === "--attestation" &&
      [args[2], args[4], args[6]].every(
        (p) => typeof p === "string" && posix.isAbsolute(p) && !CONTROL.test(p),
      ),
    "Invalid host path diagnostic arguments.",
  );
  return { archive: args[2], receipt: args[4], attestation: args[6] };
}

async function executeHostPathDiagnostic(args) {
  const config = parseHostPathDiagnosticArgs(args);
  const invocation = "host-path-diagnostic";
  assertHostProcess();
  // These are pre-existing, operator-owned dummy inputs. No bytes are read and
  // preflight only inspects the host; this branch never activates the unit.
  await privateFile(config.attestation, 8192, "attestation-record", invocation);
  await privateFile(config.receipt, MAX_RECEIPT, "builder-receipt", invocation);
  await privateFile(
    config.archive,
    MAX_COMPRESSED,
    "runtime-archive",
    invocation,
  );
  await preflight(invocation);
  console.log(
    JSON.stringify({
      schemaVersion: 1,
      result: "host-path-preflight-pass",
      serviceActivationAttempted: false,
    }),
  );
}

async function executeRehearsal(args) {
  const config = parseRehearsalArgs(args);
  const ephemeral = config.mode === EPHEMERAL_MODE;
  const runner = ephemeral ? await ephemeralRunnerIdentity() : null;
  const invocationKind = ephemeral
    ? "ephemeral-rehearsal"
    : "independent-rehearsal";
  const recordRole = ephemeral ? "attestation-record" : "acceptance-record";
  const trusted = await boundedFile(
    config.acceptance,
    8192,
    recordRole,
    invocationKind,
  );
  const receiptBytes = await boundedFile(
    config.receipt,
    MAX_RECEIPT,
    "builder-receipt",
    invocationKind,
  );
  const verifyTrust = (candidateBytes) =>
    runner
      ? validateEphemeralTrust(trusted, candidateBytes, config.hash, runner)
      : validateTrust(trusted, candidateBytes, config.hash);
  const receipt = verifyTrust(receiptBytes);
  const approval = JSON.parse(trusted.toString("utf8"));
  check(
    receipt.provenance.sourceSha === SOURCE &&
      receipt.provenance.sourceTree === TREE,
    "Package is not from the approved merged baseline.",
  );
  const archiveInfo = await privateFile(
    config.archive,
    MAX_COMPRESSED,
    "runtime-archive",
    invocationKind,
  );
  check(
    archiveInfo.size === approval.archiveSizeBytes,
    "Archive size differs from trusted acceptance.",
  );
  const account = await preflight(invocationKind);
  // Atomic mkdir is the single operator lock. Refuse a stale lock rather than
  // guessing whether an earlier process and fixed unit are safe to take over.
  try {
    await mkdir(LOCK, { mode: 0o700 });
  } catch {
    throw new RehearsalError(
      "Fixture rehearsal ownership lock is unavailable.",
    );
  }
  const lockIdentity = await lstat(LOCK);
  let scratch,
    scratchIdentity,
    selected,
    selector,
    submitted = false,
    invocation,
    collider;
  const evidence = {
    schemaVersion: 1,
    classification: "same-release-recovery-not-version-rollback",
    result: "incomplete",
    package: {
      sourceSha: SOURCE,
      sourceTree: TREE,
      buildId: receipt.provenance.buildId,
      sha256: receipt.sha256,
      archiveSizeBytes: approval.archiveSizeBytes,
      receiptSha256: approval.receiptSha256,
      platform: "ubuntu-24.04-x64",
      node: process.version,
      systemd: account.version,
    },
    ...(ephemeral ? { trust: ephemeralEvidenceLabels() } : {}),
    controls: {
      preflight: true,
      ...(ephemeral
        ? { runnerLocalRelocatedAcceptanceAttested: true }
        : { relocatedAcceptanceAttested: true }),
    },
    cleanup: false,
    cleanupState: "not-yet-confirmed",
    cleanupResources: {
      collision: "not-created",
      selector: "not-created",
      scratch: "not-created",
      lock: "removal-unconfirmed",
    },
  };
  async function locked() {
    await trustedPath(LOCK, true, "rehearsal-lock", invocationKind);
    assertOwned(await lstat(LOCK), lockIdentity);
    if (scratch) assertOwned(await lstat(scratch), scratchIdentity);
  }
  async function ownSelection() {
    await locked();
    const link = await lstat(ACTIVE);
    check(
      selector &&
        link.isSymbolicLink() &&
        link.uid === 0 &&
        link.dev === selector.dev &&
        link.ino === selector.ino &&
        (await readlink(ACTIVE)) === selected &&
        (await realpath(ACTIVE)) === selected,
      "Active fixture selector ownership changed.",
    );
  }
  async function control(...args) {
    return run("/usr/bin/systemctl", ["--system", ...args, UNIT], 14000);
  }
  async function start(occupied = false) {
    check(!interrupted, "Fixture rehearsal interrupted.");
    if (ephemeral)
      check(
        Date.now() < Date.parse(approval.expiresUtc),
        "Ephemeral attestation expired before activation.",
      );
    await ownSelection();
    if (ephemeral && evidence.controls.healthyStarts) {
      const currentAttestation = await boundedFile(
        config.acceptance,
        8192,
        recordRole,
        invocationKind,
      );
      const currentReceipt = await boundedFile(
        config.receipt,
        MAX_RECEIPT,
        "builder-receipt",
        invocationKind,
      );
      validateEphemeralTrust(
        currentAttestation,
        currentReceipt,
        config.hash,
        runner,
      );
      await privateFile(
        config.archive,
        MAX_COMPRESSED,
        "runtime-archive",
        invocationKind,
      );
      check(
        (await sha256File(config.archive)) === receipt.sha256 &&
          JSON.stringify(await verifyRuntimeTree(selected)) ===
            JSON.stringify(receipt.inventory) &&
          (await readFile(join(selected, ".next/BUILD_ID"), "utf8")).trim() ===
            receipt.provenance.buildId,
        "Fixture recovery package identity changed.",
      );
      await ownSelection();
      check(
        Date.now() < Date.parse(approval.expiresUtc),
        "Ephemeral attestation expired before activation.",
      );
      if (!occupied) evidence.controls.sameReleaseIdentityReverified = true;
    }
    const inactive = await show();
    check(
      inactive.ActiveState === "inactive" &&
        inactive.MainPID === "0" &&
        !(await members()).length,
      "Fixture unit is not inactive and empty before activation.",
    );
    if (!occupied) assertFree(await listeners());
    const before = inactive.InvocationID;
    invocation = undefined;
    submitted = true;
    await control("--no-block", "start");
    try {
      await eventually(
        async () => {
          check(!interrupted, "Fixture rehearsal interrupted.");
          const state = await show();
          if (
            !invocation &&
            validInvocation(state.InvocationID) &&
            state.InvocationID !== before
          )
            invocation = state.InvocationID;
          if (!invocation) return false;
          check(
            state.InvocationID === invocation,
            "Fixture activation identity changed after submission.",
          );
          if (occupied && state.ActiveState === "failed") {
            check(
              state.Result === "exit-code" &&
                state.ExecMainCode === "1" &&
                state.ExecMainStatus === "1" &&
                state.MainPID === "0" &&
                !(await members()).length &&
                (await ownsCollision()),
              "Occupied-port rejection was not the expected launcher exit.",
            );
            const journal = await run("/usr/bin/journalctl", [
              "--no-pager",
              "--quiet",
              "--output=cat",
              `--unit=${UNIT}`,
              `_SYSTEMD_INVOCATION_ID=${invocation}`,
            ]);
            check(
              journal.stdout
                .split("\n")
                .includes(
                  "The selected loopback port is unavailable. Choose another allowed port.",
                ),
              "The expected fixed port rejection diagnostic was not observed.",
            );
            evidence.controls.occupiedPortRejected = {
              result: "exit-code",
              execMainCode: 1,
              execMainStatus: 1,
              fixedDiagnostic: true,
            };
            return true;
          }
          check(
            state.ActiveState !== "failed",
            "Fixture launcher exited abnormally before readiness.",
          );
          return !occupied && state.ActiveState === "active";
        },
        8,
        "Fixture activation or collision rejection timed out.",
      );
      if (occupied) {
        // Only reset the failed state for the just-observed owned invocation.
        await ownSelection();
        const failed = await show();
        check(
          failed.ActiveState === "failed" &&
            failed.InvocationID === invocation &&
            !(await members()).length &&
            (await ownsCollision()),
          "Failed fixture invocation ownership changed.",
        );
        await control("reset-failed");
        submitted = false;
        invocation = undefined;
      }
    } catch (error) {
      throw error;
    }
  }
  async function stop() {
    if (!submitted) return;
    await ownSelection();
    const current = await show();
    check(
      validInvocation(invocation) && current.InvocationID === invocation,
      "Fixture invocation ownership is unverified; not stopping the unit.",
    );
    if (current.ActiveState !== "failed") await control("stop");
    else {
      check(
        !(await members()).length && current.MainPID === "0",
        "Failed fixture unit still owns processes.",
      );
      await control("reset-failed");
    }
    await eventually(
      async () => {
        const state = await show();
        if (state.MainPID !== "0" || (await members()).length) return false;
        if (
          state.ActiveState === "failed" &&
          current.ActiveState !== "failed"
        ) {
          check(
            state.InvocationID === invocation &&
              state.Result === "exit-code" &&
              state.ExecMainCode === "1" &&
              state.ExecMainStatus === "143",
            "Unexpected result from the owned fixture stop.",
          );
          assertFree(await listeners());
          evidence.controls.plannedStopExit = 143;
          await control("reset-failed");
          return false;
        }
        return state.ActiveState === "inactive";
      },
      3,
      "Fixture processes did not terminate.",
    );
    assertFree(await listeners());
    submitted = false;
    invocation = undefined;
    evidence.controls.ownedProcessesStoppedAndPortReleased = true;
  }
  async function ownsCollision() {
    const sockets = await listeners();
    return (
      collider?.listening === true &&
      sockets.length === 1 &&
      isLoopback(sockets[0]) &&
      (await processOwns(String(process.pid), sockets[0].inode))
    );
  }
  function closeCollision() {
    const server = collider;
    collider = undefined;
    return new Promise((resolve, reject) => {
      server.close((error) => {
        if (error)
          reject(
            new RehearsalError("Owned collision listener could not be closed."),
          );
        else {
          evidence.cleanupResources.collision = "removed";
          resolve();
        }
      });
    });
  }
  try {
    // Recheck under the lock. No changes to an existing selector or unit state.
    await preflight(invocationKind);
    scratch = await mkdtemp(`${RELEASES}/rehearsal-`);
    evidence.cleanupResources.scratch = "removal-unconfirmed";
    scratchIdentity = await lstat(scratch);
    await locked();
    const rejected = async (operation, reason) => {
      try {
        await operation();
      } catch (error) {
        check(
          error instanceof RehearsalError && error.message === reason,
          "Unexpected artifact preflight outcome.",
        );
        return;
      }
      throw new RehearsalError(
        "Invalid artifact preflight unexpectedly succeeded.",
      );
    };
    const wrongReceipt = Buffer.concat([receiptBytes, Buffer.from("\n")]);
    await rejected(
      () => verifyTrust(wrongReceipt),
      ephemeral
        ? "Ephemeral attestation does not bind the approved package receipt."
        : "Trusted acceptance does not bind the package receipt.",
    );
    const probe = join(scratch, "invalid-probe.tar.gz");
    const probeBytes = gzipSync(Buffer.alloc(1536));
    await writeFile(probe, probeBytes, { flag: "wx", mode: 0o600 });
    for (const dir of ["reject-digest", "reject-tar"])
      await mkdir(join(scratch, dir), { mode: 0o700 });
    await rejected(
      () =>
        stageArchive(
          probe,
          join(scratch, "reject-digest"),
          receipt,
          invocationKind,
        ),
      "Runtime archive digest mismatch.",
    );
    await rejected(
      () =>
        stageArchive(
          probe,
          join(scratch, "reject-tar"),
          {
            ...receipt,
            sha256: bytes(probeBytes),
          },
          invocationKind,
        ),
      "Incomplete tar inventory.",
    );
    check(
      !(await exists(ACTIVE)) &&
        !(await members()).length &&
        (await show()).ActiveState === "inactive",
      "Rejected artifact reached activation.",
    );
    evidence.controls.invalidArtifactPreflightRejected = true;
    const release = await stageArchive(
      config.archive,
      scratch,
      receipt,
      invocationKind,
    );
    evidence.controls.archiveAndInventoryVerified = true;
    await rehearse(
      {
        async select(path) {
          await locked();
          check(
            path === release && !(await exists(ACTIVE)),
            "Fixture selector is already present or does not name the inspected release.",
          );
          // The private tar copy and receipts remain unreadable; let the service
          // traverse this directory only to access the sealed runtime subtree.
          await chmod(scratch, 0o711);
          // symlink creates the selector atomically and refuses an existing entry.
          await symlink(path, ACTIVE);
          evidence.cleanupResources.selector = "removal-unconfirmed";
          selected = path;
          selector = await lstat(ACTIVE);
          await ownSelection();
        },
        start,
        async ready() {
          let state;
          await eventually(
            async () => {
              check(!interrupted, "Fixture rehearsal interrupted.");
              state = await show();
              check(
                state.InvocationID === invocation &&
                  state.ActiveState === "active",
                "Owned fixture launcher stopped before readiness.",
              );
              return (await listeners()).length > 0;
            },
            12,
            "Fixture listener readiness timed out.",
          );
          const identity = await proveRuntime(state, selected, account);
          const probe = async (path) => {
            const response = await get(path);
            const current = await proveRuntime(await show(), selected, account);
            check(
              current.invocation === invocation &&
                current.pid === identity.pid &&
                current.inode === identity.inode,
              "Fixture identity changed during readiness.",
            );
            return response;
          };
          const catalog = await probe(CATALOG);
          assertReady(catalog.status, catalog.body);
          for (const path of [
            "/products/fixture-rehearsal-unknown",
            "/series/fixture-rehearsal-unknown",
          ])
            check(
              (await probe(path)).status === 404,
              "Unexpected missing-page readiness status.",
            );
          evidence.controls.healthyStarts =
            (evidence.controls.healthyStarts ?? 0) + 1;
          evidence.controls.readiness = {
            catalog: 200,
            unknownProduct: 404,
            unknownSeries: 404,
          };
        },
        stop,
        async conflict() {
          assertFree(await listeners());
          collider = createServer((socket) => socket.destroy());
          try {
            await new Promise((resolve, reject) => {
              collider.once("error", reject);
              collider.listen(
                { host: "127.0.0.1", port: PORT, exclusive: true },
                resolve,
              );
            });
            evidence.cleanupResources.collision = "removal-unconfirmed";
          } catch {
            collider = undefined;
            throw new RehearsalError(
              "An owned loopback collision could not be established.",
            );
          }
          try {
            check(
              await ownsCollision(),
              "Loopback collision ownership is unverified.",
            );
          } catch (error) {
            await closeCollision();
            throw error;
          }
          return closeCollision;
        },
        async reject() {
          await start(true);
        },
      },
      { healthy: release },
    );
    evidence.result = "pass";
  } catch (error) {
    evidence.failure =
      error instanceof RehearsalError
        ? error.message
        : "Unexpected fixture rehearsal failure.";
    Object.assign(evidence, sanitizedPathFailure(error));
  } finally {
    let cleanupStep = "close-owned-collision";
    try {
      if (collider) await closeCollision();
      check(
        evidence.cleanupResources.collision !== "removal-unconfirmed",
        "Owned collision listener closure is unconfirmed.",
      );
      cleanupStep = "confirm-invocation-stopped";
      check(
        !submitted,
        "An invocation is not confirmed stopped; retain owned resources for operator inspection.",
      );
      cleanupStep = "verify-owned-lock-and-scratch";
      await locked();
      if (selector) {
        cleanupStep = "verify-owned-selector";
        await ownSelection();
        cleanupStep = "remove-owned-selector";
        await unlink(ACTIVE);
        evidence.cleanupResources.selector = "removed";
      }
      check(
        evidence.cleanupResources.selector !== "removal-unconfirmed",
        "Owned selector identity is unconfirmed.",
      );
      if (scratch) {
        cleanupStep = "remove-owned-scratch";
        await rm(scratch, { recursive: true });
        evidence.cleanupResources.scratch = "removed";
      }
      cleanupStep = "remove-owned-lock";
      await rmdir(LOCK);
      evidence.cleanupResources.lock = "removed";
      evidence.cleanup = true;
      evidence.cleanupState = "owned-resources-removed";
    } catch (error) {
      evidence.cleanupDiagnostic = {
        step: cleanupStep,
        ...sanitizedPathFailure(error),
      };
      evidence.cleanup = false;
      evidence.cleanupState = submitted
        ? invocation
          ? "submitted-invocation-not-confirmed-stopped"
          : "submission-without-verified-invocation"
        : "owned-resource-removal-incomplete";
      evidence.result = "incomplete";
      evidence.cleanupFailure =
        "Cleanup incomplete; inspect custody before retrying.";
    }
  }
  console.log(JSON.stringify(evidence));
  if (evidence.result !== "pass" || !evidence.cleanup) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const interrupt = () => {
    interrupted = true;
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const args = process.argv.slice(2);
  const diagnose = args[0] === HOST_PATH_DIAGNOSTIC;
  try {
    if (diagnose) await executeHostPathDiagnostic(args);
    else await executeRehearsal(args);
  } catch (error) {
    console.error(
      JSON.stringify({
        schemaVersion: 1,
        result: diagnose
          ? "host-path-preflight-rejected"
          : "preflight-rejected",
        ...(diagnose ? { serviceActivationAttempted: false } : {}),
        failure:
          error instanceof RehearsalError
            ? error.message
            : "Unexpected fixture preflight failure.",
        ...sanitizedPathFailure(error),
      }),
    );
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}
