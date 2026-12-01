import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const inputs = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"];
const versions = {
  node: "v24.19.0",
  pnpm: "11.7.0",
  next: "16.4.5",
  typescript: "6.0.3",
};
const artifact = "staging-demo.tar.gz";
const receiptName = "staging-demo.receipt.json";
const nextFiles = [
  "BUILD_ID",
  "package.json",
  "app-path-routes-manifest.json",
  "build-manifest.json",
  "fallback-build-manifest.json",
  "images-manifest.json",
  "prerender-manifest.json",
  "required-server-files.json",
  "routes-manifest.json",
];
const minimumBuild = nextFiles.filter(
  (name) =>
    ![
      "app-path-routes-manifest.json",
      "fallback-build-manifest.json",
      "images-manifest.json",
    ].includes(name),
);
const secrets =
  /^(?:\.env(?:$|\.)|\.npmrc$|id_(?:rsa|ed25519)(?:$|\.)|.*\.(?:pem|key|pfx|p12|log)$)/i;
class PackageError extends Error {}
function check(value, code) {
  if (!value) throw new PackageError(code);
}
const toPosix = (path) => path.split(sep).join("/");
function inside(root, path) {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
  );
}
async function exists(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
async function regular(path) {
  const info = await exists(path);
  check(
    info?.isFile() && info.size > 0,
    "Required runtime file is missing or empty.",
  );
}
async function objectJson(path) {
  await regular(path);
  let value;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new PackageError("Invalid runtime JSON manifest.");
  }
  check(
    value && typeof value === "object" && !Array.isArray(value),
    "Invalid runtime JSON manifest.",
  );
  return value;
}

export function parsePackageArgs(args) {
  check(
    args.length === 2 &&
      args[0] === "--output-dir" &&
      typeof args[1] === "string" &&
      args[1].trim() &&
      !args[1].startsWith("-") &&
      !/[\x00-\x1F\x7F]/.test(args[1]),
    "Usage: node scripts/package-staging-demo.mjs --output-dir <directory outside checkout>",
  );
  return { outputDir: args[1] };
}

export async function sha256File(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

// GNU tar lists a root header and directory entries with trailing slashes.
// Normalize exactly those conventions before comparing with the inventory.
function archivePath(raw) {
  check(
    typeof raw === "string" &&
      raw.length &&
      !/[\\\x00-\x1F\x7F:]/.test(raw) &&
      !raw.startsWith("/"),
    "Unsafe archive path.",
  );
  if (raw === "." || raw === "./") return ".";
  const path = raw.replace(/^\.\//, "").replace(/\/$/, "");
  check(
    path &&
      path.split("/").every((part) => part && part !== "." && part !== ".."),
    "Unsafe archive path.",
  );
  return path;
}

export function validateArchiveEntries(list) {
  check(Array.isArray(list), "Invalid archive inventory.");
  const seen = new Set();
  for (const raw of list) {
    const path = archivePath(raw);
    check(!seen.has(path), "Duplicate archive path.");
    seen.add(path);
  }
}

export async function buildInventory(root) {
  const canonical = await realpath(root);
  check(
    (await lstat(root)).isDirectory(),
    "Runtime root must be an owned directory.",
  );
  const result = [];
  async function walk(dir, prefix) {
    for (const name of (await readdir(dir)).sort()) {
      check(
        !secrets.test(name),
        "Prohibited environment, credential, or log file in runtime tree.",
      );
      const path = prefix ? `${prefix}/${name}` : name;
      check(archivePath(path) === path, "Unsafe runtime path.");
      const full = join(dir, name);
      const info = await lstat(full);
      if (info.isDirectory()) {
        result.push({ path, type: "directory" });
        await walk(full, path);
      } else if (info.isFile()) {
        check(info.nlink === 1, "Hard-linked file in runtime tree.");
        check(
          !(info.mode & 0o6000),
          "Unsafe set-ID file mode in runtime tree.",
        );
        result.push({
          path,
          type: "file",
          size: info.size,
          sha256: await sha256File(full),
        });
      } else if (info.isSymbolicLink()) {
        const target = await readlink(full);
        check(
          target &&
            !isAbsolute(target) &&
            !/[\\\x00-\x1F\x7F:]/.test(target) &&
            inside(canonical, resolve(dirname(full), target)),
          "Symlink target escapes runtime tree or uses an absolute path.",
        );
        const resolved = await realpath(full).catch(() => null);
        check(
          resolved && inside(canonical, resolved),
          "Broken or escaping symlink in runtime tree.",
        );
        result.push({ path, type: "symlink", target });
      } else {
        throw new PackageError("Unsupported filesystem entry in runtime tree.");
      }
    }
  }
  await walk(canonical, "");
  return result;
}

async function buildInfo(root) {
  const dir = join(root, ".next");
  check(
    (await exists(dir))?.isDirectory(),
    "A fixture production build is required.",
  );
  for (const name of minimumBuild) await regular(join(dir, name));
  const buildId = (await readFile(join(dir, "BUILD_ID"), "utf8")).trim();
  check(/^[A-Za-z0-9_-]+$/.test(buildId), "Invalid production build ID.");
  const routes = await objectJson(join(dir, "routes-manifest.json"));
  const prerender = await objectJson(join(dir, "prerender-manifest.json"));
  const required = await objectJson(join(dir, "required-server-files.json"));
  check(
    routes.version === 3 &&
      Array.isArray(routes.staticRoutes) &&
      Array.isArray(routes.dynamicRoutes) &&
      prerender.version === 4 &&
      prerender.routes &&
      prerender.dynamicRoutes &&
      required.version === 1 &&
      required.config?.distDir === ".next" &&
      Array.isArray(required.files) &&
      required.files.length,
    "Invalid production build manifest structure.",
  );
  const appPaths = await objectJson(
    join(dir, "server", "app-paths-manifest.json"),
  );
  check(
    appPaths["/catalog/page"] === "app/catalog/page.js",
    "Catalog route missing from production build.",
  );
  await regular(join(dir, "server", "app", "catalog", "page.js"));
  for (const generatedPath of required.files) {
    check(
      typeof generatedPath === "string",
      "Invalid required production file path.",
    );
    const path = archivePath(generatedPath.replaceAll("\\", "/"));
    check(
      path.startsWith(".next/"),
      "Required production file is outside the build.",
    );
    const full = join(root, path);
    const resolved = await realpath(full).catch(() => null);
    check(
      resolved && inside(await realpath(dir), resolved),
      "Required production file does not resolve inside the build.",
    );
    await regular(full);
  }
  return { buildId, dir };
}

async function verifyStatic(root, entries) {
  for (const extension of [/\.js$/, /\.css$/, /\.woff2?$/]) {
    check(
      entries.some(
        (entry) =>
          entry.type === "file" &&
          entry.path.startsWith(`${root}/`) &&
          extension.test(entry.path) &&
          entry.size > 0,
      ),
      "Production JavaScript, CSS, or font assets are missing.",
    );
  }
}

export async function verifyRuntimeTree(root) {
  await buildInfo(root);
  const meta = await objectJson(join(root, "package.json"));
  check(
    meta.name === "bookstore" &&
      meta.type === "module" &&
      meta.private === true &&
      !meta.scripts &&
      !meta.dependencies,
    "Invalid runtime entrypoint metadata.",
  );
  for (const path of [
    "scripts/start-release.js",
    "src/server/release-config.js",
    "next.config.mjs",
    "node_modules/next/dist/bin/next",
  ]) {
    const full = join(root, path);
    check(
      inside(await realpath(root), await realpath(full).catch(() => "")),
      "Required runtime entrypoint must resolve inside the package.",
    );
    await regular(full);
  }
  const entries = await buildInventory(root);
  const top = new Set([
    ".next",
    "node_modules",
    "public",
    "next.config.mjs",
    "package.json",
    "scripts",
    "src",
  ]);
  for (const { path } of entries) {
    check(
      top.has(path.split("/")[0]) &&
        (!path.startsWith("scripts/") || path === "scripts/start-release.js") &&
        (!path.startsWith("src/") ||
          ["src/server", "src/server/release-config.js"].includes(path)) &&
        !/^\.next\/(?:dev|cache|diagnostics|types|build|trace)(?:\/|$)/.test(
          path,
        ),
      "Unexpected or development-only runtime entry.",
    );
  }
  for (const tool of [
    "tsx",
    "typescript",
    "vitest",
    "playwright",
    "prisma",
    "better-auth",
  ]) {
    check(
      !(await exists(join(root, "node_modules", tool))) &&
        !entries.some(({ path }) =>
          new RegExp(`(?:^|/)\\.bin/${tool}(?:\\.(?:cmd|ps1))?$`, "i").test(
            path,
          ),
        ),
      "Development tooling present in runtime dependency roots or executable shims.",
    );
  }
  await verifyStatic(".next/static", entries);
  return {
    entries,
    totalBytes: entries.reduce((sum, entry) => sum + (entry.size ?? 0), 0),
  };
}

async function copyTree(source, target) {
  check(
    (await exists(source))?.isDirectory(),
    "Missing production build directory.",
  );
  await mkdir(target);
  for (const name of await readdir(source)) {
    check(
      !secrets.test(name) && archivePath(name) === name,
      "Unsafe build or public asset name.",
    );
    const from = join(source, name);
    const to = join(target, name);
    const info = await lstat(from);
    check(
      info.isDirectory() || info.isFile(),
      "Symlinks or special files are not supported in build assets.",
    );
    if (info.isDirectory()) await copyTree(from, to);
    else if (!name.endsWith(".map") && !name.endsWith(".nft.json"))
      await copyFile(from, to);
  }
}

export async function stageBuild(sourceRoot, runtimeRoot) {
  const { buildId, dir } = await buildInfo(sourceRoot);
  const target = join(runtimeRoot, ".next");
  await mkdir(target); // no merging or overwriting an existing build
  for (const name of nextFiles) {
    const path = join(dir, name);
    if (!minimumBuild.includes(name) && !(await exists(path))) continue;
    await regular(path);
    await copyFile(path, join(target, name));
  }
  await copyTree(join(dir, "server"), join(target, "server"));
  await copyTree(join(dir, "static"), join(target, "static"));
  if (await exists(join(sourceRoot, "public")))
    await copyTree(join(sourceRoot, "public"), join(runtimeRoot, "public"));
  await verifyStatic("static", await buildInventory(target));
  return { buildId };
}

// Turbopack emits hashed package aliases under .next/node_modules. Recreate
// relative aliases from package identity: peer suffixes in pnpm's virtual store
// need not match the full build-time installation.
async function stageAliases(source, stage, manifest) {
  const aliases = join(source, ".next", "node_modules");
  if (!(await exists(aliases))) return;
  const nodeModules = await realpath(join(source, "node_modules"));
  const stageModules = await realpath(join(stage, "node_modules"));
  async function walk(dir, output) {
    check(
      (await exists(dir))?.isDirectory(),
      "Invalid Turbopack runtime aliases directory.",
    );
    await mkdir(output);
    for (const name of await readdir(dir)) {
      check(
        archivePath(name) === name && !name.startsWith("."),
        "Invalid Turbopack alias name.",
      );
      const from = join(dir, name);
      const to = join(output, name);
      const info = await lstat(from);
      if (info.isDirectory()) {
        await walk(from, to);
        continue;
      }
      check(info.isSymbolicLink(), "Unsupported Turbopack alias entry.");
      const original = await realpath(from);
      check(
        inside(nodeModules, original),
        "Build alias points outside the source dependency tree.",
      );
      const pkg = await objectJson(join(original, "package.json"));
      check(
        typeof pkg.name === "string" &&
          Object.hasOwn(manifest.dependencies, pkg.name) &&
          pkg.version === manifest.dependencies[pkg.name],
        "Build alias is not an exact production dependency.",
      );
      const installed = await realpath(join(stageModules, pkg.name));
      const candidate = await objectJson(join(installed, "package.json"));
      check(
        inside(stageModules, installed) &&
          candidate.name === pkg.name &&
          candidate.version === pkg.version,
        "Build alias target differs from the staged production dependency.",
      );
      await symlink(toPosix(relative(output, installed)), to, "dir");
    }
  }
  await walk(aliases, join(stage, ".next", "node_modules"));
}

async function execute(command, args, options, diagnostic) {
  try {
    const { stdout } = await exec(command, args, {
      encoding: "utf8",
      timeout: 240_000,
      maxBuffer: 16 * 1024 * 1024,
      ...options,
    });
    return stdout;
  } catch {
    throw new PackageError(diagnostic);
  }
}

function cleanEnvironment(raw, home) {
  const allowed = ["PATH", "LANG", "LC_ALL", "SystemRoot", "ComSpec"];
  return {
    ...Object.fromEntries(
      allowed
        .filter((key) => raw[key] !== undefined)
        .map((key) => [key, raw[key]]),
    ),
    HOME: home,
    XDG_CONFIG_HOME: home,
    XDG_CACHE_HOME: home,
    XDG_DATA_HOME: home,
    CI: "true",
    DATA_SOURCE: "fixture",
    NEXT_TELEMETRY_DISABLED: "1",
  };
}

async function removeOwned(path, owner, identity) {
  const info = await lstat(path);
  check(
    info.isDirectory() &&
      info.dev === identity.dev &&
      info.ino === identity.ino &&
      (await realpath(path)) === path &&
      dirname(path) === owner,
    "Temporary directory ownership could not be verified.",
  );
  await rm(path, { recursive: true, force: false });
}

export async function buildPackage({
  sourceRoot,
  outputDir,
  inherited = process.env,
}) {
  check(
    process.platform === "linux" &&
      process.arch === "x64" &&
      process.version === versions.node,
    "Packaging requires pinned Node 24.19.0 on Linux x64.",
  );
  check(
    inherited.DATA_SOURCE === "fixture" &&
      ["DATABASE_URL", "TEST_DATABASE_URL", "BOOKSTORE_LOCAL_DB_READS"].every(
        (key) => inherited[key] === undefined || inherited[key] === "",
      ),
    "Set explicit fixture mode and leave database settings empty.",
  );
  const source = await realpath(sourceRoot);
  check(
    !(await readdir(source)).some(
      (name) => /^\.env(?:$|\.)/i.test(name) && name !== ".env.example",
    ),
    "Use an isolated checkout without dotenv files.",
  );
  const desired = resolve(outputDir);
  const parent = await realpath(dirname(desired));
  const output = join(parent, basename(desired));
  check(
    !inside(source, desired) &&
      !inside(source, output) &&
      !inside(output, source),
    "Output directory must be outside the checkout.",
  );
  const previous = await exists(output);
  check(
    !previous || (previous.isDirectory() && !(await readdir(output)).length),
    "Output directory must not exist or must be empty.",
  );
  const temp = await mkdtemp(join(parent, ".bookstore-package-"));
  const tempIdentity = await lstat(temp);
  const home = join(temp, "home");
  const stage = join(temp, "runtime");
  const install = join(temp, "install");
  const extraction = join(temp, "extracted");
  try {
    for (const path of [home, stage, install, extraction])
      await mkdir(path, { mode: 0o700 });
    const env = cleanEnvironment(inherited, home);
    const run = (command, args, cwd, diagnostic) =>
      execute(command, args, { cwd, env }, diagnostic);
    const git = (...args) =>
      run("git", args, source, "Could not verify source revision.").then(
        (text) => text.trim(),
      );
    check(
      (await git("rev-parse", "--show-toplevel")) === source &&
        !(await git("status", "--porcelain", "--untracked-files=all")),
      "Package only from a clean source checkout.",
    );
    const sourceSha = await git("rev-parse", "HEAD");
    const sourceTree = await git("rev-parse", "HEAD^{tree}");
    check(
      (await run(
        "pnpm",
        ["--version"],
        source,
        "Pinned pnpm is unavailable.",
      ).then((text) => text.trim())) === versions.pnpm,
      "Unexpected pnpm build version.",
    );
    const requireSource = createRequire(join(source, "package.json"));
    const ts = requireSource("typescript");
    check(
      ts.version === versions.typescript &&
        requireSource("next/package.json").version === versions.next,
      "Unexpected build dependency version.",
    );
    const manifest = await objectJson(join(source, "package.json"));
    check(
      manifest.name === "bookstore" &&
        manifest.packageManager === `pnpm@${versions.pnpm}` &&
        manifest.dependencies?.next === versions.next &&
        manifest.devDependencies?.typescript === versions.typescript,
      "Unexpected dependency manifest.",
    );
    const dependencyInputs = {};
    for (const name of inputs) {
      const from = join(source, name);
      await regular(from);
      dependencyInputs[name] = await sha256File(from);
      await copyFile(from, join(install, name));
    }
    const { buildId } = await stageBuild(source, stage);
    // Preserve the exact tracked build configuration, but do not load TypeScript
    // at runtime. Reject future imports that would need additional runtime files.
    const configFile = join(source, "next.config.ts");
    const configText = await readFile(configFile, "utf8");
    const configAst = ts.createSourceFile(
      configFile,
      configText,
      ts.ScriptTarget.Latest,
      true,
    );
    check(
      configAst.statements.every(
        (node) =>
          !ts.isImportDeclaration(node) || node.importClause?.isTypeOnly,
      ),
      "Bundled Next configuration may only import types.",
    );
    const emitted = ts.transpileModule(configText, {
      fileName: configFile,
      reportDiagnostics: true,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    });
    check(
      !emitted.diagnostics?.some(
        (entry) => entry.category === ts.DiagnosticCategory.Error,
      ),
      "Could not emit Next runtime configuration.",
    );
    await writeFile(join(stage, "next.config.mjs"), emitted.outputText, {
      flag: "wx",
    });
    await writeFile(
      join(stage, "package.json"),
      `${JSON.stringify({ name: "bookstore", private: true, type: "module" }, null, 2)}\n`,
      { flag: "wx" },
    );
    await run(
      "pnpm",
      ["exec", "tsc", "-p", "tsconfig.release-package.json", "--outDir", stage],
      source,
      "Could not emit the Node-only release entrypoint.",
    );
    await run(
      "pnpm",
      [
        "install",
        "--prod",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--config.node-linker=isolated",
        "--config.enable-global-virtual-store=false",
        "--config.package-import-method=copy",
        "--store-dir",
        join(temp, "store"),
      ],
      install,
      "Frozen production dependency installation failed.",
    );
    const installed = join(install, "node_modules");
    await rename(installed, join(stage, "node_modules"));
    for (const name of [
      ".modules.yaml",
      ".pnpm-workspace-state-v1.json",
      ".pnpm/lock.yaml",
    ]) {
      const path = join(stage, "node_modules", name);
      if (await exists(path)) await unlink(path); // install bookkeeping is not runtime input
    }
    for (const [name, version] of Object.entries(manifest.dependencies)) {
      const pkg = await objectJson(
        join(stage, "node_modules", name, "package.json"),
      );
      check(
        pkg.name === name && pkg.version === version,
        "Staged production dependency differs from the reviewed manifest.",
      );
    }
    await stageAliases(source, stage, manifest);
    const inventory = await verifyRuntimeTree(stage);
    const archive = join(temp, artifact);
    // Only extract an archive we produced in this private workspace from our
    // complete inventory. This is not an extractor for third-party archives.
    await run(
      "tar",
      [
        "--create",
        "--gzip",
        "--file",
        archive,
        "--directory",
        stage,
        "--sort=name",
        "--format=gnu",
        ".",
      ],
      temp,
      "Could not create runtime archive.",
    );
    const listing = (
      await run(
        "tar",
        ["--list", "--gzip", "--file", archive, "--quoting-style=literal"],
        temp,
        "Could not inspect runtime archive.",
      )
    )
      .trimEnd()
      .split("\n");
    validateArchiveEntries(listing);
    const listed = listing
      .map(archivePath)
      .filter((path) => path !== ".")
      .sort();
    check(
      JSON.stringify(listed) ===
        JSON.stringify(inventory.entries.map((entry) => entry.path).sort()),
      "Archive paths differ from the validated runtime inventory.",
    );
    await run(
      "tar",
      [
        "--extract",
        "--gzip",
        "--file",
        archive,
        "--directory",
        extraction,
        "--no-same-owner",
        "--no-same-permissions",
        "--keep-old-files",
      ],
      temp,
      "Could not verify archive extraction.",
    );
    check(
      JSON.stringify(await verifyRuntimeTree(extraction)) ===
        JSON.stringify(inventory),
      "Extracted runtime differs from the staged inventory.",
    );
    check(
      (await git("rev-parse", "HEAD")) === sourceSha &&
        (await git("rev-parse", "HEAD^{tree}")) === sourceTree &&
        !(await git("status", "--porcelain", "--untracked-files=all")) &&
        (await buildInfo(source)).buildId === buildId,
      "Source or build changed while packaging.",
    );
    const result = {
      schemaVersion: 1,
      artifact,
      sha256: await sha256File(archive),
      provenance: {
        sourceSha,
        sourceTree,
        buildId,
        node: process.version,
        pnpm: versions.pnpm,
        next: versions.next,
        typescript: versions.typescript,
        platform: process.platform,
        arch: process.arch,
        dependencyInputs,
        buildSourceBinding:
          "Existing fixture build from this isolated checkout; build ID does not independently attest provenance.",
      },
      inventory,
    };
    const receipt = join(temp, receiptName);
    await writeFile(receipt, `${JSON.stringify(result, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    if (!previous) await mkdir(output, { mode: 0o700 });
    check(
      (await realpath(output)) === output && !(await readdir(output)).length,
      "Output directory changed during packaging.",
    );
    // Same-filesystem hard links publish without replacing any existing file.
    await link(archive, join(output, artifact));
    try {
      await link(receipt, join(output, receiptName));
    } catch (error) {
      const published = await lstat(join(output, artifact));
      const original = await stat(archive);
      if (published.dev === original.dev && published.ino === original.ino)
        await unlink(join(output, artifact));
      throw error;
    }
    return result;
  } finally {
    await removeOwned(temp, parent, tempIdentity);
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const options = parsePackageArgs(process.argv.slice(2));
    await buildPackage({ sourceRoot: process.cwd(), ...options });
    console.log("Verified fixture package and receipt created.");
  } catch (error) {
    console.error(
      error instanceof PackageError
        ? error.message
        : "Staging demonstration packaging failed.",
    );
    process.exitCode = 1;
  }
}
