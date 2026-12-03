import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const EXPECTED_APP = "cf4effd47a50c94b7c03845ce3765eee8ce1fddf";
const app = await realpath(process.cwd());
const runnerTemp = await realpath(process.env.RUNNER_TEMP);
const base = join(runnerTemp, "fixture-systemd-recovery");
const evidence = join(base, "evidence");
const receipt = {
  schemaVersion: 1,
  appSha: EXPECTED_APP,
  experimentSha: null,
  result: "FAIL",
  stage: "preflight",
  checks: {},
  cleanup: {},
};
const children = new Set();
const relocated = [];
let cancelled = false;
let scratch,
  scratchIdentity,
  browserCache,
  browserCacheIdentity,
  outReady = false;
class ExperimentError extends Error {}
const assert = (condition, code) => {
  if (!condition) throw new ExperimentError(code);
};
const codeFor = (error) =>
  error instanceof ExperimentError ? error.message : "unexpected-operation";
const within = (parent, path) => {
  const r = relative(parent, path);
  return !isAbsolute(r) && r !== ".." && !r.startsWith(`..${sep}`);
};
const baseEnv = () => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  TMPDIR: runnerTemp,
  LANG: "C.UTF-8",
  CI: "true",
  DATA_SOURCE: "fixture",
  NEXT_TELEMETRY_DISABLED: "1",
});
const handleSignal = () => {
  cancelled = true;
};
process.on("SIGINT", handleSignal);
process.on("SIGTERM", handleSignal);

async function identity(pid) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const fields = stat
      .slice(stat.lastIndexOf(")") + 2)
      .trim()
      .split(/\s+/);
    return {
      pid,
      group: Number(fields[2]),
      start: fields[19],
      state: fields[0],
    };
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return null;
    throw error;
  }
}
async function groupMembers(group) {
  const pids = (await readdir("/proc"))
    .filter((p) => /^\d+$/.test(p))
    .map(Number);
  return (await Promise.all(pids.map(identity))).filter(
    (x) => x?.group === group && x.state !== "Z",
  );
}
function same(a, b) {
  return Boolean(a && b && a.pid === b.pid && a.start === b.start);
}
function send(signal, pid) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}
async function stopOwned(entry) {
  const pid = entry.child.pid;
  if (!pid) return;
  // The runtime driver owns separate Next process groups; let its TERM handler
  // unwind and attest cleanup rather than trying to signal those groups here.
  if (entry.driver && same(await identity(pid), await entry.root)) {
    send("SIGTERM", pid);
    const end = Date.now() + 35000;
    while (Date.now() < end && !entry.finished) await pause(75);
  }
  let known = [await entry.root];
  for (const [signal, grace] of [
    ["SIGTERM", 2000],
    ["SIGKILL", 2000],
  ]) {
    const members = await groupMembers(pid);
    if (!members.length) break;
    assert(
      members.some((p) => known.some((k) => same(k, p))),
      "unproved-process-group-cleanup",
    );
    known = members;
    send(signal, -pid);
    const until = Date.now() + grace;
    while (Date.now() < until && (await groupMembers(pid)).length)
      await pause(75);
  }
  assert(!(await groupMembers(pid)).length, "owned-group-remains");
  if (entry.driver)
    assert(
      entry.finished && entry.exitedNormally,
      "driver-explicit-cleanup-unconfirmed",
    );
  children.delete(entry);
}
// Capture only the builder's fixed, single-line CLI diagnostics. Raw stderr is
// neither forwarded to the workflow nor returned by the runner or serialized.
const builderDiagnosticLimit = 512;
const builderDiagnostics = new Map([
  [
    "Runtime shim staging verification failed.",
    ["exact-shim-omission", "runtime-shim-staging-verification-failed"],
  ],
  [
    "Usage: node scripts/package-staging-demo.mjs --output-dir <directory outside checkout>",
    ["arguments", "arguments-invalid"],
  ],
  [
    "Packaging requires pinned Node 24.19.0 on Linux x64.",
    ["preflight", "platform-or-node-unsupported"],
  ],
  [
    "Set explicit fixture mode and leave database settings empty.",
    ["preflight", "fixture-environment-invalid"],
  ],
  [
    "Use an isolated checkout without dotenv files.",
    ["preflight", "dotenv-present"],
  ],
  [
    "Output directory must be outside the checkout.",
    ["output-preflight", "output-not-external"],
  ],
  [
    "Output directory must not exist or must be empty.",
    ["output-preflight", "output-not-empty"],
  ],
  [
    "Could not verify source revision.",
    ["shared-validation", "source-revision-check-failed"],
  ],
  [
    "Package only from a clean source checkout.",
    ["source-preflight", "source-not-clean"],
  ],
  ["Pinned pnpm is unavailable.", ["toolchain", "pnpm-unavailable"]],
  ["Unexpected pnpm build version.", ["toolchain", "pnpm-version-mismatch"]],
  [
    "Unexpected build dependency version.",
    ["toolchain", "build-tool-version-mismatch"],
  ],
  [
    "Unexpected dependency manifest.",
    ["dependency-inputs", "dependency-manifest-invalid"],
  ],
  [
    "Required runtime file is missing or empty.",
    ["shared-validation", "required-file-missing-or-empty"],
  ],
  [
    "Invalid runtime JSON manifest.",
    ["shared-validation", "json-manifest-invalid"],
  ],
  [
    "A fixture production build is required.",
    ["shared-validation", "production-build-missing"],
  ],
  ["Invalid production build ID.", ["shared-validation", "build-id-invalid"]],
  [
    "Invalid production build manifest structure.",
    ["shared-validation", "build-manifest-invalid"],
  ],
  [
    "Catalog route missing from production build.",
    ["shared-validation", "catalog-route-missing"],
  ],
  [
    "Invalid required production file path.",
    ["shared-validation", "required-build-path-invalid"],
  ],
  [
    "Required production file is outside the build.",
    ["shared-validation", "required-build-path-outside-build"],
  ],
  [
    "Required production file does not resolve inside the build.",
    ["shared-validation", "required-build-path-unresolved-or-external"],
  ],
  [
    "Missing production build directory.",
    ["stage-build", "build-directory-missing"],
  ],
  [
    "Unsafe build or public asset name.",
    ["stage-build", "asset-name-rejected"],
  ],
  [
    "Symlinks or special files are not supported in build assets.",
    ["stage-build", "asset-type-rejected"],
  ],
  [
    "Production JavaScript, CSS, or font assets are missing.",
    ["shared-validation", "required-static-asset-missing"],
  ],
  [
    "Bundled Next configuration may only import types.",
    ["emit-next-config", "config-runtime-import-rejected"],
  ],
  [
    "Could not emit Next runtime configuration.",
    ["emit-next-config", "config-emission-failed"],
  ],
  [
    "Could not emit the Node-only release entrypoint.",
    ["compile-launcher", "launcher-emission-failed"],
  ],
  [
    "Frozen production dependency installation failed.",
    ["production-install", "frozen-install-failed"],
  ],
  [
    "Staged production dependency differs from the reviewed manifest.",
    ["production-install", "production-dependency-mismatch"],
  ],
  [
    "Invalid Turbopack runtime aliases directory.",
    ["stage-aliases", "alias-directory-invalid"],
  ],
  ["Invalid Turbopack alias name.", ["stage-aliases", "alias-name-invalid"]],
  [
    "Unsupported Turbopack alias entry.",
    ["stage-aliases", "alias-entry-unsupported"],
  ],
  [
    "Build alias points outside the source dependency tree.",
    ["stage-aliases", "alias-source-external"],
  ],
  [
    "Build alias is not an exact production dependency.",
    ["stage-aliases", "alias-production-identity-mismatch"],
  ],
  [
    "Build alias target differs from the staged production dependency.",
    ["stage-aliases", "alias-target-mismatch"],
  ],
  [
    "Runtime root must be an owned directory.",
    ["shared-validation", "runtime-root-invalid"],
  ],
  [
    "Prohibited environment, credential, or log file in runtime tree.",
    ["shared-validation", "prohibited-runtime-filename"],
  ],
  [
    "Unsafe archive path.",
    ["shared-validation", "archive-or-runtime-path-invalid"],
  ],
  ["Unsafe runtime path.", ["shared-validation", "runtime-path-invalid"]],
  [
    "Hard-linked file in runtime tree.",
    ["shared-validation", "runtime-hardlink-rejected"],
  ],
  [
    "Unsafe set-ID file mode in runtime tree.",
    ["shared-validation", "runtime-set-id-rejected"],
  ],
  [
    "Symlink target escapes runtime tree or uses an absolute path.",
    ["shared-validation", "runtime-link-target-rejected"],
  ],
  [
    "Broken or escaping symlink in runtime tree.",
    ["shared-validation", "runtime-link-broken-or-external"],
  ],
  [
    "Unsupported filesystem entry in runtime tree.",
    ["shared-validation", "runtime-entry-type-unsupported"],
  ],
  [
    "Invalid runtime entrypoint metadata.",
    ["shared-validation", "runtime-metadata-invalid"],
  ],
  [
    "Required runtime entrypoint must resolve inside the package.",
    ["shared-validation", "runtime-entrypoint-unresolved-or-external"],
  ],
  [
    "Unexpected or development-only runtime entry.",
    ["shared-validation", "unexpected-runtime-entry"],
  ],
  [
    "Development tooling present in runtime dependency roots or executable shims.",
    ["shared-validation", "runtime-development-tooling-rejected"],
  ],
  [
    "Could not create runtime archive.",
    ["archive-create", "archive-create-failed"],
  ],
  [
    "Could not inspect runtime archive.",
    ["archive-list", "archive-list-failed"],
  ],
  ["Invalid archive inventory.", ["archive-list", "archive-inventory-invalid"]],
  ["Duplicate archive path.", ["archive-list", "duplicate-archive-path"]],
  [
    "Archive paths differ from the validated runtime inventory.",
    ["archive-list", "archive-inventory-mismatch"],
  ],
  [
    "Could not verify archive extraction.",
    ["archive-extract", "archive-extraction-failed"],
  ],
  [
    "Extracted runtime differs from the staged inventory.",
    ["archive-extract", "extracted-inventory-mismatch"],
  ],
  [
    "Source or build changed while packaging.",
    ["provenance-recheck", "source-or-build-changed"],
  ],
  [
    "Output directory changed during packaging.",
    ["output-publish", "output-directory-changed"],
  ],
  [
    "Temporary directory ownership could not be verified.",
    ["cleanup", "builder-temporary-ownership-unverified"],
  ],
  [
    "Staging demonstration packaging failed.",
    ["unknown", "builder-generic-failure"],
  ],
]);

function builderStderrCapture() {
  const bytes = Buffer.alloc(builderDiagnosticLimit);
  let length = 0;
  let overflow = false;
  return {
    push(chunk) {
      if (overflow) return; // the pipe remains drained
      if (chunk.length > bytes.length - length) {
        overflow = true;
        bytes.fill(0);
        return;
      }
      chunk.copy(bytes, length);
      length += chunk.length;
    },
    classify(code, signal) {
      try {
        const fallback = (diagnosticCode) => ({
          substage: "unknown",
          diagnosticCode,
        });
        if (typeof signal === "string") return fallback("builder-signalled");
        if (!Number.isInteger(code))
          return fallback("builder-exit-unavailable");
        if (code !== 1) return fallback("builder-unexpected-exit");
        if (overflow) return fallback("builder-diagnostic-oversized");
        if (!length) return fallback("builder-diagnostic-missing");
        // Require exactly one terminated line from console.error. No trim,
        // substring match, arbitrary UTF-8, padding, or mixed output accepted.
        const line = /^([\x20-\x7e]+)\r?\n$/.exec(
          bytes.subarray(0, length).toString("latin1"),
        );
        if (!line || line[0].length !== length)
          return fallback("builder-diagnostic-malformed");
        const matched = builderDiagnostics.get(line[1]);
        return matched
          ? { substage: matched[0], diagnosticCode: matched[1] }
          : fallback("builder-diagnostic-unknown");
      } finally {
        bytes.fill(0);
      }
    },
  };
}

async function execute(
  file,
  args,
  {
    cwd = app,
    env = baseEnv(),
    timeout = 15000,
    tag = "tool",
    max = 256 * 1024,
    driver = false,
    captureBuilderDiagnostic = false,
  } = {},
) {
  assert(!cancelled, "experiment-interrupted");
  const capture = captureBuilderDiagnostic ? builderStderrCapture() : null;
  const child = spawn(file, args, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", capture ? "pipe" : "ignore"],
  });
  if (capture) child.stderr.on("data", (chunk) => capture.push(chunk));
  const entry = {
    child,
    root: child.pid ? identity(child.pid) : Promise.resolve(null),
    driver,
    finished: false,
    exitedNormally: false,
  };
  void entry.root.catch(() => {});
  children.add(entry);
  let stdout = "",
    overflow = false;
  child.stdout.on("data", (chunk) => {
    if (stdout.length + chunk.length > max) overflow = true;
    else stdout += chunk.toString("utf8");
  });
  let settle;
  const result = new Promise((resolve) => {
    settle = resolve;
  });
  child.once("error", () => {
    entry.finished = true;
    settle({ code: null });
  });
  child.once("close", (code, signal) => {
    entry.finished = true;
    entry.exitedNormally = signal === null;
    settle({ code, signal });
  });
  const end = Date.now() + timeout;
  while (!entry.finished && !cancelled && Date.now() < end) await pause(60);
  if (!entry.finished || cancelled) {
    await stopOwned(entry);
    throw new ExperimentError(
      cancelled ? "experiment-interrupted" : `${tag}-timed-out`,
    );
  }
  const status = await result;
  const members = child.pid ? await groupMembers(child.pid) : [];
  if (members.length) {
    await stopOwned(entry);
    throw new ExperimentError(`${tag}-owned-descendants-remained`);
  }
  children.delete(entry);
  assert(!overflow, `${tag}-response-too-large`);
  const diagnostic =
    capture && (status.code !== 0 || status.signal !== null)
      ? capture.classify(status.code, status.signal)
      : undefined;
  return { ...status, stdout, diagnostic };
}
async function successful(file, args, options = {}) {
  const result = await execute(file, args, options);
  assert(
    result.code === 0 && result.signal === null,
    `${options.tag ?? "tool"}-failed`,
  );
  return result.stdout.trim();
}
const git = (...args) =>
  successful("git", ["-C", app, ...args], { tag: "application-git" });
async function digest(path) {
  const hash = createHash("sha256");
  for await (const data of createReadStream(path)) hash.update(data);
  return hash.digest("hex");
}
async function json(path, max) {
  const info = await lstat(path);
  assert(
    info.isFile() && info.size > 0 && info.size <= max,
    "invalid-evidence-input",
  );
  return JSON.parse(await readFile(path, "utf8"));
}
async function save(name, value) {
  const data = JSON.stringify(value, null, 2) + "\n";
  assert(
    !/postgres(?:ql)?:\/\/|-----BEGIN .*PRIVATE KEY-----|PACKAGE_SMOKE_OPAQUE_CONFIG_SENTINEL|\"(?:password|credential|connectionString|storageState|environmentDump|rawLogs|base64)\"\s*:/i.test(
      data,
    ),
    "prohibited-evidence-pattern",
  );
  await writeFile(join(evidence, name), data, { flag: "wx", mode: 0o600 });
}
async function exists(path) {
  return lstat(path).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
}
async function moveOwned(original, name) {
  assert(
    (await realpath(original)) === original,
    "relocation-source-not-canonical",
  );
  const prior = await lstat(original);
  const target = join(scratch, name);
  assert(
    prior.isDirectory() && !(await exists(target)),
    "relocation-ownership-mismatch",
  );
  await rename(original, target);
  relocated.push({
    original,
    target,
    prior,
    restore: name === "quarantined-checkout",
  });
  assert(!(await exists(original)), "relocation-original-remains");
}
async function restoreOwned({ original, target, prior }) {
  const current = await lstat(target);
  assert(
    current.isDirectory() &&
      current.dev === prior.dev &&
      current.ino === prior.ino &&
      !(await exists(original)),
    "restore-ownership-mismatch",
  );
  await rename(target, original);
}
const packageNames = ["@playwright/test", "playwright", "playwright-core"];
const shimExpectation = [
  [
    "package-local",
    "playwright",
    ["@playwright/test", "1.65.0"],
    ["playwright", "1.65.0"],
    "playwright-cli",
  ],
  [
    "package-local",
    "playwright",
    ["next", "16.4.5"],
    ["@playwright/test", "1.65.0"],
    "playwright-test-cli",
  ],
  [
    "package-local",
    "prisma",
    ["@prisma/client", "7.10.1"],
    ["prisma", "7.10.1"],
    "prisma-cli",
  ],
  [
    "shared-virtual-store",
    "playwright",
    null,
    ["playwright", "1.65.0"],
    "playwright-cli",
  ],
  ["shared-virtual-store", "prisma", null, ["prisma", "7.10.1"], "prisma-cli"],
];
const binEntrypoints = {
  "playwright-cli": "cli.js",
  "playwright-test-cli": "cli.js",
  "prisma-cli": "build/index.js",
};
const identityObject = ([name, version]) => ({ name, version });
function exactFields(value, fields) {
  return (
    value &&
    !Array.isArray(value) &&
    typeof value === "object" &&
    Object.keys(value).sort().join(",") === [...fields].sort().join(",")
  );
}
function exactIdentity(value, expected) {
  return expected
    ? exactFields(value, ["name", "version"]) &&
        value.name === expected[0] &&
        value.version === expected[1]
    : value === null;
}
function checkedOmission(value) {
  assert(
    exactFields(value, ["schemaVersion", "count", "entries"]) &&
      value.schemaVersion === 1 &&
      value.count === 5 &&
      Array.isArray(value.entries) &&
      value.entries.length === 5,
    "shim-omission-receipt-invalid",
  );
  for (const [
    index,
    [scope, tool, owner, provider, bin],
  ] of shimExpectation.entries()) {
    const item = value.entries[index];
    assert(
      exactFields(item, ["scope", "tool", "owner", "provider", "bin"]) &&
        item.scope === scope &&
        item.tool === tool &&
        exactIdentity(item.owner, owner) &&
        exactIdentity(item.provider, provider) &&
        item.bin === bin,
      "shim-omission-entry-mismatch",
    );
  }
  return {
    schemaVersion: 1,
    count: 5,
    entries: shimExpectation.map(([scope, tool, owner, provider, bin]) => ({
      scope,
      tool,
      owner: owner ? identityObject(owner) : null,
      provider: identityObject(provider),
      bin,
    })),
  };
}
async function verifyOmissionPayloads(runtime, inventory) {
  const entries = new Map(
    inventory.entries.map((entry) => [entry.path, entry]),
  );
  assert(
    ![...entries.keys()].some((path) =>
      /(?:^|\/)\.bin\/(?:playwright|prisma)(?:\.(?:cmd|ps1))?$/i.test(path),
    ),
    "omitted-shim-still-present",
  );
  const packages = new Map();
  async function locate([name, version]) {
    const key = `${name}@${version}`;
    if (packages.has(key)) return packages.get(key);
    const candidates = [...entries].filter(
      ([path, entry]) =>
        path.startsWith("node_modules/.pnpm/") &&
        path.endsWith(`/node_modules/${name}/package.json`) &&
        entry.type === "file",
    );
    const matching = [];
    for (const [path] of candidates) {
      const meta = await json(join(runtime, path), 128 * 1024);
      if (meta.name === name && meta.version === version)
        matching.push({ dir: path.slice(0, -"/package.json".length), meta });
    }
    assert(
      matching.length === 1,
      "shim-owner-or-provider-inventory-unverified",
    );
    packages.set(key, matching[0]);
    return matching[0];
  }
  for (const [, tool, owner, provider, bin] of shimExpectation) {
    if (owner) await locate(owner);
    const { dir, meta } = await locate(provider);
    const declared =
      typeof meta.bin === "string"
        ? provider[0].split("/").at(-1) === tool
          ? meta.bin
          : null
        : meta.bin?.[tool];
    const expected = binEntrypoints[bin];
    assert(
      declared === expected || declared === `./${expected}`,
      "shim-executable-manifest-mismatch",
    );
    const entry = entries.get(`${dir}/${expected}`);
    const file = join(runtime, dir, expected);
    assert(
      entry?.type === "file" &&
        entry.size > 0 &&
        (await realpath(file)) === file &&
        (await digest(file)) === entry.sha256,
      "shim-executable-payload-missing-or-changed",
    );
  }
  return {
    prohibitedShimsAbsent: true,
    threePackageLocalOwnersIntact: true,
    fiveExecutableProviderChecks: 5,
  };
}
function prepareDriver(source) {
  function insertOnce(anchor, replacement) {
    assert(source.split(anchor).length === 2, "runtime-smoke-anchor-mismatch");
    source = source.replace(anchor, replacement);
  }
  insertOnce(
    "      await first.click();",
    `      await page.waitForFunction((href) => [...document.querySelectorAll("a")].some((a) => a.getAttribute("href") === href && Object.keys(a).some((key) => key.startsWith("__reactFiber$"))), PRODUCT + query);
      await page.evaluate(() => { window.__packagedNavigationWitness = true; });
      await first.click();`,
  );
  insertOnce(
    "      item.assetLoads = {};",
    `      check(await page.evaluate(() => window.__packagedNavigationWitness === true), "packaged-navigation-not-hydrated");
      item.hydratedNavigation = { exactFilteredReturn: true, sameDocument: true };
      item.assetLoads = {};`,
  );
  const closeAnchor = `    } finally {
      await bounded(context.close(), 5000, "browser-context-cleanup");
    }
  } finally {
    await bounded(browser.close(), 5000, "browser-cleanup");`;
  insertOnce(
    closeAnchor,
    `    } finally {
      await bounded(context.close(), 5000, "browser-context-cleanup");
    }
    const native = await browser.newContext({ javaScriptEnabled: false, serviceWorkers: "block" });
    try {
      let external = 0;
      await native.route("**/*", (route) => {
        if (new URL(route.request().url()).origin !== origin) {
          external++;
          return route.abort();
        }
        return route.continue();
      });
      const page = await native.newPage();
      page.setDefaultTimeout(6000);
      page.setDefaultNavigationTimeout(8500);
      const initial = await page.goto(origin + "/catalog", { waitUntil: "load" });
      check(initial?.status() === 200, "packaged-native-catalog-status");
      const filters = new URL(origin + CATALOG).searchParams;
      await page.locator("#catalog-query").fill(filters.get("q"));
      await page.locator("#category").selectOption(filters.get("category"));
      await page.locator("#sort").selectOption(filters.get("sort"));
      const [filtered] = await Promise.all([
        page.waitForNavigation({ waitUntil: "load" }),
        page.getByRole("button", { name: "Tìm & lọc", exact: true }).click(),
      ]);
      check(filtered?.status() === 200 && filtered.request().method() === "GET" && page.url() === origin + CATALOG, "packaged-native-filter-submit-mismatch");
      const first = page.getByRole("link", { name: TITLES[0], exact: true }).last();
      const [product] = await Promise.all([page.waitForNavigation({ waitUntil: "load" }), first.click()]);
      check(product?.status() === 200 && page.url() === origin + PRODUCT + CATALOG.slice(CATALOG.indexOf("?")), "packaged-native-product-document-mismatch");
      await page.getByRole("heading", { name: TITLES[0], level: 1 }).waitFor({ state: "visible" });
      const [returned] = await Promise.all([page.waitForNavigation({ waitUntil: "load" }), page.getByRole("link", { name: "Trở lại kết quả", exact: true }).click()]);
      check(returned?.status() === 200 && page.url() === origin + CATALOG && JSON.stringify(await page.locator(".book-card h3").allTextContents()) === JSON.stringify(TITLES) && external === 0, "packaged-native-filtered-return-mismatch");
      item.nativeNavigation = { javaScriptEnabled: false, documentGet: true, exactFilteredReturn: true, externalRequests: external };
    } finally {
      await bounded(native.close(), 5000, "native-context-cleanup");
    }
  } finally {
    await bounded(browser.close(), 5000, "browser-cleanup");`,
  );
  return source;
}
async function copyTools(tooling) {
  const sourceRequire = createRequire(join(app, "package.json"));
  const pwTest = sourceRequire.resolve("@playwright/test/package.json");
  const pw = createRequire(pwTest).resolve("playwright/package.json");
  const pwCore = createRequire(pw).resolve("playwright-core/package.json");
  await mkdir(tooling, { mode: 0o700 });
  await writeFile(join(tooling, "package.json"), "{}\n", { flag: "wx" });
  for (const [i, path] of [pwTest, pw, pwCore].entries()) {
    const source = await realpath(dirname(path));
    assert(
      within(join(app, "node_modules"), source),
      "driver-source-outside-frozen-install",
    );
    const packageInfo = await json(path, 128 * 1024);
    assert(
      packageInfo.name === packageNames[i] && packageInfo.version === "1.65.0",
      "driver-version-mismatch",
    );
    const target = join(tooling, "node_modules", packageNames[i]);
    await mkdir(dirname(target), { recursive: true });
    await cp(source, target, {
      recursive: true,
      force: false,
      errorOnExist: true,
    });
  }
  async function check(path) {
    for (const name of await readdir(path)) {
      const entry = join(path, name);
      const info = await lstat(entry);
      assert(
        info.isDirectory() || info.isFile(),
        "driver-tree-has-nonregular-entry",
      );
      if (info.isDirectory()) await check(entry);
    }
  }
  await check(tooling);
}
async function run() {
  assert(
    process.platform === "linux" &&
      process.arch === "x64" &&
      process.env.GITHUB_ACTIONS === "true" &&
      process.env.RUNNER_OS === "Linux" &&
      process.env.RUNNER_ENVIRONMENT === "github-hosted" &&
      process.env.GITHUB_REPOSITORY === "Tran-Nhat-Duy1206/BookStore" &&
      process.env.GITHUB_REF ===
        "refs/heads/experiment/fixture-systemd-recovery-followup" &&
      process.env.GITHUB_RUN_ATTEMPT === "1",
    "runner-not-authorized",
  );
  assert(
    resolve(process.env.EVIDENCE_DIR) === evidence &&
      (await realpath(base)) === base &&
      !within(app, base),
    "evidence-root-not-owned",
  );
  await mkdir(evidence, { mode: 0o700 });
  outReady = true;
  assert(
    /^[0-9a-f]{40}$/.test(EXPECTED_APP) &&
      process.env.APP_SHA === EXPECTED_APP &&
      /^[0-9a-f]{40}$/.test(process.env.EXPERIMENT_SHA ?? ""),
    "invalid-pinned-revision",
  );
  receipt.experimentSha = process.env.EXPERIMENT_SHA;
  assert(
    (await git("rev-parse", "HEAD")) === EXPECTED_APP &&
      (await git("status", "--porcelain", "--untracked-files=all")) === "",
    "checkout-mismatch",
  );
  const exp = join(dirname(app), "experiment");
  assert(
    (await successful("git", ["-C", exp, "rev-parse", "HEAD"], {
      tag: "experiment-git",
    })) === receipt.experimentSha,
    "experiment-checkout-mismatch",
  );
  const appTree = await git("rev-parse", "HEAD^{tree}");
  const harness = await realpath(fileURLToPath(import.meta.url));
  assert(
    harness === join(base, "fixture-systemd-recovery.mjs") &&
      !within(app, harness),
    "harness-not-separate",
  );
  const nextVersion = createRequire(join(app, "package.json"))(
    "next/package.json",
  ).version;
  const pnpm = await successful("pnpm", ["--version"], { tag: "pnpm-version" });
  assert(
    process.version === "v24.19.0" &&
      pnpm === "11.7.0" &&
      nextVersion === "16.4.5",
    "unexpected-hosted-tooling",
  );
  receipt.environment = {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    pnpm,
    next: nextVersion,
    playwright: "1.65.0",
  };
  receipt.appTree = appTree;
  browserCache = join(base, "chromium-cache");
  assert(
    process.env.PLAYWRIGHT_BROWSERS_PATH === browserCache &&
      (await realpath(browserCache)) === browserCache,
    "chromium-cache-ownership-mismatch",
  );
  browserCacheIdentity = await lstat(browserCache);
  assert(browserCacheIdentity.isDirectory(), "chromium-cache-not-directory");
  const buildStore = join(base, "build-store");
  assert(
    (await realpath(buildStore)) === buildStore &&
      (await lstat(buildStore)).isDirectory(),
    "isolated-build-store-missing",
  );
  scratch = await mkdtemp(join(runnerTemp, "operational-packaging-owned-"));
  scratchIdentity = await lstat(scratch);
  const buildParent = join(scratch, "package-build");
  const output = join(buildParent, "output");
  await mkdir(buildParent, { mode: 0o700 });
  const builderPath = join(app, "scripts", "package-staging-demo.mjs");
  const { verifyRuntimeTree, validateArchiveEntries } = await import(
    pathToFileURL(builderPath).href
  );
  const buildId = (
    await readFile(join(app, ".next", "BUILD_ID"), "utf8")
  ).trim();
  assert(/^[\w-]+$/.test(buildId), "unexpected-build-id");
  receipt.stage = "build-package";
  const builderResult = await execute(
    process.execPath,
    [builderPath, "--output-dir", output],
    {
      timeout: 360000,
      tag: "package-builder",
      captureBuilderDiagnostic: true,
    },
  );
  // Preserve the original failure and cleanup path. This nested receipt adds
  // bounded classification, not an assertion about the historical failure.
  if (builderResult.code !== 0 || builderResult.signal !== null) {
    receipt.builderDiagnostic = {
      exitCode: builderResult.code,
      signal: builderResult.signal ?? null,
      ...builderResult.diagnostic,
    };
  }
  assert(
    builderResult.code === 0 && builderResult.signal === null,
    "package-builder-failed",
  );
  assert(
    (await readdir(buildParent)).join(",") === "output",
    "builder-staging-or-store-remains",
  );
  assert(
    (await readdir(output)).sort().join(",") ===
      "staging-demo.receipt.json,staging-demo.tar.gz",
    "package-output-mismatch",
  );
  const archive = join(output, "staging-demo.tar.gz");
  const manifestFileDigest = await digest(
    join(output, "staging-demo.receipt.json"),
  );
  const manifest = await json(
    join(output, "staging-demo.receipt.json"),
    16 * 1024 * 1024,
  );
  receipt.stage = "verify-and-extract";
  assert(
    manifest.schemaVersion === 1 &&
      manifest.artifact === "staging-demo.tar.gz" &&
      manifest.provenance?.sourceSha === EXPECTED_APP &&
      manifest.provenance.sourceTree === appTree &&
      manifest.provenance.buildId === buildId,
    "package-receipt-provenance-mismatch",
  );
  const shimOmission = checkedOmission(manifest.shimOmission);
  receipt.shimOmission = shimOmission;
  const archiveMeta = await lstat(archive);
  assert(
    archiveMeta.isFile() && archiveMeta.size > 0,
    "package-archive-not-regular",
  );
  const archiveDigest = await digest(archive);
  assert(archiveDigest === manifest.sha256, "package-archive-digest-mismatch");
  const listing = (
    await successful(
      "tar",
      ["--list", "--gzip", "--file", archive, "--quoting-style=literal"],
      { tag: "list-owned-archive", timeout: 30000, max: 8 * 1024 * 1024 },
    )
  ).split("\n");
  validateArchiveEntries(listing);
  const paths = listing
    .map((p) => p.replace(/^\.\//, "").replace(/\/$/, ""))
    .filter((p) => p && p !== ".")
    .sort();
  assert(
    JSON.stringify(paths) ===
      JSON.stringify(manifest.inventory.entries.map((e) => e.path).sort()),
    "archive-listing-and-inventory-mismatch",
  );
  const runtime = join(scratch, "relocated-runtime");
  await mkdir(runtime, { mode: 0o700 });
  await successful(
    "tar",
    [
      "--extract",
      "--gzip",
      "--file",
      archive,
      "--directory",
      runtime,
      "--no-same-owner",
      "--no-same-permissions",
      "--keep-old-files",
    ],
    { tag: "extract-owned-archive", timeout: 45000 },
  );
  const inventory = await verifyRuntimeTree(runtime);
  assert(
    JSON.stringify(inventory) === JSON.stringify(manifest.inventory),
    "relocated-inventory-mismatch",
  );
  const shimPayloads = await verifyOmissionPayloads(runtime, inventory);
  receipt.checks.shimPayloads = shimPayloads;
  const dependencyInputs = {};
  for (const name of [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
  ]) {
    const hash = await digest(join(app, name));
    assert(
      hash === manifest.provenance.dependencyInputs?.[name],
      "dependency-input-digest-mismatch",
    );
    dependencyInputs[name] = hash;
  }
  await save("package-inventory.json", {
    schemaVersion: 1,
    sha256: archiveDigest,
    appSha: EXPECTED_APP,
    appTree,
    buildId,
    dependencyInputs,
    archiveSizeBytes: archiveMeta.size,
    builderReceiptSha256: manifestFileDigest,
    shimOmission,
    shimPayloads,
    inventory,
  });
  receipt.checks.archiveValidated = true;
  const tooling = join(scratch, "browser-driver-tooling");
  await copyTools(tooling);
  const driver = join(scratch, "staging-demo-package-smoke.mjs");
  const trackedDriver = join(
    app,
    "tests",
    "release",
    "staging-demo-package-smoke.mjs",
  );
  const driverSource = await readFile(trackedDriver, "utf8");
  assert(
    Buffer.byteLength(driverSource) <= 128 * 1024,
    "runtime-smoke-source-oversized",
  );
  await writeFile(driver, prepareDriver(driverSource), {
    flag: "wx",
    mode: 0o600,
  });
  await successful(process.execPath, ["--check", driver], {
    tag: "instrumented-driver-syntax",
  });
  const driverEvidence = join(scratch, "runtime-evidence.json");
  receipt.stage = "relocate";
  await moveOwned(buildParent, "quarantined-package-inputs");
  await moveOwned(buildStore, "quarantined-build-store");
  await moveOwned(app, "quarantined-checkout");
  const quarantinedInventory = await verifyRuntimeTree(runtime);
  assert(
    JSON.stringify(quarantinedInventory) === JSON.stringify(inventory),
    "relocated-runtime-after-quarantine-mismatch",
  );
  receipt.checks.postQuarantineShimPayloads = await verifyOmissionPayloads(
    runtime,
    quarantinedInventory,
  );
  receipt.checks.originalPathsUnavailable = {
    appCheckout: true,
    buildDependencyStore: true,
    packageBuildParent: true,
  };
  receipt.stage = "runtime-smoke";
  // Playwright itself needs normal OS tools such as ldd for Chromium.
  // The smoke driver separately gives its actual runtime children EMPTY PATH.
  const runResult = await execute(
    process.execPath,
    [driver, runtime, driverEvidence, tooling],
    {
      cwd: scratch,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: process.env.HOME,
        TMPDIR: scratch,
        LANG: "C.UTF-8",
        CI: "true",
        NEXT_TELEMETRY_DISABLED: "1",
        ...(process.env.PLAYWRIGHT_BROWSERS_PATH
          ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH }
          : {}),
      },
      tag: "runtime-smoke",
      timeout: 200000,
      driver: true,
    },
  );
  receipt.checks.runtimeSmokeExit = runResult.code;
  receipt.checks.runtimeSmokeSignal = runResult.signal ?? null;
  assert(await exists(driverEvidence), "runtime-smoke-receipt-missing");
  const observed = await json(driverEvidence, 128 * 1024);
  assert(
    observed.schemaVersion === 1 &&
      ["PASS", "FAIL"].includes(observed.result) &&
      observed.cases &&
      Array.isArray(observed.cleanup),
    "invalid-runtime-evidence-schema",
  );
  await save("runtime-evidence.json", observed);
  receipt.checks.runtimeNavigation = {
    native: Object.values(observed.cases).some(
      (item) =>
        item.status === "PASS" &&
        item.nativeNavigation?.exactFilteredReturn === true &&
        item.nativeNavigation.javaScriptEnabled === false &&
        item.nativeNavigation.documentGet === true &&
        item.nativeNavigation.externalRequests === 0,
    ),
    hydrated: Object.values(observed.cases).some(
      (item) =>
        item.status === "PASS" &&
        item.hydratedNavigation?.exactFilteredReturn === true &&
        item.hydratedNavigation.sameDocument === true,
    ),
  };
  assert(
    runResult.code === 0 &&
      runResult.signal === null &&
      observed.result === "PASS",
    "runtime-smoke-failed",
  );
  assert(
    receipt.checks.runtimeNavigation.native &&
      receipt.checks.runtimeNavigation.hydrated,
    "runtime-navigation-evidence-missing",
  );
  // Copy the very bytes tested above, after the original paths were quarantined.
  const held = relocated.find((item) => item.original === buildParent);
  assert(held && dirname(held.target) === scratch, "handoff-source-not-owned");
  const handoff = join(base, "private-handoff");
  await mkdir(handoff, { mode: 0o700 });
  for (const name of ["staging-demo.tar.gz", "staging-demo.receipt.json"]) {
    const from = join(held.target, "output", name);
    const to = join(handoff, name);
    assert((await lstat(from)).isFile(), "handoff-input-not-regular");
    await copyFile(from, to, 1);
  }
  assert(
    (await digest(join(handoff, "staging-demo.tar.gz"))) === archiveDigest &&
      (await digest(join(handoff, "staging-demo.receipt.json"))) ===
        manifestFileDigest,
    "handoff-digest-mismatch",
  );
  receipt.checks.temporaryHandoff = true;
  receipt.stage = "verified";
}
try {
  await run();
} catch (error) {
  receipt.failure = codeFor(error);
} finally {
  let ownedGroupsStopped = true;
  for (const entry of children)
    try {
      await stopOwned(entry);
    } catch (error) {
      ownedGroupsStopped = false;
      receipt.cleanup.processFailure = codeFor(error);
    }
  receipt.cleanup.ownedCommandGroups = ownedGroupsStopped;
  // A failed or interrupted driver can still have produced a safe partial receipt.
  if (outReady && scratch)
    try {
      const partial = join(scratch, "runtime-evidence.json");
      if (
        (await exists(partial)) &&
        !(await exists(join(evidence, "runtime-evidence.json")))
      ) {
        const observed = await json(partial, 128 * 1024);
        assert(
          observed.schemaVersion === 1 &&
            ["PASS", "FAIL"].includes(observed.result) &&
            observed.cases &&
            Array.isArray(observed.cleanup),
          "invalid-runtime-evidence-schema",
        );
        await save("runtime-evidence.json", observed);
      }
    } catch (error) {
      receipt.cleanup.partialReceipt = codeFor(error);
    }
  // Restore GitHub's checkout path for checkout action post-job housekeeping.
  let restored = true;
  for (const entry of [...relocated].reverse())
    if (entry.restore)
      try {
        await restoreOwned(entry);
      } catch (error) {
        restored = false;
        receipt.cleanup.restoreFailure = codeFor(error);
      }
  receipt.cleanup.checkoutOriginalLocationRestored = restored;
  if (scratch && restored && ownedGroupsStopped)
    try {
      for (const entry of relocated.filter((item) => !item.restore)) {
        const current = await lstat(entry.target);
        assert(
          current.isDirectory() &&
            current.dev === entry.prior.dev &&
            current.ino === entry.prior.ino &&
            !(await exists(entry.original)),
          "unproved-quarantine-cleanup",
        );
      }
      const current = await lstat(scratch);
      assert(
        current.isDirectory() &&
          current.dev === scratchIdentity.dev &&
          current.ino === scratchIdentity.ino &&
          (await realpath(scratch)) === scratch &&
          dirname(scratch) === runnerTemp,
        "unproved-scratch-cleanup",
      );
      await rm(scratch, { recursive: true, force: false });
      receipt.cleanup.ownedScratchRemoved = true;
    } catch (error) {
      receipt.cleanup.ownedScratchRemoved = false;
      receipt.cleanup.scratchFailure = codeFor(error);
    }
  if (browserCacheIdentity && ownedGroupsStopped)
    try {
      const current = await lstat(browserCache);
      assert(
        current.isDirectory() &&
          current.dev === browserCacheIdentity.dev &&
          current.ino === browserCacheIdentity.ino &&
          (await realpath(browserCache)) === browserCache &&
          dirname(browserCache) === base,
        "unproved-chromium-cache-cleanup",
      );
      await rm(browserCache, { recursive: true, force: false });
      receipt.cleanup.ownedChromiumCacheRemoved = true;
    } catch (error) {
      receipt.cleanup.ownedChromiumCacheRemoved = false;
      receipt.cleanup.browserCacheFailure = codeFor(error);
    }
  if (restored)
    try {
      // Do not spawn more commands after an interrupt. Report the verification as incomplete.
      receipt.cleanup.checkoutIntegrity =
        !cancelled &&
        (await git("rev-parse", "HEAD")) === EXPECTED_APP &&
        (await git("status", "--porcelain", "--untracked-files=all")) === "";
    } catch {
      receipt.cleanup.checkoutIntegrity = false;
    }
  if (
    !cancelled &&
    !receipt.failure &&
    receipt.stage === "verified" &&
    ownedGroupsStopped &&
    restored &&
    receipt.cleanup.ownedScratchRemoved &&
    receipt.cleanup.ownedChromiumCacheRemoved &&
    receipt.cleanup.checkoutIntegrity
  )
    receipt.result = "PASS";
  if (cancelled) receipt.interrupted = true;
  if (outReady)
    try {
      await save("harness-receipt.json", receipt);
    } catch {
      receipt.result = "FAIL";
    }
  console.log(`Operational packaging validation: ${receipt.result}`);
  process.exitCode = receipt.result === "PASS" ? 0 : 1;
}
