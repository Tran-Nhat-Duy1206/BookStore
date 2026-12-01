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

const EXPECTED_APP = "8bb083e14847c8e01642d4ed4fbb43a3814f6494";
const app = await realpath(process.cwd());
const runnerTemp = await realpath(process.env.RUNNER_TEMP);
const base = join(runnerTemp, "operational-packaging-linux");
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
  } = {},
) {
  assert(!cancelled, "experiment-interrupted");
  const child = spawn(file, args, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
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
  return { ...status, stdout };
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
      process.env.RUNNER_ENVIRONMENT === "github-hosted",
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
    harness === join(base, "operational-packaging-linux.mjs") &&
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
  await successful(process.execPath, [builderPath, "--output-dir", output], {
    timeout: 360000,
    tag: "package-builder",
  });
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
    inventory,
  });
  receipt.checks.archiveValidated = true;
  const tooling = join(scratch, "browser-driver-tooling");
  await copyTools(tooling);
  const driver = join(scratch, "staging-demo-package-smoke.mjs");
  await copyFile(
    join(app, "tests", "release", "staging-demo-package-smoke.mjs"),
    driver,
  );
  const driverEvidence = join(scratch, "runtime-evidence.json");
  receipt.stage = "relocate";
  await moveOwned(buildParent, "quarantined-package-inputs");
  await moveOwned(buildStore, "quarantined-build-store");
  await moveOwned(app, "quarantined-checkout");
  assert(
    (await verifyRuntimeTree(runtime)).totalBytes === inventory.totalBytes,
    "relocated-runtime-after-quarantine-mismatch",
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
  const observed = await json(driverEvidence, 128 * 1024);
  assert(
    observed.schemaVersion === 1 &&
      ["PASS", "FAIL"].includes(observed.result) &&
      observed.cases &&
      Array.isArray(observed.cleanup),
    "invalid-runtime-evidence-schema",
  );
  await save("runtime-evidence.json", observed);
  receipt.checks.runtimeSmokeExit = runResult.code;
  assert(
    runResult.code === 0 &&
      runResult.signal === null &&
      observed.result === "PASS",
    "runtime-smoke-failed",
  );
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
