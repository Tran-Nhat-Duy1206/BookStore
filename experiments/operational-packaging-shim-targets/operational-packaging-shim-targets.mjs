import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { writeSync } from "node:fs";
import {
  lstat,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const appSha = "8bb083e14847c8e01642d4ed4fbb43a3814f6494";
const builderSha =
  "09178142975c16b26be2ac2271eec22f00a4ccd8ae3ff206a5940176b1f2a715";
const toolNames = [
  "tsx",
  "typescript",
  "vitest",
  "playwright",
  "prisma",
  "better-auth",
];
const stages = [
  "post-frozen-install",
  "post-rename",
  "staged-verifier",
  "extracted-verifier",
];
const maxEvidence = 128 * 1024;
const target =
  "Development tooling present in runtime dependency roots or executable shims.";
const pkgName = String.raw`(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*`;
const pkgKey = new RegExp(`^${pkgName}$`);
const toolEntry = new RegExp(`^(${toolNames.join("|")})(\\.cmd|\\.ps1)?$`, "i");
const keyVersion = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
class ProbeError extends Error {}
function check(value, code) {
  if (!value) throw new ProbeError(code);
}
const safeError = (error) =>
  error instanceof ProbeError ? error.message : "unexpected-probe-operation";
const contained = (root, entry) => {
  const child = relative(root, entry);
  return !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`);
};
async function exists(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    return null;
  }
}
async function boundedRead(path, limit) {
  const handle = await open(path, "r");
  try {
    if (!(await handle.stat()).isFile()) return null;
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        size,
        bytes.length - size,
        null,
      );
      if (!bytesRead) break;
      size += bytesRead;
    }
    return size <= limit ? bytes.subarray(0, size) : null;
  } finally {
    await handle.close();
  }
}
function lockIdentities(text) {
  // Only exact package name/version keys in the pinned `packages` section.
  const packages = text.split("\npackages:\n")[1]?.split("\nsnapshots:\n")[0];
  const row = new RegExp(`^  '?(${pkgName})@([^'\\s:]+)'?:\\r?$`);
  const ids = new Set();
  for (const line of (packages ?? "").split("\n")) {
    const match = row.exec(line);
    if (match && keyVersion.test(match[2])) ids.add(`${match[1]}@${match[2]}`);
  }
  check(ids.size > 100, "pinned-lock-identities-unavailable");
  return ids;
}
async function manifest(root, ids) {
  const info = await exists(join(root, "package.json"));
  if (!info?.isFile()) return null;
  const bytes = await boundedRead(join(root, "package.json"), 64 * 1024);
  if (!bytes) return null;
  try {
    const data = JSON.parse(bytes);
    if (
      typeof data.name !== "string" ||
      !pkgKey.test(data.name) ||
      typeof data.version !== "string" ||
      !keyVersion.test(data.version) ||
      !ids.has(`${data.name}@${data.version}`)
    )
      return null;
    return data;
  } catch {
    return null;
  }
}
const identity = (meta) => ({ name: meta.name, version: meta.version });
function containmentClass(rel) {
  if (rel.startsWith("node_modules/.pnpm/node_modules/.bin/"))
    return "shared-virtual-store-bin";
  if (rel.startsWith("node_modules/.pnpm/")) return "virtual-store";
  if (rel.startsWith("node_modules/")) return "runtime-node-modules";
  if (rel.startsWith(".next/node_modules/")) return "next-dependencies";
  return "other-runtime-location";
}
const unresolved = {
  status: "unknown",
  targetExists: "unknown",
  targetContainment: "unknown",
  associatedPackage: "unknown",
};
async function resolveTarget(root, lexical) {
  if (!contained(root, lexical))
    return { ...unresolved, targetContainment: "outside" };
  try {
    const resolved = await realpath(lexical);
    if (!contained(root, resolved))
      return {
        ...unresolved,
        targetExists: "present",
        targetContainment: "outside",
      };
    return {
      ...unresolved,
      targetExists: "present",
      targetContainment: "inside",
      resolved,
    };
  } catch (error) {
    return {
      ...unresolved,
      targetExists: ["ENOENT", "ENOTDIR"].includes(error.code)
        ? "absent"
        : "unknown",
    };
  }
}
// pnpm 11.7.0 bundles @zkochan/cmd-shim 9.0.6 (generateShShim).
// Its output includes Windows compatibility branches even on Ubuntu. Treat
// every byte as data, validating both basedir variants and all exec branches.
const nodeShimHeader =
  '#!/bin/sh\nbasedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")\nbasedir_win="$basedir"\nexe=""\nmsys=""\n\ncase `uname -a` in\n  *CYGWIN*|*MINGW*|*MSYS*)\n    if command -v cygpath > /dev/null 2>&1; then\n      basedir_win=`cygpath -w "$basedir"`\n    fi\n    exe=".exe"\n    msys="true"\n  ;;\n  *WSL2*)\n    if command -v wslpath > /dev/null 2>&1; then\n      basedir_win="$(wslpath -w "$basedir" 2> /dev/null)"\n      if [ $? -ne 0 ] || [ -z "$basedir_win" ]; then\n        basedir_win="$basedir"\n      else\n        exe=".exe"\n      fi\n    fi\n  ;;\nesac\n\n';
const safeRelative =
  /^(?:\.\.\/)+(?:[A-Za-z0-9@+._ ()-]+\/)*[A-Za-z0-9@+._ ()-]+$/;
const safeAbsolute = /^(?:[A-Za-z]:)?\/[A-Za-z0-9@+._ ()/-]+$/;
const safeFlag = /^--?[A-Za-z0-9][A-Za-z0-9._-]*(?:=[A-Za-z0-9@+._:/()-]+)?$/;
const invocation = [
  [
    'if [ -n "$exe" ] && [ -x "$basedir/node.exe" ]; then',
    '"$basedir/node.exe"',
    "$basedir_win",
  ],
  ['elif [ -x "$basedir/node" ]; then', '"$basedir/node"', "$basedir"],
  ["elif command -v node >/dev/null 2>&1; then", "node", "$basedir"],
  [
    'elif [ -n "$exe" ] && command -v node.exe >/dev/null 2>&1; then',
    "node.exe",
    "$basedir_win",
  ],
  ["else", "node", "$basedir"],
];
function execParts(line, runner, base) {
  if (!line?.endsWith(' "$@"') || !line.startsWith(runner + " ")) return null;
  const args = line.slice(runner.length + 1, -5).trim();
  const prefix = `"${base}/`;
  const at = args.indexOf(prefix);
  if (at < 0 || (at > 0 && args[at - 1] !== " ")) return null;
  const close = args.indexOf('"', at + prefix.length);
  if (close < 0) return null;
  const relativeTarget = args.slice(at + prefix.length, close);
  if (!safeRelative.test(relativeTarget)) return null;
  const flagParts = (value) => {
    const trimmed = value.trim();
    if (!trimmed) return [];
    const flags = trimmed
      .split(/ +/u)
      .map(
        (flag) =>
          /^(?:"([^"']+)"|'([^"']+)')$/.exec(flag)?.slice(1).find(Boolean) ??
          flag,
      );
    return flags.every((flag) => safeFlag.test(flag)) ? flags : null;
  };
  const before = flagParts(args.slice(0, at));
  const afterText = args.slice(close + 1);
  if (afterText && !afterText.startsWith(" ")) return null;
  const after = flagParts(afterText);
  return before && after ? { relativeTarget, before, after } : null;
}
export function parseNodeShim(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 16384) return null;
  const text = bytes.toString("utf8").replace(/\r\n/g, "\n");
  if (!text.startsWith(nodeShimHeader) || /[^\x20-\x7e\n]/.test(text))
    return null;
  const lines = text.slice(nodeShimHeader.length).split("\n");
  if (lines[0]?.startsWith("export PATH=")) {
    if (!/^export PATH="[A-Za-z0-9@+._ :/()-]+:\$PATH"$/.test(lines.shift()))
      return null;
  }
  if (lines[0] === 'if [ -z "$NODE_PATH" ]; then') {
    const paths = /^  export NODE_PATH="([A-Za-z0-9@+._ :/()-]+)"$/.exec(
      lines[1],
    )?.[1];
    if (
      !paths ||
      lines[2] !== "else" ||
      lines[3] !== `  export NODE_PATH="${paths}:$NODE_PATH"` ||
      lines[4] !== "fi"
    )
      return null;
    lines.splice(0, 5);
  }
  const branches = [];
  if (lines[0] === invocation[0][0]) {
    for (const [guard, runner, base] of invocation) {
      if (lines.shift() !== guard) return null;
      const line = lines.shift();
      if (!line?.startsWith("  exec ")) return null;
      branches.push(execParts(line.slice(7), runner, base));
    }
    if (lines.shift() !== "fi") return null;
  } else {
    // Pinned generator may use an explicit Node executable instead of a
    // branch chain. Accept only a quoted, absolute Node interpreter.
    const direct =
      /^exec ("(?:[A-Za-z]:)?\/[A-Za-z0-9@+._ ()/-]+\/node(?:\.exe)?") /.exec(
        lines[0] ?? "",
      );
    if (!direct) return null;
    branches.push(
      execParts(
        lines.shift().slice(5),
        direct[1],
        direct[1].endsWith('.exe"') ? "$basedir_win" : "$basedir",
      ),
    );
    if (lines.shift() !== "exit $?") return null;
  }
  const marker = /^# cmd-shim-target=(.+)$/.exec(lines.shift() ?? "")?.[1];
  if (
    !marker ||
    !safeAbsolute.test(marker) ||
    lines.length !== 1 ||
    lines[0] !== ""
  )
    return null;
  if (
    branches.some((branch) => !branch) ||
    new Set(branches.map((branch) => JSON.stringify(branch))).size !== 1
  )
    return null;
  const { relativeTarget } = branches[0];
  return {
    relativeTarget,
    marker,
    template:
      branches.length === 5 ? "pnpm-node-five-branch" : "pnpm-node-explicit",
  };
}
const binIdentity = {
  playwright: new Map([
    ["@playwright/test@1.65.0", "playwright-test-cli"],
    ["playwright@1.65.0", "playwright-cli"],
    ["playwright-core@1.65.0", "playwright-core-cli"],
  ]),
  prisma: new Map([["prisma@7.10.1", "prisma-cli"]]),
};
export async function identifyBin(root, entry, info, tool, ids) {
  const here = dirname(entry);
  const parsed = info.isFile()
    ? parseNodeShim(await boundedRead(entry, 16 * 1024))
    : null;
  const rawTarget = info.isSymbolicLink()
    ? await readlink(entry)
    : parsed?.relativeTarget;
  if (!rawTarget) return unresolved;
  const lexical = resolve(here, rawTarget);
  const markerComparison = parsed
    ? resolve(parsed.marker) === lexical
      ? "matches-lexical-target"
      : "does-not-match-current-location"
    : "not-a-wrapper";
  const { resolved: dest, ...targetEvidence } = await resolveTarget(
    root,
    lexical,
  );
  const evidence = {
    ...targetEvidence,
    markerComparison,
    template: parsed?.template ?? "not-a-wrapper",
  };
  if (!dest || !(await exists(dest))?.isFile()) return evidence;
  for (
    let cursor = dirname(dest);
    contained(root, cursor) && cursor !== root;
    cursor = dirname(cursor)
  ) {
    const meta = await manifest(cursor, ids);
    if (!meta) continue;
    const bin =
      typeof meta.bin === "string"
        ? basename(meta.name) === tool
          ? meta.bin
          : null
        : meta.bin?.[tool];
    const targetBin = binIdentity[tool]?.get(`${meta.name}@${meta.version}`);
    const declaration = typeof bin === "string" ? resolve(cursor, bin) : null;
    if (
      !targetBin ||
      !declaration ||
      !contained(cursor, declaration) ||
      (await realpath(declaration).catch(() => null)) !== dest
    )
      return { ...evidence, associatedPackage: "present" };
    return {
      ...evidence,
      associatedPackage: "present",
      status: "verified",
      target: identity(meta),
      directory: cursor,
      targetBin,
    };
  }
  return evidence;
}
async function installedOwner(root, entry, ids) {
  // A nested regular shim is usually in a physical package's node_modules/.bin.
  // In a shared .pnpm/<snapshot>/node_modules/.bin, only classify a unique owner.
  const parent = dirname(dirname(entry));
  if (
    parent === join(root, "node_modules") ||
    parent === join(root, "node_modules", ".pnpm", "node_modules")
  )
    return null;
  const owner = await manifest(dirname(parent), ids);
  if (owner) return { directory: dirname(parent), data: owner };
  const packages = [];
  for (const item of await readdir(parent, { withFileTypes: true })) {
    if (item.name.startsWith(".") || !item.isDirectory()) continue;
    const path = join(parent, item.name);
    if (item.name.startsWith("@")) {
      for (const scoped of await readdir(path, { withFileTypes: true })) {
        if (scoped.isDirectory()) packages.push(join(path, scoped.name));
      }
    } else packages.push(path);
  }
  if (packages.length !== 1) return null;
  const meta = await manifest(packages[0], ids);
  return meta ? { directory: packages[0], data: meta } : null;
}
async function graphPath(root, targetDir, ids, direct) {
  if (!targetDir) return undefined;
  const modules = join(root, "node_modules");
  const queue = Object.keys(direct)
    .filter((name) => pkgKey.test(name))
    .sort()
    .map((name) => ({ path: join(modules, name), chain: [], edge: "direct" }));
  const visited = new Set();
  for (let i = 0; i < queue.length && i < 2048; i++) {
    const { path, chain, edge } = queue[i];
    const dir = await realpath(path).catch(() => null);
    if (!dir || !contained(modules, dir) || visited.has(dir)) continue;
    visited.add(dir);
    const meta = await manifest(dir, ids);
    if (!meta) continue;
    const next = [...chain, { ...identity(meta), relationship: edge }];
    if (dir === targetDir) return next;
    if (next.length >= 10) continue;
    // Compare actual installed symlink resolutions, including supplied peers;
    // declared but uninstalled peers do not count as origin evidence.
    const declared = new Map();
    for (const [field, edge] of [
      ["peerDependencies", "peer"],
      ["optionalDependencies", "optional"],
      ["dependencies", "dependency"],
    ]) {
      for (const name of Object.keys(meta[field] ?? {}).filter((key) =>
        pkgKey.test(key),
      ))
        declared.set(name, edge);
    }
    for (const [name, relationship] of [...declared].sort()) {
      let sibling = dirname(dir);
      if (basename(sibling).startsWith("@")) sibling = dirname(sibling);
      const choices = [
        join(dir, "node_modules", name),
        join(sibling, name),
        join(modules, name),
      ];
      for (const choice of choices) {
        if (!(await exists(choice))) continue;
        queue.push({ path: choice, chain: next, edge: relationship });
        break;
      }
    }
  }
}
async function shimEntries(root) {
  const output = [];
  let visits = 0;
  async function walk(dir) {
    for (const child of (await readdir(dir, { withFileTypes: true })).sort(
      (a, b) => a.name.localeCompare(b.name),
    )) {
      const path = join(dir, child.name);
      check(++visits <= 200000, "probe-inventory-limit");
      if (basename(dir) === ".bin" && toolEntry.test(child.name))
        output.push(path);
      if (child.isDirectory()) await walk(path);
    }
  }
  for (const path of [
    join(root, "node_modules"),
    join(root, ".next", "node_modules"),
  ])
    if ((await exists(path))?.isDirectory()) await walk(path);
  return output;
}

function writeObservation(payload) {
  const bytes = Buffer.from(JSON.stringify(payload) + "\n");
  check(bytes.length <= maxEvidence, "probe-record-oversized");
  for (let offset = 0; offset < bytes.length;) {
    const count = writeSync(3, bytes, offset, bytes.length - offset);
    check(count > 0, "probe-record-write-failed");
    offset += count;
  }
}
function internalEntryKey(root, path, info) {
  // Used only to compare exact owned entries across the rename. The parent
  // removes this internal key before publishing any receipt.
  const pathKey = sha(relative(root, path));
  return {
    pathKey,
    inodeKey: sha(JSON.stringify([pathKey, info.dev, info.ino])),
  };
}
export async function observe(root, stage, app = process.cwd(), knownEntries) {
  try {
    check(stages.includes(stage), "unknown-observation-stage");
    const lock = await boundedRead(join(app, "pnpm-lock.yaml"), 1024 * 1024);
    check(lock, "pinned-lock-unavailable");
    const ids = lockIdentities(lock.toString("utf8"));
    const pkg = await boundedRead(join(app, "package.json"), 64 * 1024);
    const direct = JSON.parse(pkg).dependencies;
    const stageResult = [];
    for (const tool of toolNames) {
      const entry = join(root, "node_modules", tool);
      const info = await exists(entry);
      if (!info) continue;
      const {
        resolved: dest,
        targetExists,
        targetContainment,
      } = await resolveTarget(root, entry);
      const meta = dest ? await manifest(dest, ids) : null;
      stageResult.push({
        internalKey: internalEntryKey(root, entry, info),
        targetExists,
        targetContainment,
        associatedPackage: meta ? "present" : "unknown",
        tool,
        kind: "dependency-root",
        location: "runtime-node-modules",
        form: info.isSymbolicLink()
          ? "symlink"
          : info.isDirectory()
            ? "directory"
            : info.isFile()
              ? "regular-file"
              : "other",
        target: meta ? identity(meta) : null,
        targetStatus: meta ? "verified" : "unknown",
        originChain: meta
          ? ((await graphPath(root, dest, ids, direct)) ?? null)
          : null,
      });
    }
    const matches = knownEntries
      ? knownEntries
          .filter(
            ({ path }) =>
              basename(dirname(path)) === ".bin" &&
              toolEntry.test(basename(path)),
          )
          .map(({ path }) => join(root, path))
      : await shimEntries(root);
    check(matches.length + stageResult.length <= 96, "probe-offender-limit");
    for (const entry of matches) {
      const match = toolEntry.exec(basename(entry));
      const tool = match[1].toLowerCase();
      const info = await exists(entry);
      check(info, "probe-entry-changed");
      const {
        status,
        target,
        directory,
        targetExists,
        targetContainment,
        associatedPackage,
        template,
        markerComparison,
        targetBin,
      } = await identifyBin(root, entry, info, tool, ids);
      const owner = await installedOwner(root, entry, ids);
      stageResult.push({
        internalKey: internalEntryKey(root, entry, info),
        targetExists,
        targetContainment,
        associatedPackage,
        tool,
        kind: "executable-shim",
        location: containmentClass(relative(root, entry).split(sep).join("/")),
        variant: (match[2] ?? "plain").toLowerCase(),
        form: info.isSymbolicLink()
          ? "symlink"
          : info.isFile()
            ? "regular-file"
            : info.isDirectory()
              ? "directory"
              : "other",
        target: target ?? null,
        targetStatus: status,
        template: template ?? "unrecognized",
        markerComparison: markerComparison ?? "unknown",
        targetBin: targetBin ?? null,
        owner: owner ? identity(owner.data) : null,
        originChain: (await graphPath(root, directory, ids, direct)) ?? null,
        ownerChain: owner
          ? ((await graphPath(root, owner.directory, ids, direct)) ?? null)
          : null,
      });
    }
    writeObservation({ stage, state: "observed", offenders: stageResult });
  } catch (error) {
    // Instrumentation must never alter builder acceptance or its exit status.
    try {
      writeSync(
        3,
        JSON.stringify({
          stage,
          state: "unavailable",
          reason: safeError(error),
        }) + "\n",
      );
    } catch {
      /* disconnected observer */
    }
  }
}

export function instrument(source, helperURL) {
  const insert = (from, to) => {
    check(source.split(from).length === 2, "instrumentation-anchor-mismatch");
    source = source.replace(from, to);
  };
  const head = "const exec = promisify(execFile);";
  insert(
    head,
    `import { observe as originProbe } from ${JSON.stringify(helperURL)};\n${head}`,
  );
  insert(
    "export async function verifyRuntimeTree(root) {",
    "export async function verifyRuntimeTree(root, originStage) {",
  );
  const loop = '  for (const tool of [\n    "tsx",';
  insert(
    loop,
    `  await originProbe(root, originStage, process.cwd(), entries);\n${loop}`,
  );
  const renameAnchor =
    '    const installed = join(install, "node_modules");\n    await rename(installed, join(stage, "node_modules"));';
  insert(
    renameAnchor,
    '    const installed = join(install, "node_modules");\n    await originProbe(install, "post-frozen-install");\n    await rename(installed, join(stage, "node_modules"));\n    await originProbe(stage, "post-rename");',
  );
  insert(
    "    const inventory = await verifyRuntimeTree(stage);",
    '    const inventory = await verifyRuntimeTree(stage, "staged-verifier");',
  );
  insert(
    "JSON.stringify(await verifyRuntimeTree(extraction))",
    'JSON.stringify(await verifyRuntimeTree(extraction, "extracted-verifier"))',
  );
  return source;
}

async function processIdentity(pid) {
  try {
    const line = await readFile(`/proc/${pid}/stat`, "utf8");
    const fields = line.slice(line.lastIndexOf(")") + 2).split(" ");
    return {
      pid,
      state: fields[0],
      group: Number(fields[2]),
      start: fields[19],
    };
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return null;
    throw error;
  }
}
async function groupMembers(group) {
  const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
  return (
    await Promise.all(pids.map((pid) => processIdentity(Number(pid))))
  ).filter((item) => item?.group === group && item.state !== "Z");
}
function sameProcess(left, right) {
  return left && right && left.pid === right.pid && left.start === right.start;
}
function sendGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}
let interrupted = false;
async function ownedCommand(command, args, options) {
  const {
    timeout,
    max = 4096,
    instrumented = false,
    cwd,
    env,
    custody,
  } = options;
  check(!interrupted, "probe-interrupted");
  const child = spawn(command, args, {
    cwd,
    env,
    detached: true,
    stdio: [
      "ignore",
      instrumented ? "ignore" : "pipe",
      instrumented ? "pipe" : "ignore",
      ...(instrumented ? ["pipe"] : []),
    ],
  });
  let result;
  child.once("error", () => {
    result = { exitCode: null, signal: null };
  });
  child.once("close", (exitCode, signal) => {
    result = { exitCode, signal };
  });
  const collectors = new Map();
  for (const [name, pipe, limit] of [
    ["out", child.stdout, max],
    ["diagnostic", child.stderr, 512],
    ["evidence", child.stdio[3], maxEvidence],
  ]) {
    if (!pipe) continue;
    const sink = { chunks: [], size: 0, overflow: false };
    collectors.set(name, sink);
    pipe.on("data", (chunk) => {
      if (sink.overflow) return;
      sink.size += chunk.length;
      if (sink.size > limit) {
        sink.overflow = true;
        sink.chunks = [];
      } else sink.chunks.push(chunk);
    });
  }
  const original = child.pid ? await processIdentity(child.pid) : null;
  let known = original ? [original] : [];
  let clean = false;
  try {
    const deadline = Date.now() + timeout;
    while (!result && !interrupted && Date.now() < deadline) {
      if (child.pid) {
        const group = await groupMembers(child.pid);
        if (
          group.some((member) => known.some((old) => sameProcess(member, old)))
        )
          known = group;
      }
      await pause(60);
    }
    check(
      result && !interrupted,
      interrupted ? "probe-interrupted" : "probe-command-timed-out",
    );
    const retained = Object.fromEntries(
      [...collectors].map(([key, sink]) => [
        key,
        sink.overflow ? null : Buffer.concat(sink.chunks).toString("utf8"),
      ]),
    );
    return { ...result, ...retained };
  } finally {
    if (child.pid) {
      for (const [signal, grace] of [
        ["SIGTERM", 1800],
        ["SIGKILL", 1800],
      ]) {
        const group = await groupMembers(child.pid);
        if (!group.length) break;
        check(
          group.some((member) => known.some((old) => sameProcess(member, old))),
          "probe-group-ownership-unverified",
        );
        known = group;
        sendGroup(child.pid, signal);
        const deadline = Date.now() + grace;
        while (Date.now() < deadline && (await groupMembers(child.pid)).length)
          await pause(60);
      }
      check(!(await groupMembers(child.pid)).length, "probe-group-remains");
    }
    clean = true;
    custody.push(clean);
  }
}

function readObservations(raw, ids) {
  check(
    typeof raw === "string" && raw.endsWith("\n"),
    "probe-evidence-missing-or-oversized",
  );
  const data = raw
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  const cleanKey = (value) =>
    value &&
    typeof value.name === "string" &&
    typeof value.version === "string" &&
    ids.has(`${value.name}@${value.version}`);
  const key = (value) =>
    cleanKey(value) ? { name: value.name, version: value.version } : null;
  const chain = (value) =>
    Array.isArray(value) &&
    value.length <= 10 &&
    value.every(
      (item) =>
        cleanKey(item) &&
        ["direct", "optional", "dependency", "peer"].includes(
          item.relationship,
        ),
    )
      ? value.map((item) => ({ ...key(item), relationship: item.relationship }))
      : null;
  check(
    data.length <= stages.length &&
      data.every((item, i) => item.stage === stages[i]),
    "probe-stage-order-invalid",
  );
  return data.map((item) => {
    check(
      item.state === "observed" &&
        Array.isArray(item.offenders) &&
        item.offenders.length <= 96,
      "probe-observation-unavailable",
    );
    return {
      stage: item.stage,
      state: "observed",
      offenders: item.offenders.map((entry) => {
        check(
          toolNames.includes(entry.tool) &&
            ["dependency-root", "executable-shim"].includes(entry.kind) &&
            [
              "runtime-node-modules",
              "virtual-store",
              "shared-virtual-store-bin",
              "next-dependencies",
              "other-runtime-location",
            ].includes(entry.location) &&
            ["symlink", "directory", "regular-file", "other"].includes(
              entry.form,
            ),
          "probe-entry-schema-invalid",
        );
        check(
          /^[0-9a-f]{64}$/.test(entry.internalKey?.pathKey) &&
            /^[0-9a-f]{64}$/.test(entry.internalKey?.inodeKey) &&
            ["present", "absent", "unknown"].includes(entry.targetExists) &&
            ["inside", "outside", "unknown"].includes(
              entry.targetContainment,
            ) &&
            ["present", "unknown"].includes(entry.associatedPackage),
          "probe-target-schema-invalid",
        );
        const target = key(entry.target);
        const originChain = chain(entry.originChain);
        const details = {
          internalKey: entry.internalKey,
          targetExists: entry.targetExists,
          targetContainment: entry.targetContainment,
          associatedPackage: entry.associatedPackage,
          productionGraphMembership: originChain ? "witnessed" : "unknown",
          tool: entry.tool,
          kind: entry.kind,
          location: entry.location,
          form: entry.form,
          target,
          targetStatus: target ? "verified" : "unknown",
          originChain,
        };
        if (entry.kind === "executable-shim") {
          check(
            ["plain", ".cmd", ".ps1"].includes(entry.variant),
            "probe-shim-schema-invalid",
          );
          const expectedBin =
            target &&
            binIdentity[entry.tool]?.get(`${target.name}@${target.version}`);
          check(
            [
              "pnpm-node-five-branch",
              "pnpm-node-explicit",
              "not-a-wrapper",
              "unrecognized",
            ].includes(entry.template) &&
              [
                "matches-lexical-target",
                "does-not-match-current-location",
                "not-a-wrapper",
                "unknown",
              ].includes(entry.markerComparison) &&
              (entry.targetBin === null || entry.targetBin === expectedBin),
            "probe-template-schema-invalid",
          );
          const scopeOwner =
            entry.location === "shared-virtual-store-bin"
              ? null
              : key(entry.owner);
          return {
            ...details,
            variant: entry.variant,
            template: entry.template,
            markerComparison: entry.markerComparison,
            targetBin: expectedBin === entry.targetBin ? expectedBin : null,
            generatorScope:
              entry.location === "shared-virtual-store-bin"
                ? "shared-virtual-store"
                : scopeOwner
                  ? "package-local"
                  : "unresolved",
            owner: scopeOwner,
            ownerChain: scopeOwner ? chain(entry.ownerChain) : null,
          };
        }
        return details;
      }),
    };
  });
}

async function main() {
  const [, , sourceArg, outputArg] = process.argv;
  const receipt = {
    schemaVersion: 1,
    appSha,
    experimentSha: /^[0-9a-f]{40}$/.test(process.env.EXPERIMENT_SHA ?? "")
      ? process.env.EXPERIMENT_SHA
      : null,
    builderSourceSha256: builderSha,
    status: "BLOCKED",
    packagingAcceptance: "NOT-ESTABLISHED",
    checks: {},
    cleanup: {},
  };
  const custody = [];
  let output,
    scratch,
    scratchStat,
    revision,
    completed = false;
  const stop = () => {
    interrupted = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    check(
      process.argv.length === 4 &&
        isAbsolute(sourceArg) &&
        isAbsolute(outputArg) &&
        isAbsolute(process.env.RUNNER_TEMP ?? ""),
      "probe-arguments-invalid",
    );
    check(
      process.platform === "linux" &&
        process.arch === "x64" &&
        process.version === "v24.19.0" &&
        process.env.RUNNER_ENVIRONMENT === "github-hosted" &&
        process.env.GITHUB_ACTIONS === "true",
      "runner-not-authorized",
    );
    const source = await realpath(sourceArg);
    const tmp = await realpath(process.env.RUNNER_TEMP);
    const actualOutput = await realpath(outputArg);
    check(
      actualOutput === resolve(outputArg) &&
        actualOutput !== tmp &&
        contained(tmp, actualOutput) &&
        !contained(source, actualOutput) &&
        !contained(actualOutput, source) &&
        (await lstat(actualOutput)).isDirectory() &&
        !(await readdir(actualOutput)).length,
      "probe-output-not-owned",
    );
    output = actualOutput;
    check(
      receipt.experimentSha !== null &&
        process.env.APP_SHA === appSha &&
        process.env.DATA_SOURCE === "fixture",
      "probe-revisions-or-fixture-invalid",
    );
    check(
      ["DATABASE_URL", "TEST_DATABASE_URL", "BOOKSTORE_LOCAL_DB_READS"].every(
        (key) => !process.env[key],
      ),
      "probe-database-settings-not-empty",
    );
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: tmp,
      LANG: "C.UTF-8",
      CI: "true",
      DATA_SOURCE: "fixture",
      NEXT_TELEMETRY_DISABLED: "1",
    };
    const args = { cwd: source, timeout: 12_000, env, custody };
    const git = async (...values) => {
      const r = await ownedCommand("git", values, args);
      check(r.exitCode === 0 && typeof r.out === "string", "probe-git-failed");
      return r.out.trim();
    };
    revision = async () =>
      (await git("rev-parse", "HEAD")) === appSha &&
      (await git("status", "--porcelain", "--untracked-files=all")) === "";
    check(await revision(), "probe-app-checkout-mismatch");
    receipt.checks.sourceBefore = true;
    const candidate = join(source, "scripts", "package-staging-demo.mjs");
    check((await lstat(candidate)).isFile(), "probe-builder-not-regular");
    const bytes = await boundedRead(candidate, 64 * 1024);
    check(
      bytes && sha(bytes) === builderSha,
      "probe-builder-source-hash-mismatch",
    );
    const lock = await boundedRead(join(source, "pnpm-lock.yaml"), 1024 * 1024);
    check(lock, "pinned-lock-unavailable");
    const ids = lockIdentities(lock.toString("utf8"));
    const pnpm = await ownedCommand("pnpm", ["--version"], args);
    check(
      pnpm.exitCode === 0 && pnpm.out?.trim() === "11.7.0",
      "probe-pnpm-version-mismatch",
    );
    receipt.environment = {
      platform: "linux",
      arch: "x64",
      node: "24.19.0",
      pnpm: "11.7.0",
    };
    scratch = await mkdtemp(join(tmp, "bookstore-shim-targets-owned-"));
    scratchStat = await lstat(scratch);
    const original = join(scratch, "original-builder.mjs");
    await writeFile(original, bytes, { flag: "wx", mode: 0o600 });
    const copy = join(scratch, "instrumented-builder.mjs");
    await writeFile(copy, instrument(bytes.toString("utf8"), import.meta.url), {
      flag: "wx",
      mode: 0o600,
    });
    check(
      sha(await readFile(original)) === builderSha,
      "probe-original-copy-mismatch",
    );
    receipt.checks.exactBuilderAndAnchors = true;
    const result = await ownedCommand(
      process.execPath,
      [copy, "--output-dir", join(scratch, "package-output")],
      { ...args, timeout: 6 * 60_000, instrumented: true },
    );
    receipt.builder = {
      exitCode: Number.isInteger(result.exitCode) ? result.exitCode : null,
      signal: [
        "SIGINT",
        "SIGTERM",
        "SIGKILL",
        "SIGABRT",
        "SIGSEGV",
        "SIGPIPE",
      ].includes(result.signal)
        ? result.signal
        : result.signal === null
          ? null
          : "other",
      failureCode:
        result.exitCode === 1 &&
        result.signal === null &&
        result.diagnostic === `${target}\n`
          ? "runtime-development-tooling-rejected"
          : "not-confirmed",
    };
    const observations = result.evidence
      ? readObservations(result.evidence, ids)
      : null;
    if (observations)
      receipt.observations = observations.map((item) => ({
        ...item,
        offenders: item.offenders.map((offender) => {
          const entry = { ...offender };
          delete entry.internalKey;
          return entry;
        }),
      }));
    check(
      receipt.builder.failureCode === "runtime-development-tooling-rejected",
      "target-rejection-not-observed",
    );
    const final = observations?.at(-1);
    check(
      observations?.length >= 3 &&
        final.offenders.length > 0 &&
        ["staged-verifier", "extracted-verifier"].includes(final.stage),
      "exact-offender-not-observed",
    );
    check(
      observations[0].stage === "post-frozen-install" &&
        observations[1].stage === "post-rename",
      "origin-evidence-incomplete",
    );
    receipt.checks.productionStageObserved = true;
    receipt.checks.rejectedVerifierInvocation =
      final.stage === "staged-verifier" ? 1 : 2;
    const installed = observations[0].offenders
      .map(({ internalKey }) => internalKey.inodeKey)
      .sort();
    const renamed = observations[1].offenders
      .map(({ internalKey }) => internalKey.inodeKey)
      .sort();
    receipt.checks.sameOffendersImmediatelyAfterRename =
      JSON.stringify(installed) === JSON.stringify(renamed);
    const remaining = new Set(
      observations[0].offenders.map(({ internalKey }) =>
        final.stage === "staged-verifier"
          ? internalKey.inodeKey
          : internalKey.pathKey,
      ),
    );
    receipt.checks.finalOriginMatchBasis =
      final.stage === "staged-verifier"
        ? "relative-entry-and-inode"
        : "relative-entry-only";
    receipt.checks.allVerifierOffendersSeenAfterFrozenInstall =
      final.offenders.every(({ internalKey }) =>
        remaining.delete(
          final.stage === "staged-verifier"
            ? internalKey.inodeKey
            : internalKey.pathKey,
        ),
      );
    receipt.checks.exactFiveAtAllStages =
      observations.length === 3 &&
      receipt.checks.rejectedVerifierInvocation === 1 &&
      observations.every(
        ({ offenders }) =>
          offenders.length === 5 &&
          offenders.filter(({ tool }) => tool === "playwright").length === 3 &&
          offenders.filter(({ tool }) => tool === "prisma").length === 2 &&
          offenders.every(
            ({ kind, form, variant }) =>
              kind === "executable-shim" &&
              form === "regular-file" &&
              variant === "plain",
          ),
      );
    receipt.checks.exactProviders =
      receipt.checks.exactFiveAtAllStages &&
      observations.every(({ stage, offenders }) =>
        offenders.every(
          (entry) =>
            entry.targetStatus === "verified" &&
            entry.targetExists === "present" &&
            entry.targetContainment === "inside" &&
            entry.associatedPackage === "present" &&
            Boolean(entry.targetBin) &&
            ["pnpm-node-five-branch", "pnpm-node-explicit"].includes(
              entry.template,
            ) &&
            (stage === "post-frozen-install"
              ? entry.markerComparison === "matches-lexical-target"
              : entry.markerComparison !== "unknown") &&
            entry.productionGraphMembership === "witnessed" &&
            entry.originChain?.at(-1)?.name === entry.target.name &&
            entry.originChain?.at(-1)?.version === entry.target.version,
        ),
      );
    receipt.checks.exactGeneratorScopes =
      receipt.checks.exactFiveAtAllStages &&
      observations.every(
        ({ offenders }) =>
          offenders.filter(
            (entry) =>
              entry.generatorScope === "shared-virtual-store" &&
              entry.owner === null,
          ).length === 2 &&
          offenders.filter(
            (entry) =>
              entry.generatorScope === "package-local" &&
              entry.owner &&
              entry.ownerChain,
          ).length === 3,
      );
    // Compare provider and observed shim inode privately across the
    // stage rename rather than relying on the now-stale absolute marker.
    const providerSignatures = (observation) =>
      observation.offenders
        .map((entry) =>
          JSON.stringify([
            entry.internalKey.inodeKey,
            entry.target,
            entry.targetBin,
            entry.generatorScope,
            entry.owner,
            entry.template,
          ]),
        )
        .sort();
    receipt.checks.providerAndScopeContinuous =
      receipt.checks.exactFiveAtAllStages &&
      observations
        .slice(1)
        .every(
          (item) =>
            JSON.stringify(providerSignatures(item)) ===
            JSON.stringify(providerSignatures(observations[0])),
        );
    check(
      receipt.checks.exactFiveAtAllStages &&
        receipt.checks.sameOffendersImmediatelyAfterRename &&
        receipt.checks.allVerifierOffendersSeenAfterFrozenInstall &&
        receipt.checks.exactProviders &&
        receipt.checks.exactGeneratorScopes &&
        receipt.checks.providerAndScopeContinuous,
      "shim-target-or-generator-scope-unresolved",
    );
    completed = true;
  } catch (error) {
    receipt.failure = safeError(error);
  } finally {
    if (revision) {
      try {
        receipt.cleanup.checkoutIntegrity = await revision();
      } catch {
        receipt.cleanup.checkoutIntegrity = false;
      }
    }
    if (scratch && scratchStat) {
      try {
        const info = await lstat(scratch);
        check(
          info.isDirectory() &&
            info.dev === scratchStat.dev &&
            info.ino === scratchStat.ino &&
            (await realpath(scratch)) === scratch &&
            dirname(scratch) === (await realpath(process.env.RUNNER_TEMP)),
          "probe-scratch-ownership-unverified",
        );
        await rm(scratch, { recursive: true });
        receipt.cleanup.ownedScratchRemoved = true;
      } catch {
        receipt.cleanup.ownedScratchRemoved = false;
      }
    }
    receipt.cleanup.completedOwnedCommandGroups = custody.length;
    receipt.cleanup.ownedGroupsAttested =
      completed && custody.length === 6 && custody.every(Boolean);
    // Two initial git calls, pnpm, builder, and two final git calls.
    if (
      completed &&
      !interrupted &&
      receipt.cleanup.ownedGroupsAttested &&
      receipt.cleanup.checkoutIntegrity &&
      receipt.cleanup.ownedScratchRemoved
    )
      receipt.status = "PASS";
    if (output) {
      try {
        await writeFile(
          join(output, "shim-targets-receipt.json"),
          JSON.stringify(receipt, null, 2) + "\n",
          { flag: "wx", mode: 0o600 },
        );
      } catch {
        receipt.status = "BLOCKED";
      }
    }
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    console.log(`Shim-target diagnostic: ${receipt.status}`);
    process.exitCode = receipt.status === "PASS" ? 0 : 1;
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
